/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const { parseXml, childrenNamed, childText, descendantText } = require('./miniXml');
const { parseServerAddress } = require('./serverAddress');
const { groupPath } = require('./connectionImport');

// === Reading a registered servers export (.regsrvr) ===
//
// SSMS exports its Registered Servers as an SML-IF document: one <document>
// per server and per group, flat, each server pointing at its group through a
// <Parent> reference whose URI is the path of the group:
//   /RegisteredServersStore/ServerGroup/DatabaseEngineServerGroup/ServerGroup/Production/ServerGroup/Europe
// In it SSMS writes a '_' as '__' and a '/' as '_/', and some files are percent-encoded: the
// names are read from the documents of the groups, the path is only split when one is missing. The elements are read whatever their namespace
// prefix; the password a connection string may carry is encrypted for the
// machine that exported it and is ignored.

const DATABASE_ENGINE_ROOT = /^DatabaseEngineServerGroup$/i;
const MAX_GROUP_DEPTH = 64;

// "data source=a;integrated security=True" -> { datasource: 'a', integratedsecurity: 'True' }.
// Keys are lower-cased with their spaces removed ("Trust Server Certificate" and
// "TrustServerCertificate" are one key).
function parseConnectionString(text) {
    const out = {};
    const re = /\s*([^=;]+?)\s*=\s*(?:"((?:[^"]|"")*)"|'([^']*)'|([^;]*))\s*(?:;|$)/g;
    let match;
    while ((match = re.exec(text || ''))) {
        const value = match[2] !== undefined ? match[2].replace(/""/g, '"') : match[3] !== undefined ? match[3] : (match[4] || '').trim();
        out[match[1].replace(/[\s_]+/g, '').toLowerCase()] = value;
    }
    return out;
}

const isTrue = value => /^(?:true|yes|sspi|mandatory|strict)$/i.test(String(value).trim());
const isFalse = value => /^(?:false|no|optional)$/i.test(String(value).trim());
const firstOf = (parts, ...keys) => { for (const key of keys) if (parts[key]) return parts[key]; return ''; };

// What the connection string (and the AuthenticationType SSMS keeps next to it:
// 0 Windows, 1 SQL login, above that Microsoft Entra ID) says about signing in.
function authFromConnectionString(parts, authenticationType) {
    const authentication = (parts.authentication || '').replace(/\s+/g, '').toLowerCase();
    const username = firstOf(parts, 'userid', 'uid', 'user');
    if (authentication.startsWith('activedirectory')) return { authType: 'entra' };
    if (authentication === 'sqlpassword') return { authType: 'sql', username };
    if (isTrue(firstOf(parts, 'integratedsecurity', 'trustedconnection'))) return { authType: 'windows' };
    if (username || authenticationType === 1) return { authType: 'sql', username };
    if (authenticationType >= 2) return { authType: 'entra' };
    return { authType: 'windows' };
}

// The group of a server from its <Parent> reference: ['Production', 'Europe'],
// [] for the root, null when the server is not a Database Engine one (Analysis
// Services, the "recent connections" group...).
function groupOfParent(server, groups) {
    const uri = parentUri(server);
    if (!uri) return undefined;
    const names = [];
    for (let at = uri, depth = 0; depth < MAX_GROUP_DEPTH; depth++) {
        const group = groups.get(at);
        if (!group) break;
        if (OTHER_ROOT.test(group.name)) return null;
        if (DATABASE_ENGINE_ROOT.test(group.name)) return names;
        names.unshift(group.name);
        at = group.parent;
    }
    return groupOfPath(uri);
}

// The Uri of <Parent>, or of any reference in a file that has no <Parent>.
function parentUri(node) {
    const [parent] = childrenNamed(node, 'Parent');
    return parent ? descendantText(parent, 'Uri') : childrenNamed(node, 'RegisteredServers').length || childrenNamed(node, 'ServerGroups').length ? '' : descendantText(node, 'Uri');
}

function groupOfPath(uri) {
    const segments = uri.split('/').filter(Boolean).map(part => { try { return decodeURIComponent(part); } catch { return part; } });
    const names = [];
    for (let i = 1; segments[i] === 'ServerGroup' && i + 1 < segments.length; i += 2) names.push(segments[i + 1]);
    if (names.length === 0) return undefined;
    return DATABASE_ENGINE_ROOT.test(names[0]) ? names.slice(1) : null;
}

