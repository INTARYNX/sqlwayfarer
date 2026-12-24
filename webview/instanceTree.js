// The "Instance" view of the side panel: the server, its databases and their
// objects, laid out and worded like the Object Explorer of SSMS so nobody has to
// learn where things are, each row leading to the tab that deals with it
// (webview/instanceNodes.js). Loaded level by level: the objects of a database,
// and the columns, keys and indexes of an object, are only read when opened.

const TREE_NODES = (typeof module !== 'undefined' && module.exports)
    ? require('./instanceNodes')
    : { INSTANCE_SERVER_FOLDERS, INSTANCE_DATABASE_FOLDERS, INSTANCE_DATABASE_TASKS, INSTANCE_DATABASE_REPORTS, INSTANCE_SERVER_REPORTS, INSTANCE_SCRIPTS, INSTANCE_TEMPLATES, INSTANCE_OBJECT_WORDS };

const TREE_FILTER = (typeof module !== 'undefined' && module.exports) ? require('./instanceFilter').InstanceFilter : InstanceFilter;

const INSTANCE_SYSTEM_DATABASES = ['master', 'tempdb', 'model', 'msdb'];
const INSTANCE_AZURE_SQL_DATABASE = 5;
const INSTANCE_FILTER_HINT = 'Filter databases and objects…';
const INSTANCE_FILTER_MAX_ROWS = 200;       // of one folder, while filtering: thousands are no answer
const isSystemDatabaseName = name => INSTANCE_SYSTEM_DATABASES.includes(String(name).toLowerCase());

// What the table designer adds under a table, by folder.
const INSTANCE_DESIGNED_PARTS = { columns: 'New Column…', keys: 'New Key…', constraints: 'New Constraint…' };
// Found in the definitions, but with no folder of their own in the tree: the triggers.
const INSTANCE_OTHER_GROUP = { group: 'Other', label: 'Triggers and others' };
const INSTANCE_GROUPED_TYPES = ['Table', 'View', 'Procedure', 'Function'];

