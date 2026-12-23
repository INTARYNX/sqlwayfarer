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
    const claude = vscode.extensions.getExtension('anthropic.claude-code');
    return {
        copy: text => vscode.env.clipboard.writeText(text),
        // A new conversation, the request typed but not sent. Only with the extension of Claude Code.
        openClaude: claude ? prompt => vscode.env.openExternal(vscode.Uri.from({
            scheme: vscode.env.uriScheme, authority: 'anthropic.claude-code', path: '/open', query: new URLSearchParams({ prompt }).toString()
        })) : null,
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
