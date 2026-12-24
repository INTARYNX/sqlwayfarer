/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */

// === The Proof tab of the footprint =========================================
// The footprint says what an object can touch, from its code. Here it is run, in a
// transaction that is rolled back, and each table is confirmed, not seen, or a surprise. The
// runs of an object add up: another value takes another branch. All of it stays in memory.

const PROOF_GROUPS = [
    { status: 'surprise', label: 'Not predicted by the code', icon: 'warning', title: 'Really touched, and missing from the footprint: dynamic SQL, a cascade...' },
    { status: 'confirmed', label: 'Confirmed', icon: 'pass-filled', title: 'Predicted by the code, and really touched' },
    { status: 'unseen', label: 'Not seen in these runs', icon: 'circle-outline', title: 'Predicted by the code, and not touched, or not written: a branch that was not taken. It says nothing of the other calls.' },
    { status: 'unknown', label: 'Cannot be told', icon: 'question', title: 'The server does not say what happens in there' },
    { status: 'server', label: 'Read by the server itself', icon: 'server', title: 'Not named by the statement: SQL Server reads it to check a foreign key' }
];

const proofKey = name => String(name || '').replace(/\[|\]/g, '').toLowerCase();

class FootprintProof {
    constructor() {
        const byId = id => document.getElementById(id);
        this.el = {
            call: byId('proofCall'), run: byId('proofRunBtn'), stop: byId('proofStopBtn'), clear: byId('proofClearBtn'), note: byId('proofNote'),
            list: byId('proofList'), views: byId('proofViews'), detail: byId('proofDetail'), legend: byId('proofLegend')
        };
        this.runs = new Map();    // "database|object" -> { call, evidence }
        this.current = null;      // { key, database, objectName, type, footprint }
        this.running = null;      // the key of what runs
        this.view = null;
        this.asked = null;        // { database, objectName, call }: what the next footprint opens with
        this.el.run.addEventListener('click', () => this.run());
        this.el.stop.addEventListener('click', () => vscode.postMessage({ command: 'cancelProof' }));
        this.el.clear.addEventListener('click', () => { this.state().evidence = null; this.setNote(''); this.render(); });
        this.el.call.addEventListener('input', () => { if (this.current) this.state().call = this.el.call.value; });
        this.el.views.addEventListener('click', event => {
            const button = event.target.closest('[data-view]');
            if (button) { this.view = button.dataset.view; this.renderDetail(); }
        });
    }

    state() {
        const { key } = this.current;
        if (!this.runs.has(key)) this.runs.set(key, { call: null, evidence: null });
        return this.runs.get(key);
    }

    // Another connection: its objects are not these.
    reset() {
        this.runs.clear();
        this.current = null;
        this.running = null;
    }

    // The footprint of an object is on screen.
    show(database, footprint) {
        const { qualifiedName, type } = footprint.target;
        this.current = { key: `${database}|${proofKey(qualifiedName)}`, database, objectName: qualifiedName, type, footprint };
        this.view = null;
        // A call that was recorded (see recorderManager.js) is the one to start from.
        const asked = this.asked;
        this.asked = null;
        if (asked && asked.database === database && proofKey(asked.objectName) === proofKey(qualifiedName)) {
            this.state().call = asked.call;
            if (window.footprintManager) window.footprintManager.switchTab('proof');
        }
        const { call } = this.state();
        this.el.call.value = call === null ? '' : call;
        if (call === null) vscode.postMessage({ command: 'getProofCall', database, objectName: qualifiedName, type });
        this.setNote('');
        this.render();
    }

    run() {
        if (!this.current || this.running) return;
        this.running = this.current.key;
        this.setNote('Waiting for your answer…');
        this.renderButtons();
        const { database, objectName } = this.current;
        vscode.postMessage({ command: 'runProof', database, objectName, call: this.el.call.value });
    }

    // === Answers of the extension ===

    _isCurrent({ database, objectName }) { return !!this.current && this.current.key === `${database}|${proofKey(objectName)}`; }

    onCall(message) {
        if (!this._isCurrent(message) || this.state().call !== null) return;
        this.state().call = this.el.call.value = message.call;
    }

    onProgress(message) {
        if (this._isCurrent(message)) this.setNote(message.plans ? `Running… ${message.plans} statements` : 'Running…');
    }

    onFailed(message) {
        this.running = null;
        if (this._isCurrent(message)) this.setNote(message.message || (message.cancelled ? 'Not run.' : ''), message.cancelled ? '' : 'error');
        this.renderButtons();
    }

