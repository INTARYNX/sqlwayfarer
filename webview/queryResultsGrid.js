/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// The "Top Operations" tabular view of an execution plan, next to the
// graphical one: one row per RelOp (see QueryPlanAnalyzer), sortable and
// filterable, with the metric that matters most - each operator's own cost %,
// the same number the diagram already shows under its node - as the default
// sort. `when` hides a column the current plan has no data for (Act. Rows/
// Executions need an actual, not estimated, plan; Statement only earns its
// place with more than one statement in the run).
const PLAN_OPS_COLUMNS = [
    { key: 'statement', label: 'Statement', numeric: false, when: a => a.multiStatement },
    { key: 'operation', label: 'Operation', numeric: false },
    { key: 'object', label: 'Object', numeric: false },
    { key: 'estimatedRows', label: 'Est. Rows', numeric: true },
    { key: 'actualRows', label: 'Act. Rows', numeric: true, when: a => a.hasActual },
    { key: 'actualExecutions', label: 'Act. Executions', numeric: true, when: a => a.hasActual },
    { key: 'costPercent', label: 'Cost %', numeric: true },
    { key: 'subtreeCost', label: 'Subtree Cost', numeric: true },
    { key: 'avgRowSize', label: 'Avg Row Size', numeric: true }
];

function planSortValue(row, key) {
    if (key === 'statement') return row.statementText || '';
    if (key === 'operation') return row.physicalOp + row.logicalOp;
    return row[key];
}

function planCellText(row, key) {
    switch (key) {
        case 'statement': return QueryManager.truncate(row.statementText, 60) || `Statement ${row.statementId}`;
        case 'operation': return row.physicalOp + (row.logicalOp ? ` (${row.logicalOp})` : '');
        case 'object': return row.object || '';
        case 'costPercent': return `${row.costPercent.toFixed(1)}%`;
        case 'subtreeCost': return Number(row.subtreeCost.toFixed(6)).toString();
        default: return row[key] === null ? '–' : Math.round(row[key]).toLocaleString();
    }
}

// The part of the Query tool that shows what a run returned: the result sets, the
// grid (sort, filter, resize, more rows), the messages, the plans and the
// errors. It is mixed into QueryManager (see queryManager.js), so `this` is the
// QueryManager.
class QueryResultsMethods {
    copyResultSet(set) {
        const tsv = QueryManager.toDelimited(set, '\t');
        navigator.clipboard.writeText(tsv).then(
            () => this.setStatus(`Copied ${set.rows.length} row(s) to clipboard.`, 'success'),
            () => this.setStatus('Copy to clipboard failed.', 'error')
        );
    }

    exportResultSetCsv(set, index) {
        const suffix = this.lastResultSets.length > 1 ? `-${index + 1}` : '';
        this._exportResultSet({
            command: 'exportCsv',
            csv: QueryManager.toDelimited(set, ','),
            defaultName: `query-results${suffix}.csv`
        }, set);
    }

    exportResultSetJson(set, index) {
        const suffix = this.lastResultSets.length > 1 ? `-${index + 1}` : '';
        this._exportResultSet({
            command: 'exportJson',
            json: QueryManager.toJson(set),
            defaultName: `query-results${suffix}.json`
        }, set);
    }

    exportResultSetFile(set, index, format) {
        const suffix = this.lastResultSets.length > 1 ? `-${index + 1}` : '';
        const specs = {
            md:  { format: 'Markdown', ext: 'md',  bom: false, text: () => QueryManager.toMarkdown(set) },
            xml: { format: 'XML',      ext: 'xml', bom: false, text: () => QueryManager.toXml(set) },
            txt: { format: 'Text',     ext: 'txt', bom: true,  text: () => QueryManager.toText(set) },
            xls: { format: 'Excel',    ext: 'xls', bom: false, text: () => QueryManager.toExcelXml(set) }
        };
        const spec = specs[format];
        if (!spec) return;
        this._exportResultSet({
            command: 'exportResultFile',
            content: spec.text(),
            defaultName: `query-results${suffix}.${spec.ext}`,
            format: spec.format,
            extension: spec.ext,
            bom: spec.bom
        }, set);
    }

    // The export of a result set: the request names the tab that asked for
    // it, so the answer comes back to that tab. The note about the rows that
    // are not in the set travels with the request, not with the tab.
    _exportResultSet(message, set) {
        // set is already capped to the Max rows limit by the time it gets here -
        // the export can only ever contain what's in it, never the full result set.
        const truncation = set.rows.length < set.totalRows
            ? { shown: set.rows.length, total: set.totalRows }
            : null;
        const tabId = this._activeTabKey();
        const request = Object.assign({ tabId }, message);
        const deliver = answer => this.onCsvExported(answer, { tabId, truncation });
        if (typeof window !== 'undefined' && window.exportQueue) {
            window.exportQueue.ask(deliver, () => vscode.postMessage(request));
            return;
        }
        vscode.postMessage(request);
    }

    // The answer of an export: it is said in the tab that asked for it, with
    // the note of its own export.
    onCsvExported(message, entry) {
        const key = entry && entry.tabId != null ? entry.tabId : this._tabKeyOf(message);
        if (!this._tabExists(key)) return;
        const truncation = entry ? entry.truncation : null;
        const format = message.format || 'CSV';
        this._inTab(key, () => {
            if (message.success) {
                const note = truncation
                    ? ` (showing ${truncation.shown} of ${truncation.total} rows - raise Max rows to export more)`
                    : '';
                this.setStatus(`${format} saved to ${message.path}${note}`, 'success');
            } else if (message.cancelled) {
                this.setStatus(`${format} export cancelled.`, '');
            } else {
                this.setStatus(`${format} export failed: ${message.message}`, 'error');
            }
        });
    }

    // === One results view per query tab ===
    //
    // The results pane belongs to the active tab: leaving a tab sets what it
    // shows aside (the DOM itself, with the data behind it and the status), and
    // coming back puts it as it was.

    captureResultsView() {
        const nodes = document.createDocumentFragment();
        const scroll = this.resultsContainer.querySelector('.result-scroll');
        const view = {
            scrollTop: scroll ? scroll.scrollTop : 0,
            scrollLeft: scroll ? scroll.scrollLeft : 0,
            lastResultSets: this.lastResultSets,
            gridState: this._gridState,
            activeResultIndex: this.activeResultIndex,
            planAnalysis: this._planAnalysis,
            planXmls: this._planXmls,
            planCompare: this._planCompare,
            planOpsState: this._planOpsState,
            planSubtab: this._planSubtab,
            // Only set between a plan being drawn and the Diagram sub-tab
            // (hidden by default - see displayResultSets) actually being shown;
            // otherwise another tab's run would overwrite it before this one
            // ever reads it back (renderPendingPlanIfVisible, showPlanSubtab).
            pendingPlanXmls: this._pendingPlanXmls,
            statusText: this.status.textContent,
            statusClass: this.status.className,
            nodes
        };
        while (this.resultsContainer.firstChild) nodes.appendChild(this.resultsContainer.firstChild);
        return view;
    }

    // `view` is null for a tab that never ran anything: the empty pane.
    restoreResultsView(view) {
        this.resultsContainer.textContent = '';
        if (!view) {
            this.lastResultSets = [];
            this._gridState = [];
            this.activeResultIndex = 0;
            this._planAnalysis = null;
            this._planXmls = null;
            this._planCompare = null;
            this._planOpsState = null;
            this._planSubtab = 'topops';
            this._pendingPlanXmls = null;
            this.setResultsHtml('<p class="placeholder-text">Run a query to see results here.</p>');
            this.setStatus(this.targetDatabase() ? '' : 'Select a database above to run queries.', '');
            return;
        }
        this.lastResultSets = view.lastResultSets;
        this._gridState = view.gridState;
        this.activeResultIndex = view.activeResultIndex;
        this._planAnalysis = view.planAnalysis;
        this._planXmls = view.planXmls || null;
        this._planCompare = view.planCompare || null;
        this._planOpsState = view.planOpsState;
        this._planSubtab = view.planSubtab;
        this._pendingPlanXmls = view.pendingPlanXmls;
        this.resultsContainer.appendChild(view.nodes);
        this.status.textContent = view.statusText;
        this.status.className = view.statusClass;
        const scroll = this.resultsContainer.querySelector('.result-scroll');
        if (scroll) { scroll.scrollTop = view.scrollTop; scroll.scrollLeft = view.scrollLeft; }
        if (this._planSubtab === 'compare') this.renderComparisonPlansIfVisible();
    }

    _tabExists(tabId) {
        const files = window.queryFileManager;
        return !files || tabId == null || !files.tabs || files.tabs.some(t => t.id === tabId);
    }

