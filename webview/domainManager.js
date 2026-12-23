/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === Business domains (experimental) ===
// Two things on the same data (database/businessDomain.js): the underlines in
// the query editor, found by domainHints.js, and the Domains tab, a map of the
// tables of a subject with what is known of each one. Off unless the setting
// sqlwayfarer.experimental.domains is on.

const DOMAIN_KINDS = {
    anomaly: { label: 'Anomaly', plural: 'anomalies', icon: 'bug' },
    trap: { label: 'Trap', plural: 'traps', icon: 'warning' },
    inconsistency: { label: 'Inconsistency', plural: 'inconsistencies', icon: 'question' },
    rule: { label: 'Rule', plural: 'rules', icon: 'law' }
};
const DOMAIN_KIND_ORDER = Object.keys(DOMAIN_KINDS);
const DOMAIN_NODE = { width: 200, height: 86 };
// Beyond that the lexer is not run at each pause of the typing.
const DOMAIN_HINTS_MAX = 300000;

class DomainManager {
    constructor(editor) {
        this.editor = editor;
        this.enabled = false;
        this.domains = [];
        this.selected = null;   // { database, id }
        this.table = null;      // the table chosen on the map
        this.checks = new Map();
        this.hints = [];
        this._hintTimer = null;
        this._drawing = 0;

        this.tabButton = document.getElementById('domainsTabBtn');
        this.items = document.getElementById('domainsItems');
        this.head = document.getElementById('domainHead');
        this.message = document.getElementById('domainMessage');
        this.map = document.getElementById('domainMap');
        this.side = document.getElementById('domainSide');
        this.claudePage = document.getElementById('domainClaude');
        this.claudeButton = document.getElementById('domainClaudeBtn');
        this.claude = null;       // what the extension says of the connection of Claude
        this.withClaude = false;  // its page is shown instead of the map
        this.hintsButton = document.getElementById('queryHintsBtn');
        this.hintsCount = document.getElementById('queryHintsCount');

        document.getElementById('domainOpenBtn').addEventListener('click', () => vscode.postMessage({ command: 'openDomainFile' }));
        this.claudeButton.addEventListener('click', () => { this.withClaude = !this.withClaude; this.render(); });
        this.claudePage.addEventListener('click', event => this._onClaudeClick(event));
        this.claudePage.addEventListener('input', event => { if (event.target.id === 'claudeTable') this._renderTablePicker(); });
        this.claudePage.addEventListener('keydown', event => {
            if (event.key !== 'Enter' || event.target.id !== 'claudeTable') return;
            event.preventDefault();
            const first = this.claudePage.querySelector('[data-pick]');
            if (first) this._pickTable(first.dataset.pick);
        });
        this.askKind = 'domain';   // or 'schema': the tables and their links alone
        this.picked = { database: null, tables: [] };
        this.items.addEventListener('click', event => {
            const item = event.target.closest('[data-domain]');
            if (item) this.select(this.domains[Number(item.dataset.domain)]);
        });
        this.head.addEventListener('click', event => this._onHeadClick(event));
        // Before the click of the map: the end of a drag must not choose a table.
        this.canvas = new DomainCanvas(this.map);
        this.map.addEventListener('click', event => {
            const node = event.target.closest('[data-table]');
            this.showTable(node ? node.dataset.table : null);
        });
        this.side.addEventListener('click', event => this._onSideClick(event));
        this.hintsButton.addEventListener('click', () => this._openHintList());
        editor.addEventListener('content-changed', () => this.scheduleHints());
        editor.hintTooltip = hint => this._tooltip(hint);
    }

    setEnabled(enabled) {
        if (this.enabled === !!enabled) return;
        this.enabled = !!enabled;
        this.tabButton.hidden = !this.enabled;
        if (this.enabled) vscode.postMessage({ command: 'getDomains' });
        else if (appState.activeTab === 'domains' && window.tabManager) window.tabManager.switchTab('query');
        this.scheduleHints();
    }

    // Another connection: what was checked was another server.
    reset() {
        this.checks.clear();
        if (this.enabled) this.render();
    }

    onActivated() {
        this.render();
    }

    // === Messages ===

    onList(message) {
        this.domains = message.domains || [];
        this.unreadable = message.unreadable || [];
        if (message.select) { this.selected = message.select; this.table = null; this.withClaude = false; }
        // A file opened again, or an answer given: the check was about the text before it.
        if (message.select) this.checks.delete(DomainManager._id(message.select));
        this.render();
        this.scheduleHints();
    }

    onChecked(message) {
        this.checks.set(DomainManager._id(message), message);
        this.render();
    }

    onMessage(message) {
        this.message.className = `domain-message ${message.kind}`;
        this.message.textContent = message.message;
        this.message.hidden = false;
        clearTimeout(this._messageTimer);
        if (message.kind === 'success') this._messageTimer = setTimeout(() => { this.message.hidden = true; }, 6000);
    }

