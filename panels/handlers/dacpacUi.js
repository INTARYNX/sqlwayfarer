/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const os = require('os');
const path = require('path');
const { INSTALL_COMMAND } = require('../../database/sqlPackage');

// === The dialogs of DacpacHandlers ===

const FILTERS = { dacpac: { DACPAC: ['dacpac'] }, bacpac: { BACPAC: ['bacpac'] } };
const DOCUMENTATION = 'https://learn.microsoft.com/sql/tools/sqlpackage/sqlpackage-download';

function createDacpacUi(vscode) {
    let last = null; // the folder used last
    const folder = () => {
        const workspace = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
        return last || (workspace ? workspace.uri.fsPath : os.homedir());
    };
    const chosen = uri => {
        if (!uri) return null;
        last = path.dirname(uri.fsPath);
        return uri.fsPath;
    };
    return {
        openFile: async kind => {
            const uris = await vscode.window.showOpenDialog({ defaultUri: vscode.Uri.file(folder()), canSelectMany: false, filters: FILTERS[kind] });
            return chosen(uris && uris[0]);
        },
        saveFile: async (kind, name) => chosen(await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(folder(), name)), filters: FILTERS[kind] })),
        ask: (prompt, value, validateInput) => vscode.window.showInputBox({ prompt, value, validateInput }),
        confirm: async (message, detail, action) => (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action,
        error: message => { vscode.window.showErrorMessage(message); },
        progress: (title, work) => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (progress, token) => {
            const controller = new AbortController();
            token.onCancellationRequested(() => controller.abort());
            return work(controller.signal, text => { if (!text.startsWith('***')) progress.report({ message: text }); });
        }),
        // Not waited for: the message stays until it is read.
        done: async (message, file) => {
            const show = 'Show the File';
            vscode.window.showInformationMessage(message, ...(file ? [show] : [])).then(answer => {
                if (answer === show) vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
            });
        },
        // The command is typed in a terminal and left there: the user runs it, and accepts the license.
        offerInstall: async () => {
            const [install, locate, read] = ['Install…', 'Choose the File…', 'Read More'];
            const answer = await vscode.window.showInformationMessage('DACPAC and BACPAC files need SqlPackage, a free tool of Microsoft.', {
                modal: true,
                detail: `It is not part of SQL Wayfarer and has its own license. "Install" types the command in a terminal, for you to run (it needs the .NET SDK):\n\n${INSTALL_COMMAND}`
            }, install, locate, read);
            if (answer === install) {
                const terminal = vscode.window.createTerminal('SqlPackage');
                terminal.show();
                terminal.sendText(INSTALL_COMMAND, false);
            } else if (answer === locate) {
                const uris = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'SqlPackage', ...(process.platform === 'win32' ? { filters: { SqlPackage: ['exe'] } } : {}) });
                if (uris && uris[0]) await vscode.workspace.getConfiguration('sqlwayfarer').update('sqlPackage.path', uris[0].fsPath, vscode.ConfigurationTarget.Global);
            } else if (answer === read) {
                await vscode.env.openExternal(vscode.Uri.parse(DOCUMENTATION));
            }
        }
    };
}

module.exports = { createDacpacUi };