    // What concerns a tab is drawn in that tab's own view, then the view on
    // screen comes back: it may no longer be the one that ran the query.
    _inTab(tabId, show) {
        const files = window.queryFileManager;
        const owner = files && tabId != null && files.tabs ? files.tabs.find(t => t.id === tabId) : null;
        if (!owner || owner.id === files.activeTabId) { show(); return; }
        const onScreen = this.captureResultsView();
        this.restoreResultsView(owner.results || null);
        try { show(); } finally {
            owner.results = this.captureResultsView();
            this.restoreResultsView(onScreen);
        }
    }

    // The answer of a run: the tab is idle again, and shows it. An answer for a
    // tab that has been closed is dropped.
    _onRunAnswer(message, show) {
        const key = this._tabKeyOf(message);
        if (!this._tabExists(key)) return;
        this.setRunning(false, true, key);
        this._inTab(key, show);
    }

    onQueryResult(message) { this._onRunAnswer(message, () => this._showQueryResult(message)); }

    _showQueryResult(message) {
        const resultSets = message.resultSets || [];
        this.lastResultSets = resultSets;
        const duration = this.formatDuration(message.durationMs);
        const planXmls = message.planXmls || [];

        if (resultSets.length === 0) {
            const affected = Array.isArray(message.rowsAffected)
                ? message.rowsAffected.reduce((sum, n) => sum + n, 0)
                : 0;
            if (planXmls.length > 0) {
                this.displayResultSets(resultSets, message.timeline, planXmls);
            } else {
                let html = `<p class="placeholder-text">Query executed successfully. ${affected} row(s) affected.</p>`;
                html += this.buildMessagesBlock(message.timeline, resultSets);
                this.setResultsHtml(html);
            }
            this.setStatus(`Done in ${duration} — ${affected} row(s) affected.`, 'success');
            return;
        }

        this.displayResultSets(resultSets, message.timeline, planXmls);

        const totalShown = resultSets.reduce((sum, set) => sum + set.rows.length, 0);
        const totalRows = resultSets.reduce((sum, set) => sum + set.totalRows, 0);
        const truncated = totalShown < totalRows ? ` (showing ${totalShown} of ${totalRows})` : '';
        const setsLabel = resultSets.length > 1 ? `${resultSets.length} result sets, ` : '';
        this.setStatus(`Done in ${duration} — ${setsLabel}${totalRows} row(s)${truncated}.`, 'success');
    }

    // Response to getEstimatedPlan: never produces result sets or messages,
    // just the plan(s) - reuses displayResultSets so the Execution Plan tab
    // is built the exact same way as for an actual-plan run.
    onPlanResult(message) { this._onRunAnswer(message, () => this._showPlanResult(message)); }

    _showPlanResult(message) {
        const planXmls = message.planXmls || [];
        this.lastResultSets = [];
        if (planXmls.length === 0) {
            this.setResultsHtml('<p class="placeholder-text">No execution plan was returned.</p>');
            this.setStatus('No plan returned.', 'error');
            return;
        }
        this.displayResultSets([], [], planXmls);
        // A GO-separated script is planned one batch at a time - some batches
        // can fail to plan (e.g. referencing an object only a later batch
        // creates) while others still produce a usable plan.
        const failedNote = message.planErrors?.length ? ` (${message.planErrors.length} batch(es) could not be planned)` : '';
        this.setStatus(`Estimated execution plan generated${failedNote}.`, 'success');
    }

    // The error text, escaped, with "Line N" turned into a link to that line of
    // the editor (the extension reports the line of the query that was run).
    static linkErrorLines(text, escape) {
        return escape(text).replace(/\bLine (\d+):/g,
            '<a class="error-line-link" role="button" tabindex="0" data-line="$1" title="Go to this line">Line $1</a>:');
    }

    // The query is trimmed before it is sent, so the lines the server counts
    // start after the blank lines at the top of the editor.
    static leadingBlankLines(text) {
        const leading = /^\s*/.exec(text || '')[0];
        return (leading.match(/\n/g) || []).length;
    }

    goToErrorLine(reportedLine) {
        if (typeof this.input.goToLine !== 'function') return;
        const { lineOffset } = this._runState();
        if (lineOffset === null) return; // the error is in a query shortcut, not in the editor
        this.input.goToLine(Number(reportedLine) + lineOffset);
    }

    onQueryError(message) { this._onRunAnswer(message, () => this._showQueryError(message)); }

    _showQueryError(message) {
        const errorHtml = `<pre class="query-error-box">${QueryManager.linkErrorLines(message.message, t => this.escapeHtml(t))}</pre>`;

        if (Array.isArray(message.resultSets) && message.resultSets.length > 0) {
            // The batch failed partway through - show whatever it produced
            // before the error, with the error itself pinned above it, instead
            // of discarding results the user already paid the round-trip for.
            this.lastResultSets = message.resultSets;
            this.displayResultSets(message.resultSets, message.timeline || [], []);
            const scroll = this.resultsContainer.querySelector('.result-scroll');
            if (scroll) scroll.insertAdjacentHTML('afterbegin', errorHtml);
        } else {
            this.setResultsHtml(errorHtml);
        }

        const duration = message.durationMs ? ` after ${this.formatDuration(message.durationMs)}` : '';
        this.setStatus(message.cancelled ? `Query cancelled${duration}.` : `Query failed${duration}.`, 'error');
    }

    // Every innerHTML write on the results pane goes through here so the
    // scrollable area is always the same element - needed for the sticky
    // table header and for the tab strip above it to stay put while it scrolls.
    setResultsHtml(bodyHtml, tabsHtml = '') {
        this.resultsContainer.innerHTML = tabsHtml + `<div class="result-scroll">${bodyHtml}</div>`;
    }

    displayResultSets(resultSets, timeline, planXmls = []) {
        this.activeResultIndex = 0;
        // Filter/sort are per-grid view state, not data - every fresh run
        // starts clean instead of carrying over the previous run's filter.
        this._gridState = resultSets.map(set => ({ filterText: '', sortCol: null, sortDir: 1, limit: QueryManager.MAX_RENDERED_ROWS, types: QueryManager.typesByColumn(set) }));
        const hasMessages = !!(timeline && timeline.some(entry => entry.type === 'message'));
        const hasPlan = planXmls && planXmls.length > 0;

        // Top Operations starts as the active sub-tab (not the diagram): it's
        // the view that actually answers "what's slow here", filterable and
        // sorted by cost - the diagram stays one click away for the layout itself.
        this._planAnalysis = hasPlan ? QueryPlanAnalyzer.analyze(planXmls) : null;
        this._planXmls = hasPlan ? planXmls : null;
        this._planCompare = null;
        this._planOpsState = { sortCol: 'costPercent', sortDir: -1, filterText: '' };
        this._planSubtab = 'topops';

        // Tabs appear whenever there's more than one grid, or when prints/plan
        // need their own tab instead of being glued under whichever grid (if
        // any) is active.
        const tabsHtml = (resultSets.length > 1 || hasMessages || hasPlan)
            ? this.buildTabsHtml(resultSets, hasMessages, hasPlan)
            : '';

        let html = '';
        resultSets.forEach((set, index) => {
            html += `<div class="result-set-pane rs-grid-pane" data-rs-pane="${index}"${index === 0 ? '' : ' style="display:none;"'}>`
                + this.buildResultSetActionsHtml(set, index)
                + `<div class="result-set-table-wrap" data-rs-table="${index}">`
                + this.buildResultSetTableHtml(this.visibleRows(set, index), set.columns, index)
                + '</div></div>';
        });

        let nextIndex = resultSets.length;
        if (hasMessages) {
            html += `<div class="result-set-pane" data-rs-pane="${nextIndex}"${nextIndex === 0 ? '' : ' style="display:none;"'}>`
                + this.buildMessagesBlock(timeline, resultSets)
                + '</div>';
            nextIndex++;
        }
        if (hasPlan) {
            html += `<div class="result-set-pane plan-pane" data-rs-pane="${nextIndex}"${nextIndex === 0 ? '' : ' style="display:none;"'}>`
                + this.buildPlanPaneHtml()
                + '</div>';
        }

        this.setResultsHtml(html, tabsHtml);

        if (hasPlan) {
            this._pendingPlanXmls = planXmls;
            this.renderPendingPlanIfVisible();
        }
    }