    // === The tab ===

    static _id(domain) { return `${domain.database}\n${domain.id}`; }

    current() {
        const wanted = this.selected && DomainManager._id(this.selected);
        return this.domains.find(domain => DomainManager._id(domain) === wanted)
            || this.domains.find(domain => domain.database === appState.currentDatabase) || this.domains[0] || null;
    }

    select(domain, table = null) {
        this.selected = { database: domain.database, id: domain.id };
        this.table = table;
        this.withClaude = false;
        this.message.hidden = true;
        this.render();
    }

    render() {
        if (!this.enabled || appState.activeTab !== 'domains') return;
        const domain = this.current();
        this._renderList(this.withClaude ? null : domain);
        this.claudeButton.setAttribute('aria-pressed', String(this.withClaude));
        document.querySelector('.domains-body').classList.toggle('with-claude', this.withClaude);
        this.claudePage.hidden = !this.withClaude;
        this.head.hidden = this.map.hidden = this.side.hidden = this.withClaude;
        if (this.withClaude) {
            vscode.postMessage({ command: 'getClaudeState', database: appState.currentDatabase || null });
            this._renderClaude();
            return;
        }
        this._renderHead(domain);
        this._renderSide(domain);
        this._drawMap(domain);
    }

    _renderList(current) {
        const groups = new Map();
        this.domains.forEach((domain, index) => {
            if (!groups.has(domain.database)) groups.set(domain.database, []);
            groups.get(domain.database).push({ domain, index });
        });
        this.items.innerHTML = [...groups].map(([database, entries]) => `
            <div class="domains-group"><i class="codicon codicon-database"></i> ${escapeHtml(database)}</div>
            ${entries.map(({ domain, index }) => `
                <button class="domains-item${domain === current ? ' active' : ''}" data-domain="${index}"${domain === current ? ' aria-current="true"' : ''}>
                    <span class="domains-item-title">${escapeHtml(domain.title)}</span>
                    <span class="domains-item-meta">${domain.tables.length} tables · ${domain.schemaOnly ? 'schema' : this._toReview(domain)}${domain.example ? ' · example' : ''}</span>
                </button>`).join('')}`).join('')
            + (this.unreadable || []).map(file => `<div class="domains-unreadable"><i class="codicon codicon-warning"></i> ${escapeHtml(file)}</div>`).join('');
    }

    _toReview(domain) {
        const left = domain.rules.filter(rule => rule.status === 'proposed').length;
        return left ? `${left} to review` : 'reviewed';
    }

    _renderHead(domain) {
        if (!domain) {
            this.head.innerHTML = '<h2>No domain yet</h2><p>A domain describes a subject of a database: its tables, what is known of them, and the queries that go with it. Open a .domain.json file to start.</p>';
            return;
        }
        const check = this.checks.get(DomainManager._id(domain));
        let state = '';
        if (check && check.pending) state = '<span class="domain-check">Checking…</span>';
        else if (check && check.error) state = `<span class="domain-check bad"><i class="codicon codicon-error"></i> Not checked: ${escapeHtml(check.error)}</span>`;
        else if (check && check.result.problems) state = `<span class="domain-check bad"><i class="codicon codicon-warning"></i> ${check.result.problems} entr${check.result.problems > 1 ? 'ies do' : 'y does'} not match ${escapeHtml(check.target)}</span>`;
        else if (check) state = `<span class="domain-check good"><i class="codicon codicon-pass"></i> Everything it names and quotes is in ${escapeHtml(check.target)}</span>`;
        this.head.innerHTML = `
            <div class="domain-head-row">
                <h2>${escapeHtml(domain.title)}</h2>
                <div class="domain-actions">
                    <button data-action="check" title="Look in the database for every table, column, quote and query of this domain. Nothing is run and no row is read."><i class="codicon codicon-verified"></i> Check</button>
                    <button data-action="export" title="Save this domain to a file, to share it or put it in the repository"><i class="codicon codicon-export"></i> Export</button>
                    ${domain.example ? '' : '<button data-action="delete" title="Delete this domain" aria-label="Delete this domain"><i class="codicon codicon-trash"></i></button>'}
                </div>
            </div>
            <p>${escapeHtml(domain.summary)}</p>${state}`;
    }