    onResult(message) {
        this.running = null;
        const key = `${message.database}|${proofKey(message.objectName)}`;
        const state = this.runs.get(key) || { call: null, evidence: null };
        this.runs.set(key, state);
        // A call refused before its first statement (a parameter missing, no such object) proves nothing.
        const { errors, evidence, kept } = message.result;
        if (!(errors.length && !evidence.plans && kept === 'no')) state.evidence = FootprintProof.merge(state.evidence, message.result);
        if (this._isCurrent(message)) {
            const { text, kind } = FootprintProof.outcome(message.result);
            this.setNote(text, kind);
            this.render();
            if (window.footprintManager) window.footprintManager.onProof();
        } else this.renderButtons();
    }

    setNote(text, kind = '') {
        this.el.note.textContent = text;
        this.el.note.className = `proof-note ${kind}`;
    }

    // === What the runs say (pure) ===========================================

    // How a run ended, the bad news first.
    static outcome({ errors, stopped, kept, evidence, results, durationMs }) {
        const parts = [];
        if (kept === 'yes') parts.push('The code committed the transaction: ITS CHANGES WERE KEPT.');
        if (kept === 'maybe') parts.push('The code ended the transaction itself: what it changed after that may have been KEPT. Check it.');
        if (stopped) parts.push({ cancelled: 'Stopped: only the beginning was seen.', timeout: 'Stopped after 5 minutes: only the beginning was seen.', plans: 'Stopped after 10,000 statements: only the beginning was seen.' }[stopped]);
        if (errors.length) parts.push(`The call failed: ${errors.join(' ')}`);
        const bad = parts.length > 0;
        if (kept === 'no') parts.push(`${bad ? '' : 'Run and rolled back. '}${evidence.plans} statement${evidence.plans === 1 ? '' : 's'} in ${durationMs} ms, ${results.rows} row${results.rows === 1 ? '' : 's'} returned.`);
        return { text: parts.join(' '), kind: bad ? 'error' : 'success' };
    }

    // The evidence of one more run, added to what was known.
    static merge(known, result) {
        const { evidence, modules, truncated } = result;
        const before = known || { runs: 0, tables: new Map(), columns: new Map(), modules: new Map(), opaque: new Set() };
        const next = { runs: before.runs + 1, tables: new Map(before.tables), columns: new Map(before.columns), modules: new Map(before.modules), opaque: new Set([...before.opaque, ...evidence.opaque]) };
        const nameOf = id => (modules.find(m => m.id === id) || {}).name || null;
        const addTable = (table, facts) => {
            const key = proofKey(`${table.database}.${table.schema}.${table.name}`);
            const old = next.tables.get(key) || { database: table.database, schema: table.schema, name: table.name, reads: 0, writes: 0, rowsRead: 0, rowsWritten: 0, truncated: false, unnamed: true, by: [] };
            next.tables.set(key, {
                ...old, reads: old.reads + (facts.reads || 0), writes: old.writes + (facts.writes || 0),
                rowsRead: old.rowsRead + (facts.rowsRead || 0), rowsWritten: old.rowsWritten + (facts.rowsWritten || 0),
                truncated: old.truncated || !!facts.truncated, unnamed: old.unnamed && !!facts.unnamed,
                by: [...new Set([...old.by, ...(facts.modules || []).map(nameOf).filter(Boolean)])]
            });
        };
        for (const table of evidence.tables) addTable(table, table);
        for (const table of truncated || []) addTable(table, { truncated: true });
        for (const column of evidence.columns) {
            const key = proofKey(`${column.database}.${column.schema}.${column.name}.${column.column}`);
            const old = next.columns.get(key) || { ...column, sources: [], expressions: [] };
            next.columns.set(key, { ...old, sources: [...new Set([...old.sources, ...column.sources])], expressions: [...new Set([...old.expressions, ...column.expressions])] });
        }
        for (const module of modules) {
            const old = next.modules.get(module.name);
            // Changed between two runs: what was seen of the old code is not of this one.
            if (!old || old.definition !== module.definition) { next.modules.set(module.name, module); continue; }
            const statements = new Map(old.statements.map(s => [`${s.order}|${s.text}`, s]));
            for (const s of module.statements) {
                const same = statements.get(`${s.order}|${s.text}`);
                statements.set(`${s.order}|${s.text}`, same ? { ...s, count: same.count + s.count, elapsedMs: same.elapsedMs + s.elapsedMs, rows: same.rows + s.rows } : s);
            }
            const ran = new Set(module.notRun.map(n => n.start));
            next.modules.set(module.name, { ...module, statements: [...statements.values()].sort((a, b) => a.start - b.start), notRun: old.notRun.filter(n => ran.has(n.start)) });
        }
        return next;
    }

