/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Owns the Query tab's sub-tabs: one shared textarea (QueryManager.input) is
// swapped between in-memory buffers. Each buffer is either a draft (no file)
// or bound to a .sql file on disk that can be saved back to, and remembers
// which database it was last run against. Unsaved drafts are snapshotted to
// workspaceState (see persistDraftsNow) so a crash never loses typed-but-
// unsaved SQL - file-backed tabs don't need that, their content is already
// safe on disk.
//
// Sub-tabs are not a horizontal strip: they live in a vertical dropdown that
// opens under the "Query" tab button (same idea as the History/Snippets
// dropdowns already in the toolbar), and the left-side panel for browsing
// workspace .sql files (including subfolders) toggles via the folder icon.
const SIDE_PANEL_KEY = 'sqlwayfarer.sidePanel';
const SIDE_PANEL_MIN_WINDOW = 900;

class QueryFileManager {
    constructor(queryManager) {
        this.queryManager = queryManager;
        this.input = document.getElementById('queryInput');
        // Carries the state of the active query for the stylesheet (the colour
        // of the focus frame), see updateEditorState().
        this.stateDot = document.getElementById('queryStateDot');
        this.queryTabButton = document.querySelector('.tab-button[data-tab="query"]');
        this.queryTabsBtn = document.getElementById('queryTabsBtn');
        this.queryTabsCount = document.getElementById('queryTabsCount');
        this.activeTabLabel = document.getElementById('queryActiveTabLabel');
        this.tabsDropdown = document.getElementById('queryTabsDropdown');
        this.saveBtn = document.getElementById('saveQueryFileBtn');
        this.encodingSelect = document.getElementById('queryEncodingSelect');
        this.databaseSelect = document.getElementById('databaseSelect');

        this.folderBtn = document.getElementById('queryFilesBtn');
        this.filesPanel = document.getElementById('sqlFilesPanel');
        this.filesTree = document.getElementById('sqlFilesTree');
        this.filesSplitter = document.getElementById('sqlFilesSplitter');
        this.filesTotalEl = document.getElementById('sqlFilesTotal');
        this.filesRefreshBtn = document.getElementById('sqlFilesRefreshBtn');
        this.filesCollapseAllBtn = document.getElementById('sqlFilesCollapseAllBtn');
        this.filesHideBtn = document.getElementById('sqlFilesHideBtn');
        this.filesFilterInput = document.getElementById('sqlFilesFilterInput');
        this.filesContentBtn = document.getElementById('sqlFilesContentBtn');
        this.filesRegexBtn = document.getElementById('sqlFilesRegexBtn');
        this._collapsedDirs = new Set();
        this._allFiles = [];
        this._filterText = '';
        // The search in the contents of the files: off, the filter is on the names.
        this._contentSearch = false;
        this._regexSearch = false;
        this._searchId = 0;
        this._searchTimer = null;
        this._search = null;        // null: none; { searching } | { error } | { results: Map, truncated }

        this.nextId = 1;
        this.tabs = [this._makeDraftTab()];
        this.activeTabId = this.tabs[0].id;
        this._pendingCloseTabId = null;
        this._pendingSaveAsTabId = null;
        this._pendingSaveAsContent = null;
        // What was sent for each file that waits for its answer, in the order
        // the saves were made: the answer says "saved" for that content, not
        // for what the editor holds now (the user may have typed meanwhile).
        this._pendingSaves = new Map();
        this._draftTimer = null;
        this._closeWhenSaved = null; // the tab "Save" was answered for when closing it

        this.initEventListeners();
        this.initSplitter();
        this.render();
        vscode.postMessage({ command: 'getDraftRecovery' });
    }

