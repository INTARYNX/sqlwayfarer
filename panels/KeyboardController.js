/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const fs = require('fs');
const { PAGE_COMMAND, COMMAND_PREFIX, pageCommands, effectiveKeys, userRules, readKeyboardSettings } = require('./keyboardSettings');

// The keyboard shortcuts of the tabs. VS Code gets every key pressed in a page and
// looks for the command bound to it: the shortcuts are therefore commands (the user
// changes their keys like any other of VS Code), passed on to the page of the active
// tab. The keys only count while a page has the focus: the page says when it does,
// and this class keeps the context keys the "when" of package.json reads.
class KeyboardController {
    // keybindingsFile: the keybindings.json of the user (null when it is not known).
    constructor({ vscode, manifest, keybindingsFile = null, mac = process.platform === 'darwin' }) {
        this._vscode = vscode;
        this._manifest = manifest;
        this._file = keybindingsFile;
        this._mac = mac;
        this._panels = new Set();
        this._owner = null;         // the panel whose page has the focus
        this._context = new Map();  // what was last given to setContext
        this._rules = [];
        this._fileStamp = null;
        this._applySettings();
    }

    // === Commands ===

    register() {
        const { commands, workspace } = this._vscode;
        return [
            ...pageCommands(this._manifest).map(({ command }) =>
                commands.registerCommand(command, () => this.run(command.slice(COMMAND_PREFIX.length)))),
            workspace.onDidChangeConfiguration(event => {
                if (!event.affectsConfiguration('sqlwayfarer.keyboard')) return;
                this._applySettings();
                this._publish();
            })
        ];
    }

    run(id) {
        const panel = this._target();
        if (panel) panel.post({ command: 'runShortcut', id });
    }

    // The page that has the focus, or the tab on screen for the palette.
    _target() {
        return this._owner || [...this._panels].find(panel => panel.isActive()) || null;
    }

    // === Settings and keys ===

    _applySettings() {
        this._settings = readKeyboardSettings(this._vscode.workspace.getConfiguration('sqlwayfarer.keyboard'), this._manifest);
        // A query shortcut without a query leaves its key to VS Code.
        for (const { id, sql } of this._settings.queryShortcuts) this._setContext(COMMAND_PREFIX + id, sql !== '');
    }

    message() {
        const { profile, queryShortcuts } = this._settings;
        return {
            command: 'keyboardSettings',
            profile,
            mac: this._mac,
            keys: effectiveKeys(this._manifest, { profile, mac: this._mac, rules: this._rules }),
            titles: Object.fromEntries(pageCommands(this._manifest).map(({ command, title }) => [command.slice(COMMAND_PREFIX.length), title])),
            queryShortcuts
        };
    }

    _publish() {
        const message = this.message();
        for (const panel of this._panels) panel.post(message);
    }

    // Reads keybindings.json again when it changed. Resolves to true if it did.
    async _readRules() {
        if (!this._file) return false;
        let stamp = null;
        let text = '';
        try {
            stamp = (await fs.promises.stat(this._file)).mtimeMs;
            if (stamp === this._fileStamp) return false;
            text = await fs.promises.readFile(this._file, 'utf8');
        } catch {
            // No file: the user changed nothing (or VS Code runs elsewhere).
            stamp = null;
            if (this._fileStamp === null) return false;
        }
        this._fileStamp = stamp;
        this._rules = userRules(text);
        return true;
    }

    // === Panels ===

    // The page of a panel was built and asks for the settings.
    async onPageReady(panel) {
        this._panels.add(panel);
        await this._readRules();
        panel.post(this.message());
    }

    // What the page says of itself: { focus, tab, inInstance }.
    async onPageContext(panel, { focus, tab, inInstance }) {
        if (!focus) { this._release(panel); return; }
        const returned = this._owner !== panel;
        this._owner = panel;
        this._setContext('sqlwayfarer.tab', String(tab || ''));
        this._setContext('sqlwayfarer.inInstance', !!inInstance);
        this._setContext('sqlwayfarer.focus', true);
        // The user may be back from the Keyboard Shortcuts of VS Code.
        if (returned && await this._readRules()) this._publish();
    }

    // The tab is not the active one any more, or was closed. The page of another
    // tab can have taken the focus first: it keeps it.
    _release(panel) {
        if (this._owner !== panel) return;
        this._owner = null;
        this._setContext('sqlwayfarer.focus', false);
    }

    onPanelInactive(panel) { this._release(panel); }

    onPanelClosed(panel) {
        this._panels.delete(panel);
        this._release(panel);
    }

    _setContext(key, value) {
        if (this._context.get(key) === value) return;
        this._context.set(key, value);
        this._vscode.commands.executeCommand('setContext', key, value);
    }

    // === What the help of the page opens ===

    openKeybindings() {
        return this._vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', `@ext:${this._manifest.publisher}.${this._manifest.name}`);
    }

    openQueryShortcuts() {
        return this._vscode.commands.executeCommand('workbench.action.openSettings', 'sqlwayfarer.keyboard.queryShortcuts');
    }

    setProfile(profile) {
        if (profile !== 'ssms' && profile !== 'vscode') return undefined;
        return this._vscode.workspace.getConfiguration('sqlwayfarer.keyboard').update('profile', profile, this._vscode.ConfigurationTarget.Global);
    }
}

KeyboardController.PAGE_COMMAND = PAGE_COMMAND;

module.exports = KeyboardController;
