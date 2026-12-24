'use strict';

const fs = require('fs');
const path = require('path');
const { defaultFile } = require('./defaultFolder');

// The dialogs of the connection import, on VS Code's own pickers (a webview
// cannot show one). Kept apart so the import itself can be tested without them.
// Where SSMS keeps its registered servers: RegSrvr.xml, or RegSrvr17.xml since SSMS 17.
function ssmsStores(appData = process.env.APPDATA) {
    if (!appData) return [];
    const folder = path.join(appData, 'Microsoft', 'SQL Server Management Studio');
    try {
        return fs.readdirSync(folder).filter(name => /^RegSrvr\d*\.xml$/i.test(name))
            .map(name => ({ file: path.join(folder, name), changed: fs.statSync(path.join(folder, name)).mtimeMs }))
            .sort((a, b) => b.changed - a.changed).map(store => store.file);
    } catch { return []; }
}

function createVsCodeConnectionImportUi(vscode) {
    return {
        // 'csv' | 'ssms' | 'file' | 'cms' | 'template' | undefined (cancelled).
        async pickSource() {
            const picked = await vscode.window.showQuickPick([
                { label: '$(table) From a CSV file…', description: 'one line per server, only the server column is needed', value: 'csv' },
                ...(ssmsStores().length ? [{ label: '$(vm) From SSMS on this computer', description: 'its Local Server Groups', value: 'ssms' }] : []),
                { label: '$(file) From a registered servers file…', description: '.regsrvr, exported by SSMS', value: 'file' },
                { label: '$(server) From a Central Management Server…', description: 'reads its registered servers and groups', value: 'cms' },
                { label: '', kind: vscode.QuickPickItemKind.Separator },
                { label: '$(new-file) Create a CSV file to fill in…', description: 'with the columns and three examples', value: 'template' }
            ], { title: 'Import registered servers', placeHolder: 'Where are the servers?' });
            return picked ? picked.value : undefined;
        },

        // The saved connection that reaches the CMS: its name, or undefined.
        async pickCmsConnection(saved) {
            const picked = await vscode.window.showQuickPick(
                saved.map(c => ({ label: c.name, description: c.server })).sort((a, b) => a.label.localeCompare(b.label)),
                { title: 'Central Management Server', placeHolder: 'Which saved connection is the Central Management Server?' }
            );
            return picked ? picked.label : undefined;
        },

        // The most recent version of SSMS, or the one the user picks.
        async pickSsmsStore() {
            const stores = ssmsStores();
            if (stores.length < 2) return stores[0];
            const picked = await vscode.window.showQuickPick(stores.map(file => ({ label: path.basename(file), description: file, file })), { title: 'Import from SSMS', placeHolder: 'Which one? The most recently used is first.' });
            return picked ? picked.file : undefined;
        },

        async pickTemplateFile() {
            const uri = await vscode.window.showSaveDialog({ defaultUri: defaultFile(vscode, 'registered-servers.csv'), filters: { CSV: ['csv'] }, title: 'Create a CSV file to fill in' });
            return uri ? uri.fsPath : undefined;
        },

        async showFile(file) {
            await vscode.window.showTextDocument(vscode.Uri.file(file));
        },

        // kind: 'csv' or 'file' (.regsrvr).
        async pickFile(kind) {
            const uris = await vscode.window.showOpenDialog({
                canSelectMany: false,
                filters: kind === 'csv' ? { CSV: ['csv', 'txt', 'tsv'], 'All files': ['*'] } : { 'Registered servers': ['regsrvr', 'xml'], 'All files': ['*'] },
                openLabel: 'Import',
                title: 'Import registered servers'
            });
            return uris && uris[0] ? uris[0].fsPath : undefined;
        },

        // plan: [{ entry, config, sameName, sameTarget }] -> the chosen ones.
        // What is saved already starts unchecked.
        // cms: the Central Management Server they go to, if any.
        async pickEntries(plan, cms = null) {
            const items = [];
            let group = null;
            const ordered = plan.slice().sort((a, b) => (a.entry.group || '').localeCompare(b.entry.group || '', undefined, { numeric: true, sensitivity: 'base' })
                || a.config.name.localeCompare(b.config.name, undefined, { numeric: true, sensitivity: 'base' }));
            for (const item of ordered) {
                const itemGroup = item.entry.group || '';
                if (itemGroup !== group) {
                    group = itemGroup;
                    items.push({ kind: vscode.QuickPickItemKind.Separator, label: group || 'No group' });
                }
                const target = item.config.server + (item.config.port ? `:${item.config.port}` : '');
                const note = item.sameName ? 'already saved - would be overwritten'
                    : item.sameTarget ? `same server as '${item.sameTarget}'` : '';
                items.push({
                    label: item.config.name,
                    description: target,
                    detail: note || undefined,
                    picked: !item.sameName && !item.sameTarget,
                    item
                });
            }
            const picked = await vscode.window.showQuickPick(items, {
                canPickMany: true,
                title: cms ? `Import into ${cms} (${plan.length} found)` : `Import registered servers (${plan.length} found)`,
                placeHolder: 'Check the servers to import - no password is imported'
            });
            return picked ? picked.map(p => p.item) : undefined;
        },

        info(message) { vscode.window.showInformationMessage(message); },
        error(message) { vscode.window.showErrorMessage(message); }
    };
}

module.exports = { createVsCodeConnectionImportUi, ssmsStores };
