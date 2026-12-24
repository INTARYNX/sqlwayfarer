/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Query tool: runs free-form SQL against the currently selected database.
// Supports multiple result sets, row cap, cancellation and a persisted history.
class QueryManager {
    // Rows drawn in the grid. The extension caps what it fetches (200 000
    // rows), but the webview builds the whole table as one HTML string:
    // 200 000 rows x 10 columns is tens of megabytes of markup, which
    // freezes the tab and can take the renderer down with it. The data
    // itself is untouched - Copy and CSV export work on the full result
    // set, only the grid shows a prefix of it.
    static MAX_RENDERED_ROWS = 2000;
    static DEFAULT_COLUMN_WIDTH = 120;
    static SYNTAX_CHECK_DELAY_MS = 700;
    static SYNTAX_RETRY_MS = 35000;
    static MIN_COLUMN_WIDTH = 40;

    constructor() {
        this.runBtn = document.getElementById('runQueryBtn');
        this.estimatedPlanBtn = document.getElementById('estimatedPlanBtn');
        this.includeActualPlanToggle = document.getElementById('includeActualPlanToggle');
        this.sqlcmdModeToggle = document.getElementById('sqlcmdModeToggle');
        this.openPlanBtn = document.getElementById('openPlanFileBtn');
        this.queryGraphBtn = document.getElementById('queryGraphBtn');
        this.formatBtn = document.getElementById('formatQueryBtn');
        // SSMS-style "Include Actual Execution Plan" toggle (Ctrl+M) - when on,
        // Run Query also captures the real plan instead of needing a separate action.
        this.includeActualPlan = false;
        // SQLCMD mode is opt-in and off by default: it changes how script
        // text is interpreted (:setvar, $(var), :r, :on error), so it only
        // applies once the user turns it on for this page.
        this.sqlcmdMode = false;
        this.cancelBtn = document.getElementById('cancelQueryBtn');
        this.maxRowsSelect = document.getElementById('maxRowsSelect');
        this.historySelect = document.getElementById('queryHistorySelect');
        this.snippetsSelect = document.getElementById('querySnippetsSelect');
        this.input = window.SqlCodeMirror.attach(document.getElementById('queryInput'), {
            placeholder: 'SELECT TOP 100 * FROM ...'
        });
        this.status = document.getElementById('queryStatus');
        this.transactionBar = document.getElementById('queryTransaction');
        this.transactionText = document.getElementById('queryTransactionText');
        this.resultsContainer = document.getElementById('queryResultsContainer');
        this.formatSettings = { keywordCase: 'upper', tabWidth: 4, useTabs: false, linesBetweenQueries: 1 };
        vscode.postMessage({ command: 'getFormatSettings' });
        this.history = [];
        this.customSnippets = [];
        this.lastResultSets = [];
        this._gridState = [];
        // What each query tab is doing, see _runState().
        this._runStates = new Map();
        this.splitter = document.getElementById('querySplitter');
        this.autocomplete = new SqlAutocomplete(this.input);
        this.initEventListeners();
        this.initSplitter();
        vscode.postMessage({ command: 'getQueryHistory' });
        vscode.postMessage({ command: 'getSnippets' });
    }

