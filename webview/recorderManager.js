/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The Recorder tab ===
//
// Who is connected, then what one of them sends: its calls put together ("GetCustomer ×240"),
// its statements, and the list of everything in the order of time. See database/Recorder.js.

const REC_LOOP = 10;     // from that many calls, a loop is worth a word
const REC_FIELDS = { application: 'recApplication', login: 'recLogin', computer: 'recComputer', database: 'recDatabase', session: 'recSession' };
const REC_REASONS = {
    user: ['', 'success'],
    time: ['Stopped after 15 minutes: a recording never runs for longer. ', ''],
    full: ['Stopped: 50 000 calls is the most a recording holds. ', ''],
    gone: ['The recording was ended on the server by somebody else. ', 'error'],
    error: ['The recording ended on an error. ', 'error']
};

const recMs = ms => (ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10000 ? 1 : 2)} s` : ms >= 100 ? `${Math.round(ms)} ms` : ms >= 1 ? `${ms.toFixed(1)} ms` : `${ms.toFixed(2)} ms`);
const recCount = n => Number(n || 0).toLocaleString('en-US');
const recPlural = (n, word) => `${recCount(n)} ${word}${n === 1 ? '' : 's'}`;
const recColumn = (id, label, width, value, text, extra) => ({ id, label, width, value, text: text || value, ...extra });
const recNumber = (id, label, value, text = value, title = '') => recColumn(id, label, '82px', value, text, { number: true, title });

class RecorderManager {
    constructor() {
        const byId = id => document.getElementById(id);
        this.el = {
            form: byId('recForm'), start: byId('recStartBtn'), stop: byId('recStopBtn'), statements: byId('recStatements'), note: byId('recNote'), leftovers: byId('recLeftovers'),
            tabs: byId('recTabs'), only: byId('recOnly'), search: byId('recSearch'), chatter: byId('recChatter'), chatterLabel: byId('recChatterLabel'), export: byId('recExportBtn'),
            refresh: byId('recRefreshBtn'), detail: byId('recDetail')
        };
        this.fields = Object.fromEntries(Object.entries(REC_FIELDS).map(([name, id]) => [name, byId(id)]));
        this.table = new RecorderTable(byId('recTable'), { onSelect: row => this.renderDetail(row), onOpen: row => this.openRow(row) });
        this._reset();
        this.el.form.addEventListener('submit', event => { event.preventDefault(); this.start(); });
        this.el.stop.addEventListener('click', () => { this.setNote('Reading the last calls…'); this.el.stop.disabled = true; vscode.postMessage({ command: 'stopRecording' }); });
        this.el.refresh.addEventListener('click', () => this.refresh());
        this.el.export.addEventListener('click', () => this.export());
        this.el.search.addEventListener('input', () => this.render());
        this.el.chatter.addEventListener('change', () => this.render());
        this.el.only.addEventListener('click', () => { this.only = null; this.render(); });
        this.el.tabs.addEventListener('click', event => {
            const button = event.target.closest('[data-view]');
            if (button) this.setView(button.dataset.view);
        });
        this.el.leftovers.addEventListener('click', event => {
            const button = event.target.closest('[data-name]');
            if (button) vscode.postMessage({ command: 'removeRecording', name: button.dataset.name });
        });
    }

    _reset() {
        this.state = null;       // the last answer of the server: { people, allowed... }
        this.recording = false;
        this.waiting = false;    // asked, not started yet
        this.blocked = false;    // the note says why nothing can be recorded
        this.view = 'people';
        this._clear();
    }

    _clear() {
        this.groups = new Map();
        this.rows = [];
        this.lost = 0;
        this.end = 1;            // of the time line, in milliseconds
        this.only = null;        // the group the time line is narrowed to
        this.withStatements = false;
    }

    // Another connection: what was recorded came from another server.
    reset() {
        this._reset();
        for (const input of Object.values(this.fields)) input.value = '';
        this.setNote('');
        this.renderButtons();
        if (appState.activeTab === 'recorder') this.refresh();
    }

    onActivated() {
        if (!this.state) this.refresh();
        this.render();
    }

    refresh() { vscode.postMessage({ command: 'getRecorderState' }); }

    setNote(text, type = '') {
        this.el.note.textContent = text;
        this.el.note.className = `rec-note${type ? ` ${type}` : ''}`;
    }

    // === What the extension says ===

    onState(message) {
        this.state = message.success ? message : { people: [], leftovers: [], supported: true, allowed: true };
        const blocked = this.blocked;
        this.blocked = !message.success || !message.supported || !message.allowed;
        if (blocked && !this.blocked) this.setNote('');
        if (!message.success) this.setNote(message.message, 'error');
        else if (!message.supported) this.setNote('Recording is not available on Azure SQL Database, nor before SQL Server 2012.', 'error');
        else if (!message.allowed) this.setNote('This login cannot record on this server: it needs two permissions.', 'error');
        this._renderLeftovers();
        this.renderButtons();
        this.render();
    }

    _renderLeftovers() {
        const { leftovers = [], grant, allowed } = this.state;
        const box = this.el.leftovers;
        box.textContent = '';
        for (const { name, minutes } of leftovers) {
            const line = document.createElement('div');
            const since = minutes === null ? 'not running' : minutes < 1 ? 'started just now' : `running for ${minutes < 120 ? `${recCount(minutes)} min` : `${recCount(Math.round(minutes / 60))} h`}`;
            line.append(`A recording made by SQL Wayfarer is still on the server (${since}): it was not stopped, or a colleague is using it. `);
            line.append(this._button('Remove…', 'trash', null, { name }));
            box.append(line);
        }
        if (!allowed && grant) box.append(this._button('Script for the administrator', 'key', () => window.queryFileManager.newQueryOn(null, grant)));
        box.hidden = !box.childNodes.length;
    }

    onStarted() {
        this.waiting = false;
        this.recording = true;
        this._clear();
        // The same keys come back in a new recording: nothing of the one before stays picked.
        this.table.selected = null;
        this.renderDetail(null);
        this.withStatements = this.el.statements.checked;
        this.el.search.value = '';
        this.setNote('Recording. Use the application now, then stop.', 'recording');
        this.setView('calls');
        this.renderButtons();
    }

    // What came too fast, said while it records too. The calls and their errors are counted apart from
    // the statements: only when none of them is missing is "no error" sure.
    static missed(lost, lostStatements = 0) {
        const calls = lost - lostStatements;
        const were = (count, what) => `${recPlural(count, what)} came too fast and ${count === 1 ? 'was' : 'were'} missed`;
        if (calls > 0) return ` ${were(calls, 'event')}: a call or its error may not be here${lostStatements ? `, and ${recPlural(lostStatements, 'statement')}` : ''}.`;
        return lostStatements > 0 ? ` ${were(lostStatements, 'statement')}; the calls and their errors are all here.` : '';
    }

    onEvents({ groups, rows, lost, lostStatements }) {
        if (!this.recording) return;
        for (const group of groups) this.groups.set(group.id, RecorderManager.newGroup(group));
        for (const row of rows) {
            RecorderManager.count(this.groups.get(row.group), row);
            this.rows.push(row);
            this.end = Math.max(this.end, row.at + row.ms);
        }
        this.lost = lost;
        this.setNote(`Recording. ${this.summary()}${RecorderManager.missed(lost, lostStatements)}`, 'recording');
        if (this.view !== 'people') this.render();
        else this._renderTabs();
    }

    onStopped({ reason, lost, lostStatements, message }) {
        this.recording = false;
        this.lost = lost;
        const [text, type] = REC_REASONS[reason] || ['', ''];
        const missed = RecorderManager.missed(lost, lostStatements);
        this.setNote(`${text}${message ? `${message} ` : ''}${this.rows.length ? this.summary() : 'Nothing was sent by what the filters let through.'}${missed}`, type);
        this.renderButtons();
        this.render();
        this.refresh();
    }

    onFailed({ message, cancelled }) {
        this.waiting = false;
        this.setNote(cancelled ? 'Not recorded.' : message, cancelled ? '' : 'error');
        this.renderButtons();
    }

    // === Recording ===

    start() {
        if (this.recording || this.waiting) return;
        const filters = Object.fromEntries(Object.entries(this.fields).map(([name, input]) => [name, input.value.trim()]));
        if (!Object.values(filters).some(Boolean)) {
            this.setNote('Say who to listen to: pick a line below, or fill in one of the fields.', 'error');
            this.setView('people');
            return;
        }
        this.waiting = true;
        this.setNote('Starting…');
        this.renderButtons();
        vscode.postMessage({ command: 'startRecording', filters, statements: this.el.statements.checked });
    }

    renderButtons() {
        const busy = this.recording || this.waiting;
        this.el.start.hidden = this.recording;
        this.el.start.disabled = this.waiting || !!this.state && (!this.state.supported || !this.state.allowed);
        this.el.stop.hidden = !this.recording;
        this.el.stop.disabled = false;
        for (const input of [...Object.values(this.fields), this.el.statements]) input.disabled = busy;
    }

    // === The calls put together ===

    static newGroup(group) {
        return { ...group, count: 0, total: 0, longest: null, cpu: 0, reads: 0, rows: 0, errors: 0, chatter: true, texts: new Set() };
    }

    static count(group, row) {
        group.count++;
        group.total += row.ms;
        group.cpu += row.cpu;
        group.reads += row.reads;
        group.rows += row.rows;
        if (row.result !== 'ok') group.errors++;
        if (!row.chatter) group.chatter = false;
        group.texts.add(row.text);
        if (!group.longest || row.ms > group.longest.ms) group.longest = row;
    }

    // What the numbers of a group suggest, or ''.
    static insight({ kind, count, texts }) {
        if (kind === 'statement' || count < REC_LOOP) return '';
        const again = count - texts.size;
        if (again === 0) return `${recCount(count)} calls, each with other values: it looks like a loop in the application. One call for all of them would save the round trips.`;
        if (again >= count / 2) return `${recCount(again)} of the ${recCount(count)} calls repeat values that were already sent: the answer could be kept.`;
        return '';
    }

    summary() {
        const calls = this.rows.filter(row => row.type === 'call' && !row.chatter);
        const errors = calls.filter(row => row.result !== 'ok').length;
        return `${recPlural(calls.length, 'call')}, ${recMs(calls.reduce((sum, row) => sum + row.ms, 0))} on the server${errors ? `, ${recPlural(errors, 'failure')}` : ''}.`;
    }

    // === The views ===

    setView(view) {
        this.view = view;
        this.render();
    }

    _renderTabs() {
        const calls = this.rows.filter(row => row.type === 'call' && (this.el.chatter.checked || !row.chatter)).length;
        const views = [['people', 'Connected now'], ...(this.rows.length || this.recording ? [
            ['calls', 'Calls'], ...(this.withStatements ? [['statements', 'Statements']] : []), ['timeline', `In order (${recCount(calls)})`]
        ] : [])];
        if (!views.some(([id]) => id === this.view)) this.view = 'people';
        this.el.tabs.textContent = '';
        for (const [id, label] of views) {
            const button = document.createElement('button');
            button.className = `fp-tab${id === this.view ? ' active' : ''}`;
            button.dataset.view = id;
            button.textContent = label;
            this.el.tabs.append(button);
        }
    }

    render() {
        this._renderTabs();
        const people = this.view === 'people';
        this.el.refresh.hidden = !people;
        this.el.export.hidden = people;
        this.el.chatterLabel.hidden = people;
        this.el.only.hidden = this.view !== 'timeline' || !this.only;
        if (this.only) this.el.only.querySelector('span').textContent = `Only ${this.groups.get(this.only).label.slice(0, 40)}`;
        const selected = this.table.selected;
        this.table.show(this._content());
        if (this.table.selected !== selected || selected === null) this.renderDetail(null);
    }

    _content() {
        const words = this.el.search.value.trim().toLowerCase();
        const matches = (...texts) => !words || texts.some(text => String(text || '').toLowerCase().includes(words));
        const heard = item => this.el.chatter.checked || !item.chatter;
        const columns = RecorderManager.COLUMNS[this.view];
        if (this.view === 'people') {
            const people = (this.state ? this.state.people : []).filter(p => matches(p.application, p.login, p.computer, p.database));
            return { columns, rows: people, keyOf: p => JSON.stringify([p.application, p.login, p.computer, p.database]), empty: this.state ? 'Nobody else is connected.' : 'Reading who is connected…' };
        }
        if (this.view === 'timeline') {
            const rows = this.rows.filter(row => heard(row) && (!this.only || row.group === this.only) && matches(row.text, row.application, row.database, row.login, row.session, ...row.errors.map(e => e.message)));
            for (const row of rows) row.end = this.end;
            return { columns, rows, keyOf: row => row.sequence, empty: this._nothing(words) };
        }
        const kind = this.view === 'statements';
        const rows = [...this.groups.values()].filter(group => group.count && (group.kind === 'statement') === kind && heard(group) && matches(group.label, group.name, group.database));
        const total = Math.max(1, ...rows.map(group => group.total));
        for (const group of rows) group.share = 100 * group.total / total;
        return { columns, rows, keyOf: group => group.id, sort: { id: 'total', down: true }, empty: this._nothing(words) };
    }

    _nothing(words) {
        return words ? 'Nothing matches this filter.' : this.recording ? 'Nothing yet: use the application.' : 'Nothing was recorded.';
    }

    // === What is picked ===

    _button(label, icon, action, data = {}) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mgmt-btn';
        Object.assign(button.dataset, data);
        const image = document.createElement('i');
        image.className = `codicon codicon-${icon}`;
        button.append(image, ` ${label}`);
        if (action) button.addEventListener('click', action);
        return button;
    }

    renderDetail(row) {
        const box = this.el.detail;
        box.textContent = '';
        box.hidden = !row || this.view === 'people';
        if (row && this.view === 'people') this.pickPerson(row);
        if (box.hidden) return;
        const isGroup = this.view !== 'timeline';
        const call = isGroup ? row.longest : row;
        const group = this.groups.get(call.group);
        const add = (className, text) => { const element = document.createElement('div'); element.className = className; element.textContent = text; box.append(element); };
        const actions = document.createElement('div');
        actions.className = 'rec-actions';
        actions.append(this._button('Open in a query', 'edit', () => this.openInQuery(call)));
        if (group.kind === 'proc') actions.append(this._button('Footprint and proof', 'beaker', () => this.openProof(group, call)));
        if (isGroup && this.view === 'calls') actions.append(this._button('Show each call', 'list-ordered', () => { this.only = row.id; this.el.search.value = ''; this.setView('timeline'); }));
        actions.append(this._button('Copy as sent', 'copy', () => this.copy(call.sent || call.text)));
        box.append(actions);
        const insight = isGroup ? RecorderManager.insight(row) : '';
        if (insight) add('rec-insight', insight);
        for (const error of call.errors) add('rec-error', `Error ${error.number}${error.caught ? ' (caught by the code)' : ''}: ${error.message}`);
        if (call.result === 'aborted') add('rec-error', 'The application gave up before the end: its time-out, or a cancel.');
        add('rec-facts', `${isGroup && row.count > 1 ? 'The longest call: ' : ''}${recMs(call.ms)}, ${recMs(call.cpu)} of processor, ${recPlural(call.reads, 'page')} read, ${recPlural(call.rows, 'row')} · session ${call.session}, ${call.login}, ${call.computer}, ${call.application}`);
        const code = document.createElement('pre');
        code.className = 'rec-code';
        code.textContent = `${call.text}${call.cut ? '\n… the rest is too long to be kept' : ''}`;
        box.append(code);
    }

    // A line of "Connected now" fills in the form.
    pickPerson(person) {
        if (this.recording || this.waiting) return;
        for (const name of ['application', 'login', 'computer', 'database']) this.fields[name].value = person[name] || '';
        this.fields.session.value = '';
        this.setNote('Clear a field to listen to more, then record.');
    }

    openRow(row) {
        if (this.view === 'people') this.start();
        else this.openInQuery(this.view === 'timeline' ? row : row.longest);
    }

    openInQuery(call) {
        window.queryFileManager.newQueryOn(call.database, call.text);
    }

    // The footprint of the procedure, its Proof tab filled in with the recorded call.
    openProof(group, call) {
        const parts = group.name.split('.');
        const name = parts.length === 1 ? `dbo.${group.name}` : parts.slice(-2).join('.');
        const database = parts.length > 2 ? parts[parts.length - 3] : call.database;
        if (window.explorerManager) window.explorerManager.switchToDatabase(database);
        if (appState.currentDatabase !== database) { this.setNote(`The Explorer cannot open the database ${database}.`, 'error'); return; }
        window.footprintProof.asked = { database, objectName: name, call: call.text };
        window.tabManager.switchTab('explorer');
        window.footprintManager.open(name);
    }

    copy(text) {
        navigator.clipboard.writeText(text).then(() => this.setNote('Copied.', 'success'), () => this.setNote('Copy to the clipboard failed.', 'error'));
    }

    export() {
        const columns = RecorderManager.COLUMNS[this.view].filter(c => c.value);
        const rows = this.table.shown.map(row => Object.fromEntries(columns.map(c => [c.label, c.value(row)])));
        const csv = QueryManager.toDelimited({ columns: columns.map(c => c.label), rows }, QueryManager.csvSeparator);
        window.exportQueue.ask(
            answer => this.setNote(answer.success ? `CSV saved to ${answer.path}` : answer.cancelled ? 'CSV export cancelled.' : `CSV export failed: ${answer.message}`, answer.success ? 'success' : answer.cancelled ? '' : 'error'),
            () => vscode.postMessage({ command: 'exportCsv', csv, defaultName: `recording-${this.view}.csv` })
        );
    }
}

// The columns of a group of calls or of statements.
const recGroupColumns = (label, before = []) => [
    ...before,
    recColumn('label', label, 'minmax(260px, 1fr)', group => group.label, null, { code: true }),
    recNumber('count', 'Count', group => group.count, group => `×${recCount(group.count)}`),
    recNumber('total', 'Total', group => group.total, group => recMs(group.total)),
    { id: 'share', label: '', width: '90px', bar: group => ({ left: 0, width: group.share }) },
    recNumber('average', 'Average', group => group.total / group.count, group => recMs(group.total / group.count)),
    recNumber('longest', 'Longest', group => group.longest.ms, group => recMs(group.longest.ms)),
    recNumber('reads', 'Reads', group => group.reads, group => recCount(group.reads), 'Pages read, in memory or not'),
    recNumber('rows', 'Rows', group => group.rows, group => recCount(group.rows)),
    recNumber('errors', 'Failed', group => group.errors, group => (group.errors ? recCount(group.errors) : '')),
    recColumn('database', 'Database', '110px', group => group.database)
];

RecorderManager.COLUMNS = {
    people: [
        recColumn('application', 'Application', 'minmax(200px, 2fr)', p => p.application || '', p => p.application || '(no name)'),
        recColumn('login', 'Login', 'minmax(120px, 1fr)', p => p.login || ''),
        recColumn('computer', 'Computer', 'minmax(120px, 1fr)', p => p.computer || ''),
        recColumn('database', 'Database', 'minmax(120px, 1fr)', p => p.database || ''),
        recNumber('sessions', 'Sessions', p => p.sessions),
        recColumn('idle', 'Last request', '120px', p => p.idleSeconds, p => (p.idleSeconds < 5 ? 'now' : p.idleSeconds < 120 ? `${p.idleSeconds} s ago` : p.idleSeconds < 7200 ? `${Math.round(p.idleSeconds / 60)} min ago` : `${Math.round(p.idleSeconds / 3600)} h ago`), { number: true })
    ],
    calls: recGroupColumns('Call'),
    statements: recGroupColumns('Statement', [recColumn('object', 'In', '170px', group => `${group.name || ''}${group.line ? `:${String(group.line).padStart(5, ' ')}` : ''}`, group => (group.name ? `${group.name}, line ${group.line}` : 'the query itself'))]),
    timeline: [
        recNumber('at', 'At', row => row.at, row => `${(row.at / 1000).toFixed(3)} s`, 'When it began, since the start of the recording'),
        { id: 'when', label: '', width: '150px', bar: row => ({ left: 100 * row.at / row.end, width: 100 * row.ms / row.end }) },
        recNumber('ms', 'Duration', row => row.ms, row => recMs(row.ms)),
        recNumber('reads', 'Reads', row => row.reads, row => recCount(row.reads)),
        recNumber('rows', 'Rows', row => row.rows, row => recCount(row.rows)),
        recColumn('session', 'Session', '64px', row => row.session, null, { number: true }),
        recColumn('text', 'Text', 'minmax(300px, 1fr)', row => row.text, row => `${row.type === 'statement' ? '    ' : ''}${(row.sent && /^DECLARE/.test(row.text) ? row.text.slice(row.text.indexOf('\n\n') + 2) : row.text).slice(0, 600).replace(/\s+/g, ' ')}`, { code: true }),
        recColumn('error', 'Error', '180px', row => (row.errors.length ? row.errors.map(e => e.message).join(' ') : row.result === 'aborted' ? 'given up' : '')),
        recColumn('application', 'Application', '140px', row => row.application),
        recColumn('database', 'Database', '110px', row => row.database)
    ]
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = RecorderManager;
}