    _onHeadClick(event) {
        const button = event.target.closest('[data-action]');
        const domain = this.current();
        if (!button || !domain) return;
        const { database, id } = domain;
        if (button.dataset.action === 'export') vscode.postMessage({ command: 'exportDomain', database, id });
        if (button.dataset.action === 'delete') vscode.postMessage({ command: 'deleteDomain', database, id });
        if (button.dataset.action === 'check') {
            // The copy of a database often has another name: the current one is then the target.
            const target = this._canOpen(database) ? database : appState.currentDatabase;
            if (!target) return this.onMessage({ kind: 'error', message: 'Choose a database first.' });
            this.checks.set(DomainManager._id(domain), { pending: true });
            this._renderHead(domain);
            vscode.postMessage({ command: 'checkDomain', database, id, target });
        }
    }

    // Is this database one of the connection?
    _canOpen(database) {
        return [...document.getElementById('databaseSelect').options].some(option => option.value === database);
    }

    // === Write with Claude ===

    onClaudeState(message) {
        this.claude = message;
        if (this.withClaude && appState.activeTab === 'domains') this._renderClaude();
    }

    // Three steps, each one waiting for the one before.
    _renderClaude() {
        const state = this.claude;
        if (!state) { this.claudePage.replaceChildren(); return; }
        // What is being typed survives the answers of the extension.
        const typed = Object.fromEntries([...this.claudePage.querySelectorAll('input, textarea')].map(field => [field.id, field.value]));
        const focused = document.activeElement && this.claudePage.contains(document.activeElement) ? document.activeElement.id : null;
        const opened = this.claudePage.querySelector('details[open]');
        const same = this._claudeShown === state.database;
        this._claudeShown = state.database;
        // What the extension has just kept goes before what is in the field.
        if (this._excludeShown !== state.exclude) delete typed.claudeExclude;
        this._excludeShown = state.exclude;
        const database = state.database ? escapeHtml(state.database) : '';
        const step = (number, done, ready, title, body) => `
            <section class="claude-step${ready ? '' : ' waiting'}">
                <h3><span class="claude-mark${done ? ' done' : ''}">${done ? '<i class="codicon codicon-check"></i>' : number}</span>${title}</h3>
                ${ready ? body : ''}
            </section>`;
        const connect = state.installed
            ? `<p>Claude Code knows SQL Wayfarer. A conversation that was already open has to be started again.</p>
               <div class="domain-answers"><button data-claude="uninstall">Disconnect</button>${state.found ? '' : '<button data-claude="command">Copy the command</button>'}</div>`
            : `<p>Adds SQL Wayfarer to the tools of Claude Code on this computer. Nothing can be read before you allow a database.</p>
               ${state.found ? '' : `<p>Claude Code was not found here. Connect, then run this command where it is installed:</p><pre>${escapeHtml(state.manual)}</pre>`}
               <div class="domain-answers"><button class="primary" id="claudeInstall" data-claude="install">Connect Claude Code</button></div>`;
        const hide = `<label for="claudeExclude">Hide these objects from Claude</label>
            <input id="claudeExclude" type="text" spellcheck="false" placeholder="Payroll.*, *Salary*" value="${escapeHtml(state.exclude)}">
            <p class="claude-note">Separated by commas, * for anything. Their name can still appear in the code of the others.</p>`;
        const allow = !state.database ? '<p>Choose a database at the top right first.</p>' : state.allowed
            ? `<p>Claude can read the structure and the code of <b>${database}</b>, never its rows.</p>${hide}
               <div class="domain-answers"><button id="claudeHide" data-claude="hide">Apply</button><button data-claude="forbid">Take the access back</button></div>
               <details class="claude-reads"${opened && same ? ' open' : ''}><summary>What Claude read: ${state.reads.length} object${state.reads.length === 1 ? '' : 's'}</summary>
               ${state.reads.length ? `<ul>${state.reads.map(read => `<li><code>${escapeHtml(read.name)}</code> <time>${escapeHtml(new Date(read.time).toLocaleString())}</time></li>`).join('')}</ul>` : '<p>Nothing yet.</p>'}</details>`
            : `<p>One answer for the whole database: its names, structure, code and descriptions. What Claude reads is sent to Anthropic, under your Claude Code account. The rows are never read, and passwords recognized in the code are masked.</p>${hide}
               <div class="domain-answers"><button class="primary" id="claudeAllow" data-claude="allow">Allow ${database}</button></div>`;
        const schema = this.askKind === 'schema';
        if (this.picked.database !== state.database) this.picked = { database: state.database, tables: [] };
        const kind = (value, label) => `<button data-kind="${value}" aria-pressed="${this.askKind === value}">${label}</button>`;
        const ask = `<div class="claude-kinds" role="group" aria-label="What to ask for">${kind('domain', 'A domain')}${kind('schema', 'A small schema')}</div>
            ${schema ? `<p>Choose the tables: Claude finds how they are linked, in the foreign keys and in the joins of the code.</p>
            <div id="claudePicked" class="claude-picked"></div>
            <label for="claudeTable">Add a table</label>
            <input id="claudeTable" type="text" spellcheck="false" autocomplete="off" placeholder="Part of its name, then Enter">
            <div id="claudeMatches" class="claude-matches"></div>
            <label for="claudeSubject">What it is for (optional)</label>
            <textarea id="claudeSubject" rows="2" placeholder="To list the orders of a customer"></textarea>
            <p class="claude-note">A table that is needed to reach another one is added. Each link that is not a foreign key comes with the code that proves it.</p>`
            : `<label for="claudeSubject">The subject</label>
            <textarea id="claudeSubject" rows="3" placeholder="How an order becomes an invoice"></textarea>
            <p class="claude-note">Claude writes in the language you write it in. The domain shows here once it is checked against the database.</p>`}
            <div class="domain-answers">${state.canOpen ? '<button class="primary" data-claude="open">Open in Claude Code</button>' : ''}<button${state.canOpen ? '' : ' class="primary"'} data-claude="copy">Copy the request</button></div>`;
        this.claudePage.innerHTML = `<h2>Write with Claude</h2>
            ${step(1, state.installed, true, 'Connect Claude Code', connect)}
            ${step(2, state.allowed, state.installed, state.database ? `Let it read ${database}` : 'Let it read a database', allow)}
            ${step(3, false, state.installed && state.allowed, schema ? 'Ask for a schema' : 'Ask for a domain', ask)}`;
        for (const [id, value] of Object.entries(typed)) {
            const field = document.getElementById(id);
            if (field && same) field.value = value;
        }
        this._renderTablePicker();
        if (focused && document.getElementById(focused)) document.getElementById(focused).focus();
    }

