/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Builds a collapsible DOM tree for a JSON value. Containers (objects/arrays)
// start collapsed; their children are only built the first time they're
// expanded, so opening the modal on a huge index only ever pays the
// DOM-construction cost for whatever the user actually drills into - instead
// of eagerly formatting/rendering the entire thing up front.
function buildJsonNode(key, value, depth) {
    const isContainer = value !== null && typeof value === 'object';
    const isArray = isContainer && Array.isArray(value);
    const entries = isContainer ? (isArray ? value.map((v, i) => [i, v]) : Object.entries(value)) : null;

    const wrapper = document.createElement('div');
    wrapper.className = 'json-node';

    const row = document.createElement('div');
    row.className = 'json-row';
    row.style.paddingLeft = `${depth * 16}px`;
    wrapper.appendChild(row);

    const toggle = document.createElement('span');
    toggle.className = (isContainer && entries.length > 0) ? 'json-toggle codicon codicon-chevron-right' : 'json-toggle-spacer';
    row.appendChild(toggle);

    if (key !== null) {
        const keySpan = document.createElement('span');
        keySpan.className = 'json-key';
        keySpan.textContent = `${key}: `;
        row.appendChild(keySpan);
    }

    if (!isContainer) {
        const valueSpan = document.createElement('span');
        valueSpan.className = `json-value json-value-${value === null ? 'null' : typeof value}`;
        valueSpan.textContent = value === null ? 'null' : JSON.stringify(value);
        row.appendChild(valueSpan);
        return wrapper;
    }

    const openBrace = isArray ? '[' : '{';
    const closeBrace = isArray ? ']' : '}';
    const preview = document.createElement('span');
    preview.className = 'json-preview';
    preview.textContent = entries.length === 0
        ? `${openBrace}${closeBrace}`
        : `${openBrace}…${closeBrace} (${entries.length} ${isArray ? 'item' : 'key'}${entries.length === 1 ? '' : 's'})`;
    row.appendChild(preview);

    if (entries.length === 0) return wrapper;

    const childrenEl = document.createElement('div');
    childrenEl.className = 'json-children';
    childrenEl.style.display = 'none';
    wrapper.appendChild(childrenEl);

    let built = false;
    const expand = () => {
        toggle.classList.replace('codicon-chevron-right', 'codicon-chevron-down');
        preview.style.display = 'none';
        childrenEl.style.display = '';
        if (built) return;
        built = true;
        const renderChildren = () => {
            for (const [k, v] of entries) childrenEl.appendChild(buildJsonNode(k, v, depth + 1));
        };
        // Building DOM for a very large container (e.g. the "objects" map on a
        // big database) can itself take a noticeable moment - defer past the
        // next paint so the chevron flip is visible before that work runs,
        // instead of the click just appearing to hang.
        if (entries.length > 200) {
            childrenEl.textContent = 'Expanding…';
            setTimeout(() => { childrenEl.textContent = ''; renderChildren(); }, 0);
        } else {
            renderChildren();
        }
    };
    const collapseNode = () => {
        toggle.classList.replace('codicon-chevron-down', 'codicon-chevron-right');
        preview.style.display = '';
        childrenEl.style.display = 'none';
    };
    const toggleHandler = () => {
        if (childrenEl.style.display === 'none') expand(); else collapseNode();
    };
    toggle.addEventListener('click', toggleHandler);
    preview.addEventListener('click', toggleHandler);

    return wrapper;
}

function renderJsonTree(container, data) {
    container.innerHTML = '';
    if (data === null || typeof data !== 'object') {
        container.textContent = JSON.stringify(data, null, 2);
        return;
    }
    const isArray = Array.isArray(data);
    const entries = isArray ? data.map((v, i) => [i, v]) : Object.entries(data);
    for (const [k, v] of entries) container.appendChild(buildJsonNode(k, v, 0));
}

