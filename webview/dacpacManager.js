/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */

// === The DACPAC view of the Compare tab =====================================
// A database against a DACPAC file: what SqlPackage would do to make the database like the
// file, and its script. Nothing is run from here: the script goes to the editor, in SQLCMD
// mode, which it needs to stop at the first error.

const DACPAC_OPERATIONS = {
    Create: { label: 'To create', icon: 'diff-added', status: 'added' },
    Alter: { label: 'To change', icon: 'diff-modified', status: 'modified' },
    Drop: { label: 'To drop', icon: 'diff-removed', status: 'removed' },
    TableRebuild: { label: 'Tables to rebuild', icon: 'diff-modified', status: 'modified' },
    Rename: { label: 'To rename', icon: 'diff-renamed', status: 'modified' }
};
const DACPAC_UNSURE = { icon: 'circle-outline', status: 'modified' };

class DacpacManager {
    constructor() {
        const byId = id => document.getElementById(id);
        this.el = {
            view: byId('compareDacpacView'), pick: byId('dacpacPickBtn'), file: byId('dacpacFile'),
            dropExtra: byId('dacpacDropExtra'), dataLoss: byId('dacpacDataLoss'), run: byId('dacpacRunBtn'), cancel: byId('dacpacCancelBtn'),
            extract: byId('dacpacExtractBtn'), exportData: byId('dacpacExportBtn'), importData: byId('dacpacImportBtn'),
            note: byId('dacpacNote'), missing: byId('dacpacMissing'), install: byId('dacpacInstallBtn'), check: byId('dacpacCheckBtn'),
            empty: byId('dacpacEmpty'), result: byId('dacpacResult'), summary: byId('dacpacSummary'), filter: byId('dacpacFilter'),
            list: byId('dacpacList'), code: byId('dacpacScript'), footer: byId('dacpacFooter'), counts: byId('dacpacCounts'), toEditor: byId('dacpacScriptBtn')
        };
        this.database = null;
        this.path = null;
        this.tool = undefined;   // undefined: not asked yet; null: not on the computer
        this.running = false;
        this.result = null;
        this.filter = '';

        this.el.pick.addEventListener('click', () => vscode.postMessage({ command: 'pickDacpac' }));
        this.el.run.addEventListener('click', () => this.compare());
        this.el.cancel.addEventListener('click', () => vscode.postMessage({ command: 'cancelDacpac' }));
        this.el.install.addEventListener('click', () => vscode.postMessage({ command: 'installSqlPackage' }));
        this.el.check.addEventListener('click', () => vscode.postMessage({ command: 'getSqlPackage' }));
        this.el.extract.addEventListener('click', () => vscode.postMessage({ command: 'extractDacpac', database: this.database }));
        this.el.exportData.addEventListener('click', () => vscode.postMessage({ command: 'exportBacpac', database: this.database }));
        this.el.importData.addEventListener('click', () => vscode.postMessage({ command: 'importBacpac' }));
        // The script that is shown was written for the other choice.
        for (const box of [this.el.dropExtra, this.el.dataLoss]) box.addEventListener('change', () => this.forget());
        this.el.filter.addEventListener('input', () => { this.filter = this.el.filter.value.trim().toLowerCase(); this.renderList(); });
        this.el.list.addEventListener('click', event => { const row = event.target.closest('.compare-row'); if (row) this.show(row); });
        this.el.list.addEventListener('keydown', event => this.onKey(event));
        this.el.toEditor.addEventListener('click', () => this.openScript());
        this.render();
    }

    // The view is on screen, or the database of the tab changed.
    onActivated(database) {
        if (this.tool === undefined || this.tool === null) vscode.postMessage({ command: 'getSqlPackage' });
        if (database === this.database) return;
        this.database = database || null;
        this.forget();
    }

    // Another connection: its databases are not these.
    reset() {
        this.database = null;
        this.forget();
    }

    forget() {
        if (this.running) vscode.postMessage({ command: 'cancelDacpac' });
        this.result = null;
        this.setNote('');
        this.render();
    }

    compare() {
        if (!this.database || !this.path || this.running) return;
        this.running = true;
        this.result = null;
        this.setNote('Starting SqlPackage…');
        this.render();
        vscode.postMessage({ command: 'compareDacpac', database: this.database, path: this.path, dropExtra: this.el.dropExtra.checked, allowDataLoss: this.el.dataLoss.checked });
    }

    // === Answers of the extension ===

    onTool({ path }) { this.tool = path || null; this.render(); }

    onPicked({ path }) {
        this.path = path;
        this.forget();
    }

    onProgress({ text }) { if (this.running) this.setNote(text); }

    _isCurrent(message) { return message.database === this.database && message.path === this.path; }

    onResult(message) {
        this.running = false;
        if (this._isCurrent(message)) {
            this.result = message;
            this.filter = this.el.filter.value = '';
            this.setNote(`Compared in ${(message.durationMs / 1000).toFixed(1)} s.`);
        } else this.setNote('');
        this.render();
    }

    onFailed(message) {
        this.running = false;
        this.setNote(message.cancelled ? 'Stopped.' : message.message, message.cancelled ? '' : 'error');
        this.render();
    }

    // === The page ===

    setNote(text, kind = '') {
        this.el.note.textContent = text;
        this.el.note.title = text;
        this.el.note.className = `compare-note ${kind}`;
    }

    static baseName(path) { return String(path || '').split(/[\\/]/).pop(); }

    // The operations whose objects match the filter.
    static groups(operations, filter) {
        return operations.map(op => ({ ...op, items: op.items.filter(item => !filter || `${item.name} ${item.type}`.toLowerCase().includes(filter)) })).filter(op => op.items.length > 0);
    }