    // The tables chosen for a schema, and those that match what is typed.
    _renderTablePicker() {
        const matches = document.getElementById('claudeMatches');
        if (!matches) return;
        const { tables } = this.picked;
        const typed = document.getElementById('claudeTable').value.trim().toLowerCase();
        const all = appState.currentDatabase === this.picked.database
            ? (appState.allObjects || []).filter(object => object.object_type === 'Table').map(object => object.qualified_name || `${object.schema_name || 'dbo'}.${object.name}`) : [];
        const at = name => { const index = name.toLowerCase().split('.').pop().indexOf(typed); return index < 0 ? 1e6 : index; };
        const found = typed ? all.filter(name => name.toLowerCase().includes(typed) && !tables.includes(name)).sort((a, b) => at(a) - at(b) || a.length - b.length || a.localeCompare(b)) : [];
        const more = found.length - 12;
        matches.innerHTML = found.slice(0, 12).map(name => `<button data-pick="${escapeHtml(name)}">${escapeHtml(name)}</button>`).join('')
            + (more > 0 ? `<span class="claude-note">and ${more} more</span>` : '')
            + (typed && !found.length ? `<span class="claude-note">${all.length ? 'No other table has this in its name.' : 'The tables of this database are not loaded yet.'}</span>` : '');
        document.getElementById('claudePicked').innerHTML = tables.map(name => `<button data-unpick="${escapeHtml(name)}" title="Take ${escapeHtml(name)} out">${escapeHtml(name)} <i class="codicon codicon-close"></i></button>`).join('');
        for (const button of this.claudePage.querySelectorAll('[data-claude=open], [data-claude=copy]')) button.disabled = tables.length < 2;
    }

    _pickTable(name) {
        this.picked.tables.push(name);
        const field = document.getElementById('claudeTable');
        field.value = '';
        field.focus();
        this._renderTablePicker();
    }

    _onClaudeClick(event) {
        const choice = event.target.closest('[data-kind], [data-pick], [data-unpick]');
        if (choice) {
            const { kind, pick, unpick } = choice.dataset;
            if (kind) { this.askKind = kind; this._renderClaude(); this.claudePage.querySelector(`[data-kind=${kind}]`).focus(); }
            if (pick) this._pickTable(pick);
            if (unpick) { this.picked.tables = this.picked.tables.filter(name => name !== unpick); this._renderTablePicker(); document.getElementById('claudeTable').focus(); }
            return;
        }
        const button = event.target.closest('[data-claude]');
        if (!button) return;
        const { database } = this.claude;
        const value = id => { const field = document.getElementById(id); return field ? field.value : ''; };
        switch (button.dataset.claude) {
            case 'install': case 'uninstall':
                button.disabled = true;
                vscode.postMessage({ command: 'installClaude', installed: button.dataset.claude === 'install' });
                break;
            case 'command': vscode.postMessage({ command: 'copyClaudeCommand' }); break;
            case 'allow': case 'hide': vscode.postMessage({ command: 'setClaudeAccess', database, allowed: true, exclude: value('claudeExclude') }); break;
            case 'forbid': vscode.postMessage({ command: 'setClaudeAccess', database, allowed: false }); break;
            case 'open': case 'copy': vscode.postMessage({ command: 'askClaude', database, subject: value('claudeSubject'), how: button.dataset.claude, tables: this.askKind === 'schema' ? this.picked.tables : null }); break;
        }
    }

