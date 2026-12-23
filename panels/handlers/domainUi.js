'use strict';

const os = require('os');
const path = require('path');

// The dialogs of the business domains, apart from DomainHandlers so that it is
// tested without VS Code.
module.exports = vscode => {
    const folder = () => {
        const workspace = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
        return workspace ? workspace.uri.fsPath : os.homedir();
    };
    const filters = { 'SQL Wayfarer domain': ['json'] };
    return {
        async pickFile() {
            const picked = await vscode.window.showOpenDialog({ defaultUri: vscode.Uri.file(folder()), canSelectMany: false, filters, openLabel: 'Open domain' });
            return picked && picked[0] ? picked[0].fsPath : null;
        },
        async saveFile(defaultName) {
            const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(folder(), defaultName)), filters });
            return uri ? uri.fsPath : null;
        },
        async confirm(message, detail, action) {
            return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
        }
    };
};
