'use strict';

const os = require('os');

// The file dialog of the CSV/TXT import, on VS Code's own picker (a webview
// cannot show one). Kept apart so the import handler can be tested without
// loading the vscode module.
function createDataBrowserImportFileUi(vscode) {
    return {
        // The path of the chosen file, or undefined when cancelled.
        async pickFile() {
            const workspaceFolder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
            const defaultDir = workspaceFolder ? workspaceFolder.uri.fsPath : os.homedir();
            const picked = await vscode.window.showOpenDialog({
                defaultUri: vscode.Uri.file(defaultDir),
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                filters: { 'CSV and text files': ['csv', 'txt', 'tsv'], 'All files': ['*'] },
                openLabel: 'Import',
                title: 'Import a CSV or TXT file'
            });
            return picked && picked[0] ? picked[0].fsPath : undefined;
        }
    };
}

module.exports = { createDataBrowserImportFileUi };
