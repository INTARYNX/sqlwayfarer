/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// The keyboard shortcuts of the page. The page does not listen to them itself: VS
// Code gets every key, looks for the command bound to it (package.json, or what the
// user made of it) and sends the command back here ('runShortcut'). This class
//   - carries out the commands,
//   - tells the extension where the focus is, which decides whether the keys count,
//   - keeps the editor and the browser from using the same keys on their own,
//   - shows the keys: tooltips of the buttons, and the list (help.shortcuts).

// The tooltips that carry a key: {id} becomes " (F5 / Ctrl+Enter)", or nothing.
const SHORTCUT_TITLES = {
    runQueryBtn: 'Run Query{query.run} - the selection, if there is one',
    saveQueryFileWrap: 'Save{query.save} - right click: Save As',
    estimatedPlanBtn: 'Estimated Plan{query.estimatedPlan} - show the plan without running the query',
    formatQueryBtn: 'Format the query, or the selection{query.format}',
    cancelQueryBtn: 'Cancel the query{query.cancel}',
    queryActiveClose: 'Close this query{query.close}',
    queryTabsBtn: 'Open queries - switch between them or start a new draft (also: double-click the Query tab). Next one{query.next}, previous one{query.previous}',
    panelTabInstance: 'The server this tab is connected to: its databases, their objects, security, jobs (the Object Explorer of SSMS){instance.show}',
    shortcutsBtn: 'Keyboard shortcuts{help.shortcuts}'
};

// The list of the help, by subject. The query shortcuts come on their own.
const SHORTCUT_GROUPS = [
    ['Run', ['query.run', 'query.cancel', 'query.parse', 'query.estimatedPlan', 'query.actualPlan', 'query.changeDatabase']],
    ['Results', ['query.toggleResults', 'query.switchPane']],
    ['Queries', ['query.new', 'query.save', 'query.close', 'query.next', 'query.previous']],
    ['Text', ['query.comment', 'query.uncomment', 'query.uppercase', 'query.lowercase', 'query.format', 'query.insertSnippet', 'query.goToLine', 'query.refreshAutocomplete']],
    ['Instance', ['instance.show', 'instance.refresh', 'instance.activityMonitor']]
];

// Keys of the editor itself: they cannot be changed.
const EDITOR_KEYS = [
    ['Suggest', 'ctrl+space'], ['Find', 'ctrl+f'], ['Replace', 'ctrl+h'], ['Find the next one', 'f3'],
    ['Comment or uncomment', 'ctrl+/'], ['Select the next occurrence', 'ctrl+d'], ['Move the line', 'alt+up'], ['Duplicate the line', 'shift+alt+down']
];

const KEY_NAMES = {
    pagedown: 'PageDown', pageup: 'PageUp', pausebreak: 'Pause', enter: 'Enter', space: 'Space', escape: 'Esc', tab: 'Tab', delete: 'Delete',
    insert: 'Insert', home: 'Home', end: 'End', up: 'Up', down: 'Down', left: 'Left', right: 'Right', backspace: 'Backspace', plus: '+'
};

// The names VS Code gives to the keys, by the code the browser reports: the digits of
// a French keyboard are digits here too, as they are for VS Code.
const KEY_CODES = {
    3: 'pausebreak', 8: 'backspace', 9: 'tab', 13: 'enter', 19: 'pausebreak', 27: 'escape', 32: 'space', 33: 'pageup', 34: 'pagedown', 35: 'end', 36: 'home',
    37: 'left', 38: 'up', 39: 'right', 40: 'down', 45: 'insert', 46: 'delete',
    186: ';', 187: '=', 188: ',', 189: '-', 190: '.', 191: '/', 192: '`', 219: '[', 220: '\\', 221: ']', 222: '\''
};

