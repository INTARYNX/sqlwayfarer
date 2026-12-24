'use strict';

const { defaultFile } = require('./defaultFolder');

// The dialogs of the registered servers, on VS Code's own (a webview cannot show one).
function createVsCodeRegisteredServerUi(vscode) {
    return {
        async confirmDelete(question, detail) {
            return await vscode.window.showWarningMessage(question, { modal: true, detail }, 'Delete') === 'Delete';
        },

        async pickExportFile(name) {
            const uri = await vscode.window.showSaveDialog({
                defaultUri: defaultFile(vscode, `${name.replace(/[\\/:*?"<>|]/g, '_')}.csv`),
                filters: { 'CSV': ['csv'], 'Registered servers of SSMS': ['regsrvr'] },
                saveLabel: 'Export',
                title: 'Export the registered servers (without the passwords)'
            });
            return uri ? uri.fsPath : undefined;
        }
    };
}

module.exports = { createVsCodeRegisteredServerUi };
