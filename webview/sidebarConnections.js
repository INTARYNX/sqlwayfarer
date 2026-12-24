/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// How each way of signing in is named in the tooltips.
const AUTH_LABELS = { sql: 'SQL Server Authentication', windows: 'Windows Authentication', entra: 'Microsoft Entra ID' };

// The Azure SQL hosts (and Azure Synapse), without the instance or port part:
// their certificate is signed by a public authority, so it is validated
// instead of trusted. The same list as database/connectionString.js.
const AZURE_HOST = /\.(?:database\.windows\.net|database\.usgovcloudapi\.net|database\.chinacloudapi\.cn|database\.cloudapi\.de|sql\.azuresynapse\.net)$/i;

function isAzureHost(server) {
    return AZURE_HOST.test(String(server || '').split(/[\\,]/)[0].trim());
}

const byName = (a, b) => GroupPaths.compare(a.name, b.name);
const addressOf = connection => (connection.server || '') + (connection.port ? `,${connection.port}` : '');

// === The rows of the tree ===================================================
// The Registered Servers of SSMS: the groups of this computer, then the Central
// Management Servers. Pure.
//
// connections, groups: [{ path, description }], cms: name -> { tree, error, loading },
// needle: the filter in lower case, openNames, lastConnection. isOpen(key, byDefault).
function registeredServerRows({ connections, groups, cms, needle, openNames, lastConnection }, isOpen) {
    const matches = (...texts) => !needle || texts.some(text => String(text || '').toLowerCase().includes(needle));
    const local = connections.filter(c => !c.isCms);
    const rows = [];

    // --- The groups of this computer
    const paths = new Map(groups.map(group => [group.path, group.description]));
    for (const connection of local) for (const path of GroupPaths.chain(connection.group || '')) if (!paths.has(path)) paths.set(path, '');
    // A group that matches shows all it holds.
    const inMatchingGroup = path => !!needle && GroupPaths.chain(path || '').some(part => matches(GroupPaths.leaf(part)));
    const shown = local.filter(c => matches(c.name, c.server, c.database, c.description) || inMatchingGroup(c.group));

    const serverRow = (connection, depth) => {
        const auth = AUTH_LABELS[connection.authType] || AUTH_LABELS.sql;
        const address = addressOf(connection);
        const badges = [];
        if (connection.production) badges.push({ prod: true, text: 'PROD', title: 'Production connection' });
        if (connection.name === lastConnection) badges.push({ icon: 'history', title: 'Last used' });
        if (openNames.includes(connection.name)) badges.push({ dot: true, title: 'Open in a tab' });
        return {
            key: `server:${connection.name}`, kind: 'server', depth, label: connection.name, connection,
            detail: [address === connection.name ? '' : address, connection.database].filter(Boolean).join(' / '),
            title: [connection.name, `Server: ${address}`, connection.database ? `Database: ${connection.database}` : '', `${auth}${connection.username ? `: ${connection.username}` : ''}`, connection.description].filter(Boolean).join('\n'),
            icon: 'server', tint: 'server', badges, renames: true, drags: !connection.isCms
        };
    };
    const groupRows = (parent, depth) => {
        for (const path of [...paths.keys()].filter(p => p && GroupPaths.parent(p) === parent).sort(GroupPaths.compare)) {
            const count = shown.filter(c => c.group && GroupPaths.isInside(c.group, path)).length;
            if (needle && count === 0 && !inMatchingGroup(path) && ![...paths.keys()].some(p => GroupPaths.isInside(p, path) && matches(GroupPaths.leaf(p)))) continue;
            const key = `group:${path}`;
            const open = !!needle || isOpen(key);
            rows.push({ key, kind: 'group', depth, label: GroupPaths.leaf(path), path, count, open, icon: open ? 'folder-opened' : 'folder', tint: 'folder', title: paths.get(path) || '', description: paths.get(path) || '', renames: true, drags: true });
            if (open) groupRows(path, depth + 1);
        }
        for (const connection of shown.filter(c => (c.group || '') === parent).sort(byName)) rows.push(serverRow(connection, depth));
    };
    const localOpen = !!needle || isOpen('local');
    rows.push({ key: 'local', kind: 'local', depth: 0, label: 'Local Server Groups', path: '', count: shown.length, open: localOpen, icon: 'server-environment', tint: 'root', title: 'The registered servers of this computer' });
    if (localOpen) {
        groupRows('', 1);
        if (rows.length === 1) rows.push({ note: needle ? 'No server matches.' : 'No server yet. Right click to register or import some.', depth: 1 });
    }

    // --- The Central Management Servers
    const centrals = connections.filter(c => c.isCms).sort(byName);
    const cmsOpen = !!needle || isOpen('cms');
    rows.push({ key: 'cms', kind: 'cmsRoot', depth: 0, label: 'Central Management Servers', count: centrals.length, open: cmsOpen, icon: 'server-environment', tint: 'root', title: 'Servers whose msdb keeps a list of servers shared by a team' });
    if (!cmsOpen) return rows;
    if (centrals.length === 0 && !needle) rows.push({ note: 'None. Right click to register one.', depth: 1 });
    for (const connection of centrals) {
        const { tree, error, loading } = cms.get(connection.name) || {};
        const key = `cms:${connection.name}`;
        // It is only read once it is opened.
        const open = needle ? !!tree : isOpen(key, false);
        const at = rows.length;
        rows.push({ ...serverRow(connection, 1), key, kind: 'cms', icon: 'server-process', open, openByDefault: false, canWrite: !!(tree && tree.canWrite), tree });
        if (open && loading) rows.push({ note: 'Reading the servers…', depth: 2, loading: true });
        else if (open && error) rows.push({ note: error, depth: 2, error: true });
        else if (open && tree) cmsRows(tree, tree.rootId, 2);
        if (needle && rows.length === at + 1 && !matches(connection.name, connection.server)) rows.pop();

        function cmsRows(from, parentId, depth, inMatch = false) {
            const start = rows.length;
            for (const group of from.groups.filter(g => g.parentId === parentId).sort(byName)) {
                const groupKey = `${key}:group:${group.id}`;
                const all = inMatch || (!!needle && matches(group.name));
                const groupOpen = !!needle || isOpen(groupKey);
                const before = rows.length;
                rows.push({ key: groupKey, kind: 'cmsGroup', depth, label: group.name, open: groupOpen, icon: groupOpen ? 'folder-opened' : 'folder', tint: 'folder', title: group.description, group, cms: connection.name, tree: from, canWrite: from.canWrite, renames: from.canWrite, drags: from.canWrite });
                if (groupOpen) cmsRows(from, group.id, depth + 1, all);
                if (needle && !all && rows.length === before + 1) rows.pop();
            }
            for (const server of from.servers.filter(s => s.groupId === parentId).sort(byName)) {
                if (!inMatch && !matches(server.name, server.server, server.description)) continue;
                rows.push({ key: `${key}:server:${server.id}`, kind: 'cmsServer', depth, label: server.name, detail: server.server === server.name ? '' : server.server, title: [server.name, `Server: ${server.server}`, server.description].filter(Boolean).join('\n'), icon: 'server', tint: 'server', server, cms: connection.name, tree: from, canWrite: from.canWrite, renames: from.canWrite, drags: from.canWrite });
            }
            if (depth === 2 && rows.length === start && !needle) rows.push({ note: 'No server registered.', depth });
        }
    }
    return rows;
}