    // The database at the top changed: the page is about the one on screen.
    onDatabaseChanged() {
        if (this.withClaude) this.render();
    }

    // === The map ===

    static _same(a, b) { return String(a).toLowerCase() === String(b).toLowerCase(); }

    // One line for all the columns that link two tables.
    static edgesOf(domain) {
        const edges = new Map();
        for (const link of domain.links) {
            const id = `${link.from.table}\n${link.to.table}`.toLowerCase();
            if (!edges.has(id)) edges.set(id, { id, source: link.from.table, target: link.to.table, links: [] });
            edges.get(id).links.push(link);
        }
        const names = new Map(domain.tables.map(table => [table.name.toLowerCase(), table.name]));
        return [...edges.values()].map(edge => ({ ...edge, source: names.get(edge.source.toLowerCase()), target: names.get(edge.target.toLowerCase()) }))
            .filter(edge => edge.source && edge.target && edge.source !== edge.target);
    }

    static async layout(domain, edges) {
        const nodes = domain.tables.map(table => ({ id: table.name, ...DOMAIN_NODE }));
        try {
            const elk = await FootprintManager._elkEngine();
            if (elk) {
                const placed = await elk.layout(SchemaLayout.buildGraph(nodes, edges));
                const lines = new Map((placed.edges || []).map(edge => {
                    const section = (edge.sections || [])[0];
                    return [edge.id, section ? [section.startPoint, ...(section.bendPoints || []), section.endPoint] : null];
                }));
                return { width: placed.width, height: placed.height, at: new Map(placed.children.map(child => [child.id, { x: child.x, y: child.y }])), lines };
            }
        } catch (error) {
            console.warn('The map of the domain could not be laid out:', error);
        }
        // Without the engine: a grid, and straight lines from centre to centre.
        const columns = Math.ceil(Math.sqrt(nodes.length));
        const step = { x: DOMAIN_NODE.width + 80, y: DOMAIN_NODE.height + 60 };
        const at = new Map(nodes.map((node, k) => [node.id, { x: 20 + (k % columns) * step.x, y: 20 + Math.floor(k / columns) * step.y }]));
        const centre = id => ({ x: at.get(id).x + DOMAIN_NODE.width / 2, y: at.get(id).y + DOMAIN_NODE.height / 2 });
        return { width: columns * step.x, height: Math.ceil(nodes.length / columns) * step.y, at, lines: new Map(edges.map(edge => [edge.id, [centre(edge.source), centre(edge.target)]])) };
    }

    async _drawMap(domain) {
        const drawing = ++this._drawing;
        if (!domain) { this._drawn = null; this.map.replaceChildren(); return; }
        // Accepting a rule or choosing a table does not move the map.
        const shape = JSON.stringify([domain.database, domain.id, domain.tables.map(table => table.name), domain.links.map(link => [link.from.table, link.to.table])]);
        const edges = DomainManager.edgesOf(domain);
        const fresh = !this._drawn || this._drawn.shape !== shape;
        if (!this._drawn || this._drawn.shape !== shape) {
            const layout = await DomainManager.layout(domain, edges);
            if (drawing !== this._drawing) return;
            this._drawn = { shape, layout };
        }
        const { layout } = this._drawn;
        const focused = document.activeElement && this.map.contains(document.activeElement) ? document.activeElement.dataset.table : null;
        const near = new Set();
        if (this.table) for (const edge of edges) if ([edge.source, edge.target].includes(this.table)) { near.add(edge.source); near.add(edge.target); }
        this.map.innerHTML = `<div class="domain-canvas" style="width:${layout.width}px;height:${layout.height}px">
            <svg width="${layout.width}" height="${layout.height}" aria-hidden="true">
                <defs><marker id="domainArrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0 8 4 0 8z"/></marker><marker id="domainArrowNear" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0 8 4 0 8z"/></marker></defs>
                ${edges.map(edge => {
                    const points = layout.lines.get(edge.id);
                    if (!points) return '';
                    const deduced = edge.links.every(link => link.kind === 'deduced');
                    const state = !this.table ? '' : [edge.source, edge.target].includes(this.table) ? ' near' : ' far';
                    return `<polyline class="domain-edge${deduced ? ' deduced' : ''}${state}" points="${points.map(p => `${p.x},${p.y}`).join(' ')}" marker-end="url(#domainArrow${state === ' near' ? 'Near' : ''})"/>`;
                }).join('')}
            </svg>
            ${domain.tables.map(table => {
                const at = layout.at.get(table.name);
                const [schema, ...name] = table.name.split('.');
                const pins = this._pins(domain, table.name);
                const state = table.name === this.table ? ' active' : this.table && !near.has(table.name) ? ' far' : '';
                return `<button class="domain-node${state}" data-table="${escapeHtml(table.name)}" aria-pressed="${table.name === this.table}" style="left:${at.x}px;top:${at.y}px;width:${DOMAIN_NODE.width}px;height:${DOMAIN_NODE.height}px" title="${escapeHtml(`${table.name}${table.role ? ` - ${table.role}` : ''}`)}">
                    <span class="domain-node-schema">${escapeHtml(schema)}</span>
                    <span class="domain-node-name">${escapeHtml(name.join('.'))}</span>
                    <span class="domain-node-role">${escapeHtml(table.role)}</span>
                    ${pins}
                </button>`;
            }).join('')}
        </div>
        ${edges.some(edge => edge.links.some(link => link.kind === 'deduced')) ? '<div class="domain-legend"><span class="solid"></span> foreign key <span class="dashed"></span> deduced from the code</div>' : ''}${DomainCanvas.controls()}`;
        this.canvas.drawn(layout, domain.tables.map(table => {
            const kinds = DomainManager.rulesOf(domain, table.name).filter(rule => rule.status !== 'rejected').map(rule => rule.kind);
            return { ...layout.at.get(table.name), ...DOMAIN_NODE, className: `${DOMAIN_KIND_ORDER.find(kind => kinds.includes(kind)) || ''}${table.name === this.table ? ' active' : ''}` };
        }), fresh);
        if (this._toReveal) {
            const node = [...this.map.querySelectorAll('[data-table]')].find(item => item.dataset.table === this._toReveal);
            this._toReveal = null;
            if (node) this.canvas.reveal(node);
        }
        if (focused) { const node = [...this.map.querySelectorAll('[data-table]')].find(item => item.dataset.table === focused); if (node) node.focus(); }
    }