function entryOf(server, path) {
    const parts = parseConnectionString(childText(server, 'ConnectionStringWithEncryptedPassword'));
    const rawAddress = childText(server, 'ServerName') || firstOf(parts, 'datasource', 'server', 'address', 'addr', 'networkaddress');
    const address = parseServerAddress(rawAddress);
    if (!address.server) return rawAddress ? { skipped: { name: childText(server, 'Name') || rawAddress, reason: `address '${rawAddress}' cannot be used` } } : null;
    const entry = Object.assign({
        name: childText(server, 'Name') || address.server,
        server: address.server,
        port: address.port,
        database: firstOf(parts, 'initialcatalog', 'database'),
        group: groupPath(path),
        description: childText(server, 'Description')
    }, authFromConnectionString(parts, Number(childText(server, 'AuthenticationType')) || 0));
    if (isTrue(parts.encrypt || '')) entry.encrypt = true;
    else if (isFalse(parts.encrypt || '')) entry.encrypt = false;
    if (isTrue(parts.trustservercertificate || '')) entry.trustServerCertificate = true;
    else if (isFalse(parts.trustservercertificate || '')) entry.trustServerCertificate = false;
    return entry;
}

// Built-in groups that are not the user's own Database Engine servers.
const OTHER_ROOT = /^(?:AnalysisServices|ReportingServices|IntegrationServices|SqlServerCompactEdition)ServerGroup$|^MruSqlConnectionsGroup$/i;

// Servers are found wherever they are: in the flat export each one carries its
// group in <Parent>; a file that nests them in their group is read that way.
function walk(node, path, out, groups) {
    const name = node.name.toLowerCase();
    if (name === 'servergroup') {
        const groupName = childText(node, 'Name');
        if (OTHER_ROOT.test(groupName)) return;
        const inner = groupName && !DATABASE_ENGINE_ROOT.test(groupName) ? [...path, groupName] : path;
        for (const child of node.children) walk(child, inner, out, groups);
        return;
    }
    if (name === 'registeredserver') {
        const type = childText(node, 'ServerType');
        const own = groupOfParent(node, groups);
        if (own !== null && (!type || /^(?:DatabaseEngine|0)$/i.test(type))) {
            const entry = entryOf(node, own || path);
            if (entry && entry.skipped) out.skipped.push(entry.skipped);
            else if (entry) out.entries.push(entry);
        }
        return;
    }
    for (const child of node.children) walk(child, path, out, groups);
}

// The groups of a flat export by the path they are known by: { name, parent, description }.
function groupsByPath(node, groups = new Map()) {
    if (node.name.toLowerCase() === 'document') {
        const alias = descendantText(node, 'alias');
        const [data] = childrenNamed(node, 'data');
        const [group] = data ? childrenNamed(data, 'ServerGroup') : [];
        if (alias && group) groups.set(alias, { name: childText(group, 'Name'), parent: parentUri(group), description: childText(group, 'Description') });
    }
    for (const child of node.children) groupsByPath(child, groups);
    return groups;
}

// The groups of the user, those without a server included.
function ownGroups(groups) {
    const out = [];
    for (const [uri, group] of groups) {
        if (DATABASE_ENGINE_ROOT.test(group.name) || OTHER_ROOT.test(group.name)) continue;
        const names = [];
        let at = uri;
        for (let depth = 0; groups.has(at) && !DATABASE_ENGINE_ROOT.test(groups.get(at).name) && depth < MAX_GROUP_DEPTH; depth++) {
            names.unshift(groups.get(at).name);
            at = groups.get(at).parent;
        }
        if (groups.has(at) && DATABASE_ENGINE_ROOT.test(groups.get(at).name)) out.push({ path: groupPath(names), description: group.description });
    }
    return out;
}

// { entries: [{ name, server, port, database, group, description, authType, username?, encrypt?, trustServerCertificate? }],
//   groups: [{ path, description }], skipped: [{ name, reason }] (an address that cannot be used), errors: [message] }
function parseRegisteredServersFile(text) {
    const result = { entries: [], groups: [], errors: [], skipped: [] };
    let root;
    try {
        root = parseXml(text);
    } catch (error) {
        result.errors.push(`Not a registered servers file: ${error.message}`);
        return result;
    }
    const groups = groupsByPath(root);
    walk(root, [], result, groups);
    result.groups = ownGroups(groups);
    if (result.entries.length === 0 && result.skipped.length === 0) result.errors.push('No registered server found in the file.');
    return result;
}

module.exports = { parseRegisteredServersFile, parseConnectionString };