    // Where the script deals with an object: SqlPackage announces each step with a PRINT.
    static lineOf(script, name) {
        const lines = script.split(/\r?\n/);
        const quoted = name.replace(/'/g, "''");
        const announced = lines.findIndex(line => /^PRINT N'/.test(line) && line.includes(quoted));
        return announced >= 0 ? announced : lines.findIndex(line => line.includes(name));
    }

    render() {
        const { el, result } = this;
        const usable = !!this.tool;
        el.missing.hidden = this.tool !== null;
        el.empty.hidden = this.tool === null || !!result;
        el.result.hidden = !result;
        el.file.textContent = this.path ? DacpacManager.baseName(this.path) : 'No file';
        el.file.title = this.path || '';
        el.pick.disabled = this.running;
        el.dropExtra.disabled = el.dataLoss.disabled = this.running;
        el.run.disabled = !usable || !this.database || !this.path || this.running;
        el.run.hidden = this.running;
        el.cancel.hidden = !this.running;
        el.extract.disabled = el.exportData.disabled = !usable || !this.database;
        el.importData.disabled = !usable;
        const count = result ? result.operations.reduce((n, op) => n + op.items.length, 0) : 0;
        el.footer.hidden = count === 0;
        el.code.textContent = '';
        el.summary.textContent = '';
        if (!result) return;

        const line = (className, text) => {
            const div = document.createElement('div');
            div.className = className;
            div.textContent = text;
            el.summary.appendChild(div);
        };
        line('compare-heading', `${result.database} → ${DacpacManager.baseName(result.path)}`);
        line('compare-counts', count === 0 ? 'The database is already like the file.' : result.operations.map(op => `${op.items.length} ${(DACPAC_OPERATIONS[op.name] || { label: op.name }).label.toLowerCase()}`).join(' · '));
        if (result.alerts.length) line('compare-skipped', `${result.alerts.length} warning${result.alerts.length === 1 ? '' : 's'} from SqlPackage`);
        const rebuilt = (result.rebuilt || []).length;
        if (rebuilt) line('compare-counts', `${rebuilt} table${rebuilt === 1 ? ' is' : 's are'} rebuilt: the rows are copied, which can be long.`);
        el.counts.textContent = `${count} object${count === 1 ? '' : 's'}`;
        if (count > 0) {
            // One element per line, to go to the one of an object.
            for (const text of result.script.split(/\r?\n/)) {
                const div = document.createElement('div');
                div.className = 'dacpac-line';
                div.textContent = text || '\u200B';
                el.code.appendChild(div);
            }
        }
        this.renderList();
    }

    renderList() {
        const { list } = this.el;
        list.textContent = '';
        if (!this.result) return;
        const groups = DacpacManager.groups(this.result.operations, this.filter);
        if (groups.length === 0 && this.filter) {
            const p = document.createElement('p');
            p.className = 'placeholder-text';
            p.textContent = 'Nothing matches the filter.';
            list.appendChild(p);
        }
        for (const op of groups) {
            const look = DACPAC_OPERATIONS[op.name] || { ...DACPAC_UNSURE, label: op.name };
            const header = document.createElement('div');
            header.className = 'compare-group';
            header.textContent = `${look.label} (${op.items.length})`;
            list.appendChild(header);
            for (const item of op.items) list.appendChild(this.row(item, look));
        }
        const first = list.querySelector('.compare-row');
        if (first) first.tabIndex = 0;
    }

    row(item, look) {
        const row = document.createElement('div');
        row.className = 'compare-row';
        row.dataset.name = item.name;
        row.tabIndex = -1;
        row.setAttribute('role', 'option');
        const add = (tag, className, text, title) => {
            const element = document.createElement(tag);
            element.className = className;
            if (text) element.textContent = text;
            if (title) element.title = title;
            row.appendChild(element);
        };
        add('i', `codicon codicon-${look.icon} compare-status ${look.status}`);
        add('span', 'compare-name', item.name, item.name);
        add('span', 'dacpac-type', item.type);
        if (item.issues.length) add('span', 'compare-risk destructive', 'warning', item.issues.join('\n'));
        return row;
    }

    show(row) {
        this.el.list.querySelectorAll('.compare-row.active').forEach(other => other.classList.remove('active'));
        row.classList.add('active');
        row.focus();
        this.el.code.querySelectorAll('.current').forEach(line => line.classList.remove('current'));
        const line = this.el.code.children[DacpacManager.lineOf(this.result.script, row.dataset.name)];
        if (!line) return;
        line.classList.add('current');
        line.scrollIntoView({ block: 'start' });
    }

    onKey(event) {
        const rows = [...this.el.list.querySelectorAll('.compare-row')];
        const index = rows.indexOf(event.target.closest('.compare-row'));
        const to = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.length - 1 }[event.key];
        if (to === undefined || !rows[to]) return;
        event.preventDefault();
        this.show(rows[to]);
    }

    openScript() {
        if (!this.result || !window.queryFileManager || !window.queryManager) return;
        const { script, database } = this.result;
        // The first line names the tab: the script starts with a bare comment mark.
        const file = DacpacManager.baseName(this.result.path);
        window.queryFileManager.newQueryOn(database, `-- ${database} made like ${file}\n${script}`);
        window.queryManager.setSqlcmdMode(true);
        window.queryManager.setStatus(`The script that makes ${database} like ${file}. SQLCMD mode is on: the script needs it. Read it, then run it.`, '');
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { DacpacManager };
}