    // How many warnings of each kind a table carries.
    _pins(domain, table) {
        const rules = DomainManager.rulesOf(domain, table).filter(rule => rule.status !== 'rejected');
        const pins = DOMAIN_KIND_ORDER.map(kind => {
            const count = rules.filter(rule => rule.kind === kind).length;
            const { label, plural, icon } = DOMAIN_KINDS[kind];
            return count ? `<span class="domain-pin ${kind}" title="${count} ${count > 1 ? plural : label.toLowerCase()}"><i class="codicon codicon-${icon}"></i>${count}</span>` : '';
        }).join('');
        return pins ? `<span class="domain-pins">${pins}</span>` : '';
    }

    showTable(table) {
        const domain = this.current();
        if (!domain) return;
        this.table = table === this.table ? null : table;
        this._renderSide(domain);
        this._drawMap(domain);
    }

    // === The panel beside the map ===

    static rulesOf(domain, table) {
        return domain.rules.filter(rule => (rule.about || []).some(about => DomainManager._same(about.object, table)));
    }

    _renderSide(domain) {
        if (!domain) { this.side.replaceChildren(); return; }
        const check = this.checks.get(DomainManager._id(domain));
        const result = check && check.result;
        const table = this.table && domain.tables.find(entry => entry.name === this.table);
        const problem = (list, index) => result && result[list][index] ? `<div class="domain-problem"><i class="codicon codicon-warning"></i> ${escapeHtml(result[list][index])}</div>` : '';
        const byKind = (a, b) => DOMAIN_KIND_ORDER.indexOf(a.rule.kind) - DOMAIN_KIND_ORDER.indexOf(b.rule.kind);
        const wanted = table ? new Set(DomainManager.rulesOf(domain, table.name)) : null;
        const rules = domain.rules.map((rule, index) => ({ rule, index })).filter(({ rule }) => !wanted || wanted.has(rule)).sort(byKind);
        const snippets = domain.snippets.map((snippet, index) => ({ snippet, index }))
            .filter(({ snippet }) => !table || (snippet.about || []).some(about => DomainManager._same(about.object, table.name)));
        const links = table ? domain.links.map((link, index) => ({ link, index })).filter(({ link }) => [link.from.table, link.to.table].some(name => DomainManager._same(name, table.name)))
            : domain.schemaOnly ? domain.links.map((link, index) => ({ link, index })) : [];

        this.side.innerHTML = `
            ${table ? `
                <button class="domain-back" data-action="all"><i class="codicon codicon-arrow-left"></i> The whole domain</button>
                <h3>${this._object(domain, table.name)}</h3>
                <p>${escapeHtml(table.role)}</p>
                ${problem('tables', domain.tables.indexOf(table))}
                ${table.columns.length ? `<div class="domain-columns">${table.columns.map(column => `<code>${escapeHtml(column)}</code>`).join('')}</div>` : ''}
` : ''}
            ${links.length ? `<h4>Links <span class="domain-count">${links.length}</span></h4>${links.map(({ link, index }) => `
                    <div class="domain-link"><code>${escapeHtml(`${link.from.table}.${link.from.column}`)}</code> → <code>${escapeHtml(`${link.to.table}.${link.to.column}`)}</code>
                    ${link.kind === 'deduced' ? `<span class="domain-deduced">deduced from the code${link.note ? `: ${escapeHtml(link.note)}` : ''}</span>` : ''}
                    ${link.source && link.kind === 'deduced' ? `<div class="domain-source">${this._object(domain, link.source.object)} <span>${escapeHtml(link.source.type)}</span><code>${escapeHtml(link.source.quote)}</code></div>` : ''}${problem('links', index)}</div>`).join('')}` : ''}
            ${domain.schemaOnly ? '' : `<h4>What to know <span class="domain-count">${rules.length}</span></h4>`}
            ${domain.schemaOnly && !rules.length ? '' : rules.length ? rules.map(({ rule, index }) => this._rule(domain, rule, index, problem('rules', index))).join('') : '<p class="domain-none">Nothing is known about this table.</p>'}
            ${snippets.length ? `<h4>Queries <span class="domain-count">${snippets.length}</span></h4>${snippets.map(({ snippet, index }) => `
                <div class="domain-snippet">
                    <div class="domain-snippet-title">${escapeHtml(snippet.title)}</div>
                    <p>${escapeHtml(snippet.why)}</p>
                    <pre>${escapeHtml(snippet.sql)}</pre>${problem('snippets', index)}
                    <button data-snippet="${index}"><i class="codicon codicon-code"></i> Open in a query</button>
                </div>`).join('')}` : ''}`;
    }