// Simple Objects Tab Manager (now backed by a modal opened from the top-bar indicator)
class ObjectsTabManager {
    constructor() {
        this.objectsJsonContent = document.getElementById('objectsJsonContent');
        this.forceReindexBtn = document.getElementById('forceReindexBtn');
        this.indicatorBtn = document.getElementById('objectsIndicatorBtn');
        this.indicatorDot = document.getElementById('objectsIndicatorDot');
        this.modalOverlay = document.getElementById('objectsModalOverlay');
        this.modalCloseBtn = document.getElementById('objectsModalCloseBtn');
        this.currentDatabase = null;
        this.status = 'none'; // none | indexing | ready | stale | error
        this.noticeEl = document.getElementById('indexNotice');
        this.visibilityEl = document.getElementById('visibilityNotice');
        this._partial = null; // the database this account only sees a part of
        this.state = 'unknown'; // what the host said: none | ready | stale | building | unknown
        this._dismissed = new Set(); // databases whose notice the user closed with "Not now"
        this._loadedForDatabase = null; // which database the displayed index belongs to
        this._rawIndexData = null; // last index received, formatted lazily (see _renderJsonIfNeeded)
        this._jsonRendered = false;
        this.statsContent = document.getElementById('indexStatsContent');
        this.referencesContent = document.getElementById('indexReferencesContent');
        this.view = 'json'; // json | stats | references - which part of the Index window is shown
        this._statsMarkdown = '';
        // The report of the database: the references the server could not
        // resolve, and the other databases this one points at.
        this._indexReport = null;
        this.initEventListeners();
    }

