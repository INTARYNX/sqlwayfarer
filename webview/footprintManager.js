'use strict';

// "Table footprint" view for a procedure/function/view. Three tabs:
//   - Graph : proc-centric footprint (reads/writes + trigger cascade), Cytoscape.
//   - Schema: pure relational ER of the footprint tables (PK/FK), Cytoscape.
//   - Tables: lean per-table doc (columns, PK/FK, descriptions), HTML.
// The heavy analysis is server-side; the doc for Schema/Tables is fetched lazily
// on first switch. Cytoscape + dagre are vendored locally.
class FootprintManager {
    constructor() {
        this.overlay = document.getElementById('writeFootprintOverlay');
        this.titleEl = document.getElementById('writeFootprintTitle');
        this.graphEl = document.getElementById('writeFootprintGraph');
        this.metaEl = document.getElementById('writeFootprintMeta');
        this.schemaEl = document.getElementById('footprintSchemaGraph');
        this.schemaMetaEl = document.getElementById('footprintSchemaMeta');
        this.expandBtn = document.getElementById('footprintExpandBtn');
        this.expandDepthInput = document.getElementById('footprintExpandDepth');
        this.tablesSearchInput = document.getElementById('footprintTablesSearch');
        this.tablesListEl = document.getElementById('footprintTablesList');
        this.tablesTabsEl = document.querySelector('#footprintTablesPanel .fp-tables-tabs');
        this.maximizeBtn = document.getElementById('footprintMaximizeBtn');
        this.exportStatusEl = document.getElementById('footprintExportStatus');
        this.schemaHistoryBackBtn = document.getElementById('footprintSchemaHistoryBack');
        this.schemaHistoryForwardBtn = document.getElementById('footprintSchemaHistoryForward');
        this.docEl = document.getElementById('footprintTablesDoc');
        this.docSearchInput = document.getElementById('footprintTablesDocSearch');
        this.docCountEl = document.getElementById('footprintTablesDocCount');
        this.emptyEl = document.getElementById('footprintEmpty');
        this.legendEl = document.getElementById('footprintLegend');
        this.queryLegendEl = document.getElementById('queryGraphLegend');
        this._mode = 'footprint';

        this._cy = null;
        this._schemaCy = null;
        // Which layout placed the tables of the Schema tab: 'elk', or 'dagre'
        // when the ELK engine could not be loaded.
        this._schemaLayoutEngine = null;
        this._registered = false;
        this._showReads = true;
        this._activeTab = 'graph';
        this._fp = null;
        this._doc = null;
        this._docByName = {};
        this._docRequested = false;
        // The tables whose doc the open analysis asked for: an answer about
        // other tables is not merged into it (the user opened another object
        // while the answer was coming) - see _fetchDoc / onDocResult.
        this._docRequestedNames = new Set();
        // The object the open analysis is about: the answer of another one is
        // not shown (the user opened another object meanwhile) - see onResult.
        this._footprintObject = null;
        // The query graph: the SQL it is about, the request that is in flight,
        // and the one that waits for it. The host does not send the SQL back
        // with the answer, so only one request is in flight at a time - see
        // _requestQueryGraph / onQueryGraphResult.
        this._queryGraphSql = null;
        this._queryGraphInFlight = null;
        this._queryGraphPending = null;
        // Tables Expand (global or per-table "+1 level") has brought in so
        // far - accumulates across calls, never replaced wholesale (see
        // _mergeRelated), so an earlier find survives a later Expand.
        this._related = [];
        this._expandRequested = false;
        // The table the Schema tab is focused on, and the tables that were
        // just added around it: set when "Add adjacent tables (+1 level)" is
        // used, so the pane keeps the table that was acted on in view
        // instead of jumping back to the whole graph - see _applySchemaFocus.
        this._schemaFocus = null;
        // Tables the user picked by hand through the tables panel.
        this._manual = [];
        // Schema tab undo/redo: each entry snapshots what was shown (related +
        // manual tables, their resolved FK relationships) and, once its layout
        // has settled, the Cytoscape node positions + pan/zoom - so going back
        // or forward (see _goToSchemaHistory) is instant, with no ELK pass and
        // no relationships round trip. Pushed only on an actual change (Expand,
        // per-table expand, Add table, Remove) - see _pushSchemaHistory. Like a
        // browser's history: a new action past the current position discards
        // whatever was ahead of it.
        this._schemaHistory = [];
        this._schemaHistoryIndex = -1;
        // The history entry a layout run in flight should land its result
        // into, if it's still the current one once it resolves (the user
        // may have navigated history meanwhile) - see _layoutSchema /
        // _captureLayoutSnapshot. Safe as a single field: there is only ever
        // one live Cytoscape instance, and any new one invalidates whatever
        // was running before it (the _schemaCy !== cy checks in
        // _layoutSchema), so requests can never actually overlap here.
        this._pendingLayoutEntry = null;
        // getRelationshipsAmong requests in flight, keyed by the id each was
        // sent with - see _refreshRelationships / onRelationshipsAmongResult.
        // A map, not a single field: onDidReceiveMessage never awaits one
        // handler before starting the next, so two of these (Expand, then
        // Add table, before the first round trip returns) can resolve out
        // of order. A single "pending entry" pointer would have the second
        // request's response steal the first's slot, and the first entry's
        // own result - landing later - would then be silently dropped: it
        // would stay cached with no relationships at all, or get applied to
        // the wrong entry. Keying by request id lets each response find the
        // entry it actually belongs to, whatever order they come back in.
        this._relationshipsRequestSeq = 0;
        this._relationshipsRequests = new Map();
        // The authoritative FK graph among the whole set currently shown
        // (seed + related + manual) - null until the first Expand/Add/
        // per-table expand asks for it; _fp.relationships (seed-only, already
        // correct and free of a round trip) is used until then. See
        // _refreshRelationships / onRelationshipsAmongResult / _renderSchema.
        this._relationships = null;
        // Schema tab node labels: keys only (default, compact) or every column.
        this._schemaAllColumns = false;
        // The tables panel's three lists: the tables the schema shows, the
        // ones the database's code uses most (a proposal - the user is the
        // one who adds them), and the rest of the database. The two lists
        // that need the host are asked for once per database - see
        // _requestPanelData.
        this._panelTab = 'shown';
        this._catalog = null;
        this._catalogByName = new Map();
        this._catalogError = '';
        this._frequent = null;
        this._frequentAvailable = false;
        this._frequentError = '';
        this._panelDataDatabase = null;
        // True from open()/openQueryGraph() to close(). The overlay itself
        // keeps the 'visible' class the whole time - it belongs to whichever
        // app tab opened it (see _attachToTab) and is hidden/shown by that
        // tab's own display:none, same as everything else in it, not by
        // toggling 'visible' on tab switches.
        this._open = false;
        // Which query tab / Explorer object tab the open analysis came from,
        // if any - see open()/openQueryGraph() and onQueryTabClosed/
        // onObjectTabClosed: closing that specific tab closes this popup too,
        // instead of leaving it open on top of whatever replaced it.
        this._ownerQueryTabId = null;
        this._ownerObjectTabId = null;

        // The Query tab's own left panel (Files/Instance) can be resized (its
        // splitter) or toggled while the popup is open - keeps --fp-left-offset
        // (see _updateLeftOffset) live instead of frozen at whatever it was
        // when the popup opened.
        const filesPanel = document.querySelector('.sql-files-panel');
        if (filesPanel && window.ResizeObserver) {
            new ResizeObserver(() => { if (this._open) this._updateLeftOffset(); }).observe(filesPanel);
        }

        this.showReadsChk = document.getElementById('footprintShowReads');
        if (this.showReadsChk) this.showReadsChk.addEventListener('change', () => {
            this._showReads = this.showReadsChk.checked;
            this._applyReadsVisibility();
        });

        // The functions a module reads are often as many as its tables, bigger, and joined to nothing:
        // the schema starts with the tables.
        this.schemaFunctionsChk = document.getElementById('footprintSchemaFunctions');
        if (this.schemaFunctionsChk) this.schemaFunctionsChk.addEventListener('change', () => {
            this._schemaFocus = null;
            for (const entry of this._schemaHistory) entry.positions = null;
            this._renderSchema();
        });
        this.schemaAllColumnsChk = document.getElementById('footprintSchemaAllColumns');
        if (this.schemaAllColumnsChk) this.schemaAllColumnsChk.addEventListener('change', () => {
            this._schemaAllColumns = this.schemaAllColumnsChk.checked;
            // Every cached layout was sized for the old label text - stale for
            // every entry, not just the current one (see _captureLayoutSnapshot);
            // each is relaid out lazily, the next time it's visited.
            for (const entry of this._schemaHistory) entry.positions = null;
            this._renderSchema();
        });

        if (this.expandBtn) this.expandBtn.addEventListener('click', () => this._expandRelated());
        if (this.tablesSearchInput) this.tablesSearchInput.addEventListener('input', () => this._renderTablesPanel());
        if (this.docSearchInput) this.docSearchInput.addEventListener('input', () => this._renderTablesDoc());
        // The three lists of the panel: the tables on screen, the ones the
        // code uses most, and the rest of the database.
        if (this.tablesTabsEl) {
            this.tablesTabsEl.querySelectorAll('.fp-tables-tab').forEach(btn => {
                btn.addEventListener('click', () => this._setPanelTab(btn.dataset.fpltab));
            });
        }
        this._updateSearchPlaceholder();
        if (this.maximizeBtn) this.maximizeBtn.addEventListener('click', () => this._toggleMaximize());

        this.overlay.querySelectorAll('.fp-tab').forEach(btn => {
            btn.addEventListener('click', () => this.switchTab(btn.dataset.fptab));
        });

        // One delegated listener covers both panes' zoom toolbars.
        this.overlay.addEventListener('click', (e) => {
            const btn = e.target.closest('.graph-zoom-btn');
            if (btn) this._graphZoomAction(btn.closest('.graph-zoom-controls').dataset.for, btn.dataset.zoomAction);
        });

        // The user takes the Schema tab's view into their own hands (a pan
        // or a zoom of the pane): the focused table is let go, so the next
        // redraw does not pull the pane back to it.
        if (this.schemaEl) {
            this.schemaEl.addEventListener('wheel', () => { this._schemaFocus = null; }, { passive: true });
            this.schemaEl.addEventListener('mousedown', () => { this._schemaFocus = null; });
        }

        document.getElementById('writeFootprintCloseBtn').addEventListener('click', () => this.close());
        // Stays open until explicitly closed (the × button or Escape) - a
        // stray click outside it (easy to do on a full-window graph) must
        // not lose the analysis. Escape only applies while it is actually on
        // screen (its tab is the active one), not just conceptually open.
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this._isShown()) this.close();
        });
    }

    // True once open()/openQueryGraph() moved the overlay into its owning
    // tab (see _attachToTab) and that tab is the one actually on screen -
    // 'visible' alone isn't enough, since the class stays on while another
    // app tab hides the overlay along with the rest of its owning tab.
    _isShown() {
        return this.overlay.classList.contains('visible') && this.overlay.getClientRects().length > 0;
    }

    // The modal belongs to whichever app tab opened it (Explorer for the
    // write footprint, Query for the query graph) - moving it there lets the
    // app's own per-tab display:none hide/show it along with the rest of
    // that tab, instead of a one-off tab-aware show/hide of its own.
    _attachToTab(tabId) {
        const container = document.getElementById(tabId);
        if (container && this.overlay.parentElement !== container) container.appendChild(this.overlay);
    }

    _ensureRegistered() {
        if (!this._registered && window.cytoscape && window.cytoscapeDagre) {
            window.cytoscape.use(window.cytoscapeDagre);
            this._registered = true;
        }
        return this._registered;
    }

    open(objectName) {
        if (!appState.currentDatabase) return;
        this._attachToTab('explorerTab');
        // Tied to the Explorer object tab it came from - see onObjectTabClosed.
        this._ownerObjectTabId = window.explorerManager ? window.explorerManager._activeObjectTabId : null;
        this._showReads = true;
        if (this.showReadsChk) this.showReadsChk.checked = true;
        this._schemaAllColumns = false;
        if (this.schemaAllColumnsChk) this.schemaAllColumnsChk.checked = false;
        if (this.schemaFunctionsChk) this.schemaFunctionsChk.checked = false;
        this._fp = null;
        this._doc = null;
        this._docByName = {};
        this._docRequested = false;
        this._docRequestedNames = new Set();
        if (this.docSearchInput) this.docSearchInput.value = '';
        if (this.docCountEl) this.docCountEl.textContent = '';
        this._footprintObject = objectName;
        this._resetRelated();
        this._destroyGraphs();
        this.schemaEl.innerHTML = '';
        this.docEl.innerHTML = '';
        this._showTabs();
        this.switchTab('graph', true);

        this._mode = 'footprint';
        this.overlay.classList.remove('fp-query-mode');
        this._setLegend('footprint');

        this.titleEl.textContent = `Table footprint — ${objectName}`;
        this.metaEl.textContent = 'Analyzing…';
        this.graphEl.innerHTML = '';
        this._open = true;
        this.overlay.classList.add('visible');
        this._setMaximized(true);
        vscode.postMessage({ command: 'getWriteFootprint', database: appState.currentDatabase, objectName });
    }

    // === Query graph (the same overlay, fed with the graph of a query) ===

    openQueryGraph(sql, options = {}) {
        if (!appState.currentDatabase) return;
        this._attachToTab('queryTab');
        // Tied to the query tab it came from - see onQueryTabClosed.
        this._ownerQueryTabId = window.queryFileManager ? window.queryFileManager.activeTabId : null;
        this._schemaAllColumns = false;
        if (this.schemaAllColumnsChk) this.schemaAllColumnsChk.checked = false;
        if (this.schemaFunctionsChk) this.schemaFunctionsChk.checked = false;
        this._fp = null;
        this._doc = null;
        this._docByName = {};
        this._docRequested = false;
        this._docRequestedNames = new Set();
        if (this.docSearchInput) this.docSearchInput.value = '';
        if (this.docCountEl) this.docCountEl.textContent = '';
        this._queryGraphSql = sql;
        this._queryGraphPending = null;
        this._resetRelated();
        this._destroyGraphs();
        this.schemaEl.innerHTML = '';
        this.docEl.innerHTML = '';
        this._showTabs();
        this.switchTab('graph', true);

        this._mode = 'query';
        this.overlay.classList.add('fp-query-mode');
        this._setLegend('query');

        // The graph covers the selected query or the whole buffer - the title
        // says which, so the scope is never a guess.
        const scope = options && options.scope === 'selection' ? 'selection' : 'buffer';
        this.titleEl.textContent = scope === 'selection'
            ? 'Query graph — selected query'
            : 'Query graph — whole query';
        this.metaEl.textContent = 'Analyzing…';
        this.graphEl.innerHTML = '';
        this._open = true;
        this.overlay.classList.add('visible');
        this._setMaximized(true);
        this._requestQueryGraph(sql);
    }

    // One query graph at a time: the host does not send the SQL back with the
    // answer, so a second request waits for the first one to come back - the
    // answer of a request that has been superseded is dropped, and the graph
    // on screen is always the one of the query that is open.
    _requestQueryGraph(sql) {
        if (this._queryGraphInFlight !== null) {
            this._queryGraphPending = sql;
            return;
        }
        this._queryGraphInFlight = sql;
        vscode.postMessage({ command: 'getQueryGraph', database: appState.currentDatabase, sql });
    }

    onQueryGraphResult(message) {
        this._queryGraphInFlight = null;
        const pending = this._queryGraphPending;
        this._queryGraphPending = null;
        // Another query was asked for while this one was running: this answer
        // is of the query that is not open any more.
        if (pending !== null) {
            this._requestQueryGraph(pending);
            return;
        }
        if (!this._open) return;
        if (!message.success) {
            const text = message.message || 'Analysis failed.';
            this.metaEl.textContent = text;
            this._showEmpty(text);
            return;
        }
        // The Schema and Tables tabs work on the same shape as the footprint.
        this._fp = message.graph;
        this._showTabs();
        this.renderQueryGraph(this._fp);
        if (this._activeTab === 'schema') this._showSchema();
        else if (this._activeTab === 'tables') this._showTables();
    }

    renderQueryGraph(graph) {
        const tables = (graph && graph.tables) || [];
        if (!this._ensureRegistered()) { this.metaEl.textContent = 'Graph library failed to load.'; return; }
        if (tables.length === 0) {
            this.metaEl.innerHTML = '';
            this._showEmpty(graph && graph.parseFailed
                ? 'The query could not be parsed - nothing to graph.'
                : 'No table found in this query - nothing to show.');
            return;
        }

        const elements = [];
        const ids = new Map();
        for (const t of tables) {
            const id = `q::${t.qualifiedName}`;
            ids.set(t.qualifiedName, id);
            // A table reached through a procedure or a function is shown apart:
            // the query does not read it directly.
            const via = (t.via && t.via.length) ? t.via.join(' > ') : '';
            elements.push({
                data: {
                    id, name: t.qualifiedName, qname: t.qualifiedName, kind: t.access === 'via-code' ? 'via-code' : 'direct',
                    label: via ? `${t.qualifiedName}\nvia ${via}` : t.qualifiedName
                }
            });
        }
        for (const j of (graph.joins || [])) {
            const source = ids.get(j.from);
            const target = ids.get(j.to);
            if (!source || !target) continue;
            elements.push({
                data: {
                    id: `qj::${j.from}::${j.to}::${j.condition}`,
                    source, target, edge: 'join', label: j.condition,
                    confident: j.confident === false ? 0 : 1
                }
            });
        }

        if (this._cy) { this._cy.destroy(); this._cy = null; }
        this._cy = window.cytoscape({
            container: this.graphEl, elements, wheelSensitivity: 1, minZoom: 0.2, maxZoom: 3,
            boxSelectionEnabled: true,
            style: FootprintManager._queryGraphStyle(),
            // The tables are far enough apart for the condition written on the
            // line between them: a gap that is too short hides it behind the nodes.
            layout: { name: 'dagre', rankDir: 'LR', nodeSep: 40, rankSep: Math.max(90, FootprintManager._joinLabelWidth(graph.joins || []) + 40), animate: false }
        });
        this._cy.on('cxttap', 'node', (evt) => this._openGraphContextMenu(this._cy, evt));
        // A double click opens the table in the Explorer (a single click only
        // selects it, to move or read it): cytoscape has no double click event,
        // two taps on the same node in a row are one.
        let lastTap = { id: null, at: 0 };
        this._cy.on('tap', 'node', (evt) => {
            const now = Date.now();
            const id = evt.target.id();
            if (lastTap.id === id && now - lastTap.at < 400) {
                lastTap = { id: null, at: 0 };
                this._revealTable(evt.target.data('name'));
            } else {
                lastTap = { id, at: now };
            }
        });
        this._fitCapped(this._cy, this._cy.elements(), 30);
        this._renderQueryMeta(graph);
    }

    // The width the longest join condition takes on a line (9 px text, wrapped at
    // JOIN_LABEL_MAX_WIDTH).
    static _joinLabelWidth(joins) {
        const context = document.createElement('canvas').getContext('2d');
        let widest = 0;
        for (const join of joins) {
            const text = String(join.condition || '');
            const width = context ? (context.font = '9px sans-serif', context.measureText(text).width) : text.length * 5.5;
            widest = Math.max(widest, width);
        }
        return Math.min(widest, FootprintManager.JOIN_LABEL_MAX_WIDTH);
    }

    _renderQueryMeta(graph) {
        const joins = (graph.joins || []).length;
        const direct = (graph.tables || []).filter(t => t.access !== 'via-code').length;
        const viaCode = (graph.tables || []).length - direct;
        const parts = [`${direct} table${direct === 1 ? '' : 's'} read`, `${joins} join${joins === 1 ? '' : 's'}`];
        if (viaCode) parts.push(`${viaCode} via code`);
        if (graph.unresolved && graph.unresolved.length) parts.push(`${graph.unresolved.length} unresolved`);
        if (graph.truncated) parts.push('depth-limited');

        this.metaEl.innerHTML = '';
        const summary = document.createElement('div');
        summary.className = 'footprint-summary';
        summary.textContent = parts.join(' · ');
        const caveat = document.createElement('div');
        caveat.className = 'footprint-caveat';
        caveat.textContent = 'Static analysis — dynamic SQL is not followed; a dashed edge is a join whose condition does not qualify its columns.';
        this.metaEl.appendChild(summary);
        this.metaEl.appendChild(caveat);
    }

    // The footprint and the query graph do not show the same things: each
    // mode has its own legend.
    _setLegend(mode) {
        if (this.legendEl) this.legendEl.style.display = mode === 'query' ? 'none' : '';
        if (this.queryLegendEl) this.queryLegendEl.style.display = mode === 'query' ? '' : 'none';
    }

    close() {
        this._open = false;
        this.overlay.classList.remove('visible');
        this._destroyGraphs();
    }

    // Hooked from QueryFileManager._removeTab: a Query graph belongs to the
    // query tab it was opened from, not to the Query app tab in general -
    // closing that specific tab closes the popup along with it.
    onQueryTabClosed(id) {
        if (this._open && this._mode === 'query' && this._ownerQueryTabId === id) this.close();
    }

    // Hooked from QueryFileManager.render: over the text of another query, the graph would hide what
    // is being edited. It comes back with its own tab.
    onQueryTabShown(id) {
        if (!this._open || this._mode !== 'query' || this._ownerQueryTabId === null) return;
        const shown = this._ownerQueryTabId === id;
        if (shown === this.overlay.classList.contains('visible')) return;
        this.overlay.classList.toggle('visible', shown);
        if (shown) this.onAppTabChanged('query');
    }

    // Hooked from ExplorerManager.closeObjectTab: same as onQueryTabClosed,
    // for a Table footprint and the Explorer object tab it came from.
    onObjectTabClosed(id) {
        if (this._open && this._mode === 'footprint' && this._ownerObjectTabId === id) this.close();
    }

    // Hooked from TabManager.switchTab on every app tab change. Showing and
    // hiding the modal along with the rest of its owning tab is automatic
    // (see _attachToTab) - the only thing left to do here is fix up the
    // cytoscape instances once that tab is the one actually on screen again,
    // since their container had zero size while hidden behind another tab.
    onAppTabChanged(tabName) {
        if (!this._open) return;
        const owner = this._mode === 'footprint' ? 'explorer' : 'query';
        if (tabName !== owner) return;
        [this._cy, this._schemaCy].forEach(cy => { if (cy) { cy.resize(); this._fitCapped(cy, undefined, 30); } });
    }

    // The analysis has nothing to show: the tabs are hidden and a message
    // says why. A tab bar whose three tabs are all empty (or stuck on a
    // "Loading..." that never ends) is worse than a plain message.
    _showEmpty(message) {
        const tabs = this.overlay.querySelector('.footprint-tabs');
        if (tabs) tabs.hidden = true;
        this.overlay.querySelectorAll('.fp-panel').forEach(p => p.classList.remove('active'));
        if (this.emptyEl) {
            this.emptyEl.textContent = message;
            this.emptyEl.hidden = false;
        }
    }

    // The tabs are back: the modal shows what it has.
    _showTabs() {
        const tabs = this.overlay.querySelector('.footprint-tabs');
        if (tabs) tabs.hidden = false;
        if (this.emptyEl) this.emptyEl.hidden = true;
        this.overlay.querySelectorAll('.fp-panel').forEach(p => p.classList.toggle('active', p.dataset.fppanel === this._activeTab));
    }

    _destroyGraphs() {
        if (this._cy) { this._cy.destroy(); this._cy = null; }
        if (this._schemaCy) { this._schemaCy.destroy(); this._schemaCy = null; }
        this._setSchemaPending(false);
    }

    switchTab(name, silent) {
        this._activeTab = name;
        this.overlay.querySelectorAll('.fp-tab').forEach(b => b.classList.toggle('active', b.dataset.fptab === name));
        this.overlay.querySelectorAll('.fp-panel').forEach(p => p.classList.toggle('active', p.dataset.fppanel === name));
        if (silent) return;
        if (name === 'graph') { if (this._cy) { this._cy.resize(); this._fitCapped(this._cy, this._cy.elements(':visible'), 30); } }
        else if (name === 'schema') { this._showSchema(); }
        else if (name === 'tables') { this._showTables(); }
    }

    // === Graph tab (footprint) ===

    onResult(message) {
        if (!this._open) return;
        // The answer of another object is not shown: the user opened another
        // one while the analysis was running.
        if (this._footprintObject && message.objectName && message.objectName !== this._footprintObject) return;
        if (!message.success) {
            const text = message.message || 'Analysis failed.';
            this.metaEl.textContent = text;
            this._showEmpty(text);
            return;
        }
        this._fp = message.footprint;
        this._showTabs();
        if (window.footprintProof && this._fp.target) window.footprintProof.show(appState.currentDatabase, this._fp);
        this.renderGraph(this._fp);
        // If the user is already on Schema/Tables, populate it now that data exists.
        if (this._activeTab === 'schema') this._showSchema();
        else if (this._activeTab === 'tables') this._showTables();
    }

    // The index of another database was built (or could not be): the
    // analysis runs again, so the references to that database are resolved
    // and what they reach shows up.
    onIndexBuilt(message) {
        if (!this._open) return;
        if (!message.success) {
            this._setIndexStatus(`The index of ${message.database || 'that database'} could not be built: ${message.message || 'unknown error'}`);
            return;
        }
        this._setIndexStatus(`The index of ${message.database} is built - the analysis runs again.`);
        // Only the footprint of an object can be run again: the query graph
        // is built from the text of the editor, not from an index.
        if (this._mode !== 'footprint' || !this._fp || !this._fp.target) return;
        this._footprintObject = this._fp.target.qualifiedName;
        vscode.postMessage({
            command: 'getWriteFootprint',
            database: appState.currentDatabase,
            objectName: this._fp.target.qualifiedName
        });
    }

    // The index of another database is being built: what it is doing.
    onIndexProgress(message) {
        if (!this._open) return;
        const done = message.current || 0;
        const total = message.total || 0;
        const percent = typeof message.progress === 'number' ? `${message.progress}% ` : '';
        this._setIndexStatus(`Indexing ${message.database}… ${percent}${total ? `(${done}/${total})` : ''}`);
    }

    // What the index of another database is doing, said under the graph.
    _setIndexStatus(text) {
        if (!this.metaEl) return;
        let status = null;
        if (this.metaEl.querySelector) status = this.metaEl.querySelector('.footprint-index-status');
        if (!status) {
            status = document.createElement('div');
            status.className = 'footprint-index-status';
            this.metaEl.appendChild(status);
        }
        status.textContent = text || '';
        status.hidden = !text;
    }

    renderGraph(fp) {
        if (!fp || !fp.found) {
            this.metaEl.textContent = 'Object not found in the index.';
            this._showEmpty('This object is not in the dependency index of the database, so there is nothing to show.');
            return;
        }
        if (!this._ensureRegistered()) { this.metaEl.textContent = 'Graph library failed to load.'; return; }

        const targetId = `obj::${fp.target.qualifiedName}`;
        const elements = [{ data: { id: targetId, label: fp.target.qualifiedName, qname: fp.target.qualifiedName, kind: 'target' } }];

        const counts = { write: 0, read: 0, trigger: 0, queue: 0, cascade: 0, history: 0, check: 0, possible: 0, conditional: 0 };
        // A message sent through Service Broker: the queue stands between the object and what the
        // procedure it starts writes.
        for (const message of fp.messages || []) {
            const id = `tbl::${message.queue}`;
            elements.push({ data: { id, label: `✉ ${message.queue}${message.procedure ? '' : '\n(starts nothing)'}`, qname: message.queue, kind: 'queue', objKind: 'queue', conditional: !message.sure } });
            elements.push({ data: { id: `msg::${message.queue}`, source: message.from && fp.tables.some(t => t.qualifiedName === message.from) ? `tbl::${message.from}` : targetId, target: id, edge: 'message', label: 'SEND' } });
        }
        const onGraph = new Set([...fp.tables.map(t => t.qualifiedName), ...(fp.messages || []).map(message => message.queue)]);
        for (const t of fp.tables) {
            let kind;
            if (t.access === 'possible') { kind = 'possible'; counts.possible++; }
            else if (t.viaTriggerOnly) { kind = 'trigger'; counts[FootprintManager._reachedBy(t.viaTriggerFrom)]++; }
            else if (t.access === 'write') { kind = 'write'; counts.write++; }
            else { kind = 'read'; counts.read++; }
            if (t.conditional) counts.conditional++;
            elements.push({ data: { id: `tbl::${t.qualifiedName}`, label: t.qualifiedName, qname: t.qualifiedName, kind, objKind: t.kind || 'table', isExternal: !!t.database, database: t.database || null, conditional: !!t.conditional } });

            if (kind === 'possible') {
                elements.push({ data: { id: `acc::${t.qualifiedName}`, source: targetId, target: `tbl::${t.qualifiedName}`, edge: 'access-possible' } });
            } else if (kind === 'trigger') {
                // Edge from the table whose write actually fired the trigger (not
                // from the analyzed object) so the graph shows *why* this table is
                // here, labelled with the trigger itself instead of leaving it
                // floating with no visible cause.
                // Not every cause is on the graph: a view behind its INSTEAD OF trigger, the database itself.
                const from = t.viaTriggerFrom && onGraph.has(t.viaTriggerFrom.table) ? `tbl::${t.viaTriggerFrom.table}` : targetId;
                const label = t.viaTriggerFrom ? FootprintManager._shortName(t.viaTriggerFrom.trigger) : '';
                elements.push({ data: { id: `acc::${t.qualifiedName}`, source: from, target: `tbl::${t.qualifiedName}`, edge: 'access-trigger', label } });
            } else {
                elements.push({ data: { id: `acc::${t.qualifiedName}`, source: targetId, target: `tbl::${t.qualifiedName}`,
                    edge: t.access === 'write' ? 'access-write' : 'access-read' } });
                const also = t.alsoVia;
                if (also && also.table !== t.qualifiedName && onGraph.has(also.table)) {
                    elements.push({ data: { id: `also::${t.qualifiedName}`, source: `tbl::${also.table}`, target: `tbl::${t.qualifiedName}`, edge: 'access-trigger', label: FootprintManager._shortName(also.trigger) } });
                }
            }
        }
        for (const rel of fp.relationships || []) {
            elements.push({ data: { id: `fk::${rel.fkName}::${rel.fromTable}::${rel.toTable}`,
                source: `tbl::${rel.fromTable}`, target: `tbl::${rel.toTable}`, edge: 'fk' } });
        }

        if (this._cy) { this._cy.destroy(); this._cy = null; }
        const queueLegend = document.getElementById('fpLegendQueue');
        if (queueLegend) queueLegend.hidden = !(fp.messages && fp.messages.length);

        this._cy = window.cytoscape({
            container: this.graphEl, elements, wheelSensitivity: 1, minZoom: 0.2, maxZoom: 3,
            boxSelectionEnabled: true,
            style: FootprintManager._graphStyle(),
            layout: { name: 'dagre', rankDir: 'LR', nodeSep: 30, rankSep: 70, animate: false }
        });
        // Reveal in Explorer is a context-menu action only (see
        // _openGraphContextMenu) - a plain click never jumps away on its
        // own; it just selects the node (native Cytoscape behavior), same
        // as the Schema tab's own nodes.
        this._cy.on('cxttap', 'node', (evt) => this._openGraphContextMenu(this._cy, evt));

        this._applyProof();
        this._applyReadsVisibility();
        this._renderMeta(fp, counts);
    }

    // A run of the object is over: the graph is drawn again with what it proved.
    onProof() {
        if (this._open && this._mode === 'footprint' && this._fp) this.renderGraph(this._fp);
    }

    // What the runs of the Proof tab say, on the graph: a mark on what was confirmed, the rest
    // faded, and the tables the code did not announce.
    _applyProof() {
        const rows = window.footprintProof ? window.footprintProof.rows() : null;
        const legend = document.getElementById('fpLegendProof');
        if (legend) legend.hidden = !rows;
        if (!rows) return;
        const target = `obj::${this._fp.target.qualifiedName}`;
        for (const row of rows) {
            const id = `tbl::${row.name}`;
            const node = this._cy.getElementById(id);
            if (node.length) {
                node.data('proof', row.status);
                if (row.status === 'confirmed' || row.status === 'surprise') node.data('label', `${row.status === 'confirmed' ? '✓' : '⚠'} ${node.data('label')}`);
            } else if (row.status === 'surprise') {
                this._cy.add([
                    { data: { id, label: `⚠ ${row.name}`, qname: row.name, kind: row.seen.writes || row.seen.truncated ? 'write' : 'read', objKind: 'table', proof: 'surprise' } },
                    { data: { id: `acc::${row.name}`, source: target, target: id, edge: row.seen.writes || row.seen.truncated ? 'access-write' : 'access-read' } }
                ]);
            }
        }
    }

    _applyReadsVisibility() {
        if (!this._cy) return;
        const reads = this._cy.nodes('[kind = "read"]');
        reads.union(reads.connectedEdges()).style('display', this._showReads ? 'element' : 'none');
        const visible = this._cy.elements(':visible');
        if (visible.length) {
            visible.layout({ name: 'dagre', rankDir: 'LR', nodeSep: 30, rankSep: 70, animate: false }).run();
            this._fitCapped(this._cy, visible, 30);
        }
    }

    // Why the server touches a table the code does not name.
    static _reachedBy(cause) {
        return ['queue', 'cascade', 'history', 'check'].find(kind => cause && cause[kind]) || 'trigger';
    }

    _renderMeta(fp, counts) {
        const parts = [
            `${counts.write} written`, `${counts.read} read`, `${counts.trigger} via trigger`,
            `${counts.possible} possible`, `${(fp.triggersFired || []).length} triggers fired`
        ];
        if (fp.messages && fp.messages.length) parts.push(`${counts.queue} via ${fp.messages.length} queue${fp.messages.length > 1 ? 's' : ''}, later`);
        if (counts.cascade) parts.push(`${counts.cascade} by the cascade of a foreign key`);
        if (counts.history) parts.push(`${counts.history} history`);
        if (counts.check) parts.push(`${counts.check} by a constraint or a security policy`);
        if (counts.conditional) parts.push(`${counts.conditional} not on every run (dotted)`);
        if (fp.unresolved && fp.unresolved.length) parts.push(`${fp.unresolved.length} unresolved refs`);
        if (fp.missingIndexes && fp.missingIndexes.length) parts.push(`${fp.missingIndexes.length} database${fp.missingIndexes.length > 1 ? 's' : ''} not indexed`);
        if (fp.truncatedDatabases && fp.truncatedDatabases.length) parts.push(`${fp.truncatedDatabases.length} database${fp.truncatedDatabases.length > 1 ? 's' : ''} not followed`);
        if (fp.parseIssues && fp.parseIssues.length) parts.push(`${fp.parseIssues.length} partially parsed`);
        if (fp.unreadable && fp.unreadable.length) parts.push(`${fp.unreadable.length} unreadable`);
        if (fp.truncated) parts.push('depth-limited');

        this.metaEl.innerHTML = '';
        const summary = document.createElement('div');
        summary.className = 'footprint-summary';
        summary.textContent = parts.join(' · ');
        const caveat = document.createElement('div');
        caveat.className = 'footprint-caveat';
        const missing = fp.missingIndexes && fp.missingIndexes.length
            ? `The index of ${fp.missingIndexes.join(', ')} is not built: the references to that database are not resolved - build it to see what they reach. `
            : '';
        const notFollowed = fp.truncatedDatabases && fp.truncatedDatabases.length
            ? `The references to ${fp.truncatedDatabases.join(', ')} are not followed: the footprint stops there. `
            : '';
        caveat.textContent = notFollowed + missing + 'Static analysis — dynamic SQL is scanned by name; dashed “possible” tables are unconfirmed and their read/write direction is unknown.';
        this.metaEl.appendChild(summary);
        this.metaEl.appendChild(caveat);

        // The databases whose index is not built: their references are not
        // resolved. The user can build the index right here - an index is
        // never built without an explicit action (see the Explorer).
        if (fp.missingIndexes && fp.missingIndexes.length) {
            const actions = document.createElement('div');
            actions.className = 'footprint-actions';
            for (const database of fp.missingIndexes) {
                const button = document.createElement('button');
                button.className = 'footprint-action';
                button.textContent = `Build the index of ${database}`;
                button.title = `Index ${database}, then the references to it are resolved.`;
                if (button.addEventListener) {
                    button.addEventListener('click', () => {
                        button.disabled = true;
                        button.textContent = `Indexing ${database}…`;
                        this._setIndexStatus(`The index of ${database} is being built…`);
                        vscode.postMessage({ command: 'buildExternalIndex', database });
                    });
                }
                actions.appendChild(button);
            }
            this.metaEl.appendChild(actions);
        }

        // An encrypted module: what it does was never read.
        if (fp.unreadable && fp.unreadable.length) {
            const warning = document.createElement('div');
            warning.className = 'footprint-warning';
            warning.textContent = `The code of ${fp.unreadable.join(', ')} cannot be read (encrypted, or VIEW DEFINITION is missing). `
                + 'Its tables come from the server, which does not see dynamic SQL and does not say what a TRUNCATE does: it may write more than what is shown.';
            this.metaEl.appendChild(warning);
        }

        // A statement built at run time, from what the code does not say.
        if (fp.dynamic && fp.dynamic.length) {
            const warning = document.createElement('div');
            warning.className = 'footprint-warning';
            warning.textContent = `${fp.dynamic.join(', ')} ${fp.dynamic.length > 1 ? 'run' : 'runs'} SQL built at run time, from values the code does not give: `
                + 'it may touch tables that are not shown. A run in the Proof tab tells which.';
            this.metaEl.appendChild(warning);
        }

        // An object whose definition did not parse cleanly was analyzed
        // partially: its footprint may be missing tables and triggers.
        if (fp.parseIssues && fp.parseIssues.length) {
            const warning = document.createElement('div');
            warning.className = 'footprint-warning';
            const names = fp.parseIssues.map(p => p.object).join(', ');
            warning.textContent = `Partial analysis — ${names} could not be parsed cleanly. `
                + 'Their footprint may be incomplete: check the definition for a syntax error.';
            this.metaEl.appendChild(warning);
        }
    }

    // === Lazy doc fetch (shared by Schema + Tables tabs) ===

    _ensureDoc() {
        if (this._docRequested || !this._fp) return;
        this._docRequested = true;
        this._fetchDoc(this._fp.tables.map(t => t.qualifiedName));
    }

    // Asks for the doc of whichever of `tableNames` isn't already known - the
    // initial fetch and a later Expand share this, both merged in onDocResult.
    _fetchDoc(tableNames) {
        const missing = (tableNames || []).filter(n => !this._docByName[n.toLowerCase()]);
        if (missing.length === 0) return;
        for (const name of missing) this._docRequestedNames.add(name.toLowerCase());
        vscode.postMessage({ command: 'getFootprintDoc', database: appState.currentDatabase, tableNames: missing });
    }

    onDocResult(message) {
        if (!this._open) return;
        if (!message.success) {
            const msg = `<p class="fp-doc-msg">${FootprintManager._esc(message.message || 'Failed to load table documentation.')}</p>`;
            this.schemaEl.innerHTML = msg; this.docEl.innerHTML = msg;
            return;
        }
        // Merged, not replaced: a later fetch (Expand related tables) only
        // ever adds tables the first one didn't already have.
        // Only the tables this analysis asked for: an answer that comes late,
        // for the object that was open before, is not merged into this one.
        const tables = ((message.doc && message.doc.tables) || [])
            .filter(t => this._docRequestedNames.has(t.qualifiedName.toLowerCase()));
        if (tables.length === 0) return;
        if (!this._doc) this._doc = { tables: [] };
        for (const t of tables) {
            const key = t.qualifiedName.toLowerCase();
            if (!this._docByName[key]) this._doc.tables.push(t);
            this._docByName[key] = t;
        }
        if (this._activeTab === 'schema') this._renderSchema();
        else if (this._activeTab === 'tables') this._renderTablesDoc();
    }

    // === Schema tab (pure ER) ===

    _showSchema() {
        if (!this._fp) return;
        // The tables panel's lists (the tables of the database, the ones the
        // code uses most) are asked for as soon as the tab is opened, so they
        // are there when the schema is drawn.
        this._requestPanelData();
        if (this._schemaCy) { this._schemaCy.resize(); this._fitCapped(this._schemaCy, undefined, 30); this._renderTablesPanel(); return; }
        if (this._doc) { this._renderSchema(); return; }
        this._ensureDoc();
        this.schemaEl.innerHTML = `<p class="fp-doc-msg">${this._docPendingText()}</p>`;
        // The tables panel has its own lists: they are shown even when the
        // schema itself has no table to draw.
        this._renderTablesPanel();
    }

    _resetRelated() {
        this._related = [];
        this._expandRequested = false;
        this._schemaFocus = null;
        this._manual = [];
        this._relationships = null;
        this._schemaHistory = [];
        this._schemaHistoryIndex = -1;
        this._pendingLayoutEntry = null;
        this._relationshipsRequests = new Map();
        if (this.schemaMetaEl) this.schemaMetaEl.textContent = '';
        if (this.tablesSearchInput) this.tablesSearchInput.value = '';
        if (this.expandDepthInput) this.expandDepthInput.value = '1';
        this._setExpandButtonState('idle');
        this._updateHistoryButtons();
    }

    // Reads the panel's depth input (1-5, default 1 on anything invalid).
    _expandDepth() {
        const n = this.expandDepthInput ? parseInt(this.expandDepthInput.value, 10) : 1;
        return Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : 1;
    }

    _setExpandButtonState(state) {
        // History nav is locked out while a fetch that will push a new entry
        // is in flight - navigating away mid-request would land that
        // request's result on the wrong entry once it resolves.
        this._updateHistoryButtons();
        if (!this.expandBtn) return;
        this.expandBtn.disabled = state === 'loading';
        this.expandBtn.innerHTML = state === 'loading'
            ? '<i class="codicon codicon-loading codicon-modifier-spin"></i> Expanding…'
            : state === 'done'
                ? '<i class="codicon codicon-refresh"></i> Refresh'
                : '<i class="codicon codicon-type-hierarchy"></i> Expand';
    }

    // Asks for tables linked to the query/footprint's own seed tables by a
    // foreign key (chased up to the panel's depth setting) or commonly used
    // alongside them - only on request, never by default. Always rooted at
    // the fixed seed, not at whatever is currently shown: rooting it at the
    // ever-growing shown set instead would make every click of this same
    // button (even at the same depth) reach one hop further than the last,
    // so "Refresh" would never actually settle - it would just keep adding
    // tables forever.
    _expandRelated() {
        if (!this._fp || !this._fp.tables.length || this._expandRequested) return;
        this._expandRequested = true;
        // The whole graph is shown again: no table is focused.
        this._schemaFocus = null;
        this._setExpandButtonState('loading');
        vscode.postMessage({
            command: 'getRelatedTables', database: appState.currentDatabase,
            tableNames: this._fp.tables.map(t => t.qualifiedName), depth: this._expandDepth()
        });
    }

    // Context menu: "Add adjacent tables (+1 level)" on a single table,
    // regardless of the panel's own depth setting.
    _expandOneTable(qualifiedName) {
        if (this._expandRequested) return;
        this._expandRequested = true;
        // The table that was acted on stays in view: the pane selects it and
        // zooms to it once the new tables are drawn (see _applySchemaFocus).
        this._schemaFocus = { name: qualifiedName, added: [], animated: true };
        this._setExpandButtonState('loading');
        vscode.postMessage({
            command: 'getRelatedTables', database: appState.currentDatabase,
            tableNames: [qualifiedName], depth: 1
        });
    }

    // Adds only the genuinely new tables of `newOnes` to _related (never
    // replaces it wholesale - an earlier Expand's finds must survive a later
    // one, whatever triggered it). Returns what was actually added.
    _mergeRelated(newOnes) {
        const clean = (s) => (s || '').replace(/\[|\]/g, '').toLowerCase();
        const shown = new Set(this._shownTableNames().map(clean));
        const added = [];
        for (const r of newOnes || []) {
            const key = clean(r.qualifiedName);
            if (shown.has(key)) continue;
            shown.add(key);
            this._related.push(r);
            added.push(r);
        }
        return added;
    }

    onRelatedTablesResult(message) {
        if (!this._open) return;
        this._expandRequested = false;
        this._setExpandButtonState('done');
        if (!message.success) {
            if (this.schemaMetaEl) this.schemaMetaEl.textContent = message.message || 'Could not look up related tables.';
            return;
        }
        const added = this._mergeRelated(message.related || []);
        if (this.schemaMetaEl) {
            this.schemaMetaEl.textContent = added.length
                ? `${added.length} related table${added.length === 1 ? '' : 's'} added.`
                : 'No new related tables found - no FK neighbor at this depth, and no shared usage in other procedures/views.';
        }
        if (added.length === 0) return;
        // The tables that were just added are shown around the table that was
        // acted on, so the focus covers both of them (see _applySchemaFocus).
        if (this._schemaFocus) this._schemaFocus.added = added.map(r => r.qualifiedName);
        // The doc of the newly found tables is fetched before re-rendering,
        // so their PK/FK columns show the first time they appear, not a
        // bare name that re-renders a moment later once the doc arrives.
        this._fetchDoc(added.map(r => r.qualifiedName));
        this._refreshRelationships(this._pushSchemaHistory());
        this._renderSchema();
    }

    // The authoritative FK graph among the whole set now shown - asked for
    // again on every change to that set (Expand, per-table expand, Add,
    // Remove), so an FK between two neighbor tables (not just seed<->neighbor)
    // is never missed. See _renderSchema for how this supersedes the anchor-
    // based FK edges once it has been fetched at least once. `entry` is the
    // history entry this fetch's result belongs to (see
    // onRelationshipsAmongResult) - tagged with a request id since this can
    // overlap with another one of these in flight (see _relationshipsRequests).
    _refreshRelationships(entry) {
        const requestId = ++this._relationshipsRequestSeq;
        this._relationshipsRequests.set(requestId, entry);
        vscode.postMessage({ command: 'getRelationshipsAmong', database: appState.currentDatabase, tableNames: this._shownTableNames(), requestId });
    }

    // Every table currently drawn in the Schema tab, whatever brought it
    // there - the query/footprint itself, Expand, or Add table.
    _shownTableNames() {
        const seed = this._fp ? this._fp.tables.map(t => t.qualifiedName) : [];
        const related = (this._related || []).map(r => r.qualifiedName);
        return [...seed, ...related, ...this._manual];
    }

    // Picked by hand from the tables panel: any table of the database, not
    // just one an FK already pointed at. Once added, every FK among the
    // whole set now on screen is recomputed fresh (see
    // relationshipsAmong) - an FK between the new table and *any* table
    // already shown, not just a seed one.
    _addTable(qualifiedName) {
        const clean = (s) => (s || '').replace(/\[|\]/g, '').toLowerCase();
        const already = new Set(this._shownTableNames().map(clean));
        if (already.has(clean(qualifiedName))) return;
        // Another table joins the view: it becomes the focus of the pane, so
        // the zoom lands on the table that was just added - the same as the
        // "+1 level" action does (see _applySchemaFocus).
        this._schemaFocus = { name: qualifiedName, added: [], animated: true };
        this._manual.push(qualifiedName);
        this._fetchDoc([qualifiedName]);
        this._refreshRelationships(this._pushSchemaHistory());
        this._renderSchema();
    }

    // "Remove from view": only ever a table Expand or Add table brought in -
    // a seed table is part of the query/footprint itself and stays. Removing
    // a table can only shrink the valid set of FK edges, never add to it, so
    // _relationships is filtered in place rather than asked for again.
    _removeFromSchema(qualifiedName) {
        const clean = (s) => (s || '').replace(/\[|\]/g, '').toLowerCase();
        const target = clean(qualifiedName);
        // The set of tables changes: no table is focused anymore.
        this._schemaFocus = null;
        this._manual = this._manual.filter(n => clean(n) !== target);
        this._related = this._related.filter(r => clean(r.qualifiedName) !== target);
        if (this._relationships) {
            this._relationships = this._relationships.filter(r => clean(r.fromTable) !== target && clean(r.toTable) !== target);
        }
        this._pushSchemaHistory();
        this._renderSchema();
    }

    onRelationshipsAmongResult(message) {
        if (!this._open) return;
        // The entry this fetch was for, found by the id it was sent with, not
        // by assuming it's the only one in flight (see _relationshipsRequests).
        const entry = this._relationshipsRequests.get(message.requestId);
        this._relationshipsRequests.delete(message.requestId);
        if (!message.success) return;
        const relationships = (message.relationships || []).map(r => ({ ...r }));
        // Cached on its entry either way, for if it's ever revisited, but
        // only applied to the live view (and repainted) when the user
        // hasn't navigated elsewhere meanwhile.
        if (entry) {
            entry.relationships = relationships;
            if (entry !== this._schemaHistory[this._schemaHistoryIndex]) return;
        }
        this._relationships = relationships;
        this._renderSchema();
    }

    // === Schema tab history (undo/redo) ===

    // Deep-clones the bits of _pushSchemaHistory's snapshot that are mutated
    // in place elsewhere (_related.push, _relationships.filter's source...),
    // so a later mutation of the live arrays never reaches back into an
    // older entry.
    static _cloneRelated(list) { return (list || []).map(r => ({ ...r })); }
    static _cloneRelationships(list) { return list === null ? null : list.map(r => ({ ...r })); }

    // Snapshots the table set just settled on (after Expand/per-table expand/
    // Add/Remove) as a new history step. Any step beyond the current position
    // is discarded first - exactly like a browser's history once a new link
    // is followed after going back. Positions/pan/zoom are filled in once
    // this entry's layout actually settles (see _captureLayoutSnapshot).
    // Returns the new entry, so a caller that still owes it a relationships
    // fetch (Expand, Add) can remember which one to land it into.
    _pushSchemaHistory() {
        this._schemaHistory = this._schemaHistory.slice(0, this._schemaHistoryIndex + 1);
        const entry = {
            related: FootprintManager._cloneRelated(this._related),
            manual: [...this._manual],
            relationships: FootprintManager._cloneRelationships(this._relationships),
            positions: null, pan: null, zoom: null
        };
        this._schemaHistory.push(entry);
        this._schemaHistoryIndex = this._schemaHistory.length - 1;
        this._updateHistoryButtons();
        return entry;
    }

    _updateHistoryButtons() {
        // Locked out mid-fetch too (see _setExpandButtonState): navigating
        // away before an Expand/Add's own result lands would misdirect it.
        const loading = this._expandRequested;
        if (this.schemaHistoryBackBtn) this.schemaHistoryBackBtn.disabled = loading || this._schemaHistoryIndex <= 0;
        if (this.schemaHistoryForwardBtn) this.schemaHistoryForwardBtn.disabled = loading || this._schemaHistoryIndex >= this._schemaHistory.length - 1;
    }

    // Jumps to a previously-seen table set, instantly: no ELK pass, no
    // relationships round trip - everything was already cached when that
    // state was first reached (see _pushSchemaHistory / _captureLayoutSnapshot).
    // Only the camera (pan/zoom) and the live table set move; manual pan/zoom
    // tweaks done *within* a state aren't tracked, so going back restores the
    // view as it was right after that state's own layout, not mid-tweak.
    _goToSchemaHistory(index) {
        if (!this._fp || index < 0 || index >= this._schemaHistory.length) return;
        const entry = this._schemaHistory[index];
        this._schemaHistoryIndex = index;
        // The view goes back to a past state: no table is focused.
        this._schemaFocus = null;
        this._related = FootprintManager._cloneRelated(entry.related);
        this._manual = [...entry.manual];
        this._relationships = FootprintManager._cloneRelationships(entry.relationships);
        this._renderTablesPanel();
        if (this._schemaCy) { this._schemaCy.destroy(); this._schemaCy = null; }
        this.schemaEl.innerHTML = '';
        const elements = this._schemaElements(this._related, this._manual, this._relationships);
        // Positions are never given to the preset layout itself here, even
        // when they're already known - see _restoreViewport for why.
        const cy = window.cytoscape({
            container: this.schemaEl, elements, wheelSensitivity: 1, minZoom: 0.2, maxZoom: 3,
            boxSelectionEnabled: true,
            style: FootprintManager._schemaStyle(),
            layout: { name: 'preset', fit: false }
        });
        this._schemaCy = cy;
        cy.on('cxttap', 'node', (evt) => this._openGraphContextMenu(cy, evt, { removable: evt.target.data('kind') !== 'seed' }));
        if (entry.positions) {
            this._restoreViewport(cy, entry);
        } else {
            // Left before its own layout ever settled (rare) - lay it out now,
            // same as a live render, and cache it for next time.
            this._setSchemaPending(true);
            this._schemaLayoutEngine = null;
            this._pendingLayoutEntry = entry;
            this._layoutSchema(cy);
        }
        this._updateHistoryButtons();
    }

    // The position of every node is already known, but giving them to the
    // preset layout straight away - at construction, before Cytoscape has
    // measured any label - was wrong, the same way a fresh layout never sets
    // positions until sizes are known (see _layoutSchema's own
    // _waitForSizes/_refreshHitTest, and SchemaLayout.apply, which places
    // the tables only after that same wait). A node whose size was still
    // zero when its position was set leaves more than a stale style cache
    // behind (see _refreshHitTest): an edge connected to it caches its own
    // curve against that zero-size moment, and never recomputes it - no
    // amount of panning, resizing or dirtying the *node's* style cache
    // fixes an edge drawn this way, since none of those touch the edge's
    // own cached geometry. Waiting for sizes, same as a fresh layout, then
    // setting positions only now (not a moment earlier) avoids the whole
    // problem instead of working around its symptom.
    async _restoreViewport(cy, entry) {
        this._setSchemaPending(true);
        await FootprintManager._waitForSizes(cy, () => this._schemaCy === cy);
        if (this._schemaCy !== cy) return;
        cy.nodes().forEach(n => {
            const position = entry.positions[n.id()];
            if (position) n.position(position);
        });
        FootprintManager._refreshHitTest(cy);
        await FootprintManager._nextFrame();
        if (this._schemaCy !== cy) return;
        this._setSchemaPending(false);
        cy.viewport({ zoom: entry.zoom || 1, pan: entry.pan || { x: 0, y: 0 } });
    }

    // Caches the Cytoscape layout (node positions + pan/zoom) that just
    // settled for the Schema tab onto whichever history entry it was for -
    // null if the user navigated elsewhere before it finished (see the
    // _schemaCy !== cy checks in _layoutSchema, which skip this call then).
    _captureLayoutSnapshot(cy) {
        const entry = this._pendingLayoutEntry;
        this._pendingLayoutEntry = null;
        if (!entry) return;
        const positions = {};
        cy.nodes().forEach(n => { positions[n.id()] = { x: n.position('x'), y: n.position('y') }; });
        entry.positions = positions;
        entry.pan = { ...cy.pan() };
        entry.zoom = cy.zoom();
    }

    // Builds the Schema tab's node/edge list for a given table set - shared
    // by the live render (_renderSchema) and history navigation
    // (_goToSchemaHistory), so both draw the exact same way for the same
    // inputs. `relationships` is the authoritative FK graph among the whole
    // set (see _refreshRelationships) once it has landed at least once;
    // null falls back to the footprint's own seed-only relationships plus
    // the anchor-based edges of FK neighbors, already exact for that
    // smaller set but unable to show an FK between two non-seed tables.
    _schemaElements(related, manual, relationships) {
        const elements = [];
        const seeds = this._schemaSeeds();
        const seedNames = new Set(seeds.map(t => t.qualifiedName.toLowerCase()));
        const nodeId = (name) => `s::${name}`;
        const addTableNode = (name, kind, objKind, database) => {
            const d = this._docByName[name.toLowerCase()];
            const isFunction = objKind === 'function';
            elements.push({ data: { id: nodeId(name), qname: name, kind, objKind: objKind || 'table', isExternal: !!database, database: database || null, label: FootprintManager._schemaLabel(name, d, this._schemaAllColumns, isFunction) } });
        };

        for (const t of seeds) addTableNode(t.qualifiedName, 'seed', t.kind, t.database);
        const drawnNames = new Set(seedNames);
        for (const r of related || []) {
            if (drawnNames.has(r.qualifiedName.toLowerCase())) continue; // already drawn as a seed table
            addTableNode(r.qualifiedName, r.via);
            drawnNames.add(r.qualifiedName.toLowerCase());
        }
        for (const name of manual || []) {
            if (drawnNames.has(name.toLowerCase())) continue; // already drawn as a seed/related table
            addTableNode(name, 'added');
            drawnNames.add(name.toLowerCase());
        }

        let fkRelationships;
        if (relationships !== null) {
            fkRelationships = relationships;
        } else {
            fkRelationships = [...(this._fp.relationships || [])];
            for (const r of related || []) {
                if (!r.anchorTable || r.via !== 'fk') continue;
                // direction is which role the NEIGHBOR plays: 'parent' (it is
                // referenced by our anchor, which holds the FK) or 'child'
                // (it holds its own FK pointing at our anchor).
                const [source, target] = r.direction === 'parent' ? [r.anchorTable, r.qualifiedName] : [r.qualifiedName, r.anchorTable];
                fkRelationships.push({ fkName: r.fkName, fromTable: source, toTable: target });
            }
        }
        for (const rel of fkRelationships) {
            // Defensive: a response for a table set that has since shrunk
            // (Remove from view, while a request was still in flight) must
            // not reference a node that is no longer drawn.
            if (!drawnNames.has(rel.fromTable.toLowerCase()) || !drawnNames.has(rel.toTable.toLowerCase())) continue;
            elements.push({ data: { id: `fk::${rel.fkName}::${rel.fromTable}::${rel.toTable}`, source: nodeId(rel.fromTable), target: nodeId(rel.toTable), kind: 'fk', label: rel.fkName } });
        }
        return elements;
    }

    // What the footprint names and the schema draws: the functions only when asked, or when there is nothing else.
    _schemaSeeds() {
        const tables = this._fp.tables.filter(t => t.kind !== 'function');
        const drawAll = tables.length === 0 || !this.schemaFunctionsChk || this.schemaFunctionsChk.checked;
        return drawAll ? this._fp.tables : tables;
    }

    _renderSchema() {
        if (!this._ensureRegistered() || !this._fp) return;
        // The very first render of a freshly opened footprint/query: the
        // seed-only table set becomes history entry 0, so "Back" from the
        // first Expand/Add returns to it.
        if (this._schemaHistory.length === 0) this._pushSchemaHistory();
        this._renderTablesPanel();
        const functions = this._fp.tables.filter(t => t.kind === 'function').length;
        const label = document.getElementById('footprintSchemaFunctionsLabel');
        if (label) {
            label.hidden = functions === 0 || functions === this._fp.tables.length;
            document.getElementById('footprintSchemaFunctionsCount').textContent = `(${functions})`;
        }
        // The graph of the previous render is destroyed before its container is
        // emptied, not after: the canvas of a live instance has to be removed
        // by the instance itself.
        if (this._schemaCy) { this._schemaCy.destroy(); this._schemaCy = null; }
        this.schemaEl.innerHTML = '';
        const elements = this._schemaElements(this._related, this._manual, this._relationships);
        // The tables are placed by ELK, not by a layout of Cytoscape (see
        // _layoutSchema): the preset layout only keeps them together until
        // the real positions come. It must not fit the viewport either: the
        // tables are still piled up at that point, and fitting them would
        // zoom the pane to its maximum.
        this._setSchemaPending(true);
        this._schemaLayoutEngine = null;
        const cy = window.cytoscape({
            container: this.schemaEl, elements, wheelSensitivity: 1, minZoom: 0.2, maxZoom: 3,
            boxSelectionEnabled: true,
            style: FootprintManager._schemaStyle(),
            layout: { name: 'preset', fit: false }
        });
        this._schemaCy = cy;
        // Reveal in Explorer is a context-menu action only (see
        // _openGraphContextMenu) - a plain click never jumps away on its
        // own; it just selects the node (native Cytoscape behavior).
        cy.on('cxttap', 'node', (evt) => this._openGraphContextMenu(cy, evt, { removable: evt.target.data('kind') !== 'seed' }));
        this._pendingLayoutEntry = this._schemaHistory[this._schemaHistoryIndex];
        this._layoutSchema(cy);
    }

    // Places the tables with ELK: the sizes are the ones Cytoscape gave them
    // (the labels decide them), the positions go back into Cytoscape. The
    // layout is asynchronous - the pane can be redrawn or closed while it
    // runs, hence the check that this graph is still the one on screen.
    async _layoutSchema(cy) {
        const elk = await FootprintManager._elkEngine();
        if (this._schemaCy !== cy) return;
        // The size of a table is only known once it has been drawn: its
        // label is measured while it is drawn. A table measured at zero
        // would be laid out on top of the others.
        await FootprintManager._waitForSizes(cy, () => this._schemaCy === cy);
        if (this._schemaCy !== cy) return;
        // A table whose size was still zero when the graph was created leaves
        // a stale style cache behind: Cytoscape keeps it out of the hit
        // test, and the table would not even be clickable. Both caches are
        // dropped here, and the renderer rebuilds them at the next frame.
        FootprintManager._refreshHitTest(cy);
        await FootprintManager._nextFrame();
        if (this._schemaCy !== cy) return;
        if (elk) {
            const nodes = [];
            cy.nodes().forEach(n => nodes.push({ id: n.id(), width: n.outerWidth(), height: n.outerHeight() }));
            const edges = [];
            cy.edges().forEach(e => edges.push({ id: e.id(), source: e.source().id(), target: e.target().id() }));
            let layout = null;
            try {
                layout = await elk.layout(SchemaLayout.buildGraph(nodes, edges));
            } catch (err) {
                console.error('The ELK layout failed:', err);
            }
            if (this._schemaCy !== cy) return;
            if (layout) {
                SchemaLayout.apply(cy, layout);
                this._schemaLayoutEngine = 'elk';
                this._setSchemaPending(false);
                // The focus, when there is one, is the view the user asked
                // for: fitting the whole graph first would only be a step
                // towards it.
                if (!await this._applySchemaFocus(cy)) this._fitCapped(cy, undefined, 30);
                this._captureLayoutSnapshot(cy);
                return;
            }
        }
        // No ELK (the engine could not be loaded, or it failed): the dagre
        // layout the Schema tab used before still draws the tables.
        cy.layout({ name: 'dagre', rankDir: 'LR', nodeSep: 35, rankSep: 80, animate: false }).run();
        this._schemaLayoutEngine = 'dagre';
        this._setSchemaPending(false);
        if (!await this._applySchemaFocus(cy)) this._fitCapped(cy, undefined, 30);
        this._captureLayoutSnapshot(cy);
    }

    // Selects the table the user acted on and the tables that were just
    // added around it, and zooms the pane to them: after "Add adjacent
    // tables (+1 level)" the table that was acted on stays in view, instead
    // of the pane jumping back to the whole graph. The selection also gives
    // the Fit button something to zoom to.
    //
    // Applied by every layout that draws the schema, not only by the first
    // one after the expand: the tables are drawn again when the doc of the
    // new ones and their relationships arrive, and the focus has to survive
    // those redraws.
    async _applySchemaFocus(cy) {
        const focus = this._schemaFocus;
        if (!focus || !cy) return false;
        const origin = cy.getElementById(`s::${focus.name}`);
        if (!origin || origin.empty()) { this._schemaFocus = null; return false; }
        const nodes = [origin];
        for (const name of focus.added || []) {
            const node = cy.getElementById(`s::${name}`);
            if (node && !node.empty()) nodes.push(node);
        }
        // A collection, not a plain array: Cytoscape reads an array as
        // "no element in particular" and would fit the whole graph instead
        // of the tables of the focus.
        const eles = cy.collection(nodes);
        cy.nodes().unselect();
        eles.select();
        if (!focus.animated) {
            // The tables are drawn again when the doc of the new ones and
            // their relationships arrive: the focus is kept, but the pane
            // does not zoom again - it is already where the user left it.
            cy.fit(eles, 80);
            return true;
        }
        focus.animated = false;
        // The animation is waited for, but not forever: it only runs while
        // the pane is on screen. The layout snapshot taken after it (see
        // _captureLayoutSnapshot) has to hold the focused view, not the one
        // the pane had before.
        const animation = cy.animation({ fit: { eles, padding: 80 } }, { duration: 250 });
        const done = animation.promise();
        animation.play();
        await Promise.race([done, new Promise(resolve => setTimeout(resolve, 400))]);
        return true;
    }

    // While ELK places the tables, the pane stays empty: the tables piled up
    // where the preset layout leaves them look worse than a pane that is
    // briefly blank.
    _setSchemaPending(pending) {
        this.schemaEl.classList.toggle('fp-layout-pending', pending);
    }

    // === Tables tab (HTML doc) ===

    _showTables() {
        if (!this._fp) return;
        if (this._doc) this._renderTablesDoc();
        else { this._ensureDoc(); this.docEl.innerHTML = `<p class="fp-doc-msg">${this._docPendingText()}</p>`; }
    }

    // What the Schema and Tables panes say while they wait for the doc: with
    // no table to document, it is not a wait - the view is simply empty, and
    // a "Loading…" that never ends is a lie.
    _docPendingText() {
        const tables = (this._fp && this._fp.tables) || [];
        return tables.length === 0 ? 'No table to show.' : 'Loading…';
    }

    _renderTablesDoc() {
        const allTables = (this._doc && this._doc.tables) || [];
        if (allTables.length === 0) {
            this.docEl.innerHTML = '<p class="fp-doc-msg">No tables to document.</p>';
            if (this.docCountEl) this.docCountEl.textContent = '';
            return;
        }
        const esc = FootprintManager._esc;
        const query = this.docSearchInput ? this.docSearchInput.value.trim() : '';
        const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
        const matches = text => tokens.every(tok => String(text || '').toLowerCase().includes(tok));

        const cards = [];
        for (const t of allTables) {
            const columns = Array.isArray(t.columns) ? t.columns : [];
            const tableMatches = tokens.length === 0 || matches(`${t.qualifiedName} ${t.description || ''}`);
            const shownColumns = tableMatches
                ? columns
                : columns.filter(c => matches(`${c.name} ${c.type} ${c.default == null ? '' : c.default} ${c.description || ''}`));
            if (tokens.length > 0 && !tableMatches && shownColumns.length === 0) continue;

            const rows = shownColumns.length === 0
                ? '<tr><td colspan="5" class="fp-doc-msg">No columns found.</td></tr>'
                : shownColumns.map(c => {
                    const fk = c.fkRef ? `<span class="fp-fk" title="References ${esc(c.fkRef)}">FK</span> ` : '';
                    const pk = c.isPk ? `${swIcon('key')} ` : '';
                    return `<tr>
                        <td>${pk}${fk}<strong>${esc(c.name)}</strong></td>
                        <td>${esc(c.type)}</td>
                        <td class="fp-center">${c.nullable ? '<i class="codicon codicon-check"></i>' : ''}</td>
                        <td>${esc(c.default)}</td>
                        <td>${esc(c.description)}</td>
                    </tr>`;
                }).join('');
            const desc = t.description ? `<div class="fp-table-desc">${esc(t.description)}</div>` : '';
            cards.push(`<div class="fp-table-card">
                <h4>${esc(t.qualifiedName)}</h4>
                ${desc}
                <table class="fp-cols">
                    <colgroup>
                        <col class="fp-col-name"><col class="fp-col-type"><col class="fp-col-null">
                        <col class="fp-col-default"><col class="fp-col-desc">
                    </colgroup>
                    <thead><tr><th>Column</th><th>Type</th><th>Null</th><th>Default</th><th>Description</th></tr></thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>`);
        }
        if (this.docCountEl) this.docCountEl.textContent = !query ? '' : `${cards.length} / ${allTables.length} tables`;
        if (cards.length === 0) {
            this.docEl.innerHTML = `<p class="fp-doc-msg">No table matches "${esc(query)}".</p>`;
            return;
        }
        this.docEl.innerHTML = cards.join('');
    }

    // Never closes the modal - the whole point is to check a table while
    // keeping the graph open, from a single click, a context menu, or either.
    // A table of another database is not in the Explorer's list: it is opened
    // in its own database instead, so the action does something. When it
    // cannot be opened at all, it is said - an action that does nothing
    // without a word is worse than one that says it cannot be done.
    _revealTable(qualifiedName, database) {
        const explorer = window.explorerManager;
        if (!explorer) return;
        if (database && database.toLowerCase() !== (appState.currentDatabase || '').toLowerCase()) {
            const { schema, name } = FootprintManager._splitExternalName(qualifiedName, database);
            if (typeof explorer.revealExternalObject === 'function') {
                explorer.revealExternalObject(database, schema, name);
                return;
            }
        }
        if (typeof explorer.revealByName === 'function' && explorer.revealByName(qualifiedName) === false) {
            this._setWarning(`Cannot show ${qualifiedName}: it is not in the database that is selected.`);
        }
    }

    // The schema and the name of a table of another database, taken from the
    // name the footprint shows ('OtherDb.dbo.Orders'): the database comes
    // first, then the schema, then the name - which may hold dots.
    static _splitExternalName(qualifiedName, database) {
        const name = String(qualifiedName || '');
        const prefix = `${database}.`;
        const rest = name.toLowerCase().startsWith(prefix.toLowerCase()) ? name.slice(prefix.length) : name;
        const dot = rest.indexOf('.');
        if (dot === -1) return { schema: 'dbo', name: rest };
        return { schema: rest.slice(0, dot), name: rest.slice(dot + 1) };
    }

    // What an action did, said under the graph (or under the schema): an
    // action that cannot be done says so instead of doing nothing.
    _setWarning(text) {
        const el = this._activeTab === 'schema' ? this.schemaMetaEl : this.metaEl;
        if (!el) return;
        const warning = document.createElement('div');
        warning.className = 'footprint-warning';
        warning.textContent = text;
        el.appendChild(warning);
    }

    // === Graph controls: context menu, zoom, fullscreen (Graph and Schema tabs) ===

    // Right-click a node: zoom to it, reveal it in the Explorer, and - on the
    // Schema tab only - pull in that one table's own neighbors by one level,
    // or - a table Expand or Add table brought in - remove it from view.
    // Reuses the app's one popup-menu widget instead of a second menu
    // implementation.
    _openGraphContextMenu(cy, evt, { removable = false } = {}) {
        if (!window.explorerManager || !window.explorerManager._openPopupMenu) return;
        const node = evt.target;
        const qname = node.data('qname') || node.data('name') || node.data('label');
        // The database of the table, when it is not the one being analyzed:
        // the Explorer has to open it in its own database.
        const database = node.data('database') || null;
        const items = [
            { label: node.data('objKind') === 'queue' ? 'Zoom to this queue' : 'Zoom to this table', onClick: () => cy.animate({ fit: { eles: node, padding: 80 } }, { duration: 250 }) }
        ];
        // The Explorer does not list the queues.
        if (node.data('objKind') !== 'queue') items.push({ label: 'Reveal in Explorer', onClick: () => this._revealTable(qname, database) });
        if (cy === this._schemaCy) {
            items.push({ label: 'Add adjacent tables (+1 level)', separatorBefore: true, onClick: () => this._expandOneTable(qname) });
        }
        if (removable) items.push({ label: 'Remove from view', onClick: () => this._removeFromSchema(qname) });
        const point = evt.originalEvent;
        window.explorerManager._openPopupMenu(this.overlay, items, { at: { x: point.clientX, y: point.clientY } });
    }

    // + / - / fit buttons, shared by the Graph and Schema panes (data-for on
    // their .graph-zoom-controls says which). Fit zooms to the selection
    // (a box-drag selects several nodes) when there is one, the whole graph otherwise.
    _graphZoomAction(forWhich, action) {
        if (forWhich === 'schema' && (action === 'history-back' || action === 'history-forward')) {
            this._goToSchemaHistory(this._schemaHistoryIndex + (action === 'history-back' ? -1 : 1));
            return;
        }
        if (action === 'export-png' || action === 'export-svg') {
            this._exportGraph(forWhich, action === 'export-png' ? 'png' : 'svg');
            return;
        }
        const cy = forWhich === 'schema' ? this._schemaCy : this._cy;
        if (!cy) return;
        // The user takes the view into their own hands: the focused table is
        // let go, so the next redraw does not pull the pane back to it.
        this._schemaFocus = null;
        const center = { x: cy.width() / 2, y: cy.height() / 2 };
        if (action === 'in') cy.zoom({ level: cy.zoom() * 1.25, renderedPosition: center });
        else if (action === 'out') cy.zoom({ level: cy.zoom() / 1.25, renderedPosition: center });
        else if (action === 'fit') {
            const selected = cy.$(':selected');
            this._fitCapped(cy, selected.length ? selected : undefined, 30);
        }
    }

    // Saves the diagram shown in one of the two panes: SVG is built from the
    // graph (webview/graphExport.js), PNG from Cytoscape's own renderer; the
    // host owns the save dialog and the file write.
    _exportGraph(forWhich, format) {
        const cy = forWhich === 'schema' ? this._schemaCy : this._cy;
        if (!cy || cy.nodes().length === 0) return;
        const title = (this.titleEl && this.titleEl.textContent) || 'diagram';
        const base = String(title).replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'diagram';
        const defaultName = `${forWhich === 'schema' ? 'schema' : 'diagram'}_${base}.${format}`;
        try {
            if (format === 'png') {
                const dataUrl = window.GraphExport.png(cy);
                const data = dataUrl.slice(dataUrl.indexOf(',') + 1);
                vscode.postMessage({ command: 'exportGraphImage', data, encoding: 'base64', format: 'PNG', defaultName });
            } else {
                const data = window.GraphExport.svg(cy);
                vscode.postMessage({ command: 'exportGraphImage', data, encoding: 'utf8', format: 'SVG', defaultName });
            }
        } catch (error) {
            console.error('Graph export failed:', error);
            if (this.exportStatusEl) this.exportStatusEl.textContent = `${String(format).toUpperCase()} export failed: ${error.message}`;
        }
    }

    onGraphExported(message) {
        if (!this.exportStatusEl || !message || message.cancelled) return;
        this.exportStatusEl.textContent = message.success
            ? `${message.format} saved to ${message.path}`
            : `${message.format} export failed: ${message.message || ''}`;
    }

    // cy.fit() alone zooms in as far as it takes to fill the pane - fine with
    // a dozen tables, but a lone node or two then renders oversized. Capped
    // so a small graph still reads at a normal size; the zoom-in button can
    // still go well past this (see maxZoom on the cytoscape instances).
    _fitCapped(cy, eles, padding) {
        cy.fit(eles, padding);
        if (cy.zoom() > FootprintManager.FIT_ZOOM_CAP) {
            cy.zoom({ level: FootprintManager.FIT_ZOOM_CAP, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
        }
    }

    // Full window by default (the modal is only worth opening to look at a
    // graph), but never over the app's own tab bar above it, or the Query
    // tab's own left panel (Files/Instance) when that is open, and without
    // graying either out - the overlay itself (backdrop + dialog) is
    // narrowed to start below the tab bar and to the right of that panel,
    // not just the dialog inside it. Measured fresh each time since a
    // banner can change the tab bar's height, or the panel can be toggled,
    // while the modal is open. cy.resize()+fit() so a graph created before
    // maximizing (or minimizing back) isn't stuck measuring the old
    // container size.
    _setMaximized(maximized) {
        const dialog = this.overlay.querySelector('.modal-dialog-footprint');
        if (!dialog) return;
        dialog.classList.toggle('fp-maximized', maximized);
        this.overlay.classList.toggle('fp-maximized', maximized);
        if (maximized) {
            const toolbar = document.querySelector('.app-toolbar');
            this.overlay.style.setProperty('--fp-top-offset', `${toolbar ? Math.max(0, toolbar.getBoundingClientRect().bottom) : 0}px`);
            this._updateLeftOffset();
        }
        if (this.maximizeBtn) {
            this.maximizeBtn.title = maximized ? 'Restore' : 'Maximize';
            this.maximizeBtn.innerHTML = `<i class="codicon codicon-screen-${maximized ? 'normal' : 'full'}"></i>`;
        }
        [this._cy, this._schemaCy].forEach(cy => { if (cy) { cy.resize(); this._fitCapped(cy, undefined, 30); } });
    }

    // Re-measures the Query tab's left panel (Files/Instance) and updates
    // --fp-left-offset to match - called once when maximizing, then again
    // on every resize of that panel (see the ResizeObserver in the
    // constructor) so dragging its splitter, or toggling it, while the
    // popup is open keeps the popup lined up with it instead of freezing at
    // whatever the width was when the popup opened.
    _updateLeftOffset() {
        const filesPanel = document.querySelector('.sql-files-panel.visible');
        if (!filesPanel) {
            this.overlay.style.setProperty('--fp-left-offset', '0px');
            [this._cy, this._schemaCy].forEach(cy => { if (cy) { cy.resize(); this._fitCapped(cy, undefined, 30); } });
            return;
        }
        // The drag bar of the panel is 4px wide and sits right after it. The
        // overlay starts *after* the bar, not after the panel: the bar would
        // otherwise be under the overlay, and the panel could not be resized
        // while the popup is open.
        const bar = document.getElementById('sqlFilesSplitter');
        const barBox = bar ? bar.getBoundingClientRect() : null;
        const right = barBox && barBox.width ? barBox.right : filesPanel.getBoundingClientRect().right;
        this.overlay.style.setProperty('--fp-left-offset', `${Math.max(0, right)}px`);
        [this._cy, this._schemaCy].forEach(cy => { if (cy) { cy.resize(); this._fitCapped(cy, undefined, 30); } });
    }

    _toggleMaximize() {
        const dialog = this.overlay.querySelector('.modal-dialog-footprint');
        this._setMaximized(!(dialog && dialog.classList.contains('fp-maximized')));
    }

    // === Tables panel (Schema tab): three lists of the database's tables ===
    //
    //   - On screen  : the tables the schema draws. Clicking one centers and
    //     zooms the graph on it. The search matches a table name or one of
    //     its columns.
    //   - Most used  : the tables the database's code uses most, ranked. A
    //     proposal only: clicking one adds it to the schema, and nothing is
    //     ever added on its own.
    //   - All tables : every other table of the database, searched by table
    //     name or by column name. Clicking one adds it to the schema.
    //
    // The two lists that need the host are asked for once per database (see
    // _requestPanelData): the tables of the database with their columns, and
    // the ones the code uses most.

    // Asks the host for the two lists the panel needs. The answers are kept
    // until the database changes.
    _requestPanelData() {
        const database = appState.currentDatabase;
        if (!database) return;
        if (this._panelDataDatabase === database) return;
        this._panelDataDatabase = database;
        this._catalog = null;
        this._catalogByName = new Map();
        this._catalogError = '';
        this._frequent = null;
        this._frequentAvailable = false;
        this._frequentError = '';
        vscode.postMessage({ command: 'getSchemaCatalog', database });
        vscode.postMessage({ command: 'getFrequentTables', database });
    }

    // The tables of the database, with the names of their columns.
    onCatalogResult(message) {
        // An answer about another database is not this one's.
        if (message.database && message.database !== appState.currentDatabase) return;
        this._panelDataDatabase = message.database || this._panelDataDatabase;
        this._catalog = [];
        this._catalogByName = new Map();
        for (const table of (message.tables || [])) {
            const entry = { name: table.name, columns: table.columns || [] };
            this._catalog.push(entry);
            this._catalogByName.set(String(entry.name).toLowerCase(), entry);
        }
        this._catalogError = message.success ? '' : (message.message || 'The tables of the database could not be read.');
        this._renderTablesPanel();
    }

    // The tables the code uses most, ranked. A proposal, never an addition.
    onFrequentTablesResult(message) {
        if (message.database && message.database !== appState.currentDatabase) return;
        this._panelDataDatabase = message.database || this._panelDataDatabase;
        this._frequentAvailable = message.available !== false;
        this._frequent = message.success ? (message.tables || []) : [];
        this._frequentError = message.success ? '' : (message.message || 'The most used tables could not be read.');
        this._renderTablesPanel();
    }

    // The list the panel shows: 'shown', 'frequent' or 'all'.
    _setPanelTab(name) {
        if (!name) return;
        this._panelTab = name;
        if (this.tablesTabsEl) {
            this.tablesTabsEl.querySelectorAll('.fp-tables-tab').forEach(btn => {
                const active = btn.dataset.fpltab === name;
                btn.classList.toggle('active', active);
                btn.setAttribute('aria-selected', active ? 'true' : 'false');
            });
        }
        this._updateSearchPlaceholder();
        this._renderTablesPanel();
    }

    // The search box says what it searches in the list that is shown.
    _updateSearchPlaceholder() {
        if (!this.tablesSearchInput) return;
        const placeholders = {
            shown: 'Search the tables on screen (table or column)…',
            frequent: 'Search the most used tables…',
            all: 'Search a table or a column…'
        };
        this.tablesSearchInput.placeholder = placeholders[this._panelTab] || placeholders.all;
    }

    // Nothing to show in any of the three lists: the schema shows no table
    // and the database has none. The tabs are then hidden - three empty tabs
    // are worse than a plain message. While the answers are still coming,
    // the tabs stay: there may well be something.
    _panelIsEmpty() {
        if (this._catalog === null || this._frequent === null) return false;
        return this._shownTableNames().length === 0
            && this._frequent.length === 0
            && this._catalog.length === 0;
    }

    // What the panel says when it has nothing to show.
    _emptyPanelMessage() {
        if (this._catalogError) return this._catalogError;
        if (this._frequentError) return this._frequentError;
        return 'This database has no table.';
    }

    // The rows of the list the active tab shows.
    _panelRows() {
        if (this._panelTab === 'frequent') return this._frequentRows();
        if (this._panelTab === 'all') return this._otherRows();
        return this._shownRows();
    }

    // The tables the schema draws: the query's own, the ones Expand brought
    // in, and the ones the user added by hand.
    _shownRows() {
        const rows = [];
        const seen = new Set();
        for (const table of this._fp.tables) {
            rows.push({ name: table.qualifiedName, kind: 'seed' });
            seen.add(FootprintManager._cleanName(table.qualifiedName));
        }
        for (const related of this._related || []) {
            const key = FootprintManager._cleanName(related.qualifiedName);
            if (seen.has(key)) continue;
            seen.add(key);
            // The kind is the one the host gave it ('fk', 'usage'), not a
            // guess: the list shows what the graph draws.
            rows.push({ name: related.qualifiedName, kind: related.via });
        }
        for (const name of this._manual || []) {
            const key = FootprintManager._cleanName(name);
            if (seen.has(key)) continue;
            seen.add(key);
            rows.push({ name, kind: 'added' });
        }
        return rows;
    }

    // The tables the code uses most. They are a proposal: the user adds the
    // ones they want to the schema.
    _frequentRows() {
        if (!this._frequent) return [];
        return this._frequent.map(entry => ({ name: entry.qualifiedName, kind: 'frequent', count: entry.count }));
    }

    // Every table of the database that the schema does not show yet.
    _otherRows() {
        if (!this._catalog) return [];
        const shown = new Set(this._shownTableNames().map(FootprintManager._cleanName));
        const rows = [];
        for (const table of this._catalog) {
            if (shown.has(FootprintManager._cleanName(table.name))) continue;
            rows.push({ name: table.name, kind: 'other' });
        }
        return rows;
    }

    // The rows the search keeps: a table matches its own name, or the name of
    // one of its columns - the column it matched is kept, to say what the
    // hit was.
    _panelMatches(rows, needle) {
        if (!needle) return rows;
        const kept = [];
        for (const row of rows) {
            if (row.name.toLowerCase().includes(needle)) { kept.push(row); continue; }
            const column = this._columnsOf(row.name).find(c => c.toLowerCase().includes(needle));
            if (column) kept.push({ ...row, matchedColumn: column });
        }
        return kept;
    }

    // The columns of a table: the doc of the tables on screen (fetched with
    // the schema), the catalog for the others.
    _columnsOf(name) {
        const key = FootprintManager._cleanName(name);
        const doc = this._docByName[key];
        if (doc && doc.columns) return doc.columns.map(c => c.name);
        const entry = this._catalogByName.get(key);
        return entry ? entry.columns : [];
    }

    // Whether a table is on the schema right now.
    _isShownName(name) {
        const key = FootprintManager._cleanName(name);
        return this._shownTableNames().some(n => FootprintManager._cleanName(n) === key);
    }

    // A table name without its brackets and in lower case: the key two
    // names are compared with.
    static _cleanName(name) {
        return (name || '').replace(/\[|\]/g, '').toLowerCase();
    }

    // The list of the active tab, filtered by the panel's own search.
    // Re-rendered on every state change that affects "what is shown" (see
    // _renderSchema).
    _renderTablesPanel() {
        if (!this.tablesListEl || !this._fp) return;
        this._requestPanelData();
        const nothing = this._panelIsEmpty();
        // Nothing to show: the tabs and the search would be three empty
        // lists and a search that finds nothing.
        if (this.tablesTabsEl) this.tablesTabsEl.hidden = nothing;
        if (this.tablesSearchInput) this.tablesSearchInput.hidden = nothing;
        const needle = this.tablesSearchInput ? this.tablesSearchInput.value.trim().toLowerCase() : '';
        const rows = nothing ? [] : this._panelMatches(this._panelRows(), needle);

        this.tablesListEl.innerHTML = '';
        if (rows.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'script-menu-empty';
            empty.textContent = nothing ? this._emptyPanelMessage() : this._emptyPanelText(needle);
            this.tablesListEl.appendChild(empty);
            return;
        }
        for (const row of rows) this.tablesListEl.appendChild(this._panelRow(row));
    }

    // What the list says when it has nothing to show.
    _emptyPanelText(needle) {
        if (needle) return 'No match.';
        if (this._panelTab === 'shown') return 'No table on screen.';
        if (this._panelTab === 'frequent') {
            if (this._frequent === null) return 'Looking for the tables the code uses most…';
            if (this._frequentError) return this._frequentError;
            if (!this._frequentAvailable) {
                return 'The dependency index of this database is not built, so its tables cannot be ranked. Build it in the Explorer.';
            }
            return 'No table.';
        }
        if (!this._catalog) return this._catalogError || 'Reading the tables of the database…';
        return 'No other table.';
    }

    // One row of the list: the name of the table, what it is (an icon), and
    // for the most used list, how many objects use it.
    //   - On screen: click centers the graph on the table (_centerOnTable).
    //   - Elsewhere: click adds the table to the schema (_addTable) - the
    //     proposal the user accepts. Removing a table is a separate, explicit
    //     action (the small ✕), not the same click as locating it: the two
    //     are easy to confuse otherwise, and a search should never risk
    //     removing what it finds.
    //   - A seed table (the query's own) can't be removed: it gets no ✕.
    _panelRow(row) {
        const isSeed = row.kind === 'seed';
        const isShown = this._isShownName(row.name);
        const el = document.createElement('div');
        el.className = 'fp-tables-row' + (isShown ? ' fp-tables-row-shown' : '');
        el.setAttribute('role', 'menuitem');
        el.tabIndex = 0;
        el.title = isShown
            ? `${row.name} - click to center the schema on it`
            : `${row.name} - click to add it to the schema`;
        // The icon says what the row is, not what the click does: a pinned
        // table is the query's own, a checked one is already on the schema,
        // a plus one is not there yet.
        const icon = document.createElement('i');
        icon.className = 'codicon ' + (isSeed ? 'codicon-pinned' : isShown ? 'codicon-check' : 'codicon-add');
        el.appendChild(icon);
        const label = document.createElement('span');
        label.textContent = row.name;
        el.appendChild(label);
        if (row.matchedColumn) {
            const hint = document.createElement('em');
            hint.className = 'fp-tables-hint';
            hint.textContent = row.matchedColumn;
            hint.title = 'the column that matched';
            el.appendChild(hint);
        }
        if (row.count) {
            const badge = document.createElement('span');
            badge.className = 'fp-tables-badge';
            badge.textContent = String(row.count);
            badge.title = `used by ${row.count} object${row.count === 1 ? '' : 's'}`;
            el.appendChild(badge);
        }
        const activate = () => { if (isShown) this._centerOnTable(row.name); else this._addTable(row.name); };
        el.addEventListener('click', activate);
        el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); } });
        if (isShown && !isSeed) {
            const remove = document.createElement('button');
            remove.className = 'fp-tables-row-remove';
            remove.title = `Remove ${row.name} from view`;
            remove.setAttribute('aria-label', `Remove ${row.name} from view`);
            remove.innerHTML = '<i class="codicon codicon-close"></i>';
            remove.addEventListener('click', (e) => { e.stopPropagation(); this._removeFromSchema(row.name); });
            el.appendChild(remove);
        }
        return el;
    }

    // Jumps the schema graph to an already-shown table, by name - the tables
    // panel's own way to search a table and center it. The context menu's
    // "Zoom to this table" does the same animation from a node it already
    // has in hand (see _openGraphContextMenu); this one looks the node up by
    // name instead, for the panel.
    _centerOnTable(qualifiedName) {
        if (!this._schemaCy) return;
        const node = this._schemaCy.getElementById(`s::${qualifiedName}`);
        if (!node || node.empty()) return;
        this._schemaCy.animate({ fit: { eles: node, padding: 80 } }, { duration: 250 });
    }

    // One line per column with a small icon for its role (🔑 PK, 🔗 FK - a
    // column that is both gets both), under a separator so the table name
    // reads as a header instead of just the first line of a plain list.
    // Keys only by default (compact); allColumns lists every column of the
    // table instead, for when a key-only view isn't enough to work from.
    static _schemaLabel(qualifiedName, doc, allColumns, isFunction) {
        if (!doc) return qualifiedName;
        const pk = doc.primaryKey || [];
        const pkSet = new Set(pk);
        // A Map, not an object: the column names come from the database, and
        // one of them can be 'constructor' (or 'toString', '__proto__'), which
        // would go through the prototype of a plain object - the foreign key
        // would be lost, and the column would get the FK icon for nothing.
        const fkByCol = new Map();
        for (const f of doc.foreignKeys || []) { if (!fkByCol.get(f.column)) fkByCol.set(f.column, f.refTable); }
        const allNames = (doc.columns || []).map(c => c.name);
        // PK columns first (in key order), then either every other column
        // (allColumns) or just the FK-only ones (the compact default).
        // A table-valued function has no key at all: its columns are its
        // result set, so they are all shown - the compact view would show
        // nothing but the name.
        const ordered = (isFunction || (allColumns && allNames.length))
            ? [...pk, ...allNames.filter(c => !pkSet.has(c))]
            : [...pk, ...[...fkByCol.keys()].filter(c => !pkSet.has(c))];
        const seen = new Set();
        const lines = [];
        for (const col of ordered) {
            if (seen.has(col)) continue;
            seen.add(col);
            const icon = `${pkSet.has(col) ? '🔑' : ''}${fkByCol.get(col) ? '🔗' : ''}`;
            lines.push(`${icon} ${col}`.trim());
        }
        return lines.length ? `${qualifiedName}\n${FootprintManager.SCHEMA_SEPARATOR}\n${lines.join('\n')}` : qualifiedName;
    }

    static _esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    }

    // The ELK engine (1.6 MB) is loaded the first time a schema is laid out,
    // not with the page - the way Viz.js is loaded for the dependency graph.
    static _loadElk() {
        if (FootprintManager._elkLoading) return FootprintManager._elkLoading;
        const uri = (document.querySelector('meta[name="elk-script"]') || {}).content;
        if (!uri) return Promise.resolve(null);
        FootprintManager._elkLoading = new Promise((resolve) => {
            const script = document.createElement('script');
            script.src = uri;
            script.onload = () => resolve(window.ELK || null);
            // A failure is not final: the file may be missing from an older
            // build, and the next schema asks again - so the failed tag is
            // removed instead of being left behind in <head> on every retry.
            script.onerror = () => { script.remove(); FootprintManager._elkLoading = null; resolve(null); };
            document.head.appendChild(script);
        });
        return FootprintManager._elkLoading;
    }

    // The ELK engine itself, once: null when the script could not be loaded
    // (the Schema tab then falls back on the dagre layout).
    static async _elkEngine() {
        if (FootprintManager._elk) return FootprintManager._elk;
        const Engine = await FootprintManager._loadElk();
        if (!Engine) return null;
        FootprintManager._elk = new Engine();
        return FootprintManager._elk;
    }

    // The next frame of the page: Cytoscape draws its graph in one, and
    // measures the labels of the tables in it.
    static _nextFrame() {
        return new Promise(resolve => requestAnimationFrame(() => resolve()));
    }

    // Waits for the tables to have a size: their label is measured while
    // they are drawn, and a table measured at zero would be laid out on top
    // of the others. isCurrent lets the wait give up as soon as this graph
    // is no longer the one on screen, instead of polling a destroyed cy for
    // the rest of the 10 frames.
    static async _waitForSizes(cy, isCurrent) {
        for (let i = 0; i < 10; i++) {
            await FootprintManager._nextFrame();
            if (!isCurrent()) return false;
            if (cy.nodes().every(n => n.outerWidth() > 0 && n.outerHeight() > 0)) return true;
        }
        return false;
    }

    // Drops the caches Cytoscape keeps on the style of the tables: one whose
    // size was still zero when the graph was created is left out of the hit
    // test, and would not even be clickable. The renderer rebuilds them at
    // the next frame.
    static _refreshHitTest(cy) {
        cy.nodes().dirtyStyleCache();
        const renderer = cy.renderer();
        if (renderer && typeof renderer.invalidateCachedZSortedEles === 'function') {
            renderer.invalidateCachedZSortedEles();
        }
    }

    // 'dbo.trg_Inventory_LowStock' -> 'trg_Inventory_LowStock', for a trigger-cascade
    // edge label that doesn't repeat the schema already shown on both endpoints.
    static _shortName(qualifiedName) {
        const s = String(qualifiedName || '');
        return s.includes('.') ? s.slice(s.indexOf('.') + 1) : s;
    }

    static _graphStyle() {
        const node = (bg) => ({
            'background-color': bg, 'label': 'data(label)', 'color': '#fff',
            'font-size': 11, 'text-valign': 'center', 'text-halign': 'center',
            'text-wrap': 'wrap', 'text-max-width': 140, 'width': 'label', 'height': 'label',
            'padding': '8px', 'shape': 'round-rectangle', 'text-outline-width': 0
        });
        return [
            { selector: 'node[kind = "target"]', style: { ...node('#0e639c'), 'font-weight': 'bold', 'border-width': 2, 'border-color': '#3794ff' } },
            { selector: 'node[kind = "write"]', style: node('#c0392b') },
            { selector: 'node[kind = "read"]', style: node('#5a6673') },
            { selector: 'node[kind = "trigger"]', style: { ...node('#c77d0a'), 'border-width': 2, 'border-style': 'dashed', 'border-color': '#e8a33d' } },
            { selector: 'node[kind = "possible"]', style: { ...node('#4a5160'), 'background-opacity': 0.55, 'border-width': 2, 'border-style': 'dashed', 'border-color': '#8892a0', 'color': '#cfd6de' } },
            // A table-valued function: it is read like a table, but it is one -
            // it is drawn apart, so it is never mistaken for a table.
            { selector: 'node[objKind = "function"]', style: { ...node('#7d3c98'), 'border-width': 2, 'border-style': 'dashed', 'border-color': '#c39bd3' } },
            { selector: 'node[kind = "queue"]', style: { ...node('#1f7a6d'), 'shape': 'cut-rectangle' } },
            // A table of another database: it is reached through the index of
            // that database, and drawn apart, so it is never mistaken for a
            // table of the database being analyzed.
            { selector: 'node[isExternal = 1]', style: { ...node('#2d3340', '#8892a0'), 'border-style': 'dashed' } },
            { selector: 'node[?conditional]', style: { 'border-width': 2, 'border-style': 'dotted', 'border-color': '#fff' } },
            // What the runs of the Proof tab say (see _applyProof).
            { selector: 'node[proof = "confirmed"]', style: { 'border-width': 3, 'border-style': 'solid', 'border-color': '#3fb950' } },
            { selector: 'node[proof = "surprise"]', style: { 'border-width': 3, 'border-style': 'solid', 'border-color': '#ffd33d' } },
            { selector: 'node[proof = "unseen"]', style: { 'opacity': 0.45 } },
            // Box-select feedback (the zoom toolbar's Fit button zooms to this).
            { selector: 'node:selected', style: { 'overlay-color': '#ffffff', 'overlay-opacity': 0.18, 'overlay-padding': 6 } },
            { selector: 'edge', style: { 'curve-style': 'bezier', 'width': 1.5, 'target-arrow-shape': 'triangle', 'arrow-scale': 0.9 } },
            { selector: 'edge[edge = "fk"]', style: { 'line-color': '#8892a0', 'target-arrow-color': '#8892a0' } },
            { selector: 'edge[edge = "access-write"]', style: { 'line-color': '#c0392b', 'target-arrow-color': '#c0392b', 'width': 2 } },
            { selector: 'edge[edge = "access-read"]', style: { 'line-color': '#6b7684', 'target-arrow-color': '#6b7684', 'line-style': 'dashed' } },
            { selector: 'edge[edge = "message"]', style: { 'line-color': '#2fa08f', 'target-arrow-color': '#2fa08f', 'line-style': 'dashed', 'label': 'data(label)', 'font-size': 9, 'color': '#2fa08f', 'text-rotation': 'autorotate', 'text-margin-y': -8 } },
            { selector: 'edge[edge = "access-possible"]', style: { 'line-color': '#8892a0', 'line-style': 'dotted', 'target-arrow-shape': 'none', 'opacity': 0.7 } },
            { selector: 'edge[edge = "access-trigger"]', style: {
                'line-color': '#e8a33d', 'target-arrow-color': '#e8a33d', 'line-style': 'dashed', 'width': 2,
                'label': 'data(label)', 'font-size': 9, 'color': '#e8a33d',
                'text-background-color': '#1e1e1e', 'text-background-opacity': 0.85, 'text-background-padding': 2
            } }
        ];
    }

    static _queryGraphStyle() {
        const node = (bg) => ({
            'background-color': bg, 'label': 'data(label)', 'color': '#fff',
            'font-size': 11, 'text-valign': 'center', 'text-halign': 'center',
            'text-wrap': 'wrap', 'text-max-width': 160, 'width': 'label', 'height': 'label',
            'padding': '8px', 'shape': 'round-rectangle', 'text-outline-width': 0
        });
        return [
            { selector: 'node[kind = "direct"]', style: { ...node('#0e639c'), 'border-width': 2, 'border-color': '#3794ff' } },
            { selector: 'node[kind = "via-code"]', style: { ...node('#7d3c98'), 'border-width': 2, 'border-style': 'dashed', 'border-color': '#c39bd3' } },
            { selector: 'node:selected', style: { 'overlay-color': '#ffffff', 'overlay-opacity': 0.18, 'overlay-padding': 6 } },
            { selector: 'edge', style: {
                'curve-style': 'bezier', 'width': 1.8, 'line-color': '#4a9eda', 'target-arrow-color': '#4a9eda',
                'target-arrow-shape': 'triangle', 'arrow-scale': 0.9,
                'label': 'data(label)', 'font-size': 9, 'color': '#9ecbff',
                // A long condition is wrapped: the gap between two tables is made for
                // this width (see _joinLabelWidth).
                'text-wrap': 'wrap', 'text-max-width': FootprintManager.JOIN_LABEL_MAX_WIDTH,
                'text-background-color': '#1e1e1e', 'text-background-opacity': 0.85, 'text-background-padding': 2
            } },
            // A join whose condition does not qualify its columns: the partner
            // comes from the join order, not from the condition itself.
            { selector: 'edge[confident = 0]', style: { 'line-style': 'dashed', 'line-color': '#8892a0', 'target-arrow-color': '#8892a0' } }
        ];
    }

    static _schemaStyle() {
        const node = (bg, borderColor) => ({
            'background-color': bg, 'border-color': borderColor, 'border-width': 2,
            'label': 'data(label)', 'color': '#e0e6ee', 'font-size': 11, 'line-height': 1.5,
            // Left-justified multi-line label → reads like an entity/table box
            // (name on top, one key column per line) instead of a centred blob.
            'text-valign': 'center', 'text-halign': 'center', 'text-justification': 'left',
            'text-wrap': 'wrap', 'text-max-width': 260,
            'width': 'label', 'height': 'label', 'padding': '10px', 'shape': 'round-rectangle'
        });
        return [
            // Seed: a table actually in the query/footprint. FK/usage neighbors
            // (added by Expand) get their own colors so it stays obvious which
            // is which - solid border for an FK-confirmed relationship, dashed
            // for one only seen in how other code uses these tables together
            // (never drawn with an edge - see _renderSchema).
            { selector: 'node[kind = "seed"]', style: node('#1f3a52', '#3794ff') },
            { selector: 'node[kind = "fk"]', style: node('#2d3340', '#8892a0') },
            { selector: 'node[kind = "usage"]', style: { ...node('#2d3340', '#c39bd3'), 'border-style': 'dashed' } },
            // Added by hand (Add table), not found by Expand.
            { selector: 'node[kind = "added"]', style: node('#2d3340', '#e8a33d') },
            // A table-valued function: read like a table, but it is one -
            // drawn apart, so it is never mistaken for a table.
            { selector: 'node[objKind = "function"]', style: { ...node('#3a2f4a', '#c39bd3'), 'border-style': 'dashed' } },
            // A table of another database: reached through the index of that
            // database, and drawn apart, so it is never mistaken for a table
            // of the database being analyzed.
            { selector: 'node[isExternal = 1]', style: { ...node('#2d3340', '#8892a0'), 'border-style': 'dashed' } },
            // Box-select feedback (the zoom toolbar's Fit button zooms to this).
            { selector: 'node:selected', style: { 'overlay-color': '#ffffff', 'overlay-opacity': 0.18, 'overlay-padding': 6 } },
            { selector: 'edge', style: {
                'curve-style': 'bezier', 'width': 1.5, 'line-color': '#8892a0',
                'target-arrow-shape': 'triangle', 'target-arrow-color': '#8892a0', 'arrow-scale': 0.9,
                'label': 'data(label)', 'font-size': 9, 'color': '#9aa4b2',
                'text-background-color': '#1e1e1e', 'text-background-opacity': 0.7, 'text-background-padding': 2
            } }
        ];
    }
}

// The widest a join condition gets on a line before it wraps.
FootprintManager.JOIN_LABEL_MAX_WIDTH = 200;

// Separates a schema node's table-name header from its PK/FK column list.
FootprintManager.SCHEMA_SEPARATOR = '─'.repeat(18);

// The ELK engine that places the tables of the Schema tab, and the load of
// its script (once per page) - see _loadElk.
FootprintManager._elk = null;
FootprintManager._elkLoading = null;

// cy.fit()'s own zoom level, past which a node reads as oversized rather
// than simply "fit to the pane" - see _fitCapped.
FootprintManager.FIT_ZOOM_CAP = 1.4;

// Allow unit tests to require() this file; in the webview `module` is undefined.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = FootprintManager;
}