    _object(domain, name, label = name) {
        return this._canOpen(domain.database)
            ? `<button class="domain-object" data-object="${escapeHtml(name)}" title="Open ${escapeHtml(name)} in the Explorer">${escapeHtml(label)}</button>` : escapeHtml(label);
    }

    _rule(domain, rule, index, problem) {
        const { label, icon } = DOMAIN_KINDS[rule.kind];
        return `
            <details class="domain-rule ${rule.kind} ${rule.status}" data-rule="${index}"${this._open && this._open.has(index) ? ' open' : ''}>
                <summary><i class="codicon codicon-${icon}" title="${label}"></i><span>${escapeHtml(rule.title)}</span>${rule.status === 'proposed' ? '' : `<em>${rule.status}</em>`}</summary>
                <p>${escapeHtml(rule.text)}</p>
                ${rule.tested ? `<p class="domain-tested"><i class="codicon codicon-beaker"></i> Tested: ${escapeHtml(rule.tested)}</p>` : ''}
                ${problem}
                ${(rule.sources || []).map(source => `<div class="domain-source">${this._object(domain, source.object, `${source.object}${source.column ? `.${source.column}` : ''}`)} <span>${escapeHtml(source.type)}</span><code>${escapeHtml(source.quote)}</code></div>`).join('')}
                <div class="domain-answers">
                    ${rule.status === 'accepted' ? '' : '<button data-status="accepted"><i class="codicon codicon-check"></i> Right</button>'}
                    ${rule.status === 'rejected' ? '' : '<button data-status="rejected" title="It is no longer shown in the queries"><i class="codicon codicon-close"></i> Not true</button>'}
                    ${rule.status === 'proposed' ? '' : '<button data-status="proposed">Undo</button>'}
                </div>
            </details>`;
    }

    _onSideClick(event) {
        const domain = this.current();
        const target = event.target.closest('button, summary');
        if (!domain || !target) return;
        if (target.dataset.action === 'all') return this.showTable(null);
        if (target.dataset.snippet) return this.openSnippet(domain, domain.snippets[Number(target.dataset.snippet)]);
        if (target.dataset.object) return this._reveal(domain.database, target.dataset.object);
        const rule = target.closest('[data-rule]');
        if (rule && target.dataset.status) {
            // The answer draws the panel again: what is unfolded stays so.
            this._open = new Set([...this.side.querySelectorAll('details[open]')].map(item => Number(item.dataset.rule)));
            this.answer(domain, Number(rule.dataset.rule), target.dataset.status);
        }
    }

    answer(domain, index, status) {
        vscode.postMessage({ command: 'setDomainRuleStatus', database: domain.database, id: domain.id, index, title: domain.rules[index].title, status });
    }

    _reveal(database, object) {
        const explorer = window.explorerManager;
        const [schema, ...name] = object.split('.');
        if (database === appState.currentDatabase) {
            window.tabManager.switchTab('explorer');
            if (explorer.revealByName(object)) return;
        }
        explorer.revealExternalObject(database, schema, name.join('.'), { newTab: true });
    }