const PROCEDURE_CALL = /^(?:exec(?:ute)?\s+)?((?:(?:\[[^\]]+\]|[\w#$@]+)\.){0,3}(?:\[[^\]]+\]|[\w#$@]+))$/i;
const OBJECT_NAME = /^(?:(?:\[[^\]]+\]|[^\s'"[\](),;.\d][^\s'"[\](),;.]*)\.){0,3}(?:\[[^\]]+\]|[^\s'"[\](),;.\d][^\s'"[\](),;.]*)$/;

class KeyboardShortcuts {
    constructor() {
        this.settings = { profile: 'ssms', mac: false, keys: {}, titles: {}, queryShortcuts: [] };
        this._chord = null;     // the first stroke of a chord, while the second is awaited
        this._picks = new Map();
        this._pickId = 0;
        this._last = '';
        this.actions = this._buildActions();
        this._listen();
        vscode.postMessage({ command: 'getKeyboardSettings' });
        this.report();
    }

    // === Pure helpers (also used by the tests) ==============================

    // The name VS Code gives to the stroke of a key event ("ctrl+shift+u"), or null.
    static strokeOf(event, mac = false) {
        const code = event.keyCode;
        const main = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) ? String.fromCharCode(code).toLowerCase()
            : code >= 112 && code <= 135 ? `f${code - 111}`
                : KEY_CODES[code];
        if (!main) return null;
        return [event.ctrlKey && 'ctrl', event.shiftKey && 'shift', event.altKey && 'alt', event.metaKey && (mac ? 'cmd' : 'win'), main].filter(Boolean).join('+');
    }

    // "ctrl+k ctrl+c" -> "Ctrl+K Ctrl+C"
    static label(key) {
        return String(key).split(' ').map(stroke => stroke.split('+').map(part =>
            KEY_NAMES[part] || (part.length > 1 ? part[0].toUpperCase() + part.slice(1) : part.toUpperCase())
        ).join('+')).join(' ');
    }

    // What a query shortcut runs, as SSMS does: a procedure gets the selected text as
    // its parameter - an object name between quotes, anything else as it is written -
    // and any other text is followed by the selection.
    static queryShortcutSql(sql, selection) {
        const text = String(sql || '').trim();
        const selected = String(selection || '').trim();
        const call = PROCEDURE_CALL.exec(text);
        if (!call) return selected ? `${text} ${selected}` : text;
        const argument = OBJECT_NAME.test(selected) ? `N'${selected.replace(/'/g, '\'\'')}'` : selected;
        return `EXEC ${call[1]}${argument ? ` ${argument}` : ''}`;
    }

    // sp_help, sp_helptext, sp_helpindex...: the object under the caret will do when nothing is selected.
    static wantsObject(sql) {
        return /^(?:exec(?:ute)?\s+)?(?:\[?sys\]?\.)?\[?sp_help\w*\]?$/i.test(String(sql || '').trim());
    }

    // === The keys ===========================================================

    // " (F5 / Ctrl+Enter)", or '' for a command without a key.
    static hint(id) {
        const shortcuts = window.keyboardShortcuts;
        const keys = shortcuts ? shortcuts.settings.keys[id] || [] : [];
        return keys.length ? ` (${keys.map(KeyboardShortcuts.label).join(' / ')})` : '';
    }

    // A text whose {id} are replaced by the keys of these commands.
    static withKeys(text) {
        return text.replace(/\{([\w.]+)\}/g, (match, id) => KeyboardShortcuts.hint(id));
    }

    onSettings(message) {
        this.settings = message;
        for (const [id, title] of Object.entries(SHORTCUT_TITLES)) {
            const el = document.getElementById(id);
            if (el) el.title = KeyboardShortcuts.withKeys(title);
        }
        if (window.queryManager) window.queryManager.showPlanToggle();
        if (this._dialog && !this._dialog.hidden) this._renderDialog();
    }

    // Does the command apply where the focus is? (the "when" of package.json)
    _applies(id) {
        if (id === 'instance.refresh') return this._inInstance();
        if (id.startsWith('query.') && id !== 'query.new') return appState.activeTab === 'query';
        return true;
    }

    // A key of ours: VS Code runs its command, and nobody else may use it - the editor
    // has actions of its own on Ctrl+U or Ctrl+M, the browser on others. The event
    // itself goes on: it is on its way to VS Code.
    _claim(event) {
        const stroke = KeyboardShortcuts.strokeOf(event, this.settings.mac);
        if (!stroke) return; // a modifier alone
        const pending = this._chord;
        this._chord = null;
        const keys = [];
        for (const [id, list] of Object.entries(this.settings.keys)) if (this._isOn(id) && this._applies(id)) keys.push(...list);
        if (pending) {
            // The second stroke of a chord, known to us or not: it is no text.
            event.preventDefault();
            return;
        }
        if (keys.some(key => key.startsWith(`${stroke} `))) this._chord = stroke;
        if (this._chord || keys.includes(stroke)) event.preventDefault();
    }

    // A query shortcut without a query leaves its key alone.
    _isOn(id) {
        const slot = this.settings.queryShortcuts.find(shortcut => shortcut.id === id);
        return !slot || slot.sql !== '';
    }

    // === Where the focus is =================================================

    _listen() {
        window.addEventListener('keydown', event => this._claim(event), true);
        window.addEventListener('focus', () => this.report(true));
        window.addEventListener('blur', () => { this._chord = null; this.report(true); });
        document.addEventListener('focusin', () => this.report());
        const button = document.getElementById('shortcutsBtn');
        if (button) button.addEventListener('click', () => this.openHelp());
    }

    _inInstance() {
        const view = document.getElementById('instanceView');
        return !!view && view.contains(document.activeElement);
    }

    // force: said again even when nothing changed - the extension forgets the focus of
    // a tab that is not on screen.
    report(force = false) {
        const context = { focus: document.hasFocus(), tab: appState.activeTab, inInstance: this._inInstance() };
        const text = JSON.stringify(context);
        if (!force && text === this._last) return;
        this._last = text;
        vscode.postMessage({ command: 'keyboardContext', ...context });
    }

    // === The commands =======================================================

    _buildActions() {
        const query = () => window.queryManager;
        const files = () => window.queryFileManager;
        const edit = name => () => query().editText(name);
        return {
            'query.run': () => query().runQuery(),
            'query.cancel': () => query().cancelQuery(),
            'query.parse': () => query().parseQuery(),
            'query.estimatedPlan': () => query().runEstimatedPlan(),
            'query.actualPlan': () => query().toggleIncludeActualPlan(),
            'query.toggleResults': () => query().toggleResults(),
            'query.switchPane': () => query().switchPane(),
            'query.new': () => files().newQueryOn(query().targetDatabase()),
            'query.save': () => files().saveActiveTab(),
            'query.close': () => files().closeTab(files().activeTabId),
            'query.next': () => files().cycleTab(1),
            'query.previous': () => files().cycleTab(-1),
            'query.changeDatabase': () => this._changeDatabase(),
            'query.comment': edit('comment'),
            'query.uncomment': edit('uncomment'),
            'query.uppercase': edit('uppercase'),
            'query.lowercase': edit('lowercase'),
            'query.goToLine': edit('goToLine'),
            'query.format': () => query().formatQuery(),
            'query.insertSnippet': () => this._insertSnippet(),
            'query.refreshAutocomplete': () => query().refreshAutocomplete(),
            'instance.show': () => files().showInstancePanel(),
            'instance.refresh': () => window.instanceTree.refresh(),
            'instance.activityMonitor': () => window.managementManager.openAction('S21'),
            'help.shortcuts': () => this.openHelp()
        };
    }

    // What the extension sends when the key of a command was pressed.
    run(id) {
        this._chord = null;
        if (!appState.isConnected && id !== 'help.shortcuts') return;
        // Under a dialog, nothing happens: it has to be closed first.
        if (!this._applies(id) || KeyboardShortcuts.dialogOpen()) return;
        const slot = this.settings.queryShortcuts.find(shortcut => shortcut.id === id);
        if (slot) window.queryManager.runQueryShortcut(slot.sql);
        else if (this.actions[id]) this.actions[id]();
    }

    static dialogOpen() {
        return [...document.querySelectorAll('.modal-overlay, .db-modal')].some(el => el.getClientRects().length > 0);
    }

    // === Lists of VS Code ===================================================

    _pick(placeHolder, items, onPick) {
        const id = ++this._pickId;
        this._picks.set(id, onPick);
        vscode.postMessage({ command: 'quickPick', id, placeHolder, items });
    }

    onPicked(message) {
        const onPick = this._picks.get(message.id);
        this._picks.delete(message.id);
        window.queryManager.input.focus();
        if (onPick && message.value !== null) onPick(message.value);
    }

    _changeDatabase() {
        const files = window.queryFileManager;
        const current = window.queryManager.targetDatabase();
        const items = files.databaseNames().map(name => ({ label: name, description: name === current ? 'current' : '', value: name }));
        if (items.length) this._pick('Database of this query', items, name => files.pickDatabase(name));
    }

    _insertSnippet() {
        const select = window.queryManager.snippetsSelect;
        const items = [...select.querySelectorAll('optgroup')].flatMap(group => [...group.children]
            .filter(option => option.value !== 'delete')
            .map(option => ({ label: option.textContent, description: group.label === 'Manage' ? '' : group.label, value: option.value })));
        if (items.length) this._pick('Insert a snippet at the cursor', items, value => {
            select.value = value;
            window.queryManager.applySnippetSelection();
        });
    }

    // === The list of the shortcuts ==========================================

    openHelp() {
        if (!this._dialog) this._createDialog();
        if (!this._dialog.hidden) return;
        this._returnFocus = document.activeElement;
        this._dialog.hidden = false;
        this._renderDialog();
        this._dialog.querySelector('.modal-close').focus();
    }

    closeHelp() {
        this._dialog.hidden = true;
        if (this._returnFocus && this._returnFocus.isConnected) this._returnFocus.focus();
    }

    _createDialog() {
        const dialog = document.createElement('div');
        dialog.id = 'shortcutsDialog';
        dialog.className = 'modal-overlay shortcuts-overlay';
        dialog.hidden = true;
        dialog.innerHTML = `<div class="modal-dialog shortcuts-dialog" role="dialog" aria-modal="true" aria-labelledby="shortcutsTitle">
            <div class="modal-header"><h3 id="shortcutsTitle">Keyboard shortcuts</h3><button type="button" class="modal-close" aria-label="Close" data-shortcuts="close">×</button></div>
            <div class="shortcuts-bar">
                <label>Keys <select id="shortcutsProfile"><option value="ssms">Like SSMS</option><option value="vscode">Like VS Code</option></select></label>
                <span class="shortcuts-spacer"></span>
                <button type="button" class="btn-secondary" data-shortcuts="queries" title="Choose what Alt+F1, Ctrl+1, Ctrl+2... run">Edit query shortcuts…</button>
                <button type="button" class="btn-secondary" data-shortcuts="keys" title="The Keyboard Shortcuts of VS Code, on the commands of SQL Wayfarer">Change keys…</button>
            </div>
            <div class="modal-body shortcuts-body"></div>
        </div>`;
        dialog.addEventListener('click', event => {
            const button = event.target.closest('[data-shortcuts]');
            if (event.target === dialog || (button && button.dataset.shortcuts === 'close')) this.closeHelp();
            else if (button && button.dataset.shortcuts === 'keys') vscode.postMessage({ command: 'openKeybindings' });
            else if (button) vscode.postMessage({ command: 'openQueryShortcuts' });
        });
        dialog.addEventListener('keydown', event => {
            if (event.key === 'Escape') { event.stopPropagation(); this.closeHelp(); return; }
            if (event.key !== 'Tab') return;
            const stops = [...dialog.querySelectorAll('button, select')];
            const edge = event.shiftKey ? stops[0] : stops[stops.length - 1];
            if (document.activeElement !== edge) return;
            event.preventDefault();
            (event.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
        });
        dialog.querySelector('#shortcutsProfile').addEventListener('change', event => vscode.postMessage({ command: 'setKeyboardProfile', profile: event.target.value }));
        document.body.appendChild(dialog);
        this._dialog = dialog;
    }

    _renderDialog() {
        const { keys, titles, queryShortcuts, profile } = this.settings;
        this._dialog.querySelector('#shortcutsProfile').value = profile;
        const body = this._dialog.querySelector('.shortcuts-body');
        body.textContent = '';
        const group = (name, rows) => {
            const section = document.createElement('section');
            const head = document.createElement('h4');
            head.textContent = name;
            section.appendChild(head);
            for (const [label, list, code] of rows) {
                const row = document.createElement('div');
                row.className = 'shortcuts-row';
                const text = document.createElement(code ? 'code' : 'span');
                text.className = 'shortcuts-name';
                text.textContent = text.title = label;
                const keyBox = document.createElement('span');
                keyBox.className = 'shortcuts-keys';
                for (const key of list) {
                    const kbd = document.createElement('kbd');
                    kbd.textContent = KeyboardShortcuts.label(key);
                    keyBox.appendChild(kbd);
                }
                if (!list.length) keyBox.textContent = '—';
                row.append(text, keyBox);
                section.appendChild(row);
            }
            body.appendChild(section);
        };
        for (const [name, ids] of SHORTCUT_GROUPS) group(name, ids.map(id => [titles[id] || id, keys[id] || []]));
        const mine = queryShortcuts.filter(shortcut => shortcut.sql);
        if (mine.length) group('Query shortcuts, with the selected text', mine.map(shortcut => [shortcut.sql, keys[shortcut.id] || [], true]));
        group('In the editor', EDITOR_KEYS.map(([label, key]) => [label, [this.settings.mac ? key.replace('ctrl', key === 'ctrl+space' ? 'ctrl' : 'cmd') : key]]));
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = Object.assign(KeyboardShortcuts, { SHORTCUT_GROUPS, SHORTCUT_TITLES });
}