// === The registered servers =================================================
// In the activity bar side panel (see panels/SnippetSidebarProvider.js): the tree, its
// menus, and the forms to register a server or a group. Opens a server in its own tab.
class SidebarConnections {
    constructor() {
        this.connections = [];
        this.groups = [];
        this.cms = new Map();
        this.openNames = [];
        this.lastConnection = null;
        this.editingName = null;
        this._statusTimer = null;
        this.initDOMElements();
        this.tree = new SidebarTree({
            element: this.elements.list,
            label: 'Registered servers',
            stateKey: 'serverTree',
            rows: () => registeredServerRows({
                connections: this.connections, groups: this.groups, cms: this.cms, openNames: this.openNames, lastConnection: this.lastConnection,
                needle: this.elements.filter.value.trim().toLowerCase()
            }, (key, byDefault) => this.tree.isOpen(key, byDefault)),
            menuOf: row => this.menuOf(row),
            onOpen: row => this.openRow(row),
            onToggle: (row, open) => { if (row.kind === 'cms' && open) this.loadCms(row.connection.name); },
            onRename: (row, name) => this.rename(row, name),
            onDelete: row => this.remove(row),
            canDrop: (dragged, target) => this.targetsOf(dragged).some(({ key }) => key === target.key),
            onDrop: (dragged, target) => this.targetsOf(dragged).find(({ key }) => key === target.key).move()
        });
        this.initEventListeners();
        vscode.postMessage({ command: 'loadConnections' });
    }