    // The query in a tab of its own, its parameters declared: nothing is run.
    static snippetText(snippet) {
        const declared = (snippet.parameters || []).map(parameter => `DECLARE ${parameter.name} ${parameter.type} = NULL; -- to fill in\n`).join('');
        return `-- ${snippet.title.replace(/[\r\n]+/g, ' ')}\n${declared}${declared ? '\n' : ''}${snippet.sql}\n`;
    }

    openSnippet(domain, snippet) {
        const database = this._canOpen(domain.database) || window.queryManager.targetDatabase() === domain.database ? domain.database : window.queryManager.targetDatabase();
        window.queryFileManager.newQueryOn(database, DomainManager.snippetText(snippet));
    }

    // === In the query editor ===

    scheduleHints() {
        clearTimeout(this._hintTimer);
        this._hintTimer = setTimeout(() => this.refreshHints(), 300);
    }

    refreshHints() {
        clearTimeout(this._hintTimer);
        const text = this.enabled ? this.editor.value : '';
        const rules = text && text.length <= DOMAIN_HINTS_MAX ? DomainHints.rulesFor(this.domains, window.queryManager && window.queryManager.targetDatabase()) : [];
        const had = this.hints.length;
        this.hints = rules.length ? DomainHints.find(text, rules) : [];
        if (this.hints.length || had) this.editor.setHints(this.hints);
        const known = this._knownRules();
        this.hintsButton.hidden = !known.length;
        this.hintsCount.textContent = known.length ? String(known.length) : '';
        this.hintsButton.setAttribute('aria-label', `${known.length} thing${known.length > 1 ? 's' : ''} to know about this query`);
    }

    _knownRules() {
        const rules = new Map();
        for (const hint of this.hints) for (const rule of hint.rules) if (!rules.has(rule)) rules.set(rule, hint);
        return [...rules].map(([rule, hint]) => ({ rule, hint }));
    }

    _openHintList() {
        window.explorerManager._openPopupMenu(this.hintsButton, this._knownRules().map(({ rule, hint }) => ({
            label: `${DOMAIN_KINDS[rule.kind].label}: ${rule.title}`,
            title: rule.text,
            onClick: () => { this.editor.focus(); this.editor.setSelectionRange(hint.from, hint.to); }
        })), { alignRight: true });
    }

    // What is shown over an underlined name.
    _tooltip(hint) {
        const box = document.createElement('div');
        box.className = 'domain-tip';
        box.innerHTML = hint.rules.map((rule, k) => {
            const source = (rule.sources || [])[0];
            const snippet = rule.instead && rule.domain.snippets.find(entry => entry.title === rule.instead);
            return `<section class="${rule.kind}" data-tip="${k}">
                <h5><i class="codicon codicon-${DOMAIN_KINDS[rule.kind].icon}"></i> ${escapeHtml(rule.title)}</h5>
                <p>${escapeHtml(rule.text)}</p>
                ${rule.tested ? `<p class="domain-tested"><i class="codicon codicon-beaker"></i> Tested: ${escapeHtml(rule.tested)}</p>` : ''}
                ${source ? `<p class="domain-tip-source">${escapeHtml(source.object)} · ${rule.status === 'accepted' ? 'accepted' : 'proposed, not reviewed'}</p>` : ''}
                <div class="domain-answers">
                    ${snippet ? `<button class="primary" data-tip-action="use" title="${escapeHtml(snippet.title)}">Use the right query</button>` : ''}
                    <button data-tip-action="open">See it on the map</button>
                    <button data-tip-action="reject" title="It is no longer shown in the queries">Not true</button>
                </div></section>`;
        }).join('');
        box.addEventListener('click', event => {
            const button = event.target.closest('[data-tip-action]');
            if (!button) return;
            const rule = hint.rules[Number(button.closest('[data-tip]').dataset.tip)];
            if (button.dataset.tipAction === 'use') this.openSnippet(rule.domain, rule.domain.snippets.find(entry => entry.title === rule.instead));
            if (button.dataset.tipAction === 'reject') this.answer(rule.domain, rule.index, 'rejected');
            if (button.dataset.tipAction === 'open') this.reveal(rule);
        });
        return box;
    }

    // The rule on the map, unfolded.
    reveal(rule) {
        const table = rule.domain.tables.find(entry => rule.about.some(about => DomainManager._same(about.object, entry.name)));
        this._open = new Set([rule.index]);
        this.selected = { database: rule.domain.database, id: rule.domain.id };
        this.table = this._toReveal = table ? table.name : null;
        window.tabManager.switchTab('domains');
        const shown = this.side.querySelector(`[data-rule="${rule.index}"]`);
        if (shown) shown.scrollIntoView({ block: 'nearest' });
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = DomainManager;
}