    // The tables of the footprint against what was seen: [{ name, status, predicted, seen }].
    static compare(footprint, evidence, database) {
        const seen = new Map([...evidence.tables].map(([key, table]) => [key, { ...table, taken: false }]));
        const rows = footprint.tables.map(table => {
            const name = table.qualifiedName;
            const found = seen.get(proofKey(table.database ? name : `${database}.${name}`));
            if (found) found.taken = true;
            // A function is replaced by what it reads in the plan: its absence says nothing.
            if (table.kind === 'function') return { name, status: found ? 'confirmed' : 'unknown', predicted: table.access, seen: found || null };
            // The message leaves with the transaction, which is rolled back: nobody receives it.
            if (!found && table.viaTriggerFrom && table.viaTriggerFrom.queue) return { name, status: 'unknown', predicted: table.access, seen: null };
            if (!found) return { name, status: 'unseen', predicted: table.access, seen: null };
            const written = found.writes > 0 || found.truncated;
            const status = written ? (table.access === 'read' ? 'surprise' : 'confirmed') : found.unnamed ? 'server' : table.access === 'write' ? 'unseen' : 'confirmed';
            return { name, status, predicted: table.access, seen: found };
        });
        for (const table of seen.values()) {
            if (table.taken) continue;
            const own = proofKey(table.database) === proofKey(database);
            const written = table.writes > 0 || table.truncated;
            rows.push({ name: `${own ? '' : `${table.database}.`}${table.schema}.${table.name}`, status: table.unnamed && !written ? 'server' : 'surprise', predicted: null, seen: table });
        }
        return rows.sort((a, b) => a.name.localeCompare(b.name));
    }

    // What was seen of a table, in words.
    static describe({ predicted, seen }) {
        if (!seen) return predicted === 'write' ? 'would be written' : predicted === 'read' ? 'would be read' : 'possible';
        const rows = n => `${n} row${n === 1 ? '' : 's'}`;
        const parts = [];
        if (seen.truncated) parts.push('truncated');
        if (seen.writes) parts.push(`written, ${rows(seen.rowsWritten)}`);
        else if (predicted === 'write' && !seen.truncated) parts.push('only read this time');
        if (seen.reads) parts.push(`read, ${rows(seen.rowsRead)}`);
        return parts.join(' · ');
    }

    // The rows of the comparison of the object on screen, or null before the first run.
    rows() {
        if (!this.current || !this.runs.has(this.current.key)) return null;
        const { evidence } = this.state();
        return evidence ? FootprintProof.compare(this.current.footprint, evidence, this.current.database) : null;
    }

    // === The page ===========================================================