    initEventListeners() {
        this.saveBtn.addEventListener('click', () => this.saveActiveTab());
        document.getElementById('saveQueryFileWrap').addEventListener('contextmenu', (e) => {
            e.preventDefault();
            this.openSaveMenu({ x: e.clientX, y: e.clientY });
        });
        // The encoding is the tab's own: a change makes a file modified (it has
        // to be saved again to be written in it).
        this.encodingSelect.addEventListener('change', () => {
            const tab = this._activeTab();
            if (!tab) return;
            tab.encoding = this.encodingSelect.value;
            this.render();
            this.persistDraftsNow();
        });
        // The draft snapshot follows what the user typed. A change the page
        // made on its own (the text of a script loaded, the text of another
        // tab, the drafts being recovered) must not write the editor's
        // content over the draft that is being recovered.
        this.input.addEventListener('input', () => this.onEditorInput());
        // Ctrl+W closes the panel before the timer of the drafts: the key that comes first, and
        // leaving the page, write what waits.
        const flush = () => { if (this._draftTimer) this.persistDraftsNow(); };
        document.addEventListener('keydown', e => { if (e.key === 'Control' || e.key === 'Meta') flush(); }, true);
        window.addEventListener('blur', flush);
        document.addEventListener('visibilitychange', flush);
        // The Save button follows every change of the text, whoever made it.
        this.input.addEventListener('content-changed', () => this.updateSaveButtonState());

        // A single click only switches to the Query tab (TabManager's own
        // click listener on this same button) - the sub-tabs dropdown opens
        // on double-click instead, so a normal click never pops it open.
        this.queryTabButton.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            this.toggleTabsDropdown();
        });
        // The "+" next to the Query tab does the same as the double-click -
        // the double-click is not discoverable on its own.
        this.queryTabsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleTabsDropdown();
        });
        // The cross of the active query: the other ones close from the list.
        document.getElementById('queryActiveClose').addEventListener('click', (e) => {
            e.stopPropagation();
            this.closeTab(this.activeTabId);
        });
        this.tabsMenu = new OpenTabsMenu(this.tabsDropdown, this.queryTabsBtn, {
            newLabel: 'New Query',
            findLabel: 'Find an open query…',
            newDatabase: () => this.queryManager.targetDatabase(),
            list: () => this._describeTabs(),
            clean: () => {
                const count = this._unchangedTabs().length;
                return count ? { count, label: 'Close unchanged', title: 'Close the empty drafts and the files with nothing to save. A query that runs or holds a transaction stays.' } : null;
            },
            onNew: () => { this.addDraftTab(); this._showQueryTab(); },
            onPick: id => { this.switchTab(id); this._showQueryTab(); },
            onClose: id => this.closeTab(id),
            onClean: () => this._unchangedTabs().forEach(tab => this._removeTab(tab.id))
        });
        document.addEventListener('click', (e) => {
            if (!this.tabsMenu.isOpen) return;
            if (this.tabsDropdown.contains(e.target) || e.target === this.queryTabButton) return;
            // The "+" button opens the dropdown too - without this, the click
            // that opened it would immediately close it again.
            if (this.queryTabsBtn && (e.target === this.queryTabsBtn || this.queryTabsBtn.contains(e.target))) return;
            this.closeTabsDropdown();
        });

        // A sub-tab remembers whichever database is selected while it's the
        // active one - only while the Query tab itself is in view, so
        // picking a database on Explorer doesn't silently reassign it.
        this.databaseSelect.addEventListener('change', () => {
            if (appState.activeTab !== 'query') return;
            // The selector refilled for a connection is not a choice of the user, and neither is one
            // that was emptied: a query never changes database unless somebody asked for it.
            const explorer = window.explorerManager;
            if (this._pendingTabDatabase || this._applyingDatabase || (explorer && explorer.fillingDatabases)) return;
            // With another connection for the schema, the selector is the Explorer's: see schemaSourceManager.
            if (!this.databaseSelect.value || (window.schemaSourceManager && window.schemaSourceManager.active)) return;
            const tab = this._activeTab();
            if (tab) tab.database = this.databaseSelect.value;
            // The recovery snapshot holds the database of each tab: it follows a change.
            if (tab && this._isDirty(tab, this.queryManager.getEditorContent())) this.persistDraftsNow();
        });

        this.folderBtn.addEventListener('click', () => { this.toggleFilesPanel(); this.rememberPanel(); });
        this.filesRefreshBtn.addEventListener('click', () => (window.instanceTree && window.instanceTree.active ? window.instanceTree.refresh() : this.loadFilesTree()));
        this.filesCollapseAllBtn.addEventListener('click', () => (window.instanceTree && window.instanceTree.active ? window.instanceTree.toggleCollapseAll() : this.toggleCollapseAllDirs()));
        this.filesHideBtn.addEventListener('click', () => { this._setFilesPanel(false); this.rememberPanel(); });
        this.filesFilterInput.addEventListener('input', () => this._onFilterChanged());
        this.filesContentBtn.addEventListener('click', () => {
            this._contentSearch = !this._contentSearch;
            this.filesContentBtn.setAttribute('aria-pressed', String(this._contentSearch));
            this.filesRegexBtn.disabled = !this._contentSearch;
            this.filesFilterInput.placeholder = this._contentSearch ? 'Search in the files…' : 'Filter files…';
            this._onFilterChanged();
        });
        this.filesRegexBtn.addEventListener('click', () => {
            this._regexSearch = !this._regexSearch;
            this.filesRegexBtn.setAttribute('aria-pressed', String(this._regexSearch));
            this._onFilterChanged();
        });
        this.filesTree.addEventListener('click', (e) => {
            const header = e.target.closest('[data-dir-toggle]');
            if (header) { this._toggleDirCollapse(header.dataset.dirToggle); return; }
            const fileRow = e.target.closest('[data-file-path]');
            if (!fileRow) return;
            // A file found by a search opens on the line of its first match.
            const line = Number(fileRow.dataset.line) || undefined;
            vscode.postMessage({ command: 'openSqlFile', path: fileRow.dataset.filePath, line });
        });
    }

    _makeDraftTab(content = '', existingTabs) {
        return {
            id: this.nextId++,
            filePath: null,
            fileName: null,
            draftLabel: `Query ${this._nextDraftNumber(existingTabs)}`,
            content,
            savedContent: null,
            encoding: 'utf8',
            savedEncoding: 'utf8',
            // The line ends the file had ('lf' or 'crlf'): the editor holds "\n" only.
            eol: 'lf',
            database: null
        };
    }

    // The lowest "Query N" not already carried by an open draft tab - so
    // closing "Query 2" out of 1/2/3 frees 2 for the next new draft instead
    // of always counting up (4, 5, ...).
    _nextDraftNumber(existingTabs) {
        const tabs = existingTabs || this.tabs || [];
        const used = new Set(tabs
            .map(t => /^Query (\d+)$/.exec(t.draftLabel || ''))
            .filter(Boolean)
            .map(m => Number(m[1])));
        let n = 1;
        while (used.has(n)) n++;
        return n;
    }

    // A file is modified when its text or its encoding differs from the disk;
    // a draft when it holds text.
    _isDirty(tab, content) {
        if (!tab.fileName) return (content || '').trim() !== '';
        return content !== tab.savedContent || tab.encoding !== tab.savedEncoding;
    }

    _activeTab() {
        return this.tabs.find(t => t.id === this.activeTabId);
    }

    // The file of the tab on screen, or null for an unsaved draft - the
    // extension resolves :r relative to it in SQLCMD mode.
    activeTabFilePath() {
        const tab = this._activeTab();
        return tab ? tab.filePath : null;
    }

    // What a tab is called: the file's name, or for a draft the start of what
    // is typed in it ("Query N" while it is empty).
    _tabLabel(tab, content, length = 20) {
        if (tab.fileName) return tab.fileName;
        const firstLine = (content || '').split('\n').map(line => line.trim()).find(line => line !== '');
        if (!firstLine) return tab.draftLabel;
        const text = firstLine.replace(/\s+/g, ' ');
        return text.length > length ? `${text.slice(0, length)}…` : text;
    }

    // === Tabs dropdown ===

    toggleTabsDropdown() {
        if (this.tabsMenu.isOpen) this.closeTabsDropdown();
        else this.openTabsDropdown();
    }

    openTabsDropdown() {
        // One list at a time: the Explorer's closes.
        if (window.explorerManager) window.explorerManager.closeObjectTabsDropdown();
        this.tabsMenu.open();
    }

    // A query picked from another tab is a query to work on.
    _showQueryTab() {
        if (appState.activeTab !== 'query' && window.tabManager) window.tabManager.switchTab('query');
        this.input.focus();
    }

    closeTabsDropdown() {
        this.tabsMenu.close();
    }

    // === Tab switching / lifecycle ===

    switchTab(id) {
        if (id === this.activeTabId) return;
        const current = this._activeTab();
        if (current) current.content = this.queryManager.getEditorContent();

        this._stashResults(current);
        this.activeTabId = id;
        const next = this._activeTab();
        this.queryManager.loadEditorContent(next.content || '');
        this._applyTabDatabase(next);
        this._showResults(next);
        this.render();
    }

    // The results pane follows the tab: what a tab showed is kept on it.
    _stashResults(tab) {
        if (tab) tab.results = this.queryManager.captureResultsView();
    }

    _showResults(tab) {
        this.queryManager.restoreResultsView(tab.results || null);
        // The Run and Cancel buttons and the transaction bar are the tab's too.
        if (typeof this.queryManager.onTabShown === 'function') this.queryManager.onTabShown();
    }

    // The list of the open queries, and its button, say what goes on in the
    // tabs that are not on screen: a transaction must not be forgotten there.
    showTabMarks() {
        const elsewhere = this.tabs.some(t => t.id !== this.activeTabId && this._tabStatus(t.id) === 'transaction');
        this.queryTabsCount.classList.toggle('has-transaction', elsewhere);
        if (this.tabsMenu.isOpen) this.tabsMenu.render();
    }

    _tabStatus(id) {
        return typeof this.queryManager.tabStatus === 'function' ? this.queryManager.tabStatus(id) : '';
    }

    cycleTab(step) {
        if (this.tabs.length < 2) return;
        const index = this.tabs.findIndex(t => t.id === this.activeTabId);
        const next = this.tabs[(index + step + this.tabs.length) % this.tabs.length];
        this.switchTab(next.id);
        this.queryManager.input.focus();
    }

    // The selector has just been filled (a connection, a reconnection, a refresh of the list): the
    // query on screen keeps its database. An empty one follows the connection.
    onDatabasesLoaded() {
        const pending = this._pendingTabDatabase;
        this._pendingTabDatabase = false;
        const tab = this._activeTab();
        if (!tab || !(pending || appState.activeTab === 'query')) return;
        if (!tab.fileName && !(this.queryManager.getEditorContent() || '').trim() && !pending) tab.database = null;
        this._applyTabDatabase(tab);
    }

    // The list that comes next is put back on the database of the query on screen.
    awaitDatabases() {
        const tab = this._activeTab();
        if (tab && tab.database) this._pendingTabDatabase = true;
    }

    // A kept query (the history) comes back on the database it was run on:
    // the active sub-tab takes it, and the shared selector follows.
    applyQueryDatabase(database) {
        const tab = this._activeTab();
        if (!database || !tab) return;
        this._pendingTabDatabase = false;
        tab.database = database;
        this._applyTabDatabase(tab);
    }

    // The session of a tab went to another database (a USE that was run): its next query runs there,
    // like in SSMS, and the selector says so.
    onSessionDatabase(tabId, database) {
        const tab = this.tabs.find(t => t.id === tabId) || this._activeTab();
        if (!tab || !this._listed(database)) return;
        tab.database = database;
        if (tab.id === this.activeTabId) this._applyTabDatabase(tab);
        this.persistDraftsNow();
    }

    _listed(database) {
        return this.databaseNames().find(name => name.toLowerCase() === String(database).toLowerCase()) || null;
    }

    // A brand-new tab adopts whatever database is currently selected (first
    // activation only); an already-known one restores its own. When it is not in the list any more
    // (dropped, renamed, no right on it), nothing is selected and nothing can be run: never
    // the query of a database on another one.
    _applyTabDatabase(tab) {
        const source = window.schemaSourceManager;
        const other = !!(source && source.active);
        const current = other ? source.queryDatabase : this.databaseSelect.value;
        if (tab.database === null) {
            tab.database = current || null;
            return;
        }
        // The list is still to come.
        if (this.databaseNames().length === 0) { this._pendingTabDatabase = true; return; }
        const listed = this._listed(tab.database);
        if (listed) tab.database = listed;
        if ((listed || '') !== current) {
            this._applyingDatabase = true;
            try {
                if (other) source.onQueryDatabaseChosen(listed || '');
                else {
                    this.databaseSelect.value = listed || '';
                    this.databaseSelect.dispatchEvent(new Event('change'));
                }
            } finally {
                this._applyingDatabase = false;
            }
        }
        if (!listed) this.queryManager.setStatus(`${tab.database}, the database of this query, is not in the list (dropped, renamed or not allowed). Pick the one to run it on.`, 'error');
    }

    // "Run on" was changed by the user, while the Explorer shows another connection.
    onRunDatabaseChosen(database) {
        const tab = this._activeTab();
        if (tab && database && !this._applyingDatabase) tab.database = database;
    }

    // Before the selector goes to a database nobody chose for the query on screen (another saved
    // connection was opened): the query keeps its tab, the database gets a new one.
    leaveActiveQuery() {
        const tab = this._activeTab();
        if (tab && (tab.fileName || (this.queryManager.getEditorContent() || '').trim())) this.addDraftTab();
    }

    addDraftTab() {
        const current = this._activeTab();
        if (current) current.content = this.queryManager.getEditorContent();

        const tab = this._makeDraftTab();
        this._stashResults(current);
        this.tabs.push(tab);
        this.activeTabId = tab.id;
        this.queryManager.loadEditorContent('');
        this._applyTabDatabase(tab);
        this._showResults(tab);
        this.render();
    }

    // A new draft tab that holds text (a script made from a result).
    addDraftTabWithContent(text) {
        this.addDraftTab();
        this.queryManager.loadEditorContent(text);
        this.onEditorInput();
    }

    // A new tab on this database, opened from the instance tree. When it cannot
    // be picked (it is not in the list of the toolbar), the text says it itself.
    newQueryOn(database, text = '') {
        if (window.tabManager && appState.activeTab !== 'query') window.tabManager.switchTab('query');
        this.addDraftTab();
        if (database) this.pickDatabase(database);
        const elsewhere = database && this.queryManager.targetDatabase() !== database;
        const content = `${elsewhere ? `USE [${database.replace(/]/g, ']]')}]\nGO\n\n` : ''}${text}`;
        if (content) {
            this.queryManager.loadEditorContent(content);
            this.onEditorInput();
        }
        this.input.focus();
    }

    // The databases a query can be put on: those pickDatabase() accepts.
    databaseNames() {
        const source = window.schemaSourceManager;
        return source && source.active ? [...source.queryDatabases] : [...this.databaseSelect.options].map(option => option.value).filter(Boolean);
    }

    pickDatabase(database) {
        const source = window.schemaSourceManager;
        // The queries run on another connection than the Explorer: its own list is the one to use.
        if (source && source.active) {
            if (source.queryDatabases.includes(database)) source.onRunSelected(database);
        } else if ([...this.databaseSelect.options].some(option => option.value === database)) this.applyQueryDatabase(database);
    }

    closeTab(id) {
        const tab = this.tabs.find(t => t.id === id);
        if (!tab) return;
        if (id === this.activeTabId) tab.content = this.queryManager.getEditorContent();

        // A file with changes, or a draft with something in it: closing loses text.
        const dirty = this._isDirty(tab, tab.content);
        if (dirty) {
            this._pendingCloseTabId = id;
            vscode.postMessage({ command: 'confirmDiscardChanges', name: tab.fileName || tab.draftLabel });
            return;
        }
        this._closeSessionThenRemove(id);
    }

    onDiscardConfirmed(message) {
        const id = this._pendingCloseTabId;
        this._pendingCloseTabId = null;
        if (id && message.discard) this._closeSessionThenRemove(id);
        if (id && message.save) {
            this.switchTab(id);
            this._closeWhenSaved = id;
            this.saveActiveTab();
        }
    }

    // A tab that runs a query or holds a transaction is closed only once the
    // extension has asked what to do with it (see onCloseQueryTabConfirmed).
    _closeSessionThenRemove(id) {
        if (typeof this.queryManager.tabHoldsWork === 'function' && this.queryManager.tabHoldsWork(id)) {
            vscode.postMessage({ command: 'confirmCloseQueryTab', tabId: id });
            return;
        }
        this._removeTab(id);
    }

    onCloseQueryTabConfirmed(message) {
        this._removeTab(message.tabId);
    }

    _removeTab(id) {
        const index = this.tabs.findIndex(t => t.id === id);
        if (index === -1) return;
        // A Query graph opened from this tab belongs to it, not to the Query
        // app tab in general - it closes along with it.
        if (window.footprintManager) window.footprintManager.onQueryTabClosed(id);
        if (typeof this.queryManager.forgetTab === 'function') this.queryManager.forgetTab(id);

        this.tabs.splice(index, 1);
        if (this.tabs.length === 0) this.tabs.push(this._makeDraftTab());

        if (id === this.activeTabId) {
            const fallback = this.tabs[Math.max(0, index - 1)] || this.tabs[0];
            // The closed tab's results go with it.
            this.queryManager.captureResultsView();
            this.activeTabId = fallback.id;
            this.queryManager.loadEditorContent(fallback.content || '');
            this._applyTabDatabase(fallback);
            this._showResults(fallback);
        }
        this.render();
        this.persistDraftsNow();
    }

    // === Left panel: browsing workspace .sql files ===

    // queryFilesBtn lives in the global tab-nav (next to the tab buttons
    // themselves), not inside the Query tab's own toolbar, so it's reachable
    // (and not disabled) from Explorer too - but the panel it
    // toggles only exists inside #queryTab, which is display:none unless
    // that tab is active. Toggling the 'visible' class alone from another
    // tab was a silent no-op: switch to the Query tab and force the panel
    // open instead, rather than only ever toggling it.
    toggleFilesPanel() {
        if (!SIDE_PANEL_TABS.includes(appState.activeTab)) {
            if (window.tabManager) window.tabManager.switchTab('query');
            this._setFilesPanel(true);
            this._loadPanel();
            return;
        }

        const willShow = !this.filesPanel.classList.contains('visible');
        this._setFilesPanel(willShow);
        if (willShow) {
            if (appState.activeTab !== 'query' && window.instanceTree) window.instanceTree.setActive(true);
            else this._loadPanel();
        }
    }

    // What the panel shows: the view it was left on.
    _loadPanel() {
        if (window.instanceTree && window.instanceTree.active) window.instanceTree.setActive(true);
        else this.loadFilesTree();
    }

    // The panel opens on the instance the first time, like the Object Explorer of
    // SSMS, then the way it was left. A narrow window starts without it.
    restorePanel() {
        let kept = null;
        try { kept = window.localStorage.getItem(SIDE_PANEL_KEY); } catch { /* storage not available */ }
        const files = /files$/.test(kept || '');
        if (!files && window.instanceTree) window.instanceTree.setActive(true);
        if (/^closed/.test(kept || '') || window.innerWidth < SIDE_PANEL_MIN_WINDOW) return;
        this._setFilesPanel(true);
        if (files) this.loadFilesTree();
    }

    rememberPanel() {
        const visible = this.filesPanel.classList.contains('visible');
        const view = window.instanceTree && window.instanceTree.active ? 'instance' : 'files';
        try { window.localStorage.setItem(SIDE_PANEL_KEY, visible ? view : `closed-${view}`); } catch { /* not kept */ }
    }

    // The Instance view of the side panel, with the keyboard on its tree.
    showInstancePanel() {
        if (!SIDE_PANEL_TABS.includes(appState.activeTab)) window.tabManager.switchTab('query');
        this._setFilesPanel(true);
        window.instanceTree.setActive(true);
        window.instanceTree.focusTree();
        this.rememberPanel();
    }

    // The Data Browser shares this same side panel: show it on the Instance
    // view, where the databases and their tables and views are listed.
    showDataBrowserPanel() {
        this._setFilesPanel(true);
        if (window.instanceTree) window.instanceTree.setActive(true);
    }

    // The button is VS Code's own side bar icon (filled while the panel is
    // open, outlined while it is closed), not a folder: the panel holds the
    // files and the instance.
    _setFilesPanel(visible) {
        this.filesPanel.classList.toggle('visible', visible);
        const icon = this.folderBtn.querySelector('.codicon');
        icon.classList.toggle('codicon-layout-sidebar-left-off', !visible);
        icon.classList.toggle('codicon-layout-sidebar-left', visible);
        this.folderBtn.setAttribute('aria-expanded', String(visible));
        this.folderBtn.title = visible ? 'Hide the side panel (files and instance)' : 'Show the side panel: the .sql files of the workspace and the databases of the instance';
    }

    loadFilesTree() {
        this.filesTree.innerHTML = '<p class="placeholder-text">Loading…</p>';
        vscode.postMessage({ command: 'listSqlFiles' });
    }

    onSqlFilesListed(message) {
        this._allFiles = message.files || [];
        this.renderFilesTree();
    }

    // The filter changed, or the way it searches: the names are filtered at
    // once; the contents are searched by the extension, after a short pause.
    _onFilterChanged() {
        this._filterText = this.filesFilterInput.value.trim().toLowerCase();
        clearTimeout(this._searchTimer);
        this._searchId++;
        this._search = null;
        const query = this.filesFilterInput.value.trim();
        if (this._contentSearch && query) {
            this._search = { searching: true };
            const id = this._searchId;
            this._searchTimer = setTimeout(() => {
                vscode.postMessage({ command: 'searchSqlFiles', query, regex: this._regexSearch, id });
            }, 300);
        }
        this.renderFilesTree();
    }

    onSqlFilesSearched(message) {
        if (message.id !== this._searchId || !this._search) return;
        this._search = message.error
            ? { error: message.error }
            : { results: new Map((message.results || []).map(r => [r.path, r])), truncated: !!message.truncated };
        this.renderFilesTree();
    }

    renderFilesTree() {
        if (this._search && this._search.searching) {
            this.filesTree.innerHTML = '<p class="placeholder-text"><span class="panel-spinner"></span>Searching…</p>';
            this._updateFilesTotal(null);
            return;
        }
        if (this._search && this._search.error) {
            this.filesTree.textContent = '';
            const p = document.createElement('p');
            p.className = 'placeholder-text';
            p.textContent = this._search.error;
            this.filesTree.appendChild(p);
            this._updateFilesTotal(null);
            return;
        }
        if (this._allFiles.length === 0) {
            this.filesTree.innerHTML = '<p class="placeholder-text">No .sql files found in this workspace.</p>';
            this._updateFilesTotal(null);
            return;
        }

        const filtering = this._filterText !== '';
        const found = this._search && this._search.results;
        const visibleFiles = found
            ? this._allFiles.filter(f => found.has(f.path)).map(f => ({ ...f, matches: found.get(f.path).count, line: found.get(f.path).line }))
            : FileTree.filterFiles(this._allFiles, this._filterText);

        if (visibleFiles.length === 0) {
            this.filesTree.innerHTML = found
                ? '<p class="placeholder-text">No file contains this text.</p>'
                : '<p class="placeholder-text">No files match this filter.</p>';
            this._updateFilesTotal(null);
            return;
        }

        // The real hierarchy: folders nested by path segment, each row showing
        // its own name and the number of files it holds.
        const tree = FileTree.buildFileTree(visibleFiles);
        this.filesTree.innerHTML = FileTree.renderFileTree(tree, {
            collapsed: this._collapsedDirs,
            filtering
        });
        this._updateFilesTotal(tree);
        if (found && this._search.truncated) this.filesTotalEl.textContent += '+';
        this._markOpenFiles();
    }

    // Highlights, in the files tree, the files that are open in a query tab
    // ("open") and the one of the tab being edited ("active"). The paths are
    // compared without regard to the slash and the case, as Windows does.
    _markOpenFiles() {
        if (!this.filesTree) return;
        const norm = p => String(p || '').replace(/\\/g, '/').toLowerCase();
        const open = new Set(this.tabs.filter(t => t.filePath).map(t => norm(t.filePath)));
        const current = this._activeTab();
        const active = current && current.filePath ? norm(current.filePath) : null;
        this.filesTree.querySelectorAll('.sql-file-item[data-file-path]').forEach(row => {
            const path = norm(row.dataset.filePath);
            row.classList.toggle('open', open.has(path));
            row.classList.toggle('active', path === active);
        });
    }

    // "N files in M folders" in the panel header: the tree only shows the
    // count of each folder, so the workspace total has to live somewhere.
    _updateFilesTotal(tree) {
        if (!this.filesTotalEl) return;
        if (!tree) {
            this.filesTotalEl.textContent = '';
            this.filesTotalEl.removeAttribute('title');
            return;
        }
        const files = FileTree.countSubtree(tree);
        const folders = Math.max(0, FileTree.countFolders(tree) - 1);
        this.filesTotalEl.textContent = `${files} file${files === 1 ? '' : 's'}`;
        this.filesTotalEl.setAttribute('title', `${files} file${files === 1 ? '' : 's'} in ${folders} folder${folders === 1 ? '' : 's'}`);
    }

    _toggleDirCollapse(dir) {
        if (this._collapsedDirs.has(dir)) this._collapsedDirs.delete(dir);
        else this._collapsedDirs.add(dir);
        this.renderFilesTree();
    }

    // One button for both directions: collapse every folder, or (once they're
    // all collapsed) expand them all back.
    toggleCollapseAllDirs() {
        const tree = FileTree.buildFileTree(this._allFiles);
        const allDirs = [];
        const collect = (node) => {
            for (const child of node.folders.values()) {
                allDirs.push(child.path);
                collect(child);
            }
        };
        collect(tree);

        const allCollapsed = allDirs.length > 0 && allDirs.every(d => this._collapsedDirs.has(d));
        this._collapsedDirs = allCollapsed ? new Set() : new Set(allDirs);
        this.renderFilesTree();
    }

    // Drag the bar on the right edge of the panel to widen it; double-click
    // puts it back to the default. The width is remembered between sessions.
    // Dragged well under the minimum width, the panel closes, as a side bar
    // does in VS Code (its width is kept for the next time it is opened).
    initSplitter() {
        const splitter = this.filesSplitter;
        const panel = this.filesPanel;
        if (!splitter || !panel) return;

        const MIN_WIDTH = 150;
        const COLLAPSE_BELOW = 100;
        const DEFAULT_WIDTH = 300;
        const STORAGE_KEY = 'sqlwayfarer.sqlFilesPanelWidth';

        const readStoredWidth = () => {
            try {
                const stored = parseInt(window.localStorage.getItem(STORAGE_KEY), 10);
                return Number.isFinite(stored) && stored > 0 ? stored : null;
            } catch {
                return null;
            }
        };
        const storeWidth = (width) => {
            try {
                window.localStorage.setItem(STORAGE_KEY, String(Math.round(width)));
            } catch {
                // Storage can be unavailable (private mode, sandboxed webview):
                // the width just won't be remembered.
            }
        };

        const stored = readStoredWidth();
        if (stored) panel.style.width = `${Math.max(MIN_WIDTH, stored)}px`;

        splitter.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const startX = e.clientX;
            const startWidth = panel.getBoundingClientRect().width;
            splitter.classList.add('dragging');
            document.body.style.userSelect = 'none';

            const wasVisible = panel.classList.contains('visible');
            let collapsed = false;
            const onMove = (ev) => {
                const wanted = startWidth + (ev.clientX - startX);
                // Closed while it is dragged that far, open again if the bar comes back.
                const collapse = wanted < COLLAPSE_BELOW;
                if (collapse !== collapsed) {
                    collapsed = collapse;
                    this._setFilesPanel(wasVisible && !collapsed);
                }
                if (collapsed) return;
                const host = panel.parentElement;
                const maxWidth = host ? Math.max(MIN_WIDTH, host.clientWidth * 0.6) : 900;
                const next = Math.min(Math.max(MIN_WIDTH, wanted), maxWidth);
                panel.style.width = `${next}px`;
            };
            const onUp = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                splitter.classList.remove('dragging');
                document.body.style.userSelect = '';
                if (!collapsed) storeWidth(panel.getBoundingClientRect().width);
            };

            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });

        splitter.addEventListener('dblclick', () => {
            panel.style.width = `${DEFAULT_WIDTH}px`;
            try {
                window.localStorage.removeItem(STORAGE_KEY);
            } catch {
                // Nothing to clean up.
            }
        });
    }

    onSqlFileOpened(message) {
        // The side panel is shared with the Data tab: the file shows in the Query tab.
        if (window.tabManager && typeof appState !== 'undefined' && appState.activeTab !== 'query') window.tabManager.switchTab('query');
        const current = this._activeTab();
        if (current) current.content = this.queryManager.getEditorContent();

        // Already open - just switch to it. Reloading from disk here would
        // silently wipe any unsaved edits in that tab.
        const existing = this.tabs.find(t => t.filePath === message.path);
        if (existing && existing.id !== this.activeTabId) this._stashResults(current);
        if (existing) {
            this.activeTabId = existing.id;
        } else {
            this._stashResults(current);
            // The editor holds "\n" only (the file's own line ends come back in
            // `eol`): the text compared with the editor's must be in that form
            // too, or a CRLF file is "modified" from the moment it is opened.
            const text = message.content.replace(/\r\n?/g, '\n');
            const tab = {
                id: this.nextId++,
                filePath: message.path,
                fileName: message.name,
                content: text,
                savedContent: text,
                encoding: message.encoding || 'utf8',
                savedEncoding: message.encoding || 'utf8',
                eol: message.eol || 'lf',
                version: message.version || null,
                database: null
            };
            this.tabs.push(tab);
            this.activeTabId = tab.id;
        }

        const active = this._activeTab();
        this.queryManager.loadEditorContent(active.content);
        this._applyTabDatabase(active);
        if (active !== current) this._showResults(active);
        this.render();
        // Found by a search: on the line of the first match.
        if (message.line && typeof this.queryManager.input.goToLine === 'function') this.queryManager.input.goToLine(message.line);
    }

    onSqlFileError(message) {
        this.queryManager.setStatus(message.message, 'error');
    }

    // === Saving ===

    saveActiveTab() {
        const tab = this._activeTab();
        if (!tab) return;
        tab.content = this.queryManager.getEditorContent();

        // Mirrors the Save button's disabled state - Ctrl+S on a clean tab
        // (or an empty draft) is a no-op instead of a pointless write/prompt.
        if (!this._isDirty(tab, tab.content)) return;

        if (tab.fileName) {
            this._rememberSave(tab.filePath, tab.content);
            vscode.postMessage({ command: 'saveSqlFile', path: tab.filePath, content: tab.content, encoding: tab.encoding, eol: tab.eol, version: tab.version || null });
        } else {
            this._pendingSaveAsTabId = tab.id;
            this._pendingSaveAsContent = tab.content;
            const suggested = tab.draftLabel.toLowerCase().replace(/\s+/g, '-') + '.sql';
            // The line ends of the tab travel with the file: a copy of a CRLF
            // file stays a CRLF file.
            vscode.postMessage({ command: 'saveSqlFileAs', content: tab.content, suggestedName: suggested, encoding: tab.encoding, eol: tab.eol });
        }
    }

    // Save As is there for a file (to write a copy under another name, the tab
    // follows it) and for a draft with some text; never for an empty draft.
    canSaveAs(tab) {
        return !!tab && (!!tab.fileName || this.queryManager.getEditorContent().trim() !== '');
    }

    saveActiveTabAs() {
        const tab = this._activeTab();
        if (!this.canSaveAs(tab)) return;
        tab.content = this.queryManager.getEditorContent();
        this._pendingSaveAsTabId = tab.id;
        this._pendingSaveAsContent = tab.content;
        const suggested = tab.filePath || (tab.draftLabel.toLowerCase().replace(/\s+/g, '-') + '.sql');
        // The line ends of the tab travel with the file: a copy of a CRLF file
        // stays a CRLF file.
        vscode.postMessage({ command: 'saveSqlFileAs', content: tab.content, suggestedName: suggested, encoding: tab.encoding, eol: tab.eol });
    }

    // Right click on the Save button.
    openSaveMenu(at) {
        const tab = this._activeTab();
        if (!this.canSaveAs(tab) || !window.explorerManager) return;
        const items = [];
        if (!this.saveBtn.disabled) items.push({ label: 'Save', onClick: () => this.saveActiveTab() });
        items.push({ label: 'Save As…', onClick: () => this.saveActiveTabAs() });
        window.explorerManager._openPopupMenu(this.saveBtn, items, { at });
    }

    // What was sent for a file that waits for its answer, in the order the
    // saves were made: the answer belongs to the save that is answered first.
    _rememberSave(path, content) {
        const queue = this._pendingSaves.get(path) || [];
        queue.push(content);
        this._pendingSaves.set(path, queue);
    }

    // The content that was written, or null when there was no save waiting for
    // this answer: the file on disk is then unknown, and the tab stays dirty.
    _takeSave(path) {
        const queue = this._pendingSaves.get(path);
        if (!queue || queue.length === 0) return null;
        const content = queue.shift();
        if (queue.length === 0) this._pendingSaves.delete(path);
        return content;
    }

    onSqlFileSaved(message) {
        if (!message.success) {
            this._pendingSaves.delete(message.path);
            this._closeWhenSaved = null;
            this.queryManager.setStatus(`Save failed: ${message.message}`, 'error');
            return;
        }
        const tab = this.tabs.find(t => t.filePath === message.path);
        // What was written is what was sent, not what the editor holds now:
        // the user may have typed while the file was being written.
        const saved = this._takeSave(message.path);
        if (tab && saved !== null) {
            tab.savedContent = saved;
            tab.savedEncoding = tab.encoding;
            tab.version = message.version || null;
            this.render();
        }
        this.queryManager.setStatus(`Saved to ${tab ? tab.fileName : message.path}`, 'success');
        this._closeSaved(tab);
    }

    // "Save" was the answer when the tab was closed: it closes now.
    _closeSaved(tab) {
        const id = this._closeWhenSaved;
        this._closeWhenSaved = null;
        if (tab && tab.id === id) this.closeTab(id);
    }

    onSqlFileSavedAs(message) {
        const id = this._pendingSaveAsTabId;
        const content = this._pendingSaveAsContent;
        this._pendingSaveAsTabId = null;
        this._pendingSaveAsContent = null;
        if (message.cancelled || !message.success) this._closeWhenSaved = null;
        if (message.cancelled) return;
        if (!message.success) {
            this.queryManager.setStatus(`Save failed: ${message.message}`, 'error');
            return;
        }

        const tab = this.tabs.find(t => t.id === id);
        if (tab) {
            tab.filePath = message.path;
            tab.fileName = message.name;
            // What was written is what was sent (see onSqlFileSaved).
            tab.savedContent = content !== null ? content : tab.content;
            tab.savedEncoding = tab.encoding;
            tab.version = message.version || null;
            this.render();
            this.persistDraftsNow();
            // The new file belongs to the Files list, marked as open.
            vscode.postMessage({ command: 'listSqlFiles' });
        }
        this.queryManager.setStatus(`Saved to ${message.name}`, 'success');
        this._closeSaved(tab);
    }

    // === Crash-recovery snapshot for unsaved drafts only ===

    onEditorInput() {
        this.updateSaveButtonState();
        // Not put off by the next key: whoever types without a pause is kept too.
        if (!this._draftTimer) this._draftTimer = setTimeout(() => this.persistDraftsNow(), 1000);
    }

    // Snapshots anything that would be lost in a crash: draft tabs with
    // content, and file-backed tabs with edits not yet written to disk
    // (their last save is safe, but whatever's typed since isn't).
    persistDraftsNow(recovered = false) {
        clearTimeout(this._draftTimer);
        this._draftTimer = null;
        const active = this._activeTab();
        if (active) active.content = this.queryManager.getEditorContent();

        const drafts = this.tabs
            .filter(t => this._isDirty(t, t.content))
            .map(t => ({ content: t.content, database: t.database, filePath: t.filePath, fileName: t.fileName, encoding: t.encoding, savedEncoding: t.savedEncoding, eol: t.eol, version: t.version || null, ...(t === active ? { active: true } : {}) }));
        vscode.postMessage({ command: 'saveDraftRecovery', drafts, ...(recovered ? { recovered: true } : {}) });
    }

    // Called both at startup and, now that drafts are scoped per connection
    // (see QueryFileHandlers.maybeOfferRecoveryForCurrentIdentity), again
    // after a successful connect - only ever applied while every open tab is
    // still pristine, so a recovery offer can never overwrite SQL the user
    // has already typed in this session.
    _isPristine() {
        const active = this._activeTab();
        return this.tabs.every(t => {
            if (t.fileName) return false;
            if (typeof this.queryManager.tabHoldsWork === 'function' && this.queryManager.tabHoldsWork(t.id)) return false;
            const content = t === active ? this.queryManager.getEditorContent() : (t.content || '');
            return content.trim() === '';
        });
    }

    onDraftRecoveryLoaded(message) {
        const drafts = message.drafts || [];
        if (drafts.length === 0 || !this._isPristine()) return;

        // A plain loop (not .map) so each new draft's number is picked against
        // the tabs already recovered in this same batch, not against the
        // single pristine tab this.tabs still holds until the batch is done.
        const recovered = [];
        for (const d of drafts) {
            const content = typeof d === 'string' ? d : (d.content || '');
            if (typeof d === 'object' && d.filePath) {
                recovered.push({
                    id: this.nextId++,
                    filePath: d.filePath,
                    fileName: d.fileName,
                    draftLabel: null,
                    content,
                    // Unknown vs. the current disk content until re-saved or
                    // re-opened - treated as modified, which is the safe guess.
                    savedContent: null,
                    encoding: d.encoding || 'utf8',
                    savedEncoding: d.savedEncoding || 'utf8',
                    eol: d.eol || 'lf',
                    version: d.version || null,
                    database: d.database || null
                });
                continue;
            }
            const tab = this._makeDraftTab(content, recovered);
            if (typeof d === 'object' && d.encoding) tab.encoding = tab.savedEncoding = d.encoding;
            tab.database = typeof d === 'object' && d.database ? d.database : null;
            recovered.push(tab);
        }
        if (typeof this.queryManager.forgetTab === 'function') this.tabs.forEach(t => this.queryManager.forgetTab(t.id));
        this.tabs = recovered;
        // The one that was on screen.
        const shown = this.tabs[Math.max(0, drafts.findLastIndex(d => d && d.active))];
        this.activeTabId = shown.id;
        this.queryManager.loadEditorContent(shown.content);
        if (typeof this.queryManager.onTabShown === 'function') this.queryManager.onTabShown();
        // The query comes back with its database: now if the list is there, else
        // as soon as it arrives (see onDatabasesLoaded).
        this._pendingTabDatabase = true;
        if (this.databaseNames().length > 0) this.onDatabasesLoaded();
        this.render();
        // They are this tab's now.
        this.persistDraftsNow(true);
        this.queryManager.setStatus(
            `Recovered ${drafts.length} unsaved buffer${drafts.length > 1 ? 's' : ''} from a previous session.`, ''
        );
    }

    // === Rendering ===

    render() {
        if (window.footprintManager) window.footprintManager.onQueryTabShown(this.activeTabId);
        const active = this._activeTab();
        // The tab on screen is the most recently used one: the list orders the others by it.
        if (active) active.lastUsed = this._useClock = (this._useClock || 0) + 1;
        this.activeTabLabel.textContent = active ? this._tabLabel(active, this.queryManager.getEditorContent()) : '';
        // The list of open queries is one click away - and how many there are
        // shows on its button as soon as there is more than one.
        if (active) this.encodingSelect.value = active.encoding;
        this.queryTabsCount.hidden = this.tabs.length < 2;
        this.queryTabsCount.textContent = String(this.tabs.length);
        this.stateDot.title = this.activeTabLabel.title = 'Purple: draft, not in a file - orange: file with unsaved changes - blue: saved file';
        this._markOpenFiles();
        this.updateSaveButtonState();
        this.showTabMarks();
    }

    // Disabled whenever the active tab has nothing worth writing: an empty
    // draft, or a file whose content still matches what's on disk.
    updateSaveButtonState() {
        const tab = this._activeTab();
        if (!tab) { this.saveBtn.disabled = true; return; }
        const content = this.queryManager.getEditorContent();
        this.saveBtn.disabled = !this._isDirty(tab, content);
        this.activeTabLabel.textContent = this._tabLabel(tab, content);
        this.updateEditorState(tab, content);
    }

    // What the dot before the name of the active query says:
    //   draft     - not in a file (purple)
    //   modified  - a file with changes not saved yet (orange)
    //   saved     - a file, as on disk (the theme's focus colour)
    updateEditorState(tab, content) {
        if (!this.stateDot) return;
        this.stateDot.dataset.queryState = this._tabState(tab, content);
    }

    _tabState(tab, content) {
        if (!tab) return '';
        return !tab.fileName ? 'draft' : (this._isDirty(tab, content) ? 'modified' : 'saved');
    }

    // What the list under the Query tab shows of each open query.
    _describeTabs() {
        return [...this.tabs].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0)).map(tab => {
            const content = this._contentOf(tab);
            // The name of a draft is its first line: the second one goes on from there.
            const lines = content.split('\n').map(line => line.trim()).filter(Boolean);
            return {
                id: tab.id,
                active: tab.id === this.activeTabId,
                name: this._tabLabel(tab, content, 80),
                marker: `<span class="query-state-dot" data-query-state="${this._tabState(tab, content)}"></span>`,
                extract: QueryManager.truncate(tab.fileName ? QueryFileManager.folderOf(tab.filePath) : lines.slice(1).join(' '), 120),
                plain: !!tab.fileName,
                status: this._tabStatus(tab.id),
                database: tab.database,
                title: QueryManager.truncate(content || '(empty)', 400),
                search: content
            };
        });
    }

    // The text of the query on screen is in the editor, not on its tab yet.
    _contentOf(tab) {
        return (tab.id === this.activeTabId ? this.queryManager.getEditorContent() : tab.content) || '';
    }

    // "D:/work/app/load.sql" -> "work/app": the end is what tells two files apart.
    static folderOf(filePath) {
        return String(filePath || '').split(/[\\/]/).slice(0, -1).filter(Boolean).slice(-2).join('/');
    }

    // Nothing is lost by closing these.
    _unchangedTabs() {
        const holdsWork = id => typeof this.queryManager.tabHoldsWork === 'function' && this.queryManager.tabHoldsWork(id);
        return this.tabs.filter(tab => tab.id !== this.activeTabId && !this._isDirty(tab, tab.content) && !holdsWork(tab.id));
    }

    escapeHtml(text) {
        if (text === null || text === undefined) return '';
        return String(text).replace(/[&<>"']/g, ch => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
        ));
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = QueryFileManager;
}