    initDOMElements() {
        const byId = id => document.getElementById(id);
        this.elements = {
            listView: byId('connectionListView'),
            formView: byId('connectionFormView'),
            newBtn: byId('newConnectionBtn'),
            newGroupBtn: byId('newGroupBtn'),
            importBtn: byId('importConnectionsBtn'),
            exportBtn: byId('exportConnectionsBtn'),
            collapseBtn: byId('collapseConnectionsBtn'),
            list: byId('connectionList'),
            empty: byId('connectionsEmpty'),
            emptyNewBtn: byId('emptyNewConnectionBtn'),
            emptyImportBtn: byId('emptyImportConnectionsBtn'),
            filter: byId('connectionFilter'),
            status: byId('connectionsStatus'),
            backBtn: byId('connectionFormBackBtn'),
            formTitle: byId('connectionFormTitle'),
            saveBtn: byId('saveConnectionBtn'),
            saveAndOpenBtn: byId('saveAndOpenConnectionBtn'),
            testBtn: byId('testConnectionBtn'),
            formStatus: byId('connectionFormStatus'),
            nameInput: byId('connectionNameInput'),
            descriptionInput: byId('connectionDescriptionInput'),
            serverInput: byId('serverInput'),
            portInput: byId('portInput'),
            groupField: byId('groupField'),
            groupInput: byId('groupInput'),
            groupChoices: byId('groupChoices'),
            databaseInput: byId('databaseInput'),
            authTypeSelect: byId('authTypeSelect'),
            sqlAuthFields: byId('sqlAuthFields'),
            entraAuthHint: byId('entraAuthHint'),
            windowsAuthHint: byId('windowsAuthHint'),
            usernameInput: byId('usernameInput'),
            passwordInput: byId('passwordInput'),
            productionCheckbox: byId('productionCheckbox'),
            encryptCheckbox: byId('encryptCheckbox'),
            trustCertCheckbox: byId('trustCertCheckbox'),
            useConnectionStringCheckbox: byId('useConnectionStringCheckbox'),
            connectionStringField: byId('connectionStringField'),
            connectionStringInput: byId('connectionStringInput'),
            manualConnectionFields: byId('manualConnectionFields'),
            itemFormView: byId('itemFormView'),
            itemBackBtn: byId('itemFormBackBtn'),
            itemTitle: byId('itemFormTitle'),
            itemServerField: byId('itemServerField'),
            itemServerInput: byId('itemServerInput'),
            itemNameInput: byId('itemNameInput'),
            itemDescriptionInput: byId('itemDescriptionInput'),
            itemStatus: byId('itemFormStatus'),
            itemSaveBtn: byId('saveItemBtn')
        };
    }

    initEventListeners() {
        const e = this.elements;
        const openNew = () => this.openForm(null, { group: this.currentGroup() });
        const openImport = group => vscode.postMessage({ command: 'importConnections', target: { group } });
        e.newBtn.addEventListener('click', openNew);
        e.emptyNewBtn.addEventListener('click', openNew);
        e.newGroupBtn.addEventListener('click', () => this.newGroup(this.currentGroup()));
        e.importBtn.addEventListener('click', () => openImport(this.currentGroup()));
        e.emptyImportBtn.addEventListener('click', () => openImport(''));
        e.exportBtn.addEventListener('click', () => vscode.postMessage({ command: 'exportConnections', group: '' }));
        e.collapseBtn.addEventListener('click', () => this.tree.collapseAll());
        e.backBtn.addEventListener('click', () => this.closeForm());
        e.saveBtn.addEventListener('click', () => this.save());
        e.saveAndOpenBtn.addEventListener('click', () => this.save(true));
        e.testBtn.addEventListener('click', () => this.test());
        e.authTypeSelect.addEventListener('change', () => this.applyAuthType());
        e.serverInput.addEventListener('input', () => {
            this.applyHostCertificatePolicy();
            this.suggestName();
        });
        e.portInput.addEventListener('input', () => this.suggestName());
        e.useConnectionStringCheckbox.addEventListener('change', () => this.applyConnectionMode());
        e.itemBackBtn.addEventListener('click', () => this.closeForm());
        e.itemSaveBtn.addEventListener('click', () => this.saveItem());
        e.itemFormView.addEventListener('keydown', event => {
            if (event.key === 'Enter' && event.target.tagName === 'INPUT') this.saveItem();
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && (!e.formView.hidden || !e.itemFormView.hidden)) this.closeForm();
        });