    // One tab per result set, each labelled with its row count and - when the
    // backend could match it 1:1 to a statement - a tooltip naming that query.
    // Trailing "Messages" and "Execution Plan" tabs hold PRINT/RAISERROR
    // output and the plan on their own, instead of either showing up under
    // whichever grid (if any) happens to be active. Whichever tab comes
    // first is the one marked active, regardless of which kinds are present.
    buildTabsHtml(resultSets, hasMessages, hasPlan) {
        const tabs = resultSets.map((set, index) => {
            const title = set.sourceStatement ? QueryManager.truncate(set.sourceStatement, 180) : '';
            return {
                title,
                label: `Result ${index + 1} <span class="result-tab-count">${set.totalRows}</span>`
                    + (title ? ' <i class="codicon codicon-info"></i>' : '')
            };
        });
        if (hasMessages) tabs.push({ label: '<i class="codicon codicon-output"></i> Messages' });
        if (hasPlan) tabs.push({ label: '<i class="codicon codicon-graph"></i> Execution Plan' });

        let html = '<div class="result-tabs" role="tablist">';
        tabs.forEach((tab, index) => {
            html += `<button type="button" class="result-tab${index === 0 ? ' active' : ''}" `
                + `data-rs-tab="${index}" role="tab"${tab.title ? ` title="${this.escapeHtml(tab.title)}"` : ''}>`
                + tab.label + '</button>';
        });
        html += '</div>';
        return html;
    }

    // QP.showPlan measures real layout (getBoundingClientRect) to draw the
    // connector lines between nodes, which fails on a container that's
    // display:none - as the Execution Plan pane is whenever Result 1 (or
    // Messages) is the tab shown first. Render is deferred until the pane
    // the plan lives in is actually visible; showResultSet calls this again
    // on every tab switch, and it's a no-op once already rendered.
    renderPendingPlanIfVisible() {
        if (!this._pendingPlanXmls) return;
        const container = document.getElementById('queryPlanContainer');
        if (!container || container.offsetParent === null) return;
        const planXmls = this._pendingPlanXmls;
        this._pendingPlanXmls = null;
        this.renderQueryPlans(planXmls);
    }