    initEventListeners() {
        if (this.forceReindexBtn) {
            this.forceReindexBtn.addEventListener('click', () => this.handleForceReindex());
        }
        if (this.indicatorBtn) {
            this.indicatorBtn.addEventListener('click', () => {
                // While the index is built, the dot shows the progress that was put away.
                if (this.status === 'indexing' && window.indexingModalManager && window.indexingModalManager.reopen()) return;
                this.openModal();
            });
        }
        // The notice's buttons, and any "Build index" link shown in place of a missing result.
        document.addEventListener('click', (e) => {
            const target = e.target.closest('[data-index-action]');
            if (!target) return;
            if (target.dataset.indexAction === 'build') this.buildIndex();
            else if (target.dataset.indexAction === 'dismiss') this.dismissNotice();
            else if (target.dataset.indexAction === 'dismiss-visibility' && this.visibilityEl) this.visibilityEl.hidden = true;
        });
        // The Index / Stats tabs of the Index window, and the report button of the Stats view.
        this.modalOverlay.addEventListener('click', (e) => {
            const tab = e.target.closest('[data-index-view]');
            if (tab) { this.showView(tab.dataset.indexView); return; }
            const action = e.target.closest('[data-index-stats-action]');
            if (action && action.dataset.indexStatsAction === 'copy') { this.copyStatsReport(); return; }
            // The index of another database: built when the user clicks, like
            // every other build - the report offers it, it does not do it.
            const build = e.target.closest('[data-index-report-action]');
            if (build && build.dataset.indexReportAction === 'build') {
                const database = build.dataset.database;
                build.disabled = true;
                build.textContent = `Building the index of ${database}…`;
                vscode.postMessage({ command: 'buildExternalIndex', database });
            }
        });
        if (this.modalCloseBtn) {
            this.modalCloseBtn.addEventListener('click', () => this.closeModal());
        }
        if (this.modalOverlay) {
            this.modalOverlay.addEventListener('click', (e) => {
                if (e.target === this.modalOverlay) this.closeModal();
            });
        }
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.modalOverlay.classList.contains('visible')) {
                this.closeModal();
            }
        });
    }

    openModal() {
        this.modalOverlay.classList.add('visible');
        this._renderJsonIfNeeded();
        if (this.view === 'stats') this.requestStats();
        if (this.view === 'references') this.requestReport();
    }

    closeModal() {
        this.modalOverlay.classList.remove('visible');
    }

    // Switches the Index window between the raw index, the statistics of the
    // builds, and the report of what the server could not resolve.
    showView(view) {
        this.view = view;
        this.modalOverlay.querySelectorAll('[data-index-view]').forEach(tab => tab.classList.toggle('active', tab.dataset.indexView === view));
        this.objectsJsonContent.hidden = view !== 'json';
        if (this.statsContent) this.statsContent.hidden = view !== 'stats';
        if (this.referencesContent) this.referencesContent.hidden = view !== 'references';
        if (view === 'stats') this.requestStats();
        if (view === 'references') this.requestReport();
    }

    requestStats() {
        if (this.currentDatabase) vscode.postMessage({ command: 'getBuildStats', database: this.currentDatabase });
    }

    onBuildStats(message) {
        if (message.database !== this.currentDatabase || !this.statsContent) return;
        this._statsMarkdown = message.markdown || '';
        this.statsContent.innerHTML = IndexStatsView.html({ runs: message.runs });
    }

    // The report of the database: asked for when the tab is shown, and
    // again after the index of another database has been built.
    requestReport() {
        if (this.currentDatabase) vscode.postMessage({ command: 'getIndexReport', database: this.currentDatabase });
    }

    onIndexReport(message) {
        if (message.database !== this.currentDatabase || !this.referencesContent) return;
        this._indexReport = message.report || null;
        this._renderIndexReport();
    }

    // The index of another database has just been built: the report says so.
    onExternalIndexBuilt(message) {
        if (!message || !message.success) return;
        if (this.view === 'references') this.requestReport();
    }

    // What the server could not resolve, and the other databases this one
    // points at. A report about the DATABASE belongs here: in the details of
    // every object it would be repeated on every one of them, for nothing.
    _renderIndexReport() {
        if (!this.referencesContent) return;
        const report = this._indexReport;
        if (!report) {
            this.referencesContent.innerHTML = '<p class="placeholder-text">The report of this database is not available.</p>';
            return;
        }
        const esc = value => this.escapeHtml(String(value));
        const parts = [];

        // The objects whose references the server could not resolve AT ALL:
        // the module is encrypted, or the database it reads cannot be read.
        const incomplete = report.incomplete || [];
        if (incomplete.length > 0) {
            const names = incomplete.map(o => {
                const how = o.approximate ? 'the tables it uses were read from its code' : 'no dependency is known';
                return `<li>${esc(o.name)} <small>(${esc(o.type)}, ${how})</small></li>`;
            });
            parts.push(`<h4>The server could not resolve the references of ${incomplete.length} object${incomplete.length > 1 ? 's' : ''}</h4>
                <p>The module is encrypted, or the database it reads cannot be read: what is known of their references comes from their code.</p>
                <ul class="index-report-list">${names.join('')}</ul>`);
        }

        // The references that name nothing in this database: the object they
        // call is really not there. They are named - "3 objects" is not
        // something the user can act on.
        const unresolved = report.unresolved || [];
        if (unresolved.length > 0) {
            const names = unresolved.map(o => `<li>${esc(o.name)} <small>(${esc(o.type)}) - ${esc((o.references || []).join(', '))}</small></li>`);
            parts.push(`<h4>${unresolved.length} object${unresolved.length > 1 ? 's call' : ' calls'} something this database does not hold</h4>
                <p>The name of what is missing is given: the module calls it, and no object of this database carries that name.</p>
                <ul class="index-report-list">${names.join('')}</ul>`);
        }

        // The references the server could not bind, and could not name a
        // schema for: nothing is said about them being missing - the object
        // may well be in another schema.
        const unbound = report.unbound || [];
        if (unbound.length > 0) {
            const names = unbound.map(o => `<li>${esc(o.name)} <small>(${esc(o.type)}) - ${esc((o.references || []).join(', '))}</small></li>`);
            parts.push(`<h4>${unbound.length} object${unbound.length > 1 ? 's reference' : ' references'} something the server could not name a schema for</h4>
                <p>The server did not say which schema the object is in, so it may well exist in this database.</p>
                <ul class="index-report-list">${names.join('')}</ul>`);
        }

        // The other databases this one points at: their references are
        // resolved in their own index.
        const external = report.externalDatabases || [];
        if (external.length > 0) {
            const rows = external.map(entry => {
                const action = !entry.indexBuilt && entry.onServer
                    ? `<button class="index-report-action" data-index-report-action="build" data-database="${esc(entry.database)}">Build the index of ${esc(entry.database)}</button>`
                    : (entry.indexBuilt
                        ? '<span class="index-report-state">its index is built</span>'
                        : '<span class="index-report-state">it is not on this server</span>');
                const objects = entry.objects || [];
                const shown = objects.slice(0, 8).map(name => esc(name)).join(', ');
                const more = objects.length > 8 ? ` and ${objects.length - 8} more` : '';
                return `<li><strong>${esc(entry.database)}</strong> - ${objects.length} object${objects.length > 1 ? 's' : ''} point${objects.length > 1 ? '' : 's'} at it${shown ? ` (${shown}${more})` : ''}. ${action}</li>`;
            });
            parts.push('<h4>The other databases this one points at</h4>'
                + '<p>The references to them are resolved in their own index - build it and the references are known.</p>'
                + `<ul class="index-report-list">${rows.join('')}</ul>`);
        }

        if (parts.length === 0) {
            parts.push('<p class="placeholder-text">Everything is known: every reference of this database is resolved.</p>');
        }
        this.referencesContent.innerHTML = parts.join('');
    }

    copyStatsReport() {
        if (!this._statsMarkdown) return;
        navigator.clipboard.writeText(this._statsMarkdown).catch(() => {});
    }

    // Builds the collapsible tree for the current index, deferred until the
    // modal is actually opened (instead of eagerly whenever an index result
    // arrives). Top-level containers start collapsed, so this itself is cheap
    // regardless of index size - see buildJsonNode for the per-node lazy
    // expansion that keeps large subtrees (e.g. "objects") cheap too.
    _renderJsonIfNeeded() {
        if (this._jsonRendered || !this._rawIndexData) return;
        renderJsonTree(this.objectsJsonContent, this._rawIndexData);
        this._jsonRendered = true;
    }

    // Reflect index status on the top-bar indicator dot
    setStatus(status, title) {
        this.status = status;
        if (this.indicatorDot) {
            this.indicatorDot.className = `indicator-dot dot-${status}`;
        }
        if (title) this._title = title;
        if (this.indicatorBtn && title) {
            this.indicatorBtn.title = this._partial && this._partial === this.currentDatabase ? `${title} - only for what this account sees: VIEW DEFINITION is missing` : title;
        }
    }

    // Called when database changes. Never builds anything: when Explorer is
    // open it only asks where the index of the new database stands, otherwise
    // that waits until Explorer is opened (TabManager.onExplorerTabActivated).
    onDatabaseChanged(database) {
        this.currentDatabase = database;
        this.state = 'unknown';
        this.hideNotice();
        this._partial = null;
        appState.partialView = false;
        if (this.visibilityEl) this.visibilityEl.hidden = true;
        appState.indexState = 'unknown';

        if (!database) {
            this.showPlaceholder();
            this.forceReindexBtn.disabled = true;
            this.indicatorBtn.disabled = true;
            this.setStatus('none', 'No database selected');
            return;
        }

        this.forceReindexBtn.disabled = false;
        this.indicatorBtn.disabled = false;

        if (appState.activeTab === 'explorer') {
            this.requestIndex(database);
        } else {
            this.showPlaceholder();
            this.setStatus('none', 'Index status is checked when Explorer is opened');
        }
    }

    // Asks the host where the index of `database` stands (none / ready / stale /
    // building). Only looks: the index is built when the user asks for it
    // (buildIndex), never as a side effect of opening the Explorer.
    requestIndex(database) {
        if (!database) return;
        vscode.postMessage({ command: 'getIndexStatus', database });
    }

    // The host's answer to requestIndex.
    onIndexStatus(message) {
        if (message.database !== this.currentDatabase) return;
        this.state = message.state;
        appState.indexState = message.state;

        switch (message.state) {
            case 'ready':
            case 'stale':
                this.setStatus(message.state, message.state === 'ready'
                    ? 'Index up to date'
                    : 'Index out of date - the schema changed since it was built');
                // Load what is cached (for the viewer) - this reads, it does not build.
                if (this._loadedForDatabase !== message.database) {
                    vscode.postMessage({ command: 'loadIndex', database: message.database });
                }
                if (message.state === 'stale' && !this._dismissed.has(message.database)) this.showNotice('stale', message);
                else this.hideNotice();
                break;
            case 'none':
                this._loadedForDatabase = null;
                this._rawIndexData = null;
                this._jsonRendered = false;
                this.setStatus('none', 'Index not built - see the notice in Explorer');
                this.objectsJsonContent.innerHTML = '<p class="placeholder-text">The index of this database has not been built yet. Use "Build index" in the Explorer notice.</p>';
                if (!this._dismissed.has(message.database)) this.showNotice('none', message);
                else this.hideNotice();
                break;
            case 'building':
                this.setStatus('indexing', 'Indexing...');
                this.hideNotice();
                break;
            default:
                this.setStatus('none', 'Index status unavailable');
                this.hideNotice();
        }
    }

    // Without VIEW DEFINITION the server leaves out the objects the account has no right on, and
    // gives no code: an empty "Referenced by" would read as "nobody uses it".
    onVisibility(message) {
        if (message.database !== this.currentDatabase) return;
        const known = this._partial === message.database;
        this._partial = message.complete ? null : message.database;
        appState.partialView = !message.complete;
        if (this._title) this.setStatus(this.status, this._title);
        if (!this.visibilityEl) return;
        if (message.complete) { this.visibilityEl.hidden = true; return; }
        if (known) return;
        const db = this.escapeHtml(message.database);
        this.visibilityEl.innerHTML = `
            <i class="codicon codicon-eye-closed index-notice-icon"></i>
            <div class="index-notice-body"><div><strong>This account does not see all of ${db}.</strong>
                It does not have the VIEW DEFINITION permission on the database: the procedures, functions and triggers it has no right on are not listed, and the code it may not read is not analyzed. The dependencies and the footprints only tell what it sees.</div>
                <p>An administrator can grant it: <code>GRANT VIEW DEFINITION TO [this user]</code>, in ${db}. The index has to be updated after that.</p></div>
            <div class="index-notice-actions"><button data-index-action="dismiss-visibility">Close</button></div>`;
        this.visibilityEl.hidden = false;
    }

    // The explanation and the choice, shown above the Explorer while there is
    // no usable index. kind: 'none' | 'stale'.
    showNotice(kind, message) {
        if (!this.noticeEl) return;
        const db = this.escapeHtml(this.currentDatabase);
        const icon = '<i class="codicon codicon-info index-notice-icon"></i>';
        let body;
        let after = ''; // folded away: the list of changed objects can be long
        if (kind === 'stale') {
            const built = message.builtAt ? this.escapeHtml(new Date(message.builtAt).toLocaleString()) : 'earlier';
            body = `<strong>The index of ${db} is out of date.</strong>
                It was built on ${built}: dependencies and column usage may be wrong or missing for the objects that changed since. Only those are analyzed again.`;
            after = this.changesHtml(message.changes);
        } else {
            body = `<strong>The dependency index of ${db} is not built.</strong>
                The tree, the graph, the column usage and the write footprint need it. It only runs when you ask.`;
            after = `<details class="index-changes"><summary>What it does, and what it costs</summary>
                <p>It records which views, procedures, functions and triggers use which tables and columns, by reading the definition of every object: from a few seconds to several minutes on a large database, with some load on the server. The result is saved on this computer, so the next time only the changed objects are analyzed.</p>
                <p>Without it, everything else works as usual: the list, the structure, the code, the comments, the search and the Query tab.</p></details>`;
        }
        this.noticeEl.innerHTML = `
            ${icon}
            <div class="index-notice-body">
                <div>${body}</div>
                ${after}
            </div>
            <div class="index-notice-actions">
                <button class="primary" data-index-action="build">${kind === 'stale' ? 'Update index' : 'Build index'}</button>
                <button data-index-action="dismiss">Not now</button>
            </div>`;
        this.noticeEl.hidden = false;
    }

    // The objects an update would re-analyze, as a collapsible list.
    changesHtml(changes) {
        if (!changes) return '';
        const LIMIT = 100;
        const groups = [['modified', 'Modified'], ['added', 'New'], ['removed', 'Removed']];
        const total = groups.reduce((n, [key]) => n + (changes[key] || []).length, 0);
        if (total === 0) return '';
        let shown = 0;
        const sections = groups.map(([key, label]) => {
            const names = (changes[key] || []).slice(0, Math.max(0, LIMIT - shown));
            shown += names.length;
            if (names.length === 0) return '';
            const more = (changes[key] || []).length - names.length;
            return `<div class="index-changes-group"><span class="index-changes-label">${label} (${(changes[key] || []).length})</span>`
                + `<ul>${names.map(n => `<li>${this.escapeHtml(n)}</li>`).join('')}${more > 0 ? `<li>... and ${more} more</li>` : ''}</ul></div>`;
        }).join('');
        return `<details class="index-changes"><summary>${total} object${total === 1 ? '' : 's'} to re-analyze</summary>${sections}</details>`;
    }

    hideNotice() {
        if (this.noticeEl) this.noticeEl.hidden = true;
    }

    // "Not now": the notice stays away for this database until the panel is reopened.
    dismissNotice() {
        if (this.currentDatabase) this._dismissed.add(this.currentDatabase);
        this.hideNotice();
    }

    // The user's decision to build (or update) the index.
    buildIndex() {
        const database = this.currentDatabase;
        if (!database) return;
        this.hideNotice();
        this.showLoading('Indexing...');
        this.setStatus('indexing', 'Indexing...');
        // The object list/graph stay greyed out until displayIndex unlocks them -
        // they'd otherwise read from a stale or half-built index.
        if (window.explorerManager) window.explorerManager.setPanelsLocked(true);
        vscode.postMessage({ command: 'getIndex', database });
    }

    // Handle force reindex button click
    handleForceReindex() {
        if (!this.currentDatabase) {
            return;
        }

        // Use VS Code's showWarningMessage instead of confirm()
        vscode.postMessage({
            command: 'confirmForceReindex',
            database: this.currentDatabase
        });
    }

    // Handle confirmation response from backend
    onForceReindexConfirmed(database) {
        this.showLoading('Force reindexing...');
        this.forceReindexBtn.disabled = true;

        vscode.postMessage({
            command: 'forceReindex',
            database: database
        });
    }

    // Handle indexing started
    onIndexingStarted(database, forced = false) {
        const message = forced ? 'Force reindexing started...' : 'Indexing started...';
        this.showLoading(message);
        this.forceReindexBtn.disabled = true;
        this.setStatus('indexing', message);
    }

    // Handle indexing cancelled
    onIndexingCancelled(result) {
        this.forceReindexBtn.disabled = false;
        // A cancellation for a database the user has since switched away from
        // shouldn't stomp on whatever's now shown for the current one.
        if (result.database && result.database !== this.currentDatabase) return;
        this.objectsJsonContent.innerHTML = `<p class="placeholder-text">${this.escapeHtml(result.message)}</p>`;
        this.setStatus(this.currentDatabase ? 'error' : 'none', result.message);
        this.requestIndex(this.currentDatabase);
    }

    escapeHtml(text) {
        if (text === null || text === undefined) return '';
        return String(text).replace(/[&<>"']/g, ch => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
        ));
    }

    // Show loading state
    showLoading(message = 'Loading database index...') {
        this.objectsJsonContent.innerHTML = `<p class="placeholder-text">${this.escapeHtml(message)}</p>`;
    }

    // Show placeholder
    showPlaceholder() {
        this.objectsJsonContent.innerHTML = '<p class="placeholder-text">Select a database to view the raw JSON index of all objects.</p>';
    }

    // Store the raw JSON index; the (potentially expensive) formatting is
    // deferred to _renderJsonIfNeeded, only once the modal is actually opened.
    // database is whichever database this result actually belongs to (may not
    // be this.currentDatabase anymore if the user switched database while the
    // build was in flight) - tracking it separately from the displayed data is
    // what lets requestIndex tell "already loaded" apart from "stale result".
    displayIndex(indexData, database = this.currentDatabase) {
        this.forceReindexBtn.disabled = false;
        if (window.explorerManager) window.explorerManager.setPanelsLocked(false);

        if (!indexData) {
            if (database === this.currentDatabase) {
                this.objectsJsonContent.innerHTML = '<p class="placeholder-text">No index data available.</p>';
                this.setStatus(this.currentDatabase ? 'error' : 'none', 'Indexing failed or was cancelled');
                // Offer the choice again.
                this.requestIndex(database);
            }
            return;
        }

        this._loadedForDatabase = database;

        // A result for a database the user has since switched away from -
        // keep it cached (requestIndex won't refetch it needlessly later) but
        // don't overwrite what's currently on screen for a different database.
        if (database !== this.currentDatabase) return;

        this._rawIndexData = indexData;
        this._jsonRendered = false;
        // A loaded cached index may be out of date: keep what the status said.
        if (this.state === 'stale') {
            this.setStatus('stale', 'Index out of date - the schema changed since it was built');
        } else {
            this.state = 'ready';
            appState.indexState = 'ready';
            this.hideNotice();
            this.setStatus('ready', 'Index up to date');
        }

        // A build just finished: its figures are new.
        if (this.view === 'stats') this.requestStats();

        if (this.modalOverlay.classList.contains('visible')) {
            this._renderJsonIfNeeded();
        } else {
            this.objectsJsonContent.innerHTML = '<p class="placeholder-text">Index ready - click to view.</p>';
        }
    }

    // Handle indexing progress
    onIndexingProgress(progress) {
        this.objectsJsonContent.innerHTML = `<p class="placeholder-text">Indexing in progress... ${progress.progress}% (${progress.current}/${progress.total})<br>${this.escapeHtml(progress.message)}</p>`;
    }

    // Handle indexing completion
    onIndexingCompleted(database, success, message) {
        this.forceReindexBtn.disabled = false;

        // A build that finished for another database than the one on
        // screen says nothing about the index of this one: announcing
        // "Index up to date" here would promise an index this database
        // may not have at all.
        const isCurrentDatabase = database === this.currentDatabase;

        if (success) {
            if (isCurrentDatabase) {
                this.setStatus('ready', 'Index up to date');
                // Read the index that was just built (this does not build anything).
                this._loadedForDatabase = null;
                this.state = 'ready';
            } else {
                this._restoreStatus();
            }
            vscode.postMessage({
                command: 'loadIndex',
                database: database
            });
        } else if (isCurrentDatabase) {
            this.objectsJsonContent.innerHTML = `<p class="placeholder-text">Indexing failed: ${this.escapeHtml(message)}</p>`;
            this.setStatus('error', message);
            this.requestIndex(database);
        } else {
            this._restoreStatus();
        }
    }

    // Puts the status dot back to what the index of the database on
    // screen really is, after a message about another database arrived.
    _restoreStatus() {
        switch (this.state) {
            case 'ready':
                this.setStatus('ready', 'Index up to date');
                break;
            case 'stale':
                this.setStatus('stale', 'Index out of date - the schema changed since it was built');
                break;
            case 'building':
                this.setStatus('indexing', 'Indexing...');
                break;
            case 'none':
                this.setStatus('none', 'Index not built - see the notice in Explorer');
                break;
            default:
                this.setStatus('none', 'Index status unavailable');
                break;
        }
    }

    // Handle force reindex completion
    onForceReindexCompleted(database, success, message) {
        this.onIndexingCompleted(database, success, message);
    }
}
