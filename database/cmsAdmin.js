/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const { GROUPS_SQL, buildCmsEntries } = require('./cmsImport');
const { sameTarget } = require('./connectionImport');
const GroupPaths = require('../webview/groupPaths');

// === Managing a Central Management Server ===
//
// The groups and the servers of its msdb, with their ids, and what the dialogs of SSMS do
// with them: every change goes through the procedures of msdb that SSMS calls (they take
// the ServerGroupAdministratorRole role). Values are parameters, never text of the query.

const SERVERS_SQL = `SELECT server_id, server_group_id, name, server_name, description
FROM msdb.dbo.sysmanagement_shared_registered_servers
WHERE server_type = 0`;
const CAN_WRITE_SQL = "SELECT HAS_PERMS_BY_NAME(N'msdb.dbo.sp_sysmanagement_add_shared_server_group', N'OBJECT', N'EXECUTE') AS can_write";

const group = row => ({ id: row.server_group_id, parentId: row.parent_id, name: row.name, description: row.description || '' });

// { rootId, groups: [{ id, parentId, name, description }], servers: [{ id, groupId, name, server, description }], canWrite }
async function readCmsTree(manager) {
    const rows = async sql => (await manager.executeQuery(sql)).recordset || [];
    const groups = await rows(GROUPS_SQL.replace('is_system_object', 'is_system_object, description'));
    const servers = await rows(SERVERS_SQL);
    const [{ can_write: canWrite } = {}] = await rows(CAN_WRITE_SQL);
    const root = groups.find(row => row.is_system_object);
    return {
        rootId: root ? root.server_group_id : 1,
        groups: groups.filter(row => !row.is_system_object).map(group),
        servers: servers.map(row => ({ id: row.server_id, groupId: row.server_group_id, name: row.name, server: row.server_name, description: row.description || '' })),
        canWrite: canWrite === 1
    };
}

// The changes: what each one needs, and the calls it makes.
const PROC = 'EXEC msdb.dbo.sp_sysmanagement_';
const ACTIONS = {
    addGroup: `DECLARE @new int; ${PROC}add_shared_server_group @name = @name, @description = @description, @parent_id = @parentId, @server_type = 0, @server_group_id = @new OUTPUT; SELECT @new AS id;`,
    updateGroup: `${PROC}update_shared_server_group @server_group_id = @id, @description = @description; ${PROC}rename_shared_server_group @server_group_id = @id, @new_name = @name;`,
    renameGroup: `${PROC}rename_shared_server_group @server_group_id = @id, @new_name = @name;`,
    moveGroup: `${PROC}move_shared_server_group @server_group_id = @id, @new_parent_id = @parentId;`,
    deleteGroup: `${PROC}delete_shared_server_group @server_group_id = @id;`,
    addServer: `DECLARE @new int; ${PROC}add_shared_registered_server @name = @name, @server_group_id = @parentId, @server_name = @server, @description = @description, @server_type = 0, @server_id = @new OUTPUT; SELECT @new AS id;`,
    updateServer: `${PROC}update_shared_registered_server @server_id = @id, @server_name = @server, @description = @description; ${PROC}rename_shared_registered_server @server_id = @id, @new_name = @name;`,
    renameServer: `${PROC}rename_shared_registered_server @server_id = @id, @new_name = @name;`,
    moveServer: `${PROC}move_shared_registered_server @server_id = @id, @new_parent_id = @parentId;`,
    deleteServer: `${PROC}delete_shared_registered_server @server_id = @id;`
};

// values: { id, parentId, name, server, description }. Returns the id of what was added.
async function changeCms(manager, action, values) {
    if (!Object.prototype.hasOwnProperty.call(ACTIONS, action)) throw new Error(`Unknown action: ${action}`);
    const sql = ACTIONS[action];
    const params = {};
    for (const name of new Set([...sql.matchAll(/= @(id|parentId|name|server|description)\b/g)].map(match => match[1]))) {
        if (name === 'id' || name === 'parentId') {
            if (!Number.isInteger(values[name])) throw new Error('Refresh the Central Management Server and try again.');
            params[name] = values[name];
        } else {
            params[name] = String(values[name] || '').trim();
            if (name !== 'description' && !params[name]) throw new Error(name === 'server' ? 'Enter a server.' : 'Enter a name.');
        }
    }
    const result = await manager.executeQuery(`SET NOCOUNT ON; SET XACT_ABORT ON; BEGIN TRAN; ${sql} COMMIT;`, params);
    const row = (result.recordset || [])[0];
    return row ? row.id : null;
}

// Adds the servers of a file below a group, with the groups they need. One that is already
// in its group under the same name is left alone. Returns { added, existing, failed: [{ name, reason }] }.
async function addCmsEntries(manager, parentId, entries) {
    const tree = await readCmsTree(manager);
    const result = { added: 0, existing: 0, failed: [] };
    const groupId = async (path) => {
        let current = parentId;
        for (const name of path ? path.split('/').map(part => part.replace(/∕/g, '/')) : []) {
            let next = tree.groups.find(item => item.parentId === current && GroupPaths.same(item.name, name));
            if (!next) {
                next = { id: await changeCms(manager, 'addGroup', { name, parentId: current }), parentId: current, name };
                tree.groups.push(next);
            }
            current = next.id;
        }
        return current;
    };
    for (const entry of entries) {
        try {
            const target = await groupId(entry.group);
            if (tree.servers.some(server => server.groupId === target && GroupPaths.same(server.name, entry.name))) { result.existing++; continue; }
            const server = entry.server + (entry.port ? `,${entry.port}` : '');
            const id = await changeCms(manager, 'addServer', { name: entry.name, server, description: entry.description, parentId: target });
            tree.servers.push({ id, groupId: target, name: entry.name, server });
            result.added++;
        } catch (error) {
            result.failed.push({ name: entry.name, reason: error.message });
        }
    }
    return result;
}

// A server of a CMS, as an entry of the import: SSMS signs in to it with the Windows account.
function cmsServerEntry(tree, id) {
    const server = tree.servers.find(item => item.id === id);
    if (!server) return null;
    const { entries } = buildCmsEntries(
        tree.groups.map(item => ({ server_group_id: item.id, parent_id: item.parentId, name: item.name })),
        [{ server_group_id: server.groupId, name: server.name, server_name: server.server, description: server.description }]);
    return entries[0] || null;
}

// The saved connection that already reaches a server of a CMS, whatever its way of signing in.
function findRegistered(connections, entry) {
    const reach = connection => sameTarget({ server: connection.server, port: connection.port }, { server: entry.server, port: entry.port });
    return connections.find(connection => reach(connection) && connection.authType === 'windows') || connections.find(reach) || null;
}

module.exports = { readCmsTree, changeCms, addCmsEntries, cmsServerEntry, findRegistered };