    // html-query-plan's own tooltip positioning (tooltip.ts: showTooltip)
    // reads the tooltip's offsetHeight/offsetWidth to nudge it back onto the
    // page - but it measures them *before* appending the tooltip to the
    // document, where a detached element always measures 0, so that nudge
    // never actually fires. A node with a sizeable Output List commonly gets
    // a tooltip that runs off the bottom (or, in a narrow pane, the right
    // edge) with nothing to scroll it back into view. Can't fix the vendored
    // library itself, so once it has actually appended the tooltip - now that
    // its real size exists - this pulls it back on screen. Set up once, the
    // first time a plan is drawn; it then lasts for the life of the page.
    initPlanTooltipFix() {
        if (this._planTooltipObserver) return;
        const MARGIN = 10;
        this._planTooltipObserver = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    if (!(node instanceof HTMLElement) || !node.classList.contains('qp-tt')) continue;
                    // qp.css gives .qp-tt a transition-delay (no duration, no
                    // transition-property of its own, so it does nothing
                    // visually by itself) - but it still means a *second*
                    // change to the same property, on the same element, is
                    // held back until that delay elapses. The library's own
                    // positioning is the first change; without clearing the
                    // delay first, this correction would only become visible
                    // half a second later instead of replacing it outright.
                    node.style.transitionDelay = '0s';
                    const rect = node.getBoundingClientRect();
                    const overflowBottom = rect.bottom - (window.innerHeight - MARGIN);
                    if (overflowBottom > 0) node.style.top = `${Math.max(MARGIN, rect.top - overflowBottom)}px`;
                    const overflowRight = rect.right - (window.innerWidth - MARGIN);
                    if (overflowRight > 0) node.style.left = `${Math.max(MARGIN, rect.left - overflowRight)}px`;
                }
            }
        });
        this._planTooltipObserver.observe(document.body, { childList: true });
    }

    // QP.showPlan needs a live DOM node per plan - it injects markup and
    // draws connecting lines - so it can't be part of the innerHTML string
    // built in displayResultSets; run it once that HTML is actually mounted
    // and visible (see renderPendingPlanIfVisible).
    renderQueryPlans(planXmls) {
        const container = document.getElementById('queryPlanContainer');
        if (!container) return;
        this.renderPlansInto(container, planXmls);
    }

    // Draws one .query-plan-item per ShowPlan XML into a container. Shared by
    // the Diagram sub-tab and the two diagrams of the Compare view.
    renderPlansInto(container, planXmls) {
        this.initPlanTooltipFix();
        planXmls.forEach((xml, index) => {
            const wrapper = document.createElement('div');
            wrapper.className = 'query-plan-item';
            container.appendChild(wrapper);
            try {
                QP.showPlan(wrapper, xml);
            } catch (err) {
                console.error(`QP.showPlan failed for plan ${index + 1}:`, err, xml);
                wrapper.innerHTML = `<p class="placeholder-text">Could not render plan ${index + 1}: ${this.escapeHtml(err.message)}</p>`
                    + `<pre class="query-plan-raw-xml">${this.escapeHtml(xml.slice(0, 500))}${xml.length > 500 ? '…' : ''}</pre>`;
            }
        });
    }

    // The Execution Plan pane: a small sub-tab bar (Top Operations / Diagram)
    // above the two views, both built up front - same lazy-render dance as the
    // diagram alone used to need (see renderPendingPlanIfVisible), now driven
    // by showPlanSubtab instead of the outer result-tab switch alone.
    buildPlanPaneHtml() {
        const analysis = this._planAnalysis;
        const topopsVisible = this._planSubtab === 'topops';
        const diagramVisible = this._planSubtab === 'diagram';
        const compareVisible = this._planSubtab === 'compare';
        return '<div class="plan-subtabs" role="tablist">'
            + `<button type="button" class="plan-subtab${topopsVisible ? ' active' : ''}" data-plan-subtab="topops" role="tab">Top Operations</button>`
            + `<button type="button" class="plan-subtab${diagramVisible ? ' active' : ''}" data-plan-subtab="diagram" role="tab">Diagram</button>`
            + `<button type="button" class="plan-subtab${compareVisible ? ' active' : ''}" data-plan-subtab="compare" role="tab">Compare</button>`
            + '<span class="plan-tab-spacer"></span>'
            + '<button type="button" class="plan-tool-btn" data-plan-file="save" title="Save these execution plan(s) as a .sqlplan file"><i class="codicon codicon-save"></i> Save .sqlplan</button>'
            + '<button type="button" class="plan-tool-btn" data-plan-file="compare" title="Compare this plan with another .sqlplan file, side by side"><i class="codicon codicon-diff"></i> Compare</button>'
            + '</div>'
            + `<div class="plan-subpane" data-plan-subpane="topops"${topopsVisible ? '' : ' style="display:none;"'}>`
            + (analysis && analysis.rows.length > 0
                ? this.buildTopOperationsActionsHtml() + '<div class="result-set-table-wrap plan-ops-table-wrap">' + this.buildTopOperationsHtml() + '</div>'
                : '<p class="placeholder-text">No operator to list for this plan.</p>')
            + '</div>'
            + `<div class="plan-subpane" data-plan-subpane="diagram"${diagramVisible ? '' : ' style="display:none;"'}>`
            + '<div class="query-plan-container" id="queryPlanContainer"></div>'
            + '</div>'
            + `<div class="plan-subpane" data-plan-subpane="compare"${compareVisible ? '' : ' style="display:none;"'}>`
            + this.buildPlanCompareHtml()
            + '</div>';
    }

    buildTopOperationsActionsHtml() {
        return `<div class="result-set-actions">`
            + `<span class="rs-label">${this._planAnalysis.rows.length} operator(s)</span>`
            + `<input type="text" class="rs-filter" data-plan-filter="1" placeholder="Filter operations…" spellcheck="false" value="${this.escapeHtml(this._planOpsState.filterText)}">`
            + `<span class="rs-spacer"></span>`
            + `</div>`;
    }

    // Rows already filtered/sorted by visiblePlanRows - this only renders.
    buildTopOperationsHtml() {
        const analysis = this._planAnalysis;
        const state = this._planOpsState;
        const columns = PLAN_OPS_COLUMNS.filter(col => !col.when || col.when(analysis));
        const rows = this.visiblePlanRows();

        if (rows.length === 0) {
            return state.filterText
                ? '<p class="placeholder-text">No operator matches this filter.</p>'
                : '<p class="placeholder-text">No operator to list for this plan.</p>';
        }

        let html = '<table><thead><tr>';
        columns.forEach(col => {
            const sorted = state.sortCol === col.key;
            const arrow = sorted ? ` <i class="codicon codicon-arrow-${state.sortDir === 1 ? 'up' : 'down'}"></i>` : '';
            html += `<th data-plan-sort-col="${col.key}" class="rs-sortable${sorted ? ' sorted' : ''}${col.numeric ? ' rs-num' : ''}" title="Click to sort">${this.escapeHtml(col.label)}${arrow}</th>`;
        });
        html += '</tr></thead><tbody>';

        rows.forEach(row => {
            html += `<tr class="plan-op-row" data-plan-row-plan="${row.planIndex}" data-plan-row-statement="${this.escapeHtml(row.statementId)}" `
                + `data-plan-row-node="${this.escapeHtml(row.nodeId)}" title="Click to locate in the diagram">`;
            columns.forEach(col => {
                const warning = col.key === 'operation' && row.warnings.length
                    ? ` <i class="codicon codicon-warning plan-op-warning" title="${this.escapeHtml(row.warnings.join(', '))}"></i>`
                    : '';
                html += `<td${col.numeric ? ' class="rs-num"' : ''}>${this.escapeHtml(planCellText(row, col.key))}${warning}</td>`;
            });
            html += '</tr>';
        });
        html += '</tbody></table>';
        return html;
    }

    // Client-side view only, like visibleRows for the result-set grids.
    visiblePlanRows() {
        const analysis = this._planAnalysis;
        if (!analysis) return [];
        const state = this._planOpsState;

        let rows = analysis.rows;
        if (state.filterText) {
            const needle = state.filterText.toLowerCase();
            rows = rows.filter(row => [row.physicalOp, row.logicalOp, row.object, row.statementText, ...row.warnings]
                .some(text => text && text.toLowerCase().includes(needle)));
        }
        if (state.sortCol) {
            const col = state.sortCol;
            const dir = state.sortDir;
            rows = [...rows].sort((a, b) => {
                const av = planSortValue(a, col);
                const bv = planSortValue(b, col);
                if (av === bv) return 0;
                if (av === null || av === undefined) return 1;
                if (bv === null || bv === undefined) return -1;
                return (av < bv ? -1 : 1) * dir;
            });
        }
        return rows;
    }

    sortPlanOperations(column) {
        const state = this._planOpsState;
        if (!state) return;
        if (state.sortCol === column) state.sortDir *= -1;
        // A text column starts ascending (A-Z reads naturally first); a
        // number starts descending (the biggest value is the interesting one).
        else { state.sortCol = column; state.sortDir = PLAN_OPS_COLUMNS.find(c => c.key === column).numeric ? -1 : 1; }
        this.rerenderTopOperations();
    }

    filterPlanOperations(text) {
        if (!this._planOpsState) return;
        this._planOpsState.filterText = text;
        this.rerenderTopOperations();
    }

    // Replaces only the table (not the actions bar, which holds the filter
    // <input> itself) so typing/sorting never steals its focus - same
    // reasoning as rerenderResultTable.
    rerenderTopOperations() {
        const wrap = this.resultsContainer.querySelector('.plan-ops-table-wrap');
        if (!wrap) return;
        wrap.innerHTML = this.buildTopOperationsHtml();
    }

    // Switches which of the Execution Plan pane's two views is shown; unlike
    // showResultSet this is nested one level inside the "Execution Plan"
    // result-tab, so it has its own small subtabs bar instead of reusing data-rs-tab.
    showPlanSubtab(name) {
        this._planSubtab = name;
        const pane = this.resultsContainer.querySelector('.plan-pane');
        if (!pane) return;
        pane.querySelectorAll('.plan-subtab').forEach(btn => btn.classList.toggle('active', btn.dataset.planSubtab === name));
        pane.querySelectorAll('.plan-subpane').forEach(sub => { sub.style.display = sub.dataset.planSubpane === name ? '' : 'none'; });
        if (name === 'diagram') this.renderPendingPlanIfVisible();
        else if (name === 'compare') this.renderComparisonPlansIfVisible();
    }

    // === Saving and opening .sqlplan files ===
    //
    // The plan XMLs stay on the tab's view (see captureResultsView) so Save
    // works after the diagram has rendered and across tab switches. The
    // extension owns both dialogs and the file: save sends the XML strings
    // and gets planFileSaved back, open reads a file and sends planFileOpened.

    currentPlanXmls() {
        return Array.isArray(this._planXmls) ? this._planXmls : [];
    }

    _planDefaultName() {
        const files = window.queryFileManager;
        const tab = files && files.tabs ? files.tabs.find(t => t.id === this._activeTabKey()) : null;
        const raw = tab && (tab.fileName || tab.draftLabel) ? String(tab.fileName || tab.draftLabel) : 'query-plan';
        const base = raw.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'query-plan';
        return `${base}.sqlplan`;
    }

    savePlanFile() {
        const planXmls = this.currentPlanXmls();
        if (planXmls.length === 0) {
            this.setStatus('No execution plan to save.', 'error');
            return;
        }
        vscode.postMessage({
            command: 'savePlanFile',
            planXmls,
            defaultName: this._planDefaultName(),
            tabId: this._activeTabKey()
        });
    }

    openPlanFile() {
        vscode.postMessage({ command: 'openPlanFile', tabId: this._activeTabKey() });
    }

    onPlanFileSaved(message) {
        const key = this._tabKeyOf(message);
        if (!this._tabExists(key)) return;
        this._inTab(key, () => {
            if (message.success) this.setStatus(`Execution plan saved to ${message.path}.`, 'success');
            else if (message.cancelled) this.setStatus('Plan save cancelled.', '');
            else this.setStatus(`Plan save failed: ${message.message}`, 'error');
        });
    }

    onPlanFileOpened(message) {
        const key = this._tabKeyOf(message);
        if (!this._tabExists(key)) return;
        const comparing = message.purpose === 'compare';
        this._inTab(key, () => {
            if (!message.success) {
                if (message.cancelled) this.setStatus(comparing ? 'Plan comparison cancelled.' : 'Open plan cancelled.', '');
                else this.setStatus(`Could not open the plan file: ${message.message}`, 'error');
                return;
            }
            const planXmls = message.planXmls || [];
            if (planXmls.length === 0) {
                this.setStatus('The plan file contains no execution plan.', 'error');
                return;
            }
            if (comparing) {
                this.showPlanComparison(planXmls, message.path);
                return;
            }
            this.lastResultSets = [];
            this.displayResultSets([], [], planXmls);
            this.setStatus(`Execution plan loaded from ${message.path}.`, 'success');
        });
    }

    // === Comparing two plans ===
    //
    // The Compare sub-tab shows the current plan and a plan picked from a
    // .sqlplan file (same open dialog as Open, with purpose 'compare'): a
    // table of paired operators with their differences, then the two
    // diagrams side by side with the differing nodes outlined. Kept per tab
    // (see captureResultsView) and cleared when a new plan replaces it.

    comparePlanWithFile() {
        if (this.currentPlanXmls().length === 0) {
            this.setStatus('No execution plan to compare.', 'error');
            return;
        }
        vscode.postMessage({ command: 'openPlanFile', purpose: 'compare', tabId: this._activeTabKey() });
    }

    showPlanComparison(compareXmls, path) {
        const leftXmls = this.currentPlanXmls();
        if (leftXmls.length === 0) {
            this.setStatus('No execution plan to compare.', 'error');
            return;
        }
        const leftAnalysis = this._planAnalysis || QueryPlanAnalyzer.analyze(leftXmls);
        const rightAnalysis = QueryPlanAnalyzer.analyze(compareXmls);
        const result = PlanCompare.compare(leftAnalysis, rightAnalysis);
        const label = String(path || '').split(/[\\/]/).filter(Boolean).pop() || 'compared plan';
        this._planCompare = { xmls: compareXmls, path: path || '', label, result };
        const subpane = this.resultsContainer.querySelector('.plan-pane .plan-subpane[data-plan-subpane="compare"]');
        if (subpane) subpane.innerHTML = this.buildPlanCompareHtml();
        this.showPlanSubtab('compare');
        this.setStatus(`Plan compared with ${label}.`, 'success');
    }

    // QP.showPlan needs the containers on screen (it measures them), so the
    // two Compare diagrams render the first time the Compare sub-tab is shown.
    renderComparisonPlansIfVisible() {
        if (!this._planCompare) return;
        const pane = this.resultsContainer.querySelector('.plan-subpane[data-plan-subpane="compare"]');
        if (!pane || pane.offsetParent === null) return;
        const left = pane.querySelector('#comparePlanLeft');
        const right = pane.querySelector('#comparePlanRight');
        if (!left || !right) return;
        if (left.childElementCount === 0) this.renderPlansInto(left, this.currentPlanXmls());
        if (right.childElementCount === 0) this.renderPlansInto(right, this._planCompare.xmls);
        this.markComparedNodes(left, 'left');
        this.markComparedNodes(right, 'right');
    }

    // Outlines the operators that differ in one diagram: changed operators in
    // orange, operators present in only one plan in red.
    markComparedNodes(container, side) {
        const rows = this._planCompare ? this._planCompare.result.rows : [];
        rows.forEach(entry => {
            const sideRow = side === 'left' ? entry.left : entry.right;
            if (!sideRow || entry.status === 'same') return;
            const wrapper = container.children[sideRow.planIndex];
            if (!wrapper) return;
            const target = wrapper.querySelector(`[data-statement-id="${sideRow.statementId}"] [data-node-id="${sideRow.nodeId}"]`);
            if (!target) return;
            target.classList.add(entry.status === 'changed' ? 'qp-compare-diff' : 'qp-compare-only');
        });
    }

    buildPlanCompareHtml() {
        const compare = this._planCompare;
        if (!compare) {
            return '<div class="plan-compare-empty">'
                + '<p class="placeholder-text">Compare this plan with another .sqlplan file, side by side.</p>'
                + '<button type="button" class="plan-tool-btn plan-compare-pick" data-plan-file="compare" title="Choose a .sqlplan file to compare with"><i class="codicon codicon-diff"></i> Compare with .sqlplan…</button>'
                + '</div>';
        }
        const summary = compare.result.summary;
        const counts = `${summary.leftCount} operator(s) in current plan, ${summary.rightCount} in compared plan`
            + ` — ${summary.changed} changed, ${summary.onlyLeft} only in current, ${summary.onlyRight} only in compared, ${summary.same} same`;
        return '<div class="plan-compare">'
            + '<div class="result-set-actions plan-compare-actions">'
            + `<span class="rs-label">${counts}</span>`
            + '<span class="rs-spacer"></span>'
            + `<span class="plan-compare-file" title="${this.escapeHtml(compare.path || '')}">Compared with ${this.escapeHtml(compare.label)}</span>`
            + '<button type="button" class="plan-tool-btn" data-plan-file="compare" title="Choose another plan to compare with"><i class="codicon codicon-diff"></i> Change…</button>'
            + '</div>'
            + '<div class="result-set-table-wrap plan-compare-table-wrap">' + this.buildPlanCompareTableHtml(compare.result) + '</div>'
            + '<div class="plan-compare-sides">'
            + '<div class="plan-compare-side" data-compare-side="left">'
            + '<div class="plan-compare-side-title">Current plan</div>'
            + '<div class="query-plan-container" id="comparePlanLeft"></div>'
            + '</div>'
            + '<div class="plan-compare-side" data-compare-side="right">'
            + `<div class="plan-compare-side-title">Compared plan — ${this.escapeHtml(compare.label)}</div>`
            + '<div class="query-plan-container" id="comparePlanRight"></div>'
            + '</div>'
            + '</div>'
            + '</div>';
    }

    buildPlanCompareTableHtml(result) {
        const rows = result.rows;
        if (rows.length === 0) return '<p class="placeholder-text">Neither plan lists an operator.</p>';
        const labels = { changed: 'Changed', same: 'Same', 'only-left': 'Only in current', 'only-right': 'Only in compared' };
        const cost = row => (row ? `${row.costPercent.toFixed(1)}%` : '–');
        const number = value => (value === null || value === undefined ? '–' : Math.round(value).toLocaleString());

        let html = '<table class="plan-compare-table"><thead><tr>'
            + '<th>Status</th><th>Operation</th><th>Object</th>'
            + '<th class="rs-num">Current cost</th><th class="rs-num">Compared cost</th><th class="rs-num">Δ Cost</th>'
            + '<th class="rs-num">Current est. rows</th><th class="rs-num">Compared est. rows</th>'
            + (result.hasActual ? '<th class="rs-num">Current act. rows</th><th class="rs-num">Compared act. rows</th>' : '')
            + '</tr></thead><tbody>';

        rows.forEach(row => {
            const sample = row.left || row.right;
            const operation = sample.physicalOp + (sample.logicalOp ? ` (${sample.logicalOp})` : '');
            const warning = sample.warnings && sample.warnings.length
                ? ` <i class="codicon codicon-warning plan-op-warning" title="${this.escapeHtml(sample.warnings.join(', '))}"></i>`
                : '';
            let delta = '–';
            if (row.left && row.right) delta = `${row.costDelta > 0 ? '+' : ''}${row.costDelta.toFixed(1)}%`;
            html += `<tr class="plan-compare-row status-${row.status}">`
                + `<td><span class="plan-compare-status status-${row.status}">${labels[row.status]}</span></td>`
                + `<td>${this.escapeHtml(operation)}${warning}</td>`
                + `<td>${this.escapeHtml(row.object)}</td>`
                + `<td class="rs-num">${cost(row.left)}</td>`
                + `<td class="rs-num">${cost(row.right)}</td>`
                + `<td class="rs-num">${this.escapeHtml(delta)}</td>`
                + `<td class="rs-num">${number(row.left && row.left.estimatedRows)}</td>`
                + `<td class="rs-num">${number(row.right && row.right.estimatedRows)}</td>`
                + (result.hasActual
                    ? `<td class="rs-num">${number(row.left && row.left.actualRows)}</td><td class="rs-num">${number(row.right && row.right.actualRows)}</td>`
                    : '')
                + '</tr>';
        });
        html += '</tbody></table>';
        return html;
    }

    // A Top Operations row was clicked: show the diagram and point at the
    // matching node - html-query-plan tags every node with the same
    // data-statement-id/data-node-id pair the row carries (see node.js in
    // that library), scoped to this row's own plan (planXmls can hold more
    // than one batch, each its own .query-plan-item).
    syncPlanDiagramNode(planIndex, statementId, nodeId) {
        this.showPlanSubtab('diagram');
        const container = document.getElementById('queryPlanContainer');
        const wrapper = container && container.children[planIndex];
        const target = wrapper && wrapper.querySelector(`[data-statement-id="${statementId}"] [data-node-id="${nodeId}"]`);
        if (!target) return;
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('qp-node-highlight');
        setTimeout(() => target.classList.remove('qp-node-highlight'), 1500);
    }

    buildResultSetActionsHtml(set, index) {
        const state = this._gridState[index] || {};
        const hiddenCount = (state.hiddenCols || []).length;
        return `<div class="result-set-actions">`
            + `<span class="rs-label">${set.totalRows} row(s)</span>`
            + `<input type="text" class="rs-filter" data-rs-filter="${index}" placeholder="Filter rows…" spellcheck="false">`
            + `<span class="rs-selection-summary" data-rs-summary="${index}"></span>`
            + `<span class="rs-spacer"></span>`
            + (hiddenCount > 0
                ? `<button data-rs-action="showColumns" data-rs-index="${index}" title="Show the hidden columns again"><i class="codicon codicon-eye"></i> Show ${hiddenCount} hidden</button>`
                : '')
            + `<button data-rs-action="copy" data-rs-index="${index}" title="Copy to clipboard (tab-separated, pastes into Excel)"><i class="codicon codicon-copy"></i> Copy</button>`
            + `<button data-rs-action="csv" data-rs-index="${index}" title="Export this result set as a CSV file"><i class="codicon codicon-desktop-download"></i> CSV</button>`
            + `<button data-rs-action="json" data-rs-index="${index}" title="Export this result set as a JSON file (an array of objects)"><i class="codicon codicon-json"></i> JSON</button>`
            + `<select class="rs-export-more" data-rs-export-format="${index}" title="Export this result set in another format" aria-label="More export formats">`
            + '<option value="">More formats…</option>'
            + '<option value="md">Markdown (.md)</option>'
            + '<option value="xml">XML (.xml)</option>'
            + '<option value="txt">Text (.txt)</option>'
            + '<option value="xls">Excel (.xls)</option>'
            + '</select>'
            + `<button data-rs-action="columns" data-rs-index="${index}" title="List the column names (one per line, to copy)" aria-label="List the column names"><i class="codicon codicon-symbol-field"></i></button>`
            + `<button data-rs-action="temp" data-rs-index="${index}" title="Script this result set as CREATE TABLE #Results + INSERT, in a new query tab"><i class="codicon codicon-table"></i> #Temp</button>`
            + `</div>`
            + (set.rows.length < set.totalRows
                ? `<p class="truncation-note"><i class="codicon codicon-warning"></i> Showing first ${set.rows.length} of ${set.totalRows} rows (max rows limit).</p>`
                : '');
    }

    // rows is already filtered/sorted (see visibleRows) - this only renders.
    buildResultSetTableHtml(rows, columns, index) {
        if (rows.length === 0) {
            const state = this._gridState[index];
            return state && state.filterText
                ? '<p class="placeholder-text">No rows match this filter.</p>'
                : '<p class="placeholder-text">No rows.</p>';
        }

        const state = this._gridState[index] || {};
        const hidden = new Set(state.hiddenCols || []);
        const visibleColumns = columns.filter(col => !hidden.has(col));
        if (visibleColumns.length === 0) {
            return '<p class="placeholder-text">Every column is hidden. Use "Show hidden" above to bring them back.</p>';
        }
        // Only a prefix of the rows is drawn - see MAX_RENDERED_ROWS.
        const limit = state.limit || QueryManager.MAX_RENDERED_ROWS;
        const drawn = rows.length > limit ? rows.slice(0, limit) : rows;

        // A column of numbers (and NULLs): tabular figures, left-aligned as the SQL Server tools do.
        const types = state.types || {};
        const numeric = new Set(visibleColumns.filter(col => (types[col] && types[col].kind === 'number')
            || (drawn.some(row => typeof row[col] === 'number')
                && drawn.every(row => row[col] === null || row[col] === undefined || typeof row[col] === 'number'))));

        // Once a column was resized every column has a width and the table lays out by them.
        const widths = state.widths || null;
        const frozenCount = Math.min(Number(state.frozenCount) || 0, visibleColumns.length);
        const frozenLeft = {};
        let left = 0;
        visibleColumns.forEach(col => {
            frozenLeft[col] = left;
            left += widths ? (widths[col] || QueryManager.DEFAULT_COLUMN_WIDTH) : QueryManager.DEFAULT_COLUMN_WIDTH;
        });
        const selection = state.selection || null;
        const selBounds = (() => {
            if (!selection) return null;
            const a = visibleColumns.indexOf(selection.anchorCol);
            const b = visibleColumns.indexOf(selection.focusCol);
            if (a === -1 || b === -1) return null;
            return {
                rowMin: Math.min(selection.anchorRow, selection.focusRow),
                rowMax: Math.max(selection.anchorRow, selection.focusRow),
                colMin: Math.min(a, b),
                colMax: Math.max(a, b)
            };
        })();

        let html = widths
            ? `<table class="rs-fixed" style="width:${QueryManager.tableWidthStyle(visibleColumns, widths)}">${QueryManager.colgroupHtml(visibleColumns, widths)}<thead><tr>`
            : '<table><thead><tr>';
        visibleColumns.forEach((col, i) => {
            const sorted = state.sortCol === col;
            const arrow = sorted ? ` <i class="codicon codicon-arrow-${state.sortDir === 1 ? 'up' : 'down'}"></i>` : '';
            const frozen = i < frozenCount;
            const frozenStyle = frozen ? ` style="left:${frozenLeft[col]}px"` : '';
            html += `<th data-sort-col="${this.escapeHtml(col)}" data-rs-index="${index}" `
                + `class="rs-sortable${sorted ? ' sorted' : ''}${numeric.has(col) ? ' rs-num' : ''}${frozen ? ' rs-frozen' : ''}"${frozenStyle} title="Click to sort. Right-click to freeze or hide this column.">${this.escapeHtml(col)}${arrow}<span class="rs-resizer" title="Drag to resize, double-click to reset"></span></th>`;
        });
        html += (widths ? '<th class="rs-filler"></th>' : '') + '</tr></thead><tbody>';

        drawn.forEach((row, rowIndex) => {
            html += '<tr>';
            visibleColumns.forEach((col, colIndex) => {
                const isNull = row[col] === null || row[col] === undefined;
                const classes = [];
                if (numeric.has(col)) classes.push('rs-num');
                if (isNull) classes.push('rs-null');
                if (colIndex < frozenCount) classes.push('rs-frozen');
                if (selBounds && rowIndex >= selBounds.rowMin && rowIndex <= selBounds.rowMax
                    && colIndex >= selBounds.colMin && colIndex <= selBounds.colMax) classes.push('rs-selected');
                const style = colIndex < frozenCount ? ` style="left:${frozenLeft[col]}px"` : '';
                html += `<td${classes.length ? ` class="${classes.join(' ')}"` : ''}${style} data-row-index="${rowIndex}" data-col-name="${this.escapeHtml(col)}">${this.escapeHtml(this.formatValue(row[col], types[col]))}</td>`;
            });
            html += (widths ? '<td class="rs-filler"></td>' : '') + '</tr>';
        });
        html += '</tbody></table>';

        if (drawn.length < rows.length) {
            html += `<p class="truncation-note"><i class="codicon codicon-warning"></i> `
                + `The grid shows the first ${drawn.length} of ${rows.length} rows - Copy and the exports include all of them. `
                + `<button data-rs-action="more" data-rs-index="${index}">Show ${Math.min(QueryManager.MAX_RENDERED_ROWS, rows.length - drawn.length)} more</button> `
                + `<button data-rs-action="more" data-rs-all="1" data-rs-index="${index}">Show all</button></p>`;
        }
        return html;
    }

    // "a,\nb,\nc": the names one under the other, a comma after each but the last.
    static columnNames(columns, brackets) {
        return columns
            // A column with no name (see database/resultColumns.js) is not a name to copy.
            .map((col, i) => col === '' || /^\(No column name\)(?: \(\d+\))?$/.test(col) ? `Column${i + 1}` : col)
            .map(col => brackets ? `[${col.replace(/]/g, ']]')}]` : col)
            .join(',\n');
    }

    // A pop-up with the column names, to copy all of them or a part.
    showColumnNames(set) {
        if (!this._columnsModal) {
            const byId = id => document.getElementById(id);
            const m = this._columnsModal = {
                overlay: byId('resultColumnsModalOverlay'), title: byId('resultColumnsModalTitle'),
                text: byId('resultColumnsText'), brackets: byId('resultColumnsBrackets'), copy: byId('resultColumnsCopyBtn')
            };
            const close = () => m.overlay.classList.remove('visible');
            byId('resultColumnsModalCloseBtn').addEventListener('click', close);
            m.overlay.addEventListener('click', (e) => { if (e.target === m.overlay) close(); });
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && m.overlay.classList.contains('visible')) close(); });
            m.brackets.addEventListener('change', () => this._renderColumnNames());
            m.copy.addEventListener('click', () => {
                // What is selected, or everything.
                const selected = m.text.value.slice(m.text.selectionStart, m.text.selectionEnd);
                const text = selected || m.text.value;
                navigator.clipboard.writeText(text).then(
                    () => this.setStatus(selected ? 'Selected column names copied.' : `${this._columnsOfModal.length} column name(s) copied.`, 'success'),
                    () => this.setStatus('Copy to clipboard failed.', 'error')
                );
            });
        }
        const m = this._columnsModal;
        this._columnsOfModal = set.columns;
        m.title.textContent = `Columns (${set.columns.length})`;
        this._renderColumnNames();
        m.overlay.classList.add('visible');
        m.text.focus();
        m.text.select();
        // select() scrolls to the end of a long list: back to the first name.
        m.text.scrollTop = 0;
    }

    _renderColumnNames() {
        const m = this._columnsModal;
        m.text.value = QueryManager.columnNames(this._columnsOfModal, m.brackets.checked);
        m.text.rows = Math.min(Math.max(this._columnsOfModal.length, 4), 20);
    }

    // The result set as CREATE TABLE #Results + INSERT, in a new query tab (all
    // the rows fetched, whatever the filter and the sort of the grid).
    scriptAsTempTable(set, index) {
        if (!this.openScriptInNewTab) return;
        if (!set.columns || set.columns.length === 0) {
            this.setStatus('This result set has no column: there is nothing to script.', 'error');
            return;
        }
        this.openScriptInNewTab(TempTableScript.build(set, TempTableScript.tableName(index)));
        this.setStatus(`${set.rows.length} row(s) scripted as ${TempTableScript.tableName(index)} in a new tab.`, 'success');
    }

    static totalWidth(columns, widths) {
        return columns.reduce((sum, col) => sum + (widths[col] || QueryManager.DEFAULT_COLUMN_WIDTH), 0);
    }

    // The last <col> has no width: with the filler cells it takes what the
    // columns leave, so the table always spans the whole grid.
    static colgroupHtml(columns, widths) {
        return '<colgroup>' + columns.map(col => `<col style="width:${widths[col] || QueryManager.DEFAULT_COLUMN_WIDTH}px">`).join('') + '<col></colgroup>';
    }

    static tableWidthStyle(columns, widths) {
        return `max(100%, ${QueryManager.totalWidth(columns, widths)}px)`;
    }

    // Starts a drag on a header's right edge. The first drag freezes the widths
    // the columns have now; the table then keeps them (see buildResultSetTableHtml).
    startColumnResize(handle, event) {
        event.preventDefault();
        event.stopPropagation();
        const th = handle.parentElement;
        const table = th.closest('table');
        const index = Number(th.dataset.rsIndex);
        const headers = [...table.querySelectorAll('thead th[data-sort-col]')];
        const columns = headers.map(t => t.dataset.sortCol);
        const state = this._gridState[index] || (this._gridState[index] = {});
        if (!state.widths) {
            state.widths = {};
            headers.forEach(t => { state.widths[t.dataset.sortCol] = Math.round(t.getBoundingClientRect().width); });
            table.classList.add('rs-fixed');
            table.insertAdjacentHTML('afterbegin', QueryManager.colgroupHtml(columns, state.widths));
            table.querySelectorAll('thead tr').forEach(tr => tr.insertAdjacentHTML('beforeend', '<th class="rs-filler"></th>'));
            table.querySelectorAll('tbody tr').forEach(tr => tr.insertAdjacentHTML('beforeend', '<td class="rs-filler"></td>'));
            table.style.width = QueryManager.tableWidthStyle(columns, state.widths);
        }
        const position = columns.indexOf(th.dataset.sortCol);
        const colElement = table.querySelectorAll('col')[position];
        const startX = event.clientX;
        const startWidth = state.widths[th.dataset.sortCol];
        handle.setPointerCapture(event.pointerId);
        const move = (e) => {
            const width = Math.max(QueryManager.MIN_COLUMN_WIDTH, Math.round(startWidth + e.clientX - startX));
            state.widths[th.dataset.sortCol] = width;
            colElement.style.width = `${width}px`;
            table.style.width = QueryManager.tableWidthStyle(columns, state.widths);
        };
        const end = () => {
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', end);
            handle.removeEventListener('pointercancel', end);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
    }

    // Client-side view only - the underlying result set (and what Copy/CSV
    // export) is untouched.
    visibleRows(set, index) {
        const state = this._gridState[index];
        if (!state) return set.rows;

        let rows = set.rows;
        if (state.filterText) {
            const needle = state.filterText.toLowerCase();
            rows = rows.filter(row => set.columns.some(col => this.formatValue(row[col], state.types && state.types[col]).toLowerCase().includes(needle)));
        }
        if (state.sortCol) {
            const col = state.sortCol;
            const dir = state.sortDir;
            rows = [...rows].sort((a, b) => {
                const av = a[col];
                const bv = b[col];
                if (av === bv) return 0;
                if (av === null || av === undefined) return 1;
                if (bv === null || bv === undefined) return -1;
                return QueryManager.compareValues(av, bv, state.types && state.types[col]) * dir;
            });
        }
        return rows;
    }

    sortResultSet(index, column) {
        const state = this._gridState[index];
        if (!state) return;
        if (state.sortCol === column) state.sortDir *= -1;
        else { state.sortCol = column; state.sortDir = 1; }
        state.selection = null;
        this.rerenderResultTable(index);
        this.updateSelectionSummary(index);
    }

    filterResultSet(index, filterText) {
        const state = this._gridState[index];
        if (!state) return;
        state.filterText = filterText;
        state.selection = null;
        this.rerenderResultTable(index);
        this.updateSelectionSummary(index);
    }

    // Draws more rows of the grid (the next page, or all of them).
    showMoreRows(index, all) {
        const state = this._gridState[index];
        if (!state) return;
        state.limit = all ? Infinity : (state.limit || QueryManager.MAX_RENDERED_ROWS) + QueryManager.MAX_RENDERED_ROWS;
        this.rerenderResultTable(index);
    }

    // Replaces only the table (not the surrounding actions bar, which holds
    // the filter <input> itself) so typing/sorting never steals its focus.
    rerenderResultTable(index) {
        const wrap = this.resultsContainer.querySelector(`.result-set-table-wrap[data-rs-table="${index}"]`);
        const set = this.lastResultSets[index];
        if (!wrap || !set) return;
        wrap.innerHTML = this.buildResultSetTableHtml(this.visibleRows(set, index), set.columns, index);
    }

    // Switch which result set's tab/pane is visible; the tables for every
    // result set are already in the DOM, so this only toggles display.
    showResultSet(index) {
        this.activeResultIndex = index;
        this.resultsContainer.querySelectorAll('.result-tab').forEach((tab, i) => {
            tab.classList.toggle('active', i === index);
        });
        this.resultsContainer.querySelectorAll('.result-set-pane').forEach(pane => {
            pane.style.display = Number(pane.dataset.rsPane) === index ? '' : 'none';
        });
        this.renderPendingPlanIfVisible();
    }

    // PRINT / RAISERROR output and "a grid was produced here" markers, shown
    // in their own "Messages" tab, one line per event, in the exact order
    // they happened - no guessing which message belongs to which grid.
    buildMessagesBlock(timeline, resultSets) {
        if (!timeline || timeline.length === 0) return '';
        const lines = timeline.map(entry => {
            if (entry.type === 'resultSet') {
                const set = resultSets[entry.index];
                const count = set ? set.totalRows : 0;
                return `<div class="message-rs-marker">`
                    + `<button type="button" class="message-rs-link" data-rs-tab="${entry.index}" `
                    + `title="Jump to Result ${entry.index + 1}"><i class="codicon codicon-arrow-right"></i> Result ${entry.index + 1} `
                    + `<span class="result-tab-count">${count} row(s)</span></button></div>`;
            }
            return `<div class="message-line">${this.escapeHtml(entry.text)}</div>`;
        });
        return `<div class="query-messages">${lines.join('')}</div>`;
    }
    // === Cell selection: click, Shift+click and drag select a rectangle ===

    beginCellSelection(index, row, col, extend) {
        const state = this._gridState[index] || (this._gridState[index] = {});
        if (extend && state.selection) {
            state.selection = { ...state.selection, focusRow: row, focusCol: col };
        } else {
            state.selection = { anchorRow: row, anchorCol: col, focusRow: row, focusCol: col };
        }
        this.paintSelection(index);
        this.updateSelectionSummary(index);
    }

    extendCellSelection(index, row, col) {
        const state = this._gridState[index];
        if (!state || !state.selection) return;
        if (state.selection.focusRow === row && state.selection.focusCol === col) return;
        state.selection = { ...state.selection, focusRow: row, focusCol: col };
        this.paintSelection(index);
        this.updateSelectionSummary(index);
    }

    paintSelection(index) {
        const pane = this.resultsContainer.querySelector(`.rs-grid-pane[data-rs-pane="${index}"]`);
        const set = this.lastResultSets[index];
        if (!pane || !set) return;
        pane.querySelectorAll('tbody td.rs-selected').forEach(td => td.classList.remove('rs-selected'));
        const state = this._gridState[index] || {};
        const sel = state.selection;
        if (!sel) return;
        const hidden = new Set(state.hiddenCols || []);
        const visibleCols = set.columns.filter(col => !hidden.has(col));
        const a = visibleCols.indexOf(sel.anchorCol);
        const b = visibleCols.indexOf(sel.focusCol);
        if (a === -1 || b === -1) return;
        const rowMin = Math.min(sel.anchorRow, sel.focusRow);
        const rowMax = Math.max(sel.anchorRow, sel.focusRow);
        const colMin = Math.min(a, b);
        const colMax = Math.max(a, b);
        pane.querySelectorAll('tbody td[data-col-name]').forEach(td => {
            const row = Number(td.dataset.rowIndex);
            const col = visibleCols.indexOf(td.dataset.colName);
            if (row >= rowMin && row <= rowMax && col >= colMin && col <= colMax) td.classList.add('rs-selected');
        });
    }

    updateSelectionSummary(index) {
        const el = this.resultsContainer.querySelector(`[data-rs-summary="${index}"]`);
        if (!el) return;
        const state = this._gridState[index] || {};
        const set = this.lastResultSets[index];
        const sel = state.selection;
        if (!sel || !set) { el.textContent = ''; return; }
        const hidden = new Set(state.hiddenCols || []);
        const visibleCols = set.columns.filter(col => !hidden.has(col));
        const a = visibleCols.indexOf(sel.anchorCol);
        const b = visibleCols.indexOf(sel.focusCol);
        if (a === -1 || b === -1) { el.textContent = ''; return; }
        const rows = this.visibleRows(set, index);
        const limit = state.limit || QueryManager.MAX_RENDERED_ROWS;
        const drawnCount = Math.min(rows.length, limit);
        const rowMin = Math.max(0, Math.min(sel.anchorRow, sel.focusRow));
        const rowMax = Math.min(drawnCount - 1, Math.max(sel.anchorRow, sel.focusRow));
        const colMin = Math.min(a, b);
        const colMax = Math.max(a, b);
        const values = [];
        for (let r = rowMin; r <= rowMax; r++) {
            const row = rows[r];
            if (!row) continue;
            for (let c = colMin; c <= colMax; c++) values.push(row[visibleCols[c]]);
        }
        const stats = QueryManager.summarizeSelection(values);
        const fmt = n => String(Math.round(n * 1e6) / 1e6);
        el.textContent = stats.numericCount > 0
            ? `Selected: Count ${stats.numericCount} · Sum ${fmt(stats.sum)} · Avg ${fmt(stats.average)}`
            : `Selected: ${stats.cells} cell(s)`;
    }

    // === Hide and freeze columns ===

    hideColumn(index, column) {
        const state = this._gridState[index];
        if (!state) return;
        state.hiddenCols = Array.isArray(state.hiddenCols) ? state.hiddenCols : [];
        if (!state.hiddenCols.includes(column)) state.hiddenCols.push(column);
        state.selection = null;
        this.rerenderResultTable(index);
        this.refreshResultActions(index);
    }

    showAllColumns(index) {
        const state = this._gridState[index];
        if (!state) return;
        state.hiddenCols = [];
        state.frozenCount = 0;
        this.rerenderResultTable(index);
        this.refreshResultActions(index);
    }

    freezeUpToColumn(index, column) {
        const state = this._gridState[index] || (this._gridState[index] = {});
        const set = this.lastResultSets[index];
        if (!set) return;
        const hidden = new Set(state.hiddenCols || []);
        const visibleCols = set.columns.filter(col => !hidden.has(col));
        const position = visibleCols.indexOf(column);
        if (position === -1) return;
        if (!state.widths) {
            const pane = this.resultsContainer.querySelector(`.rs-grid-pane[data-rs-pane="${index}"]`);
            const headers = pane ? [...pane.querySelectorAll('thead th[data-sort-col]')] : [];
            if (headers.length > 0) {
                state.widths = {};
                headers.forEach(th => {
                    state.widths[th.dataset.sortCol] = Math.round(th.getBoundingClientRect().width) || QueryManager.DEFAULT_COLUMN_WIDTH;
                });
            }
        }
        state.frozenCount = position + 1;
        this.rerenderResultTable(index);
        this.refreshResultActions(index);
    }

    unfreezeColumns(index) {
        const state = this._gridState[index];
        if (!state) return;
        state.frozenCount = 0;
        this.rerenderResultTable(index);
        this.refreshResultActions(index);
    }

    // Rebuilds only the actions bar (after hid/show/freeze) while keeping the filter text.
    refreshResultActions(index) {
        const set = this.lastResultSets[index];
        const pane = this.resultsContainer.querySelector(`.rs-grid-pane[data-rs-pane="${index}"]`);
        if (!set || !pane) return;
        const actions = [...pane.children].find(el => el.classList && el.classList.contains('result-set-actions'));
        if (!actions) return;
        const filterInput = actions.querySelector('input[data-rs-filter]');
        const filterValue = filterInput ? filterInput.value : '';
        const holder = document.createElement('div');
        holder.innerHTML = this.buildResultSetActionsHtml(set, index);
        const fresh = holder.firstElementChild;
        if (!fresh) return;
        const freshInput = fresh.querySelector('input[data-rs-filter]');
        if (freshInput) freshInput.value = filterValue;
        actions.replaceWith(fresh);
        this.updateSelectionSummary(index);
    }

    // Right-click on a header: freeze/hide columns. Right-click on a cell: view or copy its value.
    openResultsContextMenu(event) {
        const th = event.target.closest && event.target.closest('th[data-sort-col]');
        const td = event.target.closest && event.target.closest('td[data-col-name]');
        if (!th && !td) return;
        event.preventDefault();
        if (!window.explorerManager || typeof window.explorerManager._openPopupMenu !== 'function') return;
        const at = { x: event.clientX, y: event.clientY };
        if (th) {
            const index = Number(th.dataset.rsIndex);
            const column = th.dataset.sortCol;
            const set = this.lastResultSets[index];
            if (!set) return;
            const state = this._gridState[index] || {};
            const hidden = state.hiddenCols || [];
            const visibleCols = set.columns.filter(col => !hidden.includes(col));
            const position = visibleCols.indexOf(column);
            const frozenCount = state.frozenCount || 0;
            const items = [];
            if (position !== -1 && frozenCount < position + 1) {
                items.push({ label: 'Freeze up to this column', onClick: () => this.freezeUpToColumn(index, column) });
            }
            if (frozenCount > 0) {
                items.push({ label: 'Unfreeze columns', onClick: () => this.unfreezeColumns(index) });
            }
            items.push({ label: 'Hide this column', onClick: () => this.hideColumn(index, column) });
            if (hidden.length > 0) {
                items.push({ label: `Show all columns (${hidden.length} hidden)`, onClick: () => this.showAllColumns(index) });
            }
            window.explorerManager._openPopupMenu(th, items, { at });
            return;
        }
        const pane = td.closest('.rs-grid-pane');
        const index = Number(pane ? pane.dataset.rsPane : -1);
        const set = this.lastResultSets[index];
        if (!set) return;
        const rowIndex = Number(td.dataset.rowIndex);
        const colName = td.dataset.colName;
        const rows = this.visibleRows(set, index);
        const row = rows[rowIndex];
        if (!row) return;
        const rawValue = row[colName];
        const state = this._gridState[index] || {};
        const type = state.types && state.types[colName];
        const display = this.formatValue(rawValue, type);
        window.explorerManager._openPopupMenu(td, [
            { label: 'View value…', onClick: () => this.showCellViewer(colName, rawValue, type) },
            {
                label: 'Copy value',
                onClick: () => navigator.clipboard.writeText(display).then(
                    () => this.setStatus('Cell copied to clipboard.', 'success'),
                    () => this.setStatus('Copy to clipboard failed.', 'error')
                )
            }
        ], { at });
    }

    // === Cell viewer: one value in a modal, JSON pretty-printed ===

    static prettifyXml(text) {
        if (typeof DOMParser === 'undefined') return text;
        try {
            const doc = new DOMParser().parseFromString(text, 'application/xml');
            if (!doc || doc.getElementsByTagName('parsererror').length > 0 || !doc.documentElement) return text;
            const lines = [];
            const walk = (node, depth) => {
                const pad = '  '.repeat(depth);
                if (node.nodeType === 3) {
                    const value = node.textContent.trim();
                    if (value) lines.push(pad + value);
                    return;
                }
                if (node.nodeType === 8) {
                    lines.push(pad + '<!--' + node.textContent + '-->');
                    return;
                }
                if (node.nodeType !== 1) return;
                const attrs = [...node.attributes].map(a => ' ' + a.name + '="' + a.value + '"').join('');
                const children = [...node.childNodes];
                const hasElements = children.some(child => child.nodeType === 1);
                if (!hasElements) {
                    const value = node.textContent;
                    if (value.length > 200 || value.includes('\n')) {
                        lines.push(pad + '<' + node.tagName + attrs + '>');
                        lines.push(value);
                        lines.push(pad + '</' + node.tagName + '>');
                    } else {
                        lines.push(pad + '<' + node.tagName + attrs + '>' + value + '</' + node.tagName + '>');
                    }
                    return;
                }
                lines.push(pad + '<' + node.tagName + attrs + '>');
                children.forEach(child => walk(child, depth + 1));
                lines.push(pad + '</' + node.tagName + '>');
            };
            walk(doc.documentElement, 0);
            return lines.join('\n');
        } catch {
            return text;
        }
    }

    showCellViewer(columnName, rawValue, type) {
        const byId = id => document.getElementById(id);
        if (!this._cellViewerModal) {
            const m = this._cellViewerModal = {
                overlay: byId('cellViewerModalOverlay'),
                title: byId('cellViewerModalTitle'),
                meta: byId('cellViewerMeta'),
                text: byId('cellViewerText'),
                copy: byId('cellViewerCopyBtn')
            };
            if (!m.overlay || !m.text) return;
            const close = () => m.overlay.classList.remove('visible');
            const closeBtn = byId('cellViewerModalCloseBtn');
            if (closeBtn) closeBtn.addEventListener('click', close);
            m.overlay.addEventListener('click', e => { if (e.target === m.overlay) close(); });
            document.addEventListener('keydown', e => {
                if (e.key === 'Escape' && m.overlay.classList.contains('visible')) close();
            });
            m.copy.addEventListener('click', () => {
                const selected = m.text.value.slice(m.text.selectionStart, m.text.selectionEnd) || m.text.value;
                navigator.clipboard.writeText(selected).then(
                    () => this.setStatus('Value copied to clipboard.', 'success'),
                    () => this.setStatus('Copy to clipboard failed.', 'error')
                );
            });
        }
        const m = this._cellViewerModal;
        if (rawValue === null || rawValue === undefined) {
            m.text.value = 'NULL';
        } else {
            const text = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue);
            const trimmed = text.trim();
            let formatted = QueryManager.prettifyCellValue(text);
            if (trimmed.startsWith('<')) formatted = QueryManager.prettifyXml(text);
            else if (formatted === text && !trimmed.startsWith('{') && !trimmed.startsWith('[')) formatted = this.formatValue(rawValue, type);
            m.text.value = formatted;
        }
        if (m.title) m.title.textContent = `Value - ${columnName}`;
        if (m.meta) m.meta.textContent = type && type.sql ? type.sql : '';
        m.overlay.classList.add('visible');
        m.text.focus();
        m.text.select();
        m.text.scrollTop = 0;
    }

}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = QueryResultsMethods;
}