    initEventListeners() {
        this.runBtn.addEventListener('click', () => this.runQuery());
        document.getElementById('queryCommitBtn').addEventListener('click', () => this.endTransaction('commit'));
        document.getElementById('queryRollbackBtn').addEventListener('click', () => this.endTransaction('rollback'));
        // "Line N" in an error message: delegated, the results are re-rendered.
        const onErrorLine = (e) => {
            const link = e.target.closest && e.target.closest('.error-line-link');
            if (!link) return;
            if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            this.goToErrorLine(link.dataset.line);
        };
        this.resultsContainer.addEventListener('click', onErrorLine);
        this.resultsContainer.addEventListener('keydown', onErrorLine);
        this.estimatedPlanBtn.addEventListener('click', () => this.runEstimatedPlan());
        this.includeActualPlanToggle.addEventListener('click', () => this.toggleIncludeActualPlan());
        if (this.sqlcmdModeToggle) this.sqlcmdModeToggle.addEventListener('click', () => this.toggleSqlcmdMode());
        if (this.openPlanBtn) this.openPlanBtn.addEventListener('click', () => this.openPlanFile());
        if (this.queryGraphBtn) {
            this.queryGraphBtn.addEventListener('click', () => this.showQueryGraph());
        }
        if (this.formatBtn) this.formatBtn.addEventListener('click', () => this.formatQuery());
        // Syntax check (the setting is the extension's, see setSyntaxEnabled): after a pause in typing.
        // The syntax check follows every change of the text, whoever made it:
        // a script loaded by the page has to be checked as well.
        this.input.addEventListener('content-changed', () => this.scheduleSyntaxCheck());
        this.cancelBtn.addEventListener('click', () => this.cancelQuery());
        this.historySelect.addEventListener('change', () => this.applyHistorySelection());
        this.snippetsSelect.addEventListener('change', () => this.applySnippetSelection());
        // No key is handled here: F5, Ctrl+Enter and the others are commands of VS
        // Code, see KeyboardShortcuts.
        // Ctrl+Click on an object name still jumps straight to its definition in
        // the Explorer; double-click opens a small menu instead (find it across
        // the whole instance, or jump to the Explorer the same way Ctrl+Click does).
        this.input.addEventListener('click', (e) => {
            if (e.ctrlKey || e.metaKey) this.goToDefinition();
        });
        this.input.addEventListener('dblclick', (e) => this.openObjectActionsMenu(e));
        // Tabs and Copy / CSV buttons are re-rendered with every result set: one
        // delegated listener on the container instead of per-element bindings.
        // Dragging the edge of a column header resizes it (double-click: back to automatic widths).
        this.resultsContainer.addEventListener('pointerdown', (e) => {
            const handle = e.target.closest('.rs-resizer');
            if (handle && e.button === 0) this.startColumnResize(handle, e);
        });
        this.resultsContainer.addEventListener('dblclick', (e) => {
            const handle = e.target.closest('.rs-resizer');
            if (!handle) return;
            const index = Number(handle.parentElement.dataset.rsIndex);
            if (this._gridState[index]) delete this._gridState[index].widths;
            this.rerenderResultTable(index);
        });
        this.resultsContainer.addEventListener('click', (e) => {
            // The handle belongs to the header, but a drag on it is not a sort.
            if (e.target.closest('.rs-resizer')) return;
            const tab = e.target.closest('button[data-rs-tab]');
            if (tab) {
                this.showResultSet(Number(tab.dataset.rsTab));
                return;
            }

            const th = e.target.closest('th[data-sort-col]');
            if (th) {
                this.sortResultSet(Number(th.dataset.rsIndex), th.dataset.sortCol);
                return;
            }

            const planSubtab = e.target.closest('button[data-plan-subtab]');
            if (planSubtab) {
                this.showPlanSubtab(planSubtab.dataset.planSubtab);
                return;
            }

            const planSortTh = e.target.closest('th[data-plan-sort-col]');
            if (planSortTh) {
                this.sortPlanOperations(planSortTh.dataset.planSortCol);
                return;
            }

            const planRow = e.target.closest('tr.plan-op-row');
            if (planRow) {
                this.syncPlanDiagramNode(Number(planRow.dataset.planRowPlan), planRow.dataset.planRowStatement, planRow.dataset.planRowNode);
                return;
            }

            const planFileBtn = e.target.closest('button[data-plan-file]');
            if (planFileBtn) {
                if (planFileBtn.dataset.planFile === 'save') this.savePlanFile();
                else if (planFileBtn.dataset.planFile === 'compare') this.comparePlanWithFile();
                return;
            }

            const button = e.target.closest('button[data-rs-action]');
            if (!button) return;
            const index = Number(button.dataset.rsIndex);
            const set = this.lastResultSets[index];
            if (!set) return;
            const action = button.dataset.rsAction;
            if (action === 'copy') this.copyResultSet(set);
            else if (action === 'json') this.exportResultSetJson(set, index);
            else if (action === 'temp') this.scriptAsTempTable(set, index);
            else if (action === 'columns') this.showColumnNames(set);
            else if (action === 'more') this.showMoreRows(index, button.dataset.rsAll === '1');
            else if (action === 'showColumns') this.showAllColumns(index);
            else if (action === 'csv') this.exportResultSetCsv(set, index);
        });

        // Double-click a cell: its value goes to the clipboard.
        this.resultsContainer.addEventListener('dblclick', (e) => {
            const cell = e.target.closest('td');
            if (!cell || !this.resultsContainer.contains(cell)) return;
            navigator.clipboard.writeText(cell.textContent).then(
                () => this.setStatus('Cell copied to clipboard.', 'success'),
                () => this.setStatus('Copy to clipboard failed.', 'error')
            );
        });

        // Separate listener (not delegated through the click one above) so
        // typing in a filter box never re-creates the box itself - only the
        // table wrap it sits next to gets rebuilt, see rerenderResultTable.
        this.resultsContainer.addEventListener('input', (e) => {
            const planFilter = e.target.closest('input[data-plan-filter]');
            if (planFilter) { this.filterPlanOperations(planFilter.value); return; }

            const input = e.target.closest('input[data-rs-filter]');
            if (!input) return;
            this.filterResultSet(Number(input.dataset.rsFilter), input.value);
        });

        // Another export format chosen from the "More formats..." menu.
        this.resultsContainer.addEventListener('change', (e) => {
            const select = e.target.closest('select[data-rs-export-format]');
            if (!select) return;
            const index = Number(select.dataset.rsExportFormat);
            const format = select.value;
            select.value = '';
            const set = this.lastResultSets[index];
            if (set && format) this.exportResultSetFile(set, index, format);
        });

        // Right-click: freeze/hide a column, or view/copy a cell value.
        this.resultsContainer.addEventListener('contextmenu', (e) => this.openResultsContextMenu(e));

        // Cell selection: click, Shift+click or drag a rectangle; the actions
        // bar shows Count, Sum and Avg of the numeric cells selected.
        this.resultsContainer.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            if (e.target.closest('.rs-resizer, button, input, select, th')) return;
            const td = e.target.closest('td[data-col-name]');
            const pane = td && td.closest('.rs-grid-pane');
            if (!td || !pane) return;
            const index = Number(pane.dataset.rsPane);
            const row = Number(td.dataset.rowIndex);
            if (!Number.isFinite(row)) return;
            this._cellDrag = { index };
            this.beginCellSelection(index, row, td.dataset.colName, e.shiftKey);
        });
        this.resultsContainer.addEventListener('pointermove', (e) => {
            if (!this._cellDrag) return;
            const td = e.target.closest ? e.target.closest('td[data-col-name]') : null;
            const pane = td && td.closest('.rs-grid-pane');
            if (!td || !pane || Number(pane.dataset.rsPane) !== this._cellDrag.index) return;
            const row = Number(td.dataset.rowIndex);
            if (Number.isFinite(row)) this.extendCellSelection(this._cellDrag.index, row, td.dataset.colName);
        });
        document.addEventListener('pointerup', () => { this._cellDrag = null; });
    }

    // Double-click on an object name: a menu instead of jumping straight to the
    // Explorer, since there are now two places to look an object up. Closed by
    // an outside click or Escape like every other popup menu - see
    // PopupMenuMethods._openPopupMenu, also reused as-is by InstanceTree.
    openObjectActionsMenu(event) {
        if (!this._resolveObjectUnderCaret() || !window.explorerManager) return;
        const items = [
            { label: 'Find in Instance', onClick: () => this.findInInstance() },
            { label: 'View definition in Explorer', onClick: () => this.goToDefinition() },
            { label: 'Close', separatorBefore: true, onClick: () => {} }
        ];
        window.explorerManager._openPopupMenu(this.input, items, { at: { x: event.clientX, y: event.clientY } });
    }

    // Resolve the identifier under the caret (alias-aware). Handles 1-part
    // (bare/aliased), 2-part (schema.object) and 3-part (database.schema.object)
    // identifiers - the last form points at another database on the same
    // connection and can't be found in appState.allObjects, which only holds
    // the currently selected database's objects.
    _resolveObjectUnderCaret() {
        const word = SqlAutocomplete.wordAt(this.input.value, this.input.selectionStart);
        if (!word) return null;

        const clean = word.replace(/[[\]]/g, '');
        const aliases = SqlAutocomplete.parseAliases(this.input.value);
        const resolved = aliases[clean.toLowerCase()] || clean;

        const parts = resolved.split('.').filter(Boolean);
        const name = parts[parts.length - 1];
        const schema = parts.length >= 2 ? parts[parts.length - 2] : null;
        const database = parts.length >= 3 ? parts[parts.length - 3] : null;
        return { clean, name, schema, database };
    }

    // Reveal the identifier under the caret in the Explorer.
    goToDefinition() {
        const ref = this._resolveObjectUnderCaret();
        if (!ref) return;
        const { clean, name, schema, database } = ref;

        if (database && database.toLowerCase() !== (appState.currentDatabase || '').toLowerCase()) {
            if (window.explorerManager) {
                window.explorerManager.revealExternalObject(database, schema || 'dbo', name, { newTab: true });
            } else {
                this.setStatus(`Can't resolve '${clean}' from here.`, 'error');
            }
            return;
        }

        const target = (schema ? `${schema}.${name}` : name).toLowerCase();
        const obj = (appState.allObjects || []).find(o =>
            o.qualified_name.toLowerCase() === target ||
            (o.object_name || '').toLowerCase() === target ||
            (o.name || '').toLowerCase() === target
        );

        if (obj && window.explorerManager) {
            window.explorerManager.revealObject(obj);
        } else {
            this.setStatus(`No table, view, procedure or function named '${clean}' in this database. (The triggers are in the Instance panel, under their table.)`, 'error');
        }
    }

    // Switches the Query tab's side panel to its Instance view and searches the
    // whole connection by name for the identifier under the caret - unlike
    // goToDefinition, not limited to the currently selected database.
    findInInstance() {
        const ref = this._resolveObjectUnderCaret();
        if (!ref || !window.instanceTree) return;

        if (window.queryFileManager) window.queryFileManager._setFilesPanel(true);
        window.instanceTree.setActive(true);
        window.instanceTree.filterInput.value = ref.name;
        window.instanceTree._onFilterChanged();
        window.instanceTree.filterInput.focus();
    }

    // Drag the bar between editor and results to resize the SQL input;
    // double-click resets to the default height. Resizes the wrapper, not the
    // editor itself - CodeMirror fills it via height:100% on its own.
    initSplitter() {
        const MIN_HEIGHT = 80;
        const wrap = this.input.parentElement;

        this.splitter.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const startY = e.clientY;
            const startHeight = wrap.offsetHeight;
            const section = wrap.parentElement;
            this.splitter.classList.add('dragging');
            document.body.style.userSelect = 'none';

            const onMove = (ev) => {
                // The results can go down to nothing: the bar (and the encoding
                // at its right) stays, with the two gaps of the section around it.
                const maxHeight = section.clientHeight - this.splitter.parentElement.offsetHeight - 24;
                const height = Math.min(Math.max(startHeight + ev.clientY - startY, MIN_HEIGHT), maxHeight);
                wrap.style.height = `${height}px`;
            };
            const onUp = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                this.splitter.classList.remove('dragging');
                document.body.style.userSelect = '';
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });

        this.splitter.addEventListener('dblclick', () => {
            wrap.style.height = ''; // back to the stylesheet's two thirds
        });
    }

    onObjectColumnsLoaded(message) {
        this.autocomplete.onColumnsLoaded(message.database, message.objectName, message.columns);
    }

    // Objects of a database other than the currently selected one, fetched on
    // demand for a "Database.Schema.Object" reference in the query editor.
    onAutocompleteObjectsLoaded(message) {
        this.autocomplete.onDatabaseObjectsLoaded(message.database, message.objects);
    }

    // A fresh connection may point at a different server - see SqlAutocomplete.onConnected.
    onConnected() {
        this.autocomplete.onConnected();
    }

    // The database the queries run on: the Explorer's, unless the schema is
    // read from another connection (then the "Run on" one, see SchemaSourceManager).
    targetDatabase() {
        return window.schemaSourceManager ? window.schemaSourceManager.targetDatabase() : appState.currentDatabase;
    }

    runsOnOtherConnection() {
        return !!(window.schemaSourceManager && window.schemaSourceManager.active);
    }

    // === One run state per query tab ===
    //
    // Each tab has its own session on the server: one can run while another is
    // idle or holds a transaction. The buttons and the transaction bar show the
    // state of the tab on screen.

    _activeTabKey() {
        return window.queryFileManager ? window.queryFileManager.activeTabId : null;
    }

    // The tab a message is about: the one it names, else the one on screen.
    _tabKeyOf(message) {
        return message && message.tabId != null ? message.tabId : this._activeTabKey();
    }

    _runState(key = this._activeTabKey()) {
        let state = this._runStates.get(key);
        if (!state) {
            state = { running: false, showCancel: false, lineOffset: 0, transactions: 0, used: false };
            this._runStates.set(key, state);
        }
        return state;
    }

    // True while the tab on screen waits for an answer.
    get isRunning() {
        return this._runState().running;
    }

    // Closing such a tab loses more than its text: the extension is asked first.
    tabHoldsWork(tabId) {
        const state = this._runStates.get(tabId);
        return !!state && (state.running || state.transactions > 0);
    }

    tabStatus(tabId) {
        const state = this._runStates.get(tabId);
        if (!state) return '';
        if (state.transactions > 0) return 'transaction';
        return state.running ? 'running' : '';
    }

    // The tab is gone: the extension closes the session it had.
    forgetTab(tabId) {
        const state = this._runStates.get(tabId);
        if (!state) return;
        this._runStates.delete(tabId);
        if (state.used) vscode.postMessage({ command: 'closeQueryTab', tabId });
    }

    // Another tab came on screen.
    onTabShown() {
        this._applyRunState();
        this._showTransactionBar();
    }

    // The target database changed: what can be run follows.
    refreshRunState() {
        this._applyRunState();
        if (this.targetDatabase() && /database to run on/.test(this.status.textContent)) this.setStatus('', '');
        if (window.domainManager) window.domainManager.scheduleHints();
    }

    // Called by ExplorerManager whenever the shared database selector changes
    onDatabaseChanged(database) {
        this.autocomplete.reset();
        const target = this.targetDatabase();
        this.runBtn.disabled = !target || this.isRunning;
        this.estimatedPlanBtn.disabled = !target || this.isRunning;
        this.includeActualPlanToggle.disabled = !target || this.isRunning;
        if (this.queryGraphBtn) this.queryGraphBtn.disabled = !database;
        if (window.domainManager) {
            window.domainManager.scheduleHints();
            window.domainManager.onDatabaseChanged();
        }
        if (!this.isRunning) {
            this.setStatus(target ? '' : (this.runsOnOtherConnection() ? 'Choose the database to run on ("Run on").' : 'Select a database above to run queries.'), '');
        }
    }

    // Run a given SQL string right away (used by the per-object "Top 10"
    // shortcut in Explorer). An editor that holds text is not overwritten: the
    // query goes to a new draft tab, an empty editor is reused.
    runQueryText(sql) {
        if (this.openScriptInNewTab && (this.input.value || '').trim()) this.openScriptInNewTab(sql);
        else this.input.value = sql;
        this.runQuery();
    }

    // Graph of the objects a query touches: the tables it reads, how they
    // are joined, and the tables reached through the procedures and functions
    // it calls.
    //
    // Two scopes, both reachable by a plain click:
    //   - text selected: the graph covers THAT query only - the one selected
    //     inside a buffer that holds several.
    //   - nothing selected: the graph covers the whole query of the buffer.
    showQueryGraph() {
        const text = this.input.value || '';
        const selection = this.getSelectedText();
        const useSelection = selection !== null;
        const sql = (useSelection ? selection : text).trim();

        if (!sql) {
            this.setStatus(useSelection
                ? 'Nothing to graph - the selection is empty.'
                : 'Nothing to graph - the editor is empty.', 'error');
            return;
        }
        if (window.footprintManager) {
            window.footprintManager.openQueryGraph(sql, { scope: useSelection ? 'selection' : 'buffer' });
        }
    }

    // The selected text, or null when there is no selection (or only
    // whitespace around the caret).
    getSelectedText() {
        const text = this.input.value || '';
        const start = this.input.selectionStart || 0;
        const end = this.input.selectionEnd || 0;
        if (end <= start) return null;
        const selected = text.slice(start, end);
        return selected.trim() ? selected : null;
    }

    // Current editor text - used by QueryFileManager to snapshot a sub-tab
    // before switching away from it.
    getEditorContent() {
        return this.input.value;
    }

    // Swap the editor's content when switching between Query sub-tabs - no
    // focus/caret/status side effects, unlike setQueryText below.
    loadEditorContent(text) {
        this.input.value = text;
        // Ctrl+Z must not bring back the text of the tab that was open before.
        if (typeof this.input.resetHistory === 'function') this.input.resetHistory();
        // Another text: what was underlined belongs to the previous one.
        if (typeof this.input.setDiagnostics === 'function') this.input.setDiagnostics([]);
        this._syntaxText = null;
        this.scheduleSyntaxCheck();
    }

    // Fill the editor without running (used by the Explorer script generator)
    setQueryText(sql) {
        // The user asked for this text: the drafts follow it like they follow
        // a typed text. setUserText is the editor's way of saying so - with a
        // plain <textarea> there is no such distinction, and the value setter
        // fires nothing.
        if (typeof this.input.setUserText === 'function') this.input.setUserText(sql);
        else this.input.value = sql;
        this.input.focus();
        this.input.setSelectionRange(0, 0);
        this.input.scrollTop = 0;
        this.setStatus('Script inserted - review and run when ready.', '');
        this.scheduleSyntaxCheck();
    }

    // What a run sends: the selected text when there is some, else the whole
    // editor (as SSMS does). offset: the lines the server counts start after the
    // lines above the text sent and the blank ones at its top.
    runSource() {
        const full = this.input.value || '';
        const selected = this.getSelectedText();
        if (selected === null) return { query: full.trim(), offset: QueryManager.leadingBlankLines(full), isSelection: false };
        const linesAbove = (full.slice(0, this.input.selectionStart).match(/\n/g) || []).length;
        return { query: selected.trim(), offset: linesAbove + QueryManager.leadingBlankLines(selected), isSelection: true };
    }

    // The single entry point for the Run button and its shortcuts. Whether
    // this also captures the actual execution plan (SET STATISTICS XML, an
    // extra plan recordset per statement) depends only on the toggle - same
    // model as SSMS's Ctrl+M, instead of a separate "run with plan" action.
    // own: a query that is not the text of the editor (a query shortcut). It runs as
    // it is, and its line numbers lead nowhere in the editor (offset null).
    runQuery(own = null) {
        const database = this.targetDatabase();
        const { query, offset, isSelection } = own === null ? this.runSource() : { query: own, offset: null, isSelection: false };
        const withPlan = this.includeActualPlan && own === null;
        const sqlcmdMode = this.sqlcmdMode && own === null;

        if (this.isRunning) return;
        if (!database) {
            this.setStatus(this.runsOnOtherConnection() ? 'Choose the database to run on first ("Run on").' : 'Select a database above first.', 'error');
            return;
        }
        if (!query) {
            this.setStatus('Enter a query first.', 'error');
            return;
        }

        const tabId = this._activeTabKey();
        Object.assign(this._runState(tabId), { lineOffset: offset, used: true });
        this.setRunning(true);
        this.toggleResults(true);
        this.setStatus(own !== null ? `Running ${own.length > 80 ? `${own.slice(0, 80)}…` : own}`
            : (withPlan ? 'Running with actual execution plan' : 'Running') + (sqlcmdMode ? ' in SQLCMD mode' : '') + (isSelection ? ' (selection)...' : '...'), '');
        this.setResultsHtml('<p class="placeholder-text">Running query...</p>');

        vscode.postMessage({
            command: withPlan ? 'getActualPlan' : 'executeQuery',
            database,
            query,
            maxRows: Number(this.maxRowsSelect.value),
            sqlcmdMode,
            filePath: this._activeFilePath(),
            tabId
        });
    }

    toggleIncludeActualPlan() {
        this.includeActualPlan = !this.includeActualPlan;
        this.showPlanToggle();
        // The key can be pressed with the button out of sight.
        if (!this.isRunning) this.setStatus(`Actual execution plan: ${this.includeActualPlan ? 'included in the next runs' : 'off'}.`, '');
    }

    showPlanToggle() {
        this.includeActualPlanToggle.classList.toggle('active', this.includeActualPlan);
        this.includeActualPlanToggle.title = KeyboardShortcuts.withKeys(this.includeActualPlan
            ? 'Include Actual Execution Plan: ON{query.actualPlan} - Run Query also captures the real plan'
            : 'Include Actual Execution Plan{query.actualPlan} - when on, Run Query also captures the real plan');
    }

    // === Shortcuts of the editor and of the results ===

    // A query shortcut (Alt+F1...): on the selection, or on the object under the caret
    // for the sp_help family. The text of the editor stays as it is.
    runQueryShortcut(sql) {
        let on = this.getSelectedText();
        if (on === null && KeyboardShortcuts.wantsObject(sql)) {
            const object = this._resolveObjectUnderCaret();
            if (object) on = [object.database, object.schema || (object.database ? 'dbo' : null), object.name].filter(Boolean).map(part => (/^[A-Za-z_][\w$#@]*$/.test(part) ? part : `[${part}]`)).join('.');
        }
        this.runQuery(KeyboardShortcuts.queryShortcutSql(sql, on));
    }

    // comment, uncomment, uppercase, lowercase, goToLine: see webview-build/sqlEditor.js.
    editText(name) {
        if (typeof this.input.editText === 'function') this.input.editText(name);
    }

    // Shows or hides the results; the editor takes the room. A run shows them again.
    toggleResults(visible = this.resultsHidden) {
        this.resultsHidden = !visible;
        this.input.closest('.query-section').classList.toggle('results-hidden', !visible);
    }

    // From the editor to the results, and back.
    switchPane() {
        const results = this.resultsContainer.querySelector('.result-scroll');
        if (this.resultsContainer.contains(document.activeElement) || !results) { this.input.focus(); return; }
        this.toggleResults(true);
        results.tabIndex = -1;
        results.focus();
    }

    // The objects are read again: what was created elsewhere is suggested.
    refreshAutocomplete() {
        this.autocomplete.onConnected();
        if (appState.currentDatabase) vscode.postMessage({ command: 'getObjects', database: appState.currentDatabase });
        this.setStatus('Autocompletion refreshed.', '');
    }

    // The syntax check asked for, whether the check while typing is on or not.
    parseQuery() {
        if (this.isRunning) return;
        if (!(this.input.value || '').trim()) { this.setStatus('Enter a query first.', 'error'); return; }
        this.setStatus('Checking the syntax...', '');
        this.requestSyntaxCheck(true, true);
    }

    _onParsed({ diagnostics = [], unavailable, message }) {
        const count = diagnostics.length;
        if (unavailable) this.setStatus(`The syntax could not be checked${message ? `: ${message}` : ''}.`, 'error');
        else if (count === 0) this.setStatus('No syntax error.', 'success');
        else this.setStatus(`${count} syntax error${count === 1 ? '' : 's'} - line ${diagnostics[0].line}: ${diagnostics[0].message}`, 'error');
        // The check while typing is off: its marks go with the next change of the text.
        this._parsedMarks = count > 0 && !this.syntaxEnabled;
    }

    toggleSqlcmdMode() { this.setSqlcmdMode(!this.sqlcmdMode); }

    setSqlcmdMode(on) {
        this.sqlcmdMode = on;
        this.sqlcmdModeToggle.classList.toggle('active', this.sqlcmdMode);
        this.sqlcmdModeToggle.title = this.sqlcmdMode
            ? 'SQLCMD mode: ON - :setvar and $(var), :r includes and :on error are processed before the script runs'
            : 'SQLCMD mode: OFF - off by default. When on, :setvar, $(var), :r and :on error are processed before the script runs';
    }

    // The file of the tab on screen (null for a draft); the extension resolves
    // relative :r paths from it.
    _activeFilePath() {
        const files = window.queryFileManager;
        return files && typeof files.activeTabFilePath === 'function' ? files.activeTabFilePath() : null;
    }

    // SET SHOWPLAN_XML ON never executes the query - just compiles and plans
    // it - so unlike the other two there's nothing to cancel here.
    runEstimatedPlan() {
        const database = this.targetDatabase();
        const { query, offset } = this.runSource();

        if (this.isRunning) return;
        if (!database) {
            this.setStatus(this.runsOnOtherConnection() ? 'Choose the database to run on first ("Run on").' : 'Select a database above first.', 'error');
            return;
        }
        if (!query) {
            this.setStatus('Enter a query first.', 'error');
            return;
        }

        const tabId = this._activeTabKey();
        Object.assign(this._runState(tabId), { lineOffset: offset, used: true });
        this.setRunning(true, false);
        this.toggleResults(true);
        this.setStatus('Generating estimated plan...', '');
        this.setResultsHtml('<p class="placeholder-text">Generating estimated plan...</p>');

        vscode.postMessage({
            command: 'getEstimatedPlan',
            database,
            query,
            sqlcmdMode: this.sqlcmdMode,
            filePath: this._activeFilePath(),
            tabId
        });
    }

    // Formats the selection, or the whole script. Leaves the text alone when it
    // cannot be parsed.
    // === Syntax check ===
    //
    // The text goes to the extension 700 ms after the last edit; SQL Server parses
    // it there (database/SyntaxChecker.js) and the errors come back as lines.

    setSyntaxEnabled(enabled) {
        this.syntaxEnabled = !!enabled;
        if (this.syntaxEnabled) this.scheduleSyntaxCheck(true);
        else this.clearSyntaxDiagnostics();
    }

    clearSyntaxDiagnostics() {
        clearTimeout(this._syntaxTimer);
        clearTimeout(this._syntaxRetryTimer);
        this._syntaxId = (this._syntaxId || 0) + 1; // an answer still on its way is for nothing
        this._syntaxText = null;
        if (typeof this.input.setDiagnostics === 'function') this.input.setDiagnostics([]);
    }

    scheduleSyntaxCheck(force = false) {
        if (this._parsedMarks) { this._parsedMarks = false; this.input.setDiagnostics([]); }
        if (!this.syntaxEnabled) return;
        clearTimeout(this._syntaxTimer);
        this._syntaxTimer = setTimeout(() => this.requestSyntaxCheck(force), QueryManager.SYNTAX_CHECK_DELAY_MS);
    }

    // asked: by the user (parseQuery), who gets the answer in the status line.
    requestSyntaxCheck(force, asked = false) {
        if (!(this.syntaxEnabled || asked) || typeof this.input.setDiagnostics !== 'function') return;
        const text = this.input.value;
        if (!text.trim()) { this.clearSyntaxDiagnostics(); return; }
        if (!force && text === this._syntaxText) return;
        this._syntaxText = text;
        this._syntaxId = (this._syntaxId || 0) + 1;
        this._syntaxAsked = asked;
        vscode.postMessage({ command: 'checkSyntax', requestId: this._syntaxId, text, asked });
    }

    onSyntaxResult(message) {
        // The answer of an older text, or for a text that has changed since: a newer check follows.
        if (message.requestId !== this._syntaxId || this.input.value !== this._syntaxText) return;
        if (this._syntaxAsked) this._onParsed(message);
        if (message.unavailable) {
            // No connection for the check right now: what is shown stays, and the
            // text is asked again once the extension has had its pause.
            const text = this._syntaxText;
            this._syntaxText = null;
            clearTimeout(this._syntaxRetryTimer);
            this._syntaxRetryTimer = setTimeout(() => { if (this.syntaxEnabled && this.input.value === text) this.requestSyntaxCheck(false); }, QueryManager.SYNTAX_RETRY_MS);
            return;
        }
        this.input.setDiagnostics(message.diagnostics || []);
    }

    // The sqlwayfarer.format.* settings arrive from the extension, live.
    setFormatSettings(settings) {
        const s = settings || {};
        this.formatSettings = {
            keywordCase: s.keywordCase === 'lower' ? 'lower' : 'upper',
            tabWidth: Number.isInteger(s.tabWidth) && s.tabWidth > 0 ? s.tabWidth : 4,
            useTabs: s.useTabs === true,
            linesBetweenQueries: Number.isInteger(s.linesBetweenQueries) && s.linesBetweenQueries >= 0 ? s.linesBetweenQueries : 1
        };
    }

    formatQuery() {
        if (typeof this.input.formatSql !== 'function') return;
        if (this.input.formatSql(this.formatSettings)) { this.setStatus('Formatted.', 'success'); this.scheduleSyntaxCheck(); }
        else this.setStatus('Could not format: the SQL could not be parsed. The text is unchanged.', 'error');
        this.input.focus();
    }

    cancelQuery() {
        if (!this.isRunning) return;
        this.setStatus('Cancelling...', '');
        vscode.postMessage({ command: 'cancelQuery', tabId: this._activeTabKey() });
    }

    // Toggle the Run/Cancel pair while a query (or plan request) is in flight.
    // showCancel is false for the estimated plan, which has nothing to cancel.
    setRunning(running, showCancel = true, tabId = this._activeTabKey()) {
        Object.assign(this._runState(tabId), { running, showCancel });
        this._applyRunState();
        this._showTabMarks();
    }

    _applyRunState() {
        const { running, showCancel } = this._runState();
        const target = this.targetDatabase();
        this.runBtn.disabled = running || !target;
        this.estimatedPlanBtn.disabled = running || !target;
        this.includeActualPlanToggle.disabled = running || !target;
        if (this.sqlcmdModeToggle) this.sqlcmdModeToggle.disabled = running || !target;
        this.cancelBtn.style.display = (running && showCancel) ? '' : 'none';
    }

    // The list of the open queries marks the ones that run or hold a transaction.
    _showTabMarks() {
        const files = window.queryFileManager;
        if (files && typeof files.showTabMarks === 'function') files.showTabMarks();
    }

    endTransaction(action) {
        vscode.postMessage({ command: 'endTransaction', action, tabId: this._activeTabKey() });
    }

    // The bar exists only while a transaction is open on the tab's session.
    onTransactionState(message) {
        const key = this._tabKeyOf(message);
        // The answer for a tab that has been closed meanwhile is for nothing.
        if (!this._tabExists(key)) return;
        const state = this._runState(key);
        state.transactions = Number(message.count) || 0;
        // Said until the next run of the tab: reconnecting does not bring it back.
        if (message.lost) state.transactionLost = true;
        else if (state.transactions > 0 || state.running) state.transactionLost = false;
        this._showTransactionBar();
        this._showTabMarks();
        if (message.error) this._inTab(key, () => { this.status.textContent = message.error; });
    }

    _showTransactionBar() {
        const { transactions: count, transactionLost: lost } = this._runState();
        this.transactionBar.hidden = count === 0 && !lost;
        this.transactionBar.classList.toggle('lost', !!lost && count === 0);
        this.transactionText.textContent = lost && count === 0 ? 'The open transaction was lost with the connection: the server rolled it back.' : count === 1 ? 'Transaction open' : `Transaction open (${count} levels)`;
    }

    // What separates the values of a CSV file (sqlwayfarer.results.csvSeparator).
    static csvSeparator = ',';

    // JSON.stringify's own form for a Date: "2008-04-30T00:00:00.000Z".
    // Always milliseconds, always the 'Z' suffix - so the shape is exact.
    static JSON_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

    setStatus(message, type) {
        this.status.textContent = message;
        this.status.className = 'query-status' + (type ? ` ${type}` : '');
    }

    // Regex-based instead of a DOM element: called once per cell, so it has to be cheap.
    escapeHtml(text) {
        if (text === null || text === undefined) return '';
        return String(text).replace(/[&<>"']/g, ch => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
        ));
    }
}

// The class is written in four files: this one (the editor, the run, the
// transaction), queryResultsGrid.js, queryFormatting.js and
// querySnippetsHistory.js. In the webview the three parts are loaded first as
// globals; under Node (the tests) there is no shared scope, so they are
// required. Their methods - and their static ones - become QueryManager's.
const queryManagerParts = (typeof module !== 'undefined' && module.exports)
    ? [require('./queryResultsGrid'), require('./queryFormatting'), require('./querySnippetsHistory')]
    : [QueryResultsMethods, QueryFormattingMethods, QuerySnippetsMethods];
for (const Part of queryManagerParts) {
    for (const name of Object.getOwnPropertyNames(Part.prototype)) {
        if (name !== 'constructor') Object.defineProperty(QueryManager.prototype, name, Object.getOwnPropertyDescriptor(Part.prototype, name));
    }
    for (const name of Object.getOwnPropertyNames(Part)) {
        if (!['length', 'name', 'prototype'].includes(name)) Object.defineProperty(QueryManager, name, Object.getOwnPropertyDescriptor(Part, name));
    }
}

// Allow unit tests to require() this file; in the webview `module` is undefined.
if (typeof module !== 'undefined' && module.exports) {
    // The parts refer to QueryManager by name, as the webview scripts do.
    globalThis.QueryManager = QueryManager;
    module.exports = QueryManager;
}