    static _element(tag, className, text, title) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text !== undefined && text !== null) element.textContent = text;
        if (title) element.title = title;
        return element;
    }

    renderButtons() {
        const { el } = this;
        const mine = !!this.current && this.running === this.current.key;
        el.run.hidden = mine;
        el.run.disabled = !!this.running;
        el.stop.hidden = !mine;
        el.clear.hidden = !this.current || !this.state().evidence || mine;
        el.call.readOnly = mine;
    }

    render() {
        this.renderButtons();
        const make = FootprintProof._element;
        const { list } = this.el;
        list.textContent = '';
        const rows = this.rows();
        if (!rows) {
            list.appendChild(make('p', 'placeholder-text', 'The footprint is read from the code. Run a call to see what is really touched: the triggers, the dynamic SQL and the cascades included.'));
            list.appendChild(make('p', 'placeholder-text', 'It is a real execution, rolled back at the end. You are asked first, each time.'));
        } else {
            const { evidence } = this.state();
            list.appendChild(make('div', 'proof-runs', evidence.runs === 1 ? 'After 1 run' : `After ${evidence.runs} runs`));
            for (const group of PROOF_GROUPS) {
                const own = rows.filter(row => row.status === group.status);
                if (own.length === 0) continue;
                list.appendChild(make('div', 'compare-group', `${group.label} (${own.length})`, group.title));
                for (const row of own) {
                    const line = make('div', `proof-row proof-${group.status}`);
                    line.appendChild(make('i', `codicon codicon-${group.icon}`));
                    const text = make('div', 'proof-text');
                    text.appendChild(make('div', 'proof-name', row.name, row.name));
                    const by = row.seen && row.seen.by.length ? `, by ${row.seen.by.join(', ')}` : '';
                    text.appendChild(make('div', 'proof-facts', FootprintProof.describe(row) + by));
                    line.appendChild(text);
                    list.appendChild(line);
                }
            }
            if (evidence.opaque.size) list.appendChild(make('p', 'placeholder-text', `The server does not say what is read inside ${[...evidence.opaque].join(', ')}.`));
        }
        this.renderDetail();
    }

    // The code that ran, or the written columns.
    renderDetail() {
        const make = FootprintProof._element;
        const { views, detail, legend } = this.el;
        views.textContent = '';
        detail.textContent = '';
        const evidence = this.current && this.runs.has(this.current.key) ? this.state().evidence : null;
        legend.hidden = true;
        if (!evidence) return;
        const modules = [...evidence.modules.values()].filter(m => m.definition);
        const target = proofKey(this.current.objectName);
        modules.sort((a, b) => (proofKey(b.name) === target) - (proofKey(a.name) === target));
        const dynamic = [...evidence.modules.values()].filter(m => !m.definition);
        const items = [
            ...modules.map(m => ({ id: m.name, label: m.name })),
            ...dynamic.map(m => ({ id: m.name, label: m.name })),
            ...(evidence.columns.size ? [{ id: '*columns', label: `Written columns (${evidence.columns.size})` }] : [])
        ];
        if (!items.some(item => item.id === this.view)) this.view = items.length ? items[0].id : null;
        for (const item of items) {
            const button = make('button', `fp-tab${item.id === this.view ? ' active' : ''}`, item.label);
            button.dataset.view = item.id;
            views.appendChild(button);
        }
        legend.hidden = !this.view || this.view === '*columns';
        if (this.view === '*columns') this.renderColumns(evidence);
        else if (this.view) this.renderCode(evidence.modules.get(this.view), evidence);
    }

    renderCode(module, evidence) {
        const make = FootprintProof._element;
        const total = Math.max(1, ...[...evidence.modules.values()].flatMap(m => m.statements.map(s => s.elapsedMs)));
        const facts = s => `${s.count > 1 ? `×${s.count}  ` : ''}${s.elapsedMs} ms  ${s.rows} row${s.rows === 1 ? '' : 's'}`;
        const heat = s => (s.elapsedMs >= 5 ? Math.ceil(3 * s.elapsedMs / total) : 0);
        const add = (number, text, state, gutter, level, title) => {
            const line = make('div', `proof-line ${state}${level ? ` heat-${level}` : ''}`, null, title);
            line.appendChild(make('span', 'proof-gutter', gutter));
            line.appendChild(make('span', 'proof-number', number));
            line.appendChild(make('span', 'proof-code', text || '\u200B'));
            this.el.detail.appendChild(line);
        };
        if (!module.definition) {
            for (const s of module.statements) s.text.split(/\r?\n/).forEach((text, i) => add('', text, 'ran', i ? '' : facts(s), heat(s)));
            return;
        }
        let offset = 0;
        module.definition.split('\n').forEach((raw, index) => {
            const end = offset + raw.length;
            const within = s => s.start >= 0 && s.start <= end && s.start + s.text.length > offset;
            const here = module.statements.filter(within);
            const starting = here.filter(s => s.start >= offset);
            const skipped = module.notRun.some(n => n.start <= end && n.end > offset && module.definition.slice(Math.max(n.start, offset), Math.min(n.end, end)).trim());
            const first = module.notRun.some(n => n.start >= offset && n.start <= end);
            const unsure = starting.some(s => s.unsure);
            const gutter = starting.length ? `${unsure ? '? ' : ''}${facts(starting.length > 1
                ? { count: Math.max(...starting.map(s => s.count)), elapsedMs: starting.reduce((n, s) => n + s.elapsedMs, 0), rows: starting.reduce((n, s) => n + s.rows, 0) }
                : starting[0])}` : first && !here.length ? 'not run' : '';
            add(index + 1, raw.replace(/\r$/, ''), here.length ? 'ran' : skipped ? 'not-run' : '', gutter, here.length ? Math.max(...here.map(heat)) : 0,
                unsure ? 'This statement is written several times in the code: which copy ran is not known.' : '');
            offset = end + 1;
        });
    }

    // Where each written column really comes from.
    renderColumns(evidence) {
        const make = FootprintProof._element;
        const table = make('table', 'proof-columns');
        const head = make('tr');
        for (const title of ['Written column', 'Comes from', 'Value']) head.appendChild(make('th', '', title));
        table.appendChild(head);
        const rows = [...evidence.columns.values()].sort((a, b) => `${a.schema}.${a.name}.${a.column}`.localeCompare(`${b.schema}.${b.name}.${b.column}`));
        for (const column of rows) {
            const row = make('tr');
            row.appendChild(make('td', '', `${column.schema}.${column.name}.${column.column}`));
            row.appendChild(make('td', '', column.sources.join('\n') || 'no column'));
            row.appendChild(make('td', 'proof-expression', column.expressions.join('\n')));
            table.appendChild(row);
        }
        this.el.detail.appendChild(table);
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { FootprintProof };
}
