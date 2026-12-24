'use strict';

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SqlWayfarerPanel = require('./panels/SqlWayfarerPanel');
const PanelRegistry = require('./panels/PanelRegistry');
const SnippetSidebarProvider = require('./panels/SnippetSidebarProvider');
const ConnectionLauncher = require('./panels/connectionLauncher');
const KeyboardController = require('./panels/KeyboardController');
const ClaudeLink = require('./panels/ClaudeLink');
const { findClaude, runner } = require('./panels/claudeCli');
const DomainStorage = require('./storage/DomainStorage');
const ConnectionStorage = require('./storage/ConnectionStorage');

// The registry of the open tabs, for deactivate().
let openPanels = null;

function activate(context) {
    // One registry for the whole extension host, shared by every panel
    // opened during this session, and by the sidebar - see PanelRegistry.
    const panelRegistry = openPanels = new PanelRegistry();

    // The saved connections are managed from the sidebar and used by every
    // tab: one storage for all of them.
    const connectionStorage = new ConnectionStorage(context);
    const storageReady = connectionStorage.initialize().catch(error => {
        console.error('Error loading saved connections:', error);
        vscode.window.showErrorMessage(`Failed to initialize SQL Wayfarer: ${error.message}`);
    });
    // The storage listens to the changes another window makes; the
    // subscription is released with the extension.
    context.subscriptions.push({ dispose: () => connectionStorage.dispose() });

    // The keyboard shortcuts of the tabs: one controller, VS Code runs a command
    // wherever the focus is. keybindings.json sits beside the globalStorage folder.
    const keyboard = new KeyboardController({
        vscode,
        manifest: context.extension.packageJSON,
        keybindingsFile: path.join(context.globalStorageUri.fsPath, '..', '..', 'keybindings.json')
    });
    context.subscriptions.push(...keyboard.register());

    // What Claude Code can reach of the connected tabs (experimental, with the business domains).
    const claudeExtension = vscode.extensions.getExtension('anthropic.claude-code');
    const claude = findClaude({ extensionPath: claudeExtension ? claudeExtension.extensionPath : null });
    const domainTabs = () => panelRegistry.panels().filter(panel => typeof panel.claudeSource === 'function');
    const claudeLink = new ClaudeLink({
        folder: path.join(context.globalStorageUri.fsPath, 'claude'),
        bridgeFile: path.join(context.extensionUri.fsPath, 'claude', 'bridge.js'),
        isEnabled: () => vscode.workspace.getConfiguration('sqlwayfarer.experimental').get('domains', false) === true,
        sources: () => domainTabs().map(panel => panel.claudeSource()).filter(Boolean),
        storage: new DomainStorage(path.join(context.globalStorageUri.fsPath, 'domains')),
        onSaved: domain => Promise.all(domainTabs().map(panel => panel.showDomain(domain))),
        onRead: () => domainTabs().forEach(panel => panel.refreshClaude()),
        cli: claude ? runner(claude) : null
    });
    claudeLink.start();
    context.subscriptions.push(claudeLink, vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('sqlwayfarer.experimental')) claudeLink.start().then(() => claudeLink.refresh());
    }));

    const launcher = new ConnectionLauncher({
        storage: connectionStorage,
        registry: panelRegistry,
        ready: storageReady,
        openLastConnection: () => vscode.workspace.getConfiguration('sqlwayfarer').get('openLastConnection', true),
        createPanel: name => SqlWayfarerPanel.createOrShow(context.extensionUri, context, panelRegistry, connectionStorage, name, keyboard, claudeLink),
        ui: {
            pick: (items, placeHolder) => vscode.window.showQuickPick(items, { placeHolder }),
            info: message => vscode.window.showInformationMessage(message),
            error: message => vscode.window.showErrorMessage(message),
            focusSidebar: () => vscode.commands.executeCommand('workbench.view.extension.sql-wayfarer-container')
        }
    });

    context.subscriptions.push(vscode.window.registerWebviewPanelSerializer('sqlwayfarer-sqlwayfarer', {
        async deserializeWebviewPanel(panel, state) {
            const name = state && state.connection;
            const restored = await launcher.restore(name, () => SqlWayfarerPanel.restore(panel, context.extensionUri, context, panelRegistry, connectionStorage, name, keyboard, claudeLink));
            if (!restored) panel.dispose();
        }
    }));

    const sidebarProvider = new SnippetSidebarProvider(context.extensionUri, context, panelRegistry, connectionStorage, storageReady);
    context.subscriptions.push(
        // retainContextWhenHidden: without it, VS Code tears down this view's
        // webview content (and its in-memory snippet list) every time it's
        // hidden - switching to a different activity bar icon and back - and
        // nothing reliably reloads it, which is exactly "snippets disappear".
        vscode.window.registerWebviewViewProvider('sqlWayfarerView', sidebarProvider, {
            webviewOptions: { retainContextWhenHidden: true }
        })
    );

    context.subscriptions.push(
        // Palette and title bar entry.
        vscode.commands.registerCommand('sqlwayfarer.sqlwayfarer', () => launcher.openDefault()),
        // What the sidebar's Connect button runs.
        vscode.commands.registerCommand('sqlwayfarer.openConnection', async (name, { newQuery = false } = {}) => {
            const panel = await launcher.open(name);
            if (panel && newQuery) panel.newQuery();
            return panel;
        }),
        // Removes what the extension keeps on this computer: the index cache
        // (both the current storage folder and the old ~/.vscode one) and the
        // query history of every connection.
        vscode.commands.registerCommand('sqlwayfarer.clearLocalCache', async () => {
            const folders = [
                path.join(context.globalStorageUri.fsPath, 'indexes'),
                path.join(os.homedir(), '.vscode', 'sqlwayfarer', 'indexes')
            ];
            for (const folder of folders) {
                try {
                    await fs.promises.rm(folder, { recursive: true, force: true });
                } catch (error) {
                    console.warn(`Could not remove ${folder}: ${error.message}`);
                }
            }
            const keys = typeof context.globalState.keys === 'function' ? context.globalState.keys() : [];
            for (const key of keys) {
                if (key === 'sqlwayfarer.queryHistory' || key.startsWith('sqlwayfarer.queryHistory::')) {
                    await context.globalState.update(key, []);
                }
            }
            vscode.window.showInformationMessage('SQL Wayfarer: local index cache and query history cleared.');
        })
    );
}

// VS Code waits a few seconds for this promise.
function deactivate() {
    // The side panel is in the registry too.
    const panels = (openPanels ? openPanels.panels() : []).filter(panel => typeof panel.endRecording === 'function');
    return Promise.all(panels.map(panel => panel.endRecording().catch(() => {})));
}

module.exports = { activate, deactivate };