class InstanceTree {
    constructor() {
        this.view = document.getElementById('instanceView');
        this.tree = document.getElementById('instanceTree');
        this.filterInput = document.getElementById('instanceFilterInput');
        this.contentBtn = document.getElementById('instanceContentBtn');
        this.regexBtn = document.getElementById('instanceRegexBtn');
        this.clearBtn = document.getElementById('instanceClearBtn');
        this.searching = document.getElementById('instanceSearching');
        this.filterDialog = new InstanceFilterDialog();
        this._serverFilters = new Map(); // server name -> its filters: a reconnection keeps them
        this.tabFiles = document.getElementById('panelTabFiles');
        this.tabInstance = document.getElementById('panelTabInstance');
        this.filesView = document.getElementById('sqlFilesView');
        this.newQueryBtn = document.getElementById('instanceNewQueryBtn');
        this.newQueryDatabase = document.getElementById('instanceNewQueryDatabase');
        this.active = false;
        this._reset();

        const show = active => {
            this.setActive(active);
            if (window.queryFileManager) window.queryFileManager.rememberPanel();
        };
        this.tabFiles.addEventListener('click', () => show(false));
        this.tabInstance.addEventListener('click', () => show(true));
        this.newQueryBtn.addEventListener('click', () => this.newQuery(this._queryDatabase()));
        // The button names the database of the row that is picked, or the one of the query on screen.
        document.getElementById('databaseSelect').addEventListener('change', () => this._updateNewQuery());
        this.filterInput.addEventListener('input', () => this._onFilterChanged());
        this.filterInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.filterInput.value) this.clearFilter();
            else if (e.key === 'ArrowDown' || e.key === 'Enter') {
                const row = this.tree.querySelector('.instance-row[data-kind="object"]') || this.tree.querySelector('.instance-row');
                if (row) { this.select(row.dataset.key); row.focus(); }
            } else return;
            e.preventDefault();
        });
        this.clearBtn.addEventListener('click', () => this.clearFilter());
        this.contentBtn.addEventListener('click', () => {
            this.contentSearch = !this.contentSearch;
            this.contentBtn.setAttribute('aria-pressed', String(this.contentSearch));
            this.regexBtn.disabled = !this.contentSearch;
            this.filterInput.placeholder = this.contentSearch
                ? 'Search in the definitions…'
                : INSTANCE_FILTER_HINT;
            this._onFilterChanged();
        });
        this.regexBtn.addEventListener('click', () => {
            this.regexSearch = !this.regexSearch;
            this.regexBtn.setAttribute('aria-pressed', String(this.regexSearch));
            this._onFilterChanged();
        });
        this.tree.addEventListener('click', (e) => {
            const row = e.target.closest('.instance-row');
            if (!row) return;
            this.select(row.dataset.key);
            const node = this._node(row);
            if (!node) return;
            if (e.target.closest('.instance-filter-btn')) { this.openFilter(node); return; }
            // An object opens on its chevron: a click on its name picks it.
            if (node.kind === 'object' && !e.target.closest('.instance-chevron')) this.activateObject(row);
            else if (node.kind === 'door') { if (e.detail < 2) this.openTarget(node.target, node.database); }
            else if (row.hasAttribute('aria-expanded')) this.toggle(node.key);
        });
        this.tree.addEventListener('dblclick', (e) => {
            const row = e.target.closest('.instance-row[data-kind="object"]');
            if (row && !e.target.closest('.instance-chevron')) this.openRow(row);
        });
        this.tree.addEventListener('contextmenu', (e) => {
            const row = e.target.closest('.instance-row');
            if (!row) return;
            e.preventDefault();
            this.select(row.dataset.key);
            this.openMenu(row, { x: e.clientX, y: e.clientY });
        });
        this.tree.addEventListener('keydown', (e) => this.onKey(e));
    }

    _reset() {
        this.databases = null;      // null: not asked yet
        this.server = null;         // { name, version, login, engineEdition, states }
        this.parts = new Map();     // object key -> folders | { loading } | { error }
        this._nodes = new Map();    // key -> the row on screen
        this.objects = new Map();   // database -> objects | { loading } | { error }
        this.expanded = InstanceTree.firstExpanded();
        this.selected = null;
        this.filters = new Map();   // key of a folder -> its filter (instanceFilter.js)
        this._busy = new Set();     // the databases read again, and 'srv' for their list
        this._reveal = null;        // the row to scroll to once it is there
        this.contentSearch = false;
        this.regexSearch = false;
        clearTimeout(this._searchTimer);
        this._searchId = 0;
        this._searchTimer = null;
        this._search = null;        // null: the box is empty; see _onFilterChanged
    }

    // A new connection: what was listed belongs to the previous one.
    reset() {
        this._reset();
        this.filterInput.value = '';
        this.filterInput.placeholder = INSTANCE_FILTER_HINT;
        this.clearBtn.hidden = true;
        this.searching.hidden = true;
        this.filterDialog.close();
        this.contentBtn.setAttribute('aria-pressed', 'false');
        this.regexBtn.setAttribute('aria-pressed', 'false');
        this.regexBtn.disabled = true;
        this._updateNewQuery();
        if (this.active) this.load();
        else this.render();
    }

    // === The rows (pure) ====================================================

    static groupKey(database, type) { return `grp:${database}:${type}`; }
    static dbKey(database) { return `db:${database}`; }
    static objectKey(database, object) { return `obj:${database}:${object.qualified_name}`; }

    // The server and its databases are open from the start.
    static firstExpanded() { return new Set(['srv', 'fld:databases']); }

    // What the tree shows, as a flat list. `hides(door)` leaves out what this
    // server does not have (the Agent on Azure SQL Database). `filters`: the
    // folders that have one (key -> filter). `search`, while the box is filled:
    // { match(name), hits: database -> [{ object, count, line }], closed }. What
    // holds a match is then open unless the user closed it (`closed`), apart
    // from `expanded`, which is the tree to come back to.
    static rows({ databases, objects, expanded, parts = new Map(), server = null, hides = () => false, filters = new Map(), search = null }) {
        const rows = [];
        const holder = (key, searching) => (searching ? { open: !search.closed.has(key), bySearch: true } : { open: expanded.has(key) });
        const push = row => { rows.push(row); return row.open; };
        const note = (key, depth, text, state = {}) => rows.push(Object.assign({ key: `${key}:note`, kind: 'note', depth, text }, state));
        const pending = (key, depth, entry) => {
            const error = entry && entry.error;
            note(key, depth, error || 'Loading…', { error: !!error, loading: !error });
        };

        const addParts = (database, object, depth) => {
            const key = InstanceTree.objectKey(database, object);
            const entry = parts.get(key);
            if (!Array.isArray(entry)) { pending(key, depth, entry); return; }
            for (const part of entry) {
                const partKey = `part:${key}:${part.id}`;
                const open = push({ key: partKey, kind: 'part', depth, database, object, part: part.id, label: part.label, count: part.items.length, open: part.items.length ? expanded.has(partKey) : undefined });
                if (open) part.items.forEach((item, i) => rows.push({ key: `item:${partKey}:${i}`, kind: 'item', depth: depth + 1, database, object, part: part.id, item }));
            }
        };

        // found: the objects of the database, or the ones that match, as { object, count, line }.
        const addGroup = (database, group, found, depth, searching) => {
            const inGroup = found.filter(({ object }) => InstanceTree._isOf(group, object));
            const key = InstanceTree.groupKey(database, group.group);
            const filter = filters.get(key) || null;
            const shown = filter ? inGroup.filter(({ object }) => TREE_FILTER.matches(filter, object)) : inGroup;
            const state = shown.length ? holder(key, searching) : { open: undefined };
            if (!push({ key, kind: 'group', depth, database, type: group.group, label: group.label, count: shown.length, total: inGroup.length, filter, ...state })) return;
            const listed = searching ? shown.slice(0, INSTANCE_FILTER_MAX_ROWS) : shown;
            for (const { object, count, line } of listed) {
                const objectKey = InstanceTree.objectKey(database, object);
                if (push({ key: objectKey, kind: 'object', depth: depth + 1, database, object, count, line, open: expanded.has(objectKey) })) addParts(database, object, depth + 2);
            }
            if (listed.length < shown.length) note(key, depth + 1, `${shown.length - listed.length} more: type more letters to narrow it.`);
        };

        // Folders and doors, of the server (no database) or of a database.
        const addNodes = (nodes, database, found, depth, searching) => {
            const named = node => database === null && search.match(node.label);
            const holds = node => (node.group ? found.some(({ object }) => InstanceTree._isOf(node, object))
                : node.children ? node.children.some(child => (child.group || !hides(child)) && holds(child)) : named(node));
            for (const node of nodes) {
                // A folder that is named itself comes with all it has.
                const inside = searching && holds(node);
                if (searching && !inside && !(node.children && named(node))) continue;
                if (node.group) { addGroup(database, node, found, depth, searching); continue; }
                const scope = database === null ? 'srv' : database;
                if (!node.children) {
                    if (!hides(node)) rows.push({ key: `door:${scope}:${node.id}`, kind: 'door', depth, database, label: node.label, icon: node.icon, menu: node.menu, target: node });
                    continue;
                }
                const children = node.children.filter(child => child.group || !hides(child));
                if (children.length === 0) continue;
                const key = `fld:${scope}:${node.id}`;
                if (push({ key, kind: 'folder', depth, database, id: node.id, label: node.label, ...holder(key, inside) })) addNodes(children, database, found, depth + 1, inside);
            }
        };

        const addDatabase = (database, depth) => {
            const key = InstanceTree.dbKey(database);
            const state = server && server.states ? server.states[database] : null;
            const hits = search ? search.hits.get(database) || [] : [];
            // Named itself, with nothing that matches inside: a database like any other.
            const searching = hits.length > 0;
            if (!push({ key, kind: 'db', depth, database, state, ...holder(key, searching) })) return;
            const entry = objects.get(database);
            if (searching) {
                addNodes(TREE_NODES.INSTANCE_DATABASE_FOLDERS, database, hits, depth + 1, true);
                if (hits.some(({ object }) => InstanceTree._isOf(INSTANCE_OTHER_GROUP, object))) addGroup(database, INSTANCE_OTHER_GROUP, hits, depth + 1, true);
            } else if (Array.isArray(entry)) addNodes(TREE_NODES.INSTANCE_DATABASE_FOLDERS, database, entry.map(object => ({ object })), depth + 1, false);
            else pending(key, depth + 1, entry);
        };

        const kept = database => !search || search.match(database) || (search.hits.get(database) || []).length > 0;
        const all = (databases || []).filter(kept);
        const system = all.filter(isSystemDatabaseName);
        const own = all.filter(name => !isSystemDatabaseName(name));
        const filter = filters.get('fld:databases') || null;
        const shown = filter ? own.filter(name => TREE_FILTER.matches(filter, { object_name: name })) : own;

        if (!push({ key: 'srv', kind: 'server', depth: 0, database: null, server, ...holder('srv', !!search) })) return rows;
        if (!search || all.length) {
            if (push({ key: 'fld:databases', kind: 'folder', id: 'databases', depth: 1, database: null, label: 'Databases', filter, count: shown.length, total: own.length, ...holder('fld:databases', !!search) })) {
                if (system.length && push({ key: 'fld:system', kind: 'folder', id: 'system', depth: 2, database: null, label: 'System Databases', ...holder('fld:system', !!search) })) {
                    system.forEach(database => addDatabase(database, 3));
                }
                shown.forEach(database => addDatabase(database, 2));
                if (all.length === 0) note('fld:databases', 2, 'No databases.');
            }
        }
        addNodes(TREE_NODES.INSTANCE_SERVER_FOLDERS, null, [], 1, !!search);
        return search && rows.length === 1 ? [] : rows;
    }

    static _isOf(group, object) {
        return group === INSTANCE_OTHER_GROUP ? !INSTANCE_GROUPED_TYPES.includes(object.object_type) : object.object_type === group.group;
    }

    // === View ===============================================================

    setActive(active) {
        this.active = active;
        this.tabFiles.classList.toggle('active', !active);
        this.tabFiles.setAttribute('aria-selected', String(!active));
        this.tabInstance.classList.toggle('active', active);
        this.tabInstance.setAttribute('aria-selected', String(active));
        this.filesView.hidden = active;
        this.view.hidden = !active;
        // Files only apply to the files, the totals too.
        if (active) {
            // Before the connection there is nothing to ask: reset() loads once it is there.
            if (this.databases === null) { if (appState.isConnected) this.load(); }
            else this.render();
        } else if (window.queryFileManager) {
            window.queryFileManager.loadFilesTree();
        }
    }

    load() {
        this.tree.innerHTML = '<p class="placeholder-text"><span class="panel-spinner"></span>Loading…</p>';
        vscode.postMessage({ command: 'getInstanceDatabases' });
    }

    // The header's refresh: the databases, and every one that is open. What is
    // on screen stays there until the answers are.
    refresh() {
        if (this.databases === null) { this.load(); return; }
        this._reopen = [...this.objects.keys()].filter(db => this.expanded.has(InstanceTree.dbKey(db)));
        for (const db of [...this.objects.keys()]) if (!this._reopen.includes(db)) this._forget(db);
        this._busy.add('srv');
        if (this._search) this._ask(0);
        this.render();
        vscode.postMessage({ command: 'getInstanceDatabases' });
    }

    _forget(database) {
        this.objects.delete(database);
        this._busy.delete(database);
        this._forgetParts(database, () => true);
    }

    _forgetParts(database, which) {
        const prefix = `obj:${database}:`;
        for (const key of [...this.parts.keys()]) if (key.startsWith(prefix) && which(key)) this.parts.delete(key);
    }

    refreshDatabase(database) {
        if (Array.isArray(this.objects.get(database))) this._busy.add(database);
        else this.objects.set(database, { loading: true });
        // The objects that are open are read again once the list is there.
        this._forgetParts(database, key => !this.expanded.has(key));
        this.render();
        vscode.postMessage({ command: 'getInstanceObjects', database });
    }

    // Back to the server and its databases; again: open the databases that are
    // already read (opening all of them would read every one of the instance).
    toggleCollapseAll() {
        if (this._search) {
            const { closed } = this._search;
            if (closed.size) closed.clear();
            else for (const node of this._nodes.values()) if (node.kind === 'db' && node.bySearch) closed.add(node.key);
            this.render();
            return;
        }
        const first = InstanceTree.firstExpanded();
        const anyOpen = [...this.expanded].some(key => !first.has(key));
        this.expanded = first;
        if (!anyOpen) for (const [db, entry] of this.objects) if (Array.isArray(entry)) this.expanded.add(InstanceTree.dbKey(db));
        this.render();
    }

    onDatabases(message) {
        this.databases = message.databases || [];
        this.server = message.server || null;
        this._busy.delete('srv');
        const name = (this.server && this.server.name) || '';
        if (!this._serverFilters.has(name)) this._serverFilters.set(name, new Map());
        this.filters = this._serverFilters.get(name);
        for (const db of [...this.objects.keys()]) if (!this.databases.includes(db)) this._forget(db);
        if (message.message) this.tree.innerHTML = `<p class="placeholder-text">${this._escape(message.message)}</p>`;
        else this.render();
        for (const db of this._reopen || []) {
            if (this.databases.includes(db)) this.refreshDatabase(db);
        }
        this._reopen = null;
    }

    onObjects(message) {
        this.objects.set(message.database, message.objects || []);
        this._busy.delete(message.database);
        // The objects that were open are read again with their database.
        for (const object of this.objects.get(message.database)) {
            if (this.expanded.has(InstanceTree.objectKey(message.database, object))) this._loadParts(message.database, object);
        }
        this.render();
        this._scrollToRevealed();
        if (window.tableDesigner) window.tableDesigner.onInstanceObjects(message.database);
    }

    onObjectsError(message) {
        this.objects.set(message.database, { error: message.message });
        this._busy.delete(message.database);
        this.render();
    }

    _loadParts(database, object) {
        const key = InstanceTree.objectKey(database, object);
        if (!Array.isArray(this.parts.get(key))) this.parts.set(key, { loading: true });
        vscode.postMessage({ command: 'getInstanceParts', database, schema: object.schema_name, name: object.object_name, objectType: object.object_type });
    }

    onParts(message) {
        const key = InstanceTree.objectKey(message.database, { qualified_name: `${message.schema}.${message.name}` });
        this.parts.set(key, message.message ? { error: message.message } : message.parts || []);
        this.render();
    }

    // === The filter box =====================================================

    // The tree stays: it only keeps what matches, and what holds it. The
    // databases that are read already are filtered here, at once; the extension
    // looks into the others, after a short pause. In the definitions, it looks
    // into all of them. Empty, the box gives the tree back as it was.
    _onFilterChanged() {
        clearTimeout(this._searchTimer);
        this._searchId++;
        const query = this.filterInput.value.trim();
        this.clearBtn.hidden = !this.filterInput.value;
        if (!query) { this._endSearch(); return; }
        // hits: what the extension found, by database, for this way of searching.
        const same = this._search && this._search.inCode === this.contentSearch;
        this._search = {
            query, inCode: this.contentSearch, pending: true, error: null,
            hits: same ? this._search.hits : new Map(), truncated: false,
            closed: this._search ? this._search.closed : new Set(),
            picked: this._search ? this._search.picked : null,
            scroll: this._search ? this._search.scroll : this.tree.scrollTop
        };
        this._ask(300);
        this.render();
        this.tree.scrollTop = 0;
    }

    _ask(delay) {
        clearTimeout(this._searchTimer);
        const id = ++this._searchId;
        const { query, inCode } = this._search;
        this._search.pending = true;
        this._searchTimer = setTimeout(() => {
            vscode.postMessage({ command: 'searchInstanceObjects', query, regex: inCode && this.regexSearch, inCode, id });
        }, delay);
    }

    onSearched(message) {
        if (message.id !== this._searchId || !this._search) return;
        const hits = new Map();
        for (const hit of message.results || []) {
            if (!hits.has(hit.database)) hits.set(hit.database, []);
            hits.get(hit.database).push(hit);
        }
        Object.assign(this._search, { hits, pending: false, error: message.error || null, truncated: !!message.truncated });
        this.render();
    }

    // The row that was picked is opened in the tree, else the tree is where it was.
    _endSearch() {
        const search = this._search;
        this._search = null;
        this.searching.hidden = true;
        if (!search) return;
        const { picked, scroll } = search;
        if (picked) for (const key of picked.path) this.expanded.add(key);
        this.render();
        this.tree.scrollTop = scroll;
        if (!picked) return;
        this._reveal = picked.key;
        // The database of a hit may never have been read.
        if (picked.database && this.expanded.has(InstanceTree.dbKey(picked.database)) && !this.objects.has(picked.database)) this.refreshDatabase(picked.database);
        else this._scrollToRevealed();
    }

    _scrollToRevealed() {
        const row = this._reveal && this._rowEl(this._reveal);
        if (!row) return;
        this._reveal = null;
        row.scrollIntoView({ block: 'nearest' });
    }

    // What rows() needs to know of the search.
    _searchState() {
        const { query, inCode, hits: found, closed } = this._search;
        const text = query.toLowerCase();
        const has = name => String(name).toLowerCase().includes(text);
        const match = inCode ? () => false : has;
        const names = this.databases || [...found.keys()].sort((a, b) => a.localeCompare(b));
        const hits = new Map();
        for (const database of names) {
            const entry = this.objects.get(database);
            const own = !inCode && Array.isArray(entry)
                ? entry.map(object => ({ object }))
                : found.get(database) || [];
            hits.set(database, inCode ? own : own.filter(({ object }) => has(object.object_name) || (text.includes('.') && has(object.qualified_name))));
        }
        return { names, match, hits, closed };
    }

    // Rename or Delete went through, or a query changed the schema: what the
    // database holds changed.
    onChanged(message) {
        if (!message || (!message.database && !message.elsewhere)) return;
        if (this.databases !== null) {
            // Databases created or dropped, or another database changed: the
            // list and every database that is open are read again.
            if (message.elsewhere || !this.databases.includes(message.database)) this.refresh();
            else {
                if (this.objects.has(message.database)) this.refreshDatabase(message.database);
                if (this._search) this._ask(0);
            }
        }
        // The Explorer shows the same database: it follows.
        const shown = appState.currentDatabase;
        if (shown && (message.elsewhere || shown === message.database)) vscode.postMessage({ command: 'getObjects', database: shown });
    }

    _ensureLoaded(node) {
        if (node.kind === 'db' && !this.objects.has(node.database)) this.refreshDatabase(node.database);
        if (node.kind === 'object' && !Array.isArray(this.parts.get(node.key))) this._loadParts(node.database, node.object);
    }

    toggle(key) {
        const shown = this._nodes.get(key);
        if (shown && shown.bySearch) {
            const { closed } = this._search;
            if (!closed.delete(key)) closed.add(key);
        } else if (this.expanded.has(key)) this.expanded.delete(key);
        else {
            this.expanded.add(key);
            if (shown) this._ensureLoaded(shown);
        }
        this.render();
    }

    // The keyboard goes to the row that is selected, else to the first one; to the
    // filter while the tree has nothing to show yet.
    focusTree() {
        const row = (this.selected && this._rowEl(this.selected)) || this.tree.querySelector('.instance-row');
        (row || this.filterInput).focus();
    }

    select(key) {
        this.selected = key;
        this.tree.querySelectorAll('.instance-row.selected').forEach(r => r.classList.remove('selected'));
        const row = this._rowEl(key);
        if (row) row.classList.add('selected');
        const node = this._nodes.get(key);
        if (this._search && node) this._search.picked = { key, database: node.database, path: this._pathOf(key) };
        this._updateNewQuery();
    }

    // The keys of the rows above, up to the server.
    _pathOf(key) {
        const nodes = [...this._nodes.values()];
        const path = [];
        let i = nodes.findIndex(node => node.key === key);
        for (let depth = nodes[i].depth; i >= 0; i--) if (nodes[i].depth < depth) { path.push(nodes[i].key); depth = nodes[i].depth; }
        return path;
    }

    clearFilter() {
        this.filterInput.value = '';
        this._onFilterChanged();
        this.filterInput.focus();
    }

    _node(row) {
        return this._nodes.get(row.dataset.key) || null;
    }

    _rowEl(key) {
        return [...this.tree.querySelectorAll('.instance-row')].find(r => r.dataset.key === key) || null;
    }

    _escape(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    render() {
        const search = this._search;
        this.searching.hidden = !(search && search.pending);
        if (this.databases === null && !search) return;
        if (search && search.error) { this._renderRows([], search.error); return; }
        const state = search && this._searchState();
        const rows = InstanceTree.rows({
            databases: state ? state.names : this.databases, objects: this.objects, expanded: this.expanded, parts: this.parts, server: this.server,
            hides: node => this._isMissing(node), filters: this.filters, search: state
        });
        if (search && search.truncated && rows.length) rows.push({ key: 'srv:note', kind: 'note', depth: 0, text: 'Too many matches, some are left out: type more letters to narrow it.' });
        this._renderRows(rows, search && search.pending ? null : search ? 'No object matches this search.' : 'No databases.');
    }

    // Not on this server: the Agent and what the catalogue marks so, on Azure SQL Database.
    _isMissing(target) {
        if (!this.server || this.server.engineEdition !== INSTANCE_AZURE_SQL_DATABASE) return false;
        if (target.agent || target.recorder) return true;
        const action = window.managementManager && window.managementManager.actions.get(target.action);
        return !!(action && action.notOnAzureSql);
    }

    _renderRows(rows, emptyText) {
        const focused = this.tree.contains(document.activeElement) ? document.activeElement.dataset && document.activeElement.dataset.key : null;
        const scroll = this.tree.scrollTop;
        this.tree.textContent = '';
        this._nodes = new Map(rows.map(row => [row.key, row]));
        if (rows.length === 0) {
            const p = document.createElement('p');
            p.className = 'placeholder-text';
            if (emptyText === null) p.innerHTML = '<span class="panel-spinner"></span>Searching…';
            else p.textContent = emptyText;
            this.tree.appendChild(p);
            return;
        }
        const fragment = document.createDocumentFragment();
        for (const row of rows) fragment.appendChild(this._rowNode(row));
        this.tree.appendChild(fragment);
        if (focused) { const el = this._rowEl(focused); if (el) el.focus({ preventScroll: true }); }
        this.tree.scrollTop = scroll;
    }

    _rowNode(row) {
        const el = document.createElement('div');
        el.style.setProperty('--depth', row.depth);
        if (row.kind === 'note') {
            el.className = 'instance-note' + (row.error ? ' error' : '');
            if (row.loading) {
                const spinner = document.createElement('span');
                spinner.className = 'panel-spinner';
                el.appendChild(spinner);
            }
            el.appendChild(document.createTextNode(row.text));
            return el;
        }
        el.className = 'instance-row' + (row.key === this.selected ? ' selected' : '');
        el.dataset.key = row.key;
        el.dataset.kind = row.kind;
        if (row.database) el.dataset.database = row.database;
        el.tabIndex = -1;
        el.setAttribute('role', 'treeitem');
        // `open` is only there for a row that has something under it.
        const opens = typeof row.open === 'boolean';
        if (opens) el.setAttribute('aria-expanded', String(row.open));

        const chevron = document.createElement('i');
        chevron.className = `codicon codicon-chevron-${row.open ? 'down' : 'right'} instance-chevron${opens ? '' : ' leaf'}`;
        el.appendChild(chevron);

        const { type, html } = InstanceTree.iconOf(row);
        const icon = document.createElement('span');
        icon.className = 'instance-icon';
        icon.dataset.icon = type;
        icon.innerHTML = html;
        el.appendChild(icon);

        const name = document.createElement('span');
        name.className = 'instance-name';
        this._writeName(name, row);
        el.appendChild(name);

        const detail = InstanceTree.detailOf(row);
        if (detail) {
            const span = document.createElement('span');
            span.className = 'instance-detail';
            span.textContent = detail;
            el.appendChild(span);
            el.title = `${name.textContent} (${detail})`;
        }
        if (row.kind === 'item') {
            if (row.item.title) el.title = `${row.item.name}: ${row.item.title}`;
            ObjectDrag.attach(el, () => row.item.name);
        } else if (row.kind === 'object') {
            ObjectDrag.attach(el, () => ObjectDrag.forEditor(row.database, row.object.schema_name, row.object.object_name || row.object.name));
            el.dataset.name = row.object.qualified_name;
            el.dataset.schema = row.object.schema_name;
            el.dataset.object = row.object.object_name;
            el.dataset.type = row.object.object_type;
            el.title = `${row.object.object_type} ${row.database}.${row.object.qualified_name}`;
        } else if (row.kind === 'group') el.dataset.type = row.type;

        if (row.kind === 'group' || row.kind === 'part' || row.filter) {
            const count = document.createElement('span');
            count.className = 'instance-count';
            count.textContent = row.filter ? `(${row.count} of ${row.total})` : `(${row.count})`;
            el.appendChild(count);
        } else if (row.kind === 'object' && typeof row.count === 'number') {
            // A content search's hit: how many times it matched, like the Files tab's own badge.
            const count = document.createElement('span');
            count.className = 'sql-file-count';
            count.title = `${row.count} match${row.count === 1 ? '' : 'es'}`;
            count.textContent = String(row.count);
            el.appendChild(count);
        }
        if (this._busy.has(row.kind === 'db' ? row.database : row.key)) {
            const spinner = document.createElement('span');
            spinner.className = 'panel-spinner';
            spinner.title = 'Reading it again…';
            el.appendChild(spinner);
        }
        if (InstanceTree.canFilter(row)) {
            const button = document.createElement('button');
            button.className = `icon-btn instance-filter-btn${row.filter ? ' active' : ''}`;
            button.tabIndex = -1;
            button.title = row.filter ? `Filtered: ${TREE_FILTER.describe(row.filter)}. Click to change it.` : `Filter ${row.label}…`;
            button.setAttribute('aria-label', button.title);
            button.innerHTML = `<i class="codicon codicon-${row.filter ? 'filter-filled' : 'filter'}"></i>`;
            el.appendChild(button);
        }
        return el;
    }

    // What matches the box is marked in the names.
    _writeName(el, row) {
        const text = InstanceTree.nameOf(row);
        const query = this._search && !this._search.inCode ? this._search.query : '';
        const at = query && ['db', 'object', 'folder', 'door'].includes(row.kind) ? text.toLowerCase().lastIndexOf(query.toLowerCase()) : -1;
        if (at < 0) { el.textContent = text; return; }
        const mark = document.createElement('span');
        mark.className = 'instance-match';
        mark.textContent = text.slice(at, at + query.length);
        el.append(text.slice(0, at), mark, text.slice(at + query.length));
    }

    // === The filter of a folder =============================================

    static canFilter(row) {
        return row.key === 'fld:databases' || (row.kind === 'group' && row.type !== INSTANCE_OTHER_GROUP.group);
    }

    openFilter(node) {
        const databases = node.key === 'fld:databases';
        const objects = databases
            ? this.databases.filter(name => !isSystemDatabaseName(name)).map(name => ({ object_name: name }))
            : this._objectsOf(node.database).filter(object => object.object_type === node.type);
        this.filterDialog.open({
            title: databases ? 'Filter the databases' : `Filter ${node.label} of ${node.database}`,
            filter: this.filters.get(node.key), objects, fields: databases ? ['name'] : undefined,
            onApply: filter => this.setFilter(node.key, filter)
        });
    }

    // Not read yet when the folder comes from the filter box: what it found is all there is to count.
    _objectsOf(database) {
        const entry = this.objects.get(database);
        if (Array.isArray(entry)) return entry;
        return ((this._search && this._search.hits.get(database)) || []).map(hit => hit.object);
    }

    setFilter(key, filter) {
        if (filter) { this.filters.set(key, filter); if (!this._search) this.expanded.add(key); }
        else this.filters.delete(key);
        this.render();
    }

    _filterMenu(node) {
        const items = [{ label: 'Filter Settings…', onClick: () => this.openFilter(node) }];
        if (node.filter) items.unshift({ label: 'Remove Filter', onClick: () => this.setFilter(node.key, null) });
        return { label: 'Filter', submenu: items };
    }

    static nameOf(row) {
        switch (row.kind) {
            case 'server': return (row.server && row.server.name) || 'Server';
            case 'db': return row.database;
            case 'object': return row.object.qualified_name || row.object.name;
            case 'item': return row.item.name;
            default: return row.label;
        }
    }

    static detailOf(row) {
        if (row.kind === 'server') return row.server && row.server.version ? `SQL Server ${row.server.version}${row.server.login ? ` - ${row.server.login}` : ''}` : '';
        if (row.kind === 'db') return row.state || '';
        return row.kind === 'item' ? row.item.detail : '';
    }

    static iconOf(row) {
        const codicon = name => `<i class="codicon codicon-${name}"></i>`;
        const folder = { type: 'Folder', html: codicon(row.open ? 'folder-opened' : 'folder') };
        switch (row.kind) {
            case 'server': return { type: 'Server', html: codicon('server') };
            case 'db': return { type: 'Database', html: swObjectIcon('Database') };
            case 'object': return { type: row.object.object_type, html: swObjectIcon(row.object.object_type) };
            case 'door': return { type: 'Door', html: codicon(row.icon) };
            case 'item': {
                const own = { primaryKey: 'key', key: 'key', foreignKey: 'fk', index: 'index', trigger: 'trigger' }[row.item.icon];
                if (own) return { type: row.item.icon === 'primaryKey' ? 'PrimaryKey' : row.item.icon === 'trigger' ? 'Trigger' : 'Part', html: swIcon(own) };
                return { type: 'Part', html: codicon({ parameter: 'symbol-parameter', constraint: 'symbol-ruler', statistic: 'graph' }[row.item.icon] || 'symbol-field') };
            }
            default: return folder;
        }
    }

    // === Actions ============================================================

    _objectOf(row) {
        const node = this._node(row);
        return (node && node.object) || null;
    }

    // === New Query ==========================================================

    // The database of the picked row, or the one of the query on screen.
    _queryDatabase() {
        const node = this.selected ? this._nodes.get(this.selected) : null;
        if (node && node.database) return node.database;
        return (window.queryManager && window.queryManager.targetDatabase()) || '';
    }

    _updateNewQuery() {
        const database = this._queryDatabase();
        this.newQueryDatabase.textContent = database;
        this.newQueryBtn.title = database ? `Open a new query on ${database}` : 'Open a new query';
    }

    newQuery(database, text = '') {
        if (window.queryFileManager) window.queryFileManager.newQueryOn(database, text);
    }

    selectTopRows(database, object) {
        const bracket = name => `[${String(name).replace(/]/g, ']]')}]`;
        this.newQuery(database, `SELECT TOP (1000) *\nFROM ${bracket(object.schema_name || 'dbo')}.${bracket(object.object_name)};`);
        if (window.queryManager) window.queryManager.runQuery();
    }

    // === The doors ==========================================================

    // A report runs at once; a form opens filled in, and waits for the user.
    openTarget(target, database) {
        if (target.action) {
            if (window.managementManager) window.managementManager.openAction(target.action, target.values, database || undefined);
            return;
        }
        if (target.recorder) { window.tabManager.switchTab('recorder'); return; }
        const manager = window.agentManager;
        if (!manager || !manager.actions.has(target.agent)) return;
        manager.overviewAsked = true;
        window.tabManager.switchTab('agent');
        const action = manager.actions.get(target.agent);
        if (action.kind === 'script' && !action.editor) manager.fillAction(target.agent, target.values);
        else manager.openAction(target.agent, target.values);
    }

    // DACPAC and BACPAC files, with the words of SSMS (see panels/handlers/DacpacHandlers.js).
    _dacItems(database) {
        const send = command => () => vscode.postMessage({ command, database });
        return [
            { label: 'Extract Data-tier Application…', title: 'Write the schema in a DACPAC file, with SqlPackage', separatorBefore: true, onClick: send('extractDacpac') },
            { label: 'Upgrade Data-tier Application…', title: 'Compare with a DACPAC file, and write the script that makes the database like it', onClick: () => window.compareManager.openOn(database, 'dacpac') },
            { label: 'Export Data-tier Application…', title: 'Write the schema and the data in a BACPAC file, with SqlPackage', onClick: send('exportBacpac') }
        ];
    }

    _targetItems(targets, database) {
        return targets.filter(target => !this._isMissing(target)).map(target => ({ label: target.label, onClick: () => this.openTarget(target, database) }));
    }

    // An object that is picked brings the explorer to its database.
    followDatabase(database) {
        if (window.explorerManager) window.explorerManager.switchToDatabase(database);
    }

    isDataObject(object) {
        return !!object && (object.object_type === 'Table' || object.object_type === 'View');
    }

    // In the Data Browser tab, picking a table or a view opens its rows there;
    // elsewhere the same pick brings the Explorer to its database.
    activateObject(row) {
        const object = this._objectOf(row);
        if (appState.activeTab === 'dataBrowser' && this.isDataObject(object)) {
            this.openInDataBrowser(row.dataset.database, object);
            return;
        }
        this.followDatabase(row.dataset.database);
    }

    // Double-click and Enter: the rows in the Data Browser tab, the details
    // elsewhere. "Show details" of the menu always means the details.
    openRow(row) {
        const object = this._objectOf(row);
        if (appState.activeTab === 'dataBrowser' && this.isDataObject(object)) this.openInDataBrowser(row.dataset.database, object);
        else this.showDetails(row);
    }

    openInDataBrowser(database, object) {
        if (appState.activeTab !== 'dataBrowser' && window.tabManager) window.tabManager.switchTab('dataBrowser');
        if (window.dataBrowserManager) {
            window.dataBrowserManager.openObject(
                database,
                object.schema_name || 'dbo',
                object.object_name,
                object.object_type === 'View' ? 'view' : 'table'
            );
        }
    }

    showDetails(row) {
        const object = this._objectOf(row);
        if (!object) return;
        if (!window.explorerManager) return;
        this.followDatabase(row.dataset.database);

        // A content-search hit: the match lives inside the code, so land on
        // the Code tab with it highlighted and the find panel open on it,
        // instead of leaving the user to go looking for it by eye.
        if (this._search && this._search.inCode && window.codeViewManager) {
            if (window.detailsTabManager) window.detailsTabManager.switchDetailsTab('code');
            window.codeViewManager.setPendingHighlight(object.qualified_name, this._search.query);
        }

        window.explorerManager.revealExternalObject(row.dataset.database, object.schema_name || 'dbo', object.object_name);
    }

    openMenu(row, at) {
        const node = this._node(row);
        if (!window.explorerManager || !node) return;
        window.explorerManager._openPopupMenu(row, this._menuOf(node, row, at), { at });
    }

    _menuOf(node, row, at) {
        const database = node.database;
        const newQuery = { label: 'New Query', title: database ? `Open a new query on ${database}` : 'Open a new query', onClick: () => this.newQuery(database || this._queryDatabase()) };
        const copy = text => ({ label: 'Copy name', onClick: () => navigator.clipboard.writeText(text).catch(() => {}) });
        const open = (label, action, extra) => Object.assign({ label, onClick: () => this.openTarget({ action }, database) }, extra);
        const refresh = { label: 'Refresh', separatorBefore: true, onClick: () => (database ? this.refreshDatabase(database) : this.refresh()) };

        switch (node.kind) {
            case 'server': return [
                newQuery,
                open('Activity Monitor', 'S21', { separatorBefore: true }),
                { label: 'Reports', submenu: this._targetItems(TREE_NODES.INSTANCE_SERVER_REPORTS, null) },
                refresh,
                open('Properties', 'S1')
            ].filter(item => item.label !== 'Activity Monitor' || !this._isMissing({ action: 'S21' }));
            case 'db': return [
                newQuery,
                { label: 'New Table…', onClick: () => window.tableDesigner.openNew(database) },
                { label: 'Tasks', separatorBefore: true, submenu: [...this._targetItems(TREE_NODES.INSTANCE_DATABASE_TASKS, database), ...this._dacItems(database)] },
                { label: 'Reports', submenu: this._targetItems(TREE_NODES.INSTANCE_DATABASE_REPORTS, database) },
                open('Rename…', 'B17', { separatorBefore: true }),
                open('Delete…', 'B19'),
                refresh,
                open('Properties', 'B1'),
                copy(database)
            ];
            case 'folder': {
                const items = node.id === 'databases'
                    ? this._targetItems([{ label: 'New Database…', action: 'B37' }, { label: 'Attach…', action: 'B15' }, { label: 'Restore Database…', action: 'B7' }], null).concat({ label: 'Import Data-tier Application…', title: 'Create a database from a BACPAC file, with SqlPackage', onClick: () => vscode.postMessage({ command: 'importBacpac' }) })
                    : [];
                return [...items, newQuery, ...(InstanceTree.canFilter(node) ? [this._filterMenu(node)] : []), refresh];
            }
            case 'group': {
                if (!InstanceTree.canFilter(node)) return [newQuery, refresh];
                const template = TREE_NODES.INSTANCE_TEMPLATES[node.type];
                const create = template
                    ? { label: template.label, onClick: () => this.newQuery(database, template.sql) }
                    : { label: 'New Table…', onClick: () => window.tableDesigner.openNew(database) };
                return [create, newQuery, this._filterMenu(node), refresh];
            }
            case 'door': return [
                { label: 'Open', onClick: () => this.openTarget(node.target, database) },
                ...this._targetItems(node.menu, database),
                Object.assign({}, newQuery, { separatorBefore: true })
            ];
            case 'object': return this._objectMenu(node, row, at, newQuery, copy);
            case 'part': return [...this._partItems(node), Object.assign({}, newQuery, { separatorBefore: true }), refresh];
            default: return [...this._partItems(node), Object.assign(copy(node.item.name), { separatorBefore: true }), newQuery];
        }
    }

    // The menu of Columns, Keys, Indexes... of a table, and of what they hold: what the designer
    // makes, then the forms and the reports of the Management tab, filled in.
    _partItems({ database, object, part, item }) {
        const manager = window.managementManager;
        const isTable = object.object_type === 'Table';
        const design = label => ({ label, title: 'In the table designer: a script is written', onClick: () => window.tableDesigner.openTable(database, object.schema_name || 'dbo', object.object_name) });
        const items = [];
        if (isTable && !item && part === 'triggers') items.push({ label: 'New Trigger…', onClick: () => this.newQuery(database, InstanceTree.triggerTemplate(object)) });
        if (isTable && !item && INSTANCE_DESIGNED_PARTS[part]) items.push(design(INSTANCE_DESIGNED_PARTS[part]));
        for (const link of manager ? linksOfPart(object.object_type, part, object.qualified_name, item) : []) {
            const action = manager.actions.get(link.action);
            if (!action || manager.blockedReason(action)) continue;
            items.push({ label: link.label, title: action.description, separatorBefore: link.apart && items.length > 0, onClick: () => manager.openAction(link.action, link.values, database) });
        }
        if (isTable && item && ['columns', 'keys', 'constraints', 'indexes'].includes(part)) items.push(Object.assign(design('Design'), { separatorBefore: items.length > 0 }));
        return items;
    }

    static triggerTemplate(object) {
        const bracket = name => `[${String(name).replace(/]/g, ']]')}]`;
        const schema = bracket(object.schema_name || 'dbo');
        return `CREATE TRIGGER ${schema}.NewTrigger\nON ${schema}.${bracket(object.object_name)}\nAFTER INSERT, UPDATE\nAS\nBEGIN\n    SET NOCOUNT ON;\n\nEND;\n`;
    }

    _objectMenu(node, row, at, newQuery, copy) {
        const { database, object } = node;
        const type = object.object_type;
        const script = scriptType => vscode.postMessage({ command: 'generateInstanceScript', database, objectName: object.qualified_name, objectType: type, scriptType });
        const act = command => vscode.postMessage({ command, database, schema: object.schema_name, name: object.object_name, objectType: type });
        const items = [newQuery];
        if (this.isDataObject(object)) {
            items.push({ label: 'Select Top 1000 Rows', separatorBefore: true, onClick: () => this.selectTopRows(database, object) });
            items.push({ label: type === 'Table' ? 'Edit Rows' : 'View Rows', title: 'Open in the Data tab', onClick: () => this.openInDataBrowser(database, object) });
        }
        if (type === 'Table') items.push({ label: 'Design', title: 'Change its columns, keys, indexes and constraints: a script is written', onClick: () => window.tableDesigner.openTable(database, object.schema_name || 'dbo', object.object_name) });
        else items.push({ label: 'Modify', title: 'Its definition as an ALTER, in a new query', separatorBefore: !this.isDataObject(object), onClick: () => script('alter') });
        if (type === 'Procedure') items.push({ label: 'Execute Stored Procedure…', title: 'An EXEC with its parameters, in a new query', onClick: () => script('exec') });
        items.push({
            label: `Script ${TREE_NODES.INSTANCE_OBJECT_WORDS[type] || type} as`, separatorBefore: true,
            submenu: (TREE_NODES.INSTANCE_SCRIPTS[type] || []).map(([scriptType, label]) => ({ label, onClick: () => script(scriptType) }))
        });
        items.push({ label: 'View Dependencies', title: 'Its structure, its dependency tree and graph, and its code, in the Explorer', onClick: () => this.showDetails(row) });
        // The first actions of the Management tab, then the others: the ones this menu already has are left out.
        const others = window.explorerManager.managementActionsOf(type, object.qualified_name, database).filter(item => !/^(Properties|Rename…|Script )/.test(item.label));
        if (others.length) items.push({ label: 'Tasks', submenu: others });
        items.push({ label: 'Rename…', separatorBefore: true, onClick: () => act('renameInstanceObject') });
        items.push({ label: 'Delete…', onClick: () => act('dropInstanceObject') });
        items.push({ label: 'Refresh', separatorBefore: true, onClick: () => { this._loadParts(database, object); this.render(); } });
        const properties = window.explorerManager.managementActionsOf(type, object.qualified_name, database).find(item => item.label === 'Properties');
        if (properties) items.push(properties);
        items.push(copy(object.qualified_name));
        return items;
    }

    _visibleRows() {
        return [...this.tree.querySelectorAll('.instance-row')];
    }

    onKey(event) {
        const row = event.target.closest && event.target.closest('.instance-row');
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const rows = this._visibleRows();
        if (!row) {
            if (event.target === this.tree && rows.length > 0 && (event.key === 'ArrowDown' || event.key === 'Enter')) { event.preventDefault(); rows[0].focus(); }
            return;
        }
        const index = rows.indexOf(row);
        const open = row.getAttribute('aria-expanded') === 'true';
        const opens = row.hasAttribute('aria-expanded');
        const isObject = row.dataset.kind === 'object';
        let target = null;
        switch (event.key) {
            case 'ArrowDown': target = rows[index + 1]; break;
            case 'ArrowUp': target = rows[index - 1]; break;
            case 'Home': target = rows[0]; break;
            case 'End': target = rows[rows.length - 1]; break;
            case 'ArrowRight':
                if (opens && !open) this.toggle(row.dataset.key);
                else target = rows[index + 1];
                break;
            case 'ArrowLeft':
                if (opens && open) this.toggle(row.dataset.key);
                else target = this._parentRow(row, rows, index);
                break;
            case 'Enter':
                if (isObject) this.openRow(row);
                else if (row.dataset.kind === 'door') this.openTarget(this._node(row).target, this._node(row).database);
                else if (opens) this.toggle(row.dataset.key);
                break;
            case 'ContextMenu':
            case 'F10': {
                if (event.key === 'F10' && !event.shiftKey) return;
                const box = row.getBoundingClientRect();
                this.openMenu(row, { x: box.left + 24, y: box.bottom });
                break;
            }
            case 'F2':
                if (isObject) this._act('renameInstanceObject', row);
                break;
            case 'Delete':
                if (isObject) this._act('dropInstanceObject', row);
                break;
            default: return;
        }
        event.preventDefault();
        if (target) { this.select(target.dataset.key); target.focus(); target.scrollIntoView({ block: 'nearest' }); }
    }

    _act(command, row) {
        vscode.postMessage({ command, database: row.dataset.database, schema: row.dataset.schema, name: row.dataset.object, objectType: row.dataset.type });
    }

    _parentRow(row, rows, index) {
        const depth = Number(row.style.getPropertyValue('--depth'));
        for (let i = index - 1; i >= 0; i--) {
            if (Number(rows[i].style.getPropertyValue('--depth')) < depth) return rows[i];
        }
        return null;
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { InstanceTree };
}