        e.filter.addEventListener('input', () => this.renderList());
        e.filter.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                e.filter.value = '';
                this.renderList();
            } else if (event.key === 'Enter') {
                // The first match, so a server can be reached by typing.
                const first = this.tree.rows.find(row => ['server', 'cmsServer'].includes(row.kind));
                if (first) this.openRow(first);
            } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                this.tree.focus();
            }
        });
    }

    // === What the rows do ===================================================

    openRow(row, newQuery = false) {
        if (row.kind === 'server' || row.kind === 'cms') vscode.postMessage({ command: 'connectToSaved', connectionName: row.connection.name, newQuery });
        else if (row.kind === 'cmsServer') vscode.postMessage({ command: 'openCmsServer', name: row.cms, id: row.server.id, newQuery });
    }

    loadCms(name) {
        this.cms.set(name, { ...this.cms.get(name), error: null, loading: true });
        this.renderList();
        vscode.postMessage({ command: 'loadCms', name });
    }

    changeCms(name, action, values, { label, form = false } = {}) {
        vscode.postMessage({ command: 'changeCms', name, action, values, label, form });
    }

    rename(row, name) {
        // It stays selected under its new name.
        if (row.kind === 'group') this.tree.selected = `group:${GroupPaths.join(GroupPaths.parent(row.path), GroupPaths.name(name))}`;
        else if (row.connection) this.tree.selected = `${row.kind}:${name}`;
        if (row.kind === 'group') vscode.postMessage({ command: 'saveServerGroup', original: row.path, parent: GroupPaths.parent(row.path), name, form: false });
        else if (row.kind === 'cmsGroup') this.changeCms(row.cms, 'renameGroup', { id: row.group.id, name });
        else if (row.kind === 'cmsServer') this.changeCms(row.cms, 'renameServer', { id: row.server.id, name });
        else vscode.postMessage({ command: 'saveConnection', connectionConfig: { ...row.connection, name }, originalName: row.connection.name });
    }

    remove(row) {
        if (row.kind === 'group') vscode.postMessage({ command: 'deleteServerGroup', path: row.path });
        else if (row.kind === 'cmsGroup' && row.canWrite) this.changeCms(row.cms, 'deleteGroup', { id: row.group.id }, { label: row.label });
        else if (row.kind === 'cmsServer' && row.canWrite) this.changeCms(row.cms, 'deleteServer', { id: row.server.id }, { label: row.label });
        else if (row.connection) vscode.postMessage({ command: 'deleteConnection', connectionName: row.connection.name });
    }

    // Where a row can go: { key (of the row it is dropped on), label, move() }. The same for the
    // mouse and for the menu.
    targetsOf(row) {
        if (row.kind === 'server' || row.kind === 'group') {
            const from = row.kind === 'group' ? GroupPaths.parent(row.path) : row.connection.group || '';
            const paths = [...new Set(['', ...this.groups.map(g => g.path)])];
            return paths.filter(path => path !== from && (row.kind === 'server' || !GroupPaths.isInside(path, row.path))).map(path => ({
                key: path ? `group:${path}` : 'local',
                label: path ? path.split('/').join(' / ') : 'Local Server Groups',
                move: () => vscode.postMessage({ command: 'moveRegistration', to: path, ...(row.kind === 'group' ? { group: row.path } : { connection: row.connection.name }) })
            }));
        }
        if ((row.kind === 'cmsServer' || row.kind === 'cmsGroup') && row.canWrite) {
            const { groups, rootId } = row.tree;
            const chain = id => {
                const group = groups.find(g => g.id === id);
                return group && id !== rootId ? [...chain(group.parentId), group] : [];
            };
            const item = row.server || row.group;
            const from = row.server ? row.server.groupId : row.group.parentId;
            const action = row.server ? 'moveServer' : 'moveGroup';
            return [rootId, ...groups.map(g => g.id)]
                .filter(id => id !== from && (row.server || !chain(id).includes(row.group)))
                .map(id => ({
                    key: id === rootId ? `cms:${row.cms}` : `cms:${row.cms}:group:${id}`,
                    label: chain(id).map(g => g.name).join(' / ') || row.cms,
                    move: () => this.changeCms(row.cms, action, { id: item.id, parentId: id })
                }));
        }
        return [];
    }

    // The menus of SSMS, with its words.
    menuOf(row) {
        const { kind } = row;
        const connect = [
            { label: 'Connect', onClick: () => this.openRow(row) },
            { label: 'New Query', onClick: () => this.openRow(row, true) }
        ];
        const targets = this.targetsOf(row).sort((a, b) => (a.key === 'local' ? -1 : b.key === 'local' ? 1 : GroupPaths.compare(a.label, b.label)));
        const move = targets.length ? [{ label: 'Move To', separatorBefore: true, submenu: targets.map(({ label, move: onClick }) => ({ label, onClick })) }] : [];
        const edit = [
            { label: 'Rename', separatorBefore: !move.length, onClick: () => this.tree.rename(row) },
            { label: 'Delete', onClick: () => this.remove(row) }
        ];
        const copy = text => ({ label: 'Copy Server Name', separatorBefore: true, onClick: () => vscode.postMessage({ command: 'copyText', text }) });

        if (kind === 'local' || kind === 'group') {
            return [
                { label: 'New Server Registration…', onClick: () => this.openForm(null, { group: row.path }) },
                { label: 'New Server Group…', onClick: () => this.newGroup(row.path) },
                ...(kind === 'group' ? [...move, ...edit] : []),
                { label: 'Import…', separatorBefore: true, onClick: () => vscode.postMessage({ command: 'importConnections', target: { group: row.path } }) },
                { label: 'Export…', onClick: () => vscode.postMessage({ command: 'exportConnections', group: row.path }) },
                ...(kind === 'group' ? [{ label: 'Properties…', separatorBefore: true, onClick: () => this.editGroup(row) }] : [])
            ];
        }
        if (kind === 'server') {
            return [
                ...connect,
                copy(addressOf(row.connection)),
                { label: 'Duplicate…', onClick: () => this.openForm(row.connection.name, { copy: true }) },
                ...move, ...edit,
                { label: 'Properties…', separatorBefore: true, onClick: () => this.openForm(row.connection.name) }
            ];
        }
        if (kind === 'cmsRoot') return [{ label: 'Register Central Management Server…', onClick: () => this.openForm(null, { isCms: true }) }];
        if (kind === 'cms') {
            const { name } = row.connection;
            return [
                ...connect,
                ...(row.canWrite ? [...this.newInCms(name, row.tree.rootId, true),
                    { label: 'Import…', onClick: () => vscode.postMessage({ command: 'importConnections', target: { cms: name, groupId: row.tree.rootId } }) }] : []),
                { label: 'Refresh', separatorBefore: true, onClick: () => { this.tree.setOpen(row.key, true, false); this.loadCms(name); } },
                ...edit,
                { label: 'Properties…', separatorBefore: true, onClick: () => this.openForm(name) }
            ];
        }
        if (kind === 'cmsGroup') {
            if (!row.canWrite) return [];
            return [
                ...this.newInCms(row.cms, row.group.id, false),
                ...move, ...edit,
                { label: 'Import…', separatorBefore: true, onClick: () => vscode.postMessage({ command: 'importConnections', target: { cms: row.cms, groupId: row.group.id } }) },
                { label: 'Properties…', separatorBefore: true, onClick: () => this.openItemForm({ title: `Properties of ${row.label}`, item: row.group, onSave: values => this.changeCms(row.cms, 'updateGroup', { id: row.group.id, ...values }, { form: true }) }) }
            ];
        }
        return [
            ...connect, copy(row.server.server),
            ...(row.canWrite ? [...move, ...edit,
                { label: 'Properties…', separatorBefore: true, onClick: () => this.openItemForm({ title: `Properties of ${row.label}`, item: row.server, hasServer: true, onSave: values => this.changeCms(row.cms, 'updateServer', { id: row.server.id, ...values }, { form: true }) }) }] : [])
        ];
    }

    newInCms(name, parentId, separatorBefore) {
        const form = (title, action, hasServer) => () => this.openItemForm({ title, hasServer, onSave: values => this.changeCms(name, action, { parentId, ...values }, { form: true }) });
        return [
            { label: 'New Server Registration…', separatorBefore, onClick: form(`New server in ${name}`, 'addServer', true) },
            { label: 'New Server Group…', onClick: form(`New group in ${name}`, 'addGroup', false) }
        ];
    }

    // The group a new server goes to: the one that is selected, or the one of the server that is.
    currentGroup() {
        const row = this.tree.rowOf(this.tree.selected);
        if (!row) return '';
        return row.kind === 'group' ? row.path : row.kind === 'server' ? row.connection.group || '' : '';
    }

    newGroup(parent) {
        this.openItemForm({
            title: parent ? `New group in ${GroupPaths.leaf(parent)}` : 'New Server Group',
            onSave: ({ name, description }) => vscode.postMessage({ command: 'saveServerGroup', parent, name, description, original: null, form: true })
        });
    }

    editGroup(row) {
        this.openItemForm({
            title: `Properties of ${row.label}`,
            item: { name: row.label, description: row.description },
            onSave: ({ name, description }) => vscode.postMessage({ command: 'saveServerGroup', parent: GroupPaths.parent(row.path), name, description, original: row.path, form: true })
        });
    }

    // === Tree ===============================================================

    onSavedConnectionsLoaded(message) {
        this.connections = message.connections || [];
        this.groups = message.groups || [];
        this.openNames = message.openConnections || [];
        this.lastConnection = message.lastConnection;
        const centrals = this.connections.filter(c => c.isCms).map(c => c.name);
        for (const name of [...this.cms.keys()]) if (!centrals.includes(name)) this.cms.delete(name);
        this.renderList();
        // Left open the last time, or renamed.
        for (const name of centrals) if (!this.cms.has(name) && this.tree.isOpen(`cms:${name}`, false)) this.loadCms(name);
    }

    onOpenConnectionsChanged(names) {
        this.openNames = names || [];
        this.renderList();
    }

    onCmsLoaded({ name, tree = null, error = null }) {
        this.cms.set(name, { tree, error, loading: false });
        this.renderList();
    }

    renderList() {
        const nothing = this.connections.length === 0 && this.groups.length === 0;
        this.elements.empty.hidden = !nothing;
        this.elements.list.classList.toggle('short', nothing);
        this.tree.render();
    }

    // === The form of a server ===============================================

    // name: the connection to edit, or to start from with `copy`.
    openForm(name = null, { group = '', isCms = false, copy = false } = {}) {
        const e = this.elements;
        const connection = name ? this.connections.find(c => c.name === name) : null;
        this.editingName = connection && !copy ? name : null;
        this.copiedName = connection && copy ? name : null;
        this.formIsCms = connection ? !!connection.isCms : isCms;
        e.formTitle.textContent = this.editingName ? `Properties of ${name}` : this.formIsCms ? 'New Central Management Server' : 'New Server Registration';
        this.fillForm(connection);
        if (copy) {
            e.nameInput.value = `${name} (copy)`;
            e.passwordInput.placeholder = `Leave empty to use the password of ${name}`;
        }
        if (!connection) e.groupInput.value = group;
        e.groupField.hidden = this.formIsCms;
        e.groupChoices.replaceChildren(...this.groups.map(({ path }) => Object.assign(document.createElement('option'), { value: path })));
        this.showFormStatus('', '');
        this.show(e.formView);
        (connection && connection.useConnectionString ? e.connectionStringInput : copy ? e.nameInput : e.serverInput).focus();
    }

    show(view) {
        const e = this.elements;
        for (const other of [e.listView, e.formView, e.itemFormView]) other.hidden = other !== view;
    }

    closeForm() {
        this.show(this.elements.listView);
        this.editingName = null;
        this.copiedName = null;
    }

    fillForm(connection) {
        const e = this.elements;
        e.nameInput.value = connection ? connection.name : '';
        e.descriptionInput.value = connection ? connection.description || '' : '';
        e.serverInput.value = connection ? connection.server || '' : '';
        e.portInput.value = connection ? connection.port || '' : '';
        e.groupInput.value = connection ? connection.group || '' : '';
        e.databaseInput.value = connection ? connection.database || '' : '';
        const authType = connection ? connection.authType : 'sql';
        e.authTypeSelect.value = ['entra', 'windows'].includes(authType) ? authType : 'sql';
        this.applyAuthType();
        e.usernameInput.value = connection ? connection.username || '' : '';
        // The password is never sent back to the view.
        e.passwordInput.value = '';
        e.passwordInput.placeholder = connection ? 'Leave empty to use the saved password' : 'Password';
        e.productionCheckbox.checked = connection ? !!connection.production : false;
        // A connection that does not say otherwise starts encrypted, with its
        // certificate trusted: what SSMS opens for a new connection. The
        // certificate of an Azure host is validated instead of trusted.
        e.encryptCheckbox.checked = connection ? connection.encrypt !== false : true;
        const trust = connection ? connection.trustServerCertificate : undefined;
        e.trustCertCheckbox.checked = trust !== undefined ? trust : !isAzureHost(e.serverInput.value);
        e.useConnectionStringCheckbox.checked = connection ? !!connection.useConnectionString : false;
        e.connectionStringInput.value = connection && connection.useConnectionString
            ? (connection.connectionString || connection.server || '') : '';
        this.applyConnectionMode();
        this.suggestName();
    }

    // The connection string replaces the fields of the connection; those of the registration stay.
    applyConnectionMode() {
        const e = this.elements;
        const useString = e.useConnectionStringCheckbox.checked;
        e.manualConnectionFields.hidden = useString;
        e.connectionStringField.hidden = !useString;
        this.suggestName();
    }

    // The name a server gets when none is typed: its address, like in SSMS.
    defaultName() {
        const e = this.elements;
        if (e.useConnectionStringCheckbox.checked) return '';
        return addressOf({ server: e.serverInput.value.trim(), port: e.portInput.value.trim() });
    }

    suggestName() {
        this.elements.nameInput.placeholder = this.defaultName() || 'My SQL Server';
    }

    // The certificate of an Azure host is signed by a public authority: it is
    // validated, not trusted. The checkbox follows the host the user types.
    applyHostCertificatePolicy() {
        this.elements.trustCertCheckbox.checked = !isAzureHost(this.elements.serverInput.value);
    }

    // Windows and Entra ID have no login or password to type; Azure SQL only
    // takes encrypted connections.
    applyAuthType() {
        const e = this.elements;
        const authType = e.authTypeSelect.value;
        e.sqlAuthFields.hidden = authType !== 'sql';
        e.entraAuthHint.hidden = authType !== 'entra';
        e.windowsAuthHint.hidden = authType !== 'windows';
        if (authType === 'entra') e.encryptCheckbox.checked = true;
    }

    buildConnectionConfig() {
        const e = this.elements;
        const registration = {
            group: this.formIsCms ? '' : GroupPaths.clean(e.groupInput.value),
            production: e.productionCheckbox.checked,
            description: e.descriptionInput.value.trim()
        };
        if (this.formIsCms) registration.isCms = true;
        if (e.useConnectionStringCheckbox.checked) {
            return { useConnectionString: true, connectionString: e.connectionStringInput.value.trim(), ...registration };
        }
        const config = {
            useConnectionString: false,
            authType: e.authTypeSelect.value,
            server: e.serverInput.value.trim(),
            port: e.portInput.value.trim(),
            database: e.databaseInput.value.trim(),
            username: e.usernameInput.value.trim(),
            password: e.passwordInput.value,
            encrypt: e.encryptCheckbox.checked,
            trustServerCertificate: e.trustCertCheckbox.checked,
            ...registration
        };
        // The fields are only hidden for Windows and Entra ID: what is left in
        // them must not end up in the secret storage.
        if (config.authType !== 'sql') {
            config.username = '';
            config.password = '';
        }
        return config;
    }

    save(openAfter = false) {
        const e = this.elements;
        if (e.useConnectionStringCheckbox.checked) {
            if (!e.connectionStringInput.value.trim()) {
                this.showFormStatus('Please paste a connection string.', 'error');
                return;
            }
        } else if (!e.serverInput.value.trim()) {
            this.showFormStatus('Please enter a server.', 'error');
            return;
        }
        const name = e.nameInput.value.trim() || this.defaultName();
        if (!name) {
            this.showFormStatus('Please enter a name.', 'error');
            return;
        }
        const connectionConfig = this.buildConnectionConfig();
        connectionConfig.name = name;
        if (this.copiedName && !connectionConfig.password) connectionConfig.passwordFrom = this.copiedName;
        // When editing under a new name, the backend needs the old name to
        // clean up the previous entry and its stored secret.
        vscode.postMessage({
            command: openAfter ? 'saveAndOpenConnection' : 'saveConnection',
            connectionConfig,
            originalName: this.editingName
        });
    }

    test() {
        const connectionConfig = this.buildConnectionConfig();
        const saved = this.editingName || this.copiedName;
        if (saved) {
            // Editing: an empty password means "the saved one".
            connectionConfig.name = saved;
            connectionConfig.isLoadedConnection = !connectionConfig.password;
        }
        this.elements.testBtn.disabled = true;
        this.elements.testBtn.textContent = 'Testing…';
        this.showFormStatus('', '');
        vscode.postMessage({ command: 'testConnection', connectionConfig });
    }

    // === The form of a group, or of a server of a CMS =======================

    // item: what is edited. onSave({ name, description, server }).
    openItemForm({ title, item = {}, hasServer = false, onSave }) {
        const e = this.elements;
        this.onSaveItem = onSave;
        e.itemTitle.textContent = title;
        e.itemServerField.hidden = !hasServer;
        e.itemServerInput.value = item.server || '';
        e.itemNameInput.value = item.name || '';
        e.itemDescriptionInput.value = item.description || '';
        this.showItemStatus('', '');
        this.show(e.itemFormView);
        (hasServer ? e.itemServerInput : e.itemNameInput).focus();
    }

    saveItem() {
        const e = this.elements;
        const values = { description: e.itemDescriptionInput.value.trim() };
        if (!e.itemServerField.hidden) {
            values.server = e.itemServerInput.value.trim();
            if (!values.server) { this.showItemStatus('Please enter a server.', 'error'); return; }
        }
        values.name = e.itemNameInput.value.trim() || values.server;
        if (!values.name) { this.showItemStatus('Please enter a name.', 'error'); return; }
        this.onSaveItem(values);
    }

    // === Replies ============================================================

    // A group, a move, an export or a change in a CMS.
    onRegistrationSaved({ success, form, message }) {
        if (form && !success) { this.showItemStatus(message, 'error'); return; }
        if (form) this.closeForm();
        this.showStatus(message, success ? 'success' : 'error');
    }

    onConnectionSaved(message) {
        if (message.success) {
            this.closeForm();
            this.showStatus(message.message, 'success');
        } else if (this.elements.formView.hidden) this.showStatus(message.message, 'error');     // a rename in the tree
        else this.showFormStatus(message.message, 'error');
    }

    onConnectionsImported(message) {
        const parts = [`${message.added} added`];
        if (message.overwritten) parts.push(`${message.overwritten} overwritten`);
        if (message.failed) parts.push(`${message.failed} failed`);
        if (message.skipped) parts.push(`${message.skipped} skipped`);
        const reasons = message.reasons ? ` ${message.reasons.join('; ')}${message.skipped > message.reasons.length ? '…' : '.'}` : '';
        const passwords = message.passwords ? ' The passwords of the file were not read: type them in the properties of each server.' : '';
        const complete = !message.failed && !message.skipped && !message.passwords;
        this.showStatus(`Servers imported: ${parts.join(', ')}.${reasons}${passwords}`, message.failed || message.skipped ? 'error' : 'success', complete);
    }

    onConnectionDeleted(message) {
        this.showStatus(message.message, message.success ? 'success' : 'error');
    }

    onTestConnectionResult(message) {
        this.elements.testBtn.disabled = false;
        this.elements.testBtn.textContent = 'Test';
        this.showFormStatus(message.message, message.success ? 'success' : 'error');
    }

    onError(message) {
        this.showStatus(message, 'error');
    }

    // Above the tree: a confirmation fades away by itself, an error stays.
    showStatus(message, type, fades = type === 'success') {
        clearTimeout(this._statusTimer);
        this.elements.status.className = 'sb-status ' + type;
        this.elements.status.textContent = message;
        if (fades) this._statusTimer = setTimeout(() => { this.elements.status.textContent = ''; }, 4000);
    }

    showFormStatus(message, type) {
        this.elements.formStatus.className = 'sb-status ' + type;
        this.elements.formStatus.textContent = message;
    }

    showItemStatus(message, type) {
        this.elements.itemStatus.className = 'sb-status ' + type;
        this.elements.itemStatus.textContent = message;
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { registeredServerRows, SidebarConnections };
