'use strict';

const vscode = require('vscode');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const { combinePlans } = require('../../database/planFile');

class ExportHandlers {
    constructor(postMessage, dataDictionaryService) {
        this._post = postMessage;
        this._dataDictionaryService = dataDictionaryService;
    }

    // The webview builds the text (it already holds the rows); this side only
    // owns the save dialog and the file write. The answer carries the format,
    // and the tab that asked for the export (tabId), so it reaches the tab
    // that is waiting for it.
    async _saveText(text, defaultName, format, extension, bom, tabId) {
        const done = (payload) => this._post(tabId === undefined ? payload : { ...payload, tabId });
        try {
            const workspaceFolder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
            const defaultDir = workspaceFolder ? workspaceFolder.uri.fsPath : os.homedir();
            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri.file(path.join(defaultDir, defaultName || `results.${extension}`)),
                filters: { [format]: [extension] }
            });
            if (!uri) {
                done({ command: 'resultsExported', format, success: false, cancelled: true });
                return;
            }
            await fs.writeFile(uri.fsPath, (bom ? '\ufeff' : '') + text, 'utf8');
            done({ command: 'resultsExported', format, success: true, path: uri.fsPath });
        } catch (error) {
            console.error(`${format} export failed:`, error);
            vscode.window.showErrorMessage(`${format} export failed: ${error.message}`);
            done({ command: 'resultsExported', format, success: false, message: error.message });
        }
    }

    // BOM so Excel opens the file as UTF-8 instead of guessing ANSI.
    handleExportCsv(csv, defaultName, tabId) {
        return this._saveText(csv, defaultName, 'CSV', 'csv', true, tabId);
    }

    // UTF-8, no BOM: JSON is not read by Excel.
    handleExportJson(json, defaultName, tabId) {
        return this._saveText(json, defaultName, 'JSON', 'json', false, tabId);
    }

    // Any other text export from a result set: Markdown, XML, text, Excel's SpreadsheetML.
    handleExportResultFile(content, defaultName, format, extension, bom, tabId) {
        return this._saveText(content, defaultName, format || 'Text', extension || 'txt', bom === true, tabId);
    }

    // The diagram the page rendered: SVG text or a base64 PNG. Same dialog and
    // answer as the other exports, with graphExported as the result message.
    async handleExportGraph(data, defaultName, format, encoding) {
        const label = String(format || 'SVG').toUpperCase() === 'PNG' ? 'PNG' : 'SVG';
        const extension = label === 'PNG' ? 'png' : 'svg';
        try {
            const workspaceFolder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
            const defaultDir = workspaceFolder ? workspaceFolder.uri.fsPath : os.homedir();
            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri.file(path.join(defaultDir, defaultName || `diagram.${extension}`)),
                filters: { [label]: [extension] }
            });
            if (!uri) {
                this._post({ command: 'graphExported', format: label, success: false, cancelled: true });
                return;
            }
            const content = encoding === 'base64'
                ? Buffer.from(String(data || ''), 'base64')
                : String(data || '');
            await fs.writeFile(uri.fsPath, content, encoding === 'base64' ? undefined : 'utf8');
            this._post({ command: 'graphExported', format: label, success: true, path: uri.fsPath });
        } catch (error) {
            console.error(`${label} graph export failed:`, error);
            vscode.window.showErrorMessage(`${label} export failed: ${error.message}`);
            this._post({ command: 'graphExported', format: label, success: false, message: error.message });
        }
    }

    // The execution plan(s) shown in the page: the webview sends the XML
    // strings, this side owns the save dialog and the file write - same shape
    // as the result exports, answered with planFileSaved.
    async handleSavePlan(planXmls, defaultName, tabId) {
        const done = (payload) => this._post(tabId === undefined ? payload : { ...payload, tabId });
        let content;
        try {
            content = combinePlans(planXmls);
        } catch (error) {
            done({ command: 'planFileSaved', success: false, message: error.message });
            return;
        }
        try {
            const workspaceFolder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
            const defaultDir = workspaceFolder ? workspaceFolder.uri.fsPath : os.homedir();
            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri.file(path.join(defaultDir, defaultName || 'query-plan.sqlplan')),
                filters: { 'SQL Server execution plan': ['sqlplan'] }
            });
            if (!uri) {
                done({ command: 'planFileSaved', success: false, cancelled: true });
                return;
            }
            await fs.writeFile(uri.fsPath, content, 'utf8');
            done({ command: 'planFileSaved', success: true, path: uri.fsPath });
        } catch (error) {
            console.error('Plan save failed:', error);
            vscode.window.showErrorMessage(`Plan save failed: ${error.message}`);
            done({ command: 'planFileSaved', success: false, message: error.message });
        }
    }

    async handleExportDataDictionary(database, full = false) {
        if (!database) {
            this._post({ command: 'dataDictionaryExported', success: false, message: 'No database selected.' });
            return;
        }

        try {
            const title = full
                ? `SQL Wayfarer: generating full data dictionary for ${database}…`
                : `SQL Wayfarer: generating data dictionary for ${database}…`;

            // The full export is split into a folder of files (an index plus one
            // per page of objects) so no single document carries hundreds of
            // Mermaid diagrams, which chokes Markdown readers. The basic export
            // stays a single file.
            if (full) {
                await this._exportDataDictionaryFolder(database, title);
            } else {
                await this._exportDataDictionaryFile(database, title);
            }
        } catch (error) {
            console.error('Data dictionary export failed:', error);
            vscode.window.showErrorMessage(`Data dictionary export failed: ${error.message}`);
            this._post({ command: 'dataDictionaryExported', success: false, message: error.message });
        }
    }

    async _exportDataDictionaryFile(database, title) {
        const markdown = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title },
            () => this._dataDictionaryService.generateMarkdown(database, { full: false })
        );

        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(path.join(this._defaultDir(), `${database}-data-dictionary.md`)),
            filters: { Markdown: ['md'] }
        });
        if (!uri) {
            this._post({ command: 'dataDictionaryExported', success: false, cancelled: true });
            return;
        }

        await fs.writeFile(uri.fsPath, markdown, 'utf8');
        this._post({ command: 'dataDictionaryExported', success: true, path: uri.fsPath });

        // Fire-and-forget: the info toast stays up until dismissed, no need to hold the handler.
        vscode.window.showInformationMessage(`Data dictionary saved to ${path.basename(uri.fsPath)}`, 'Open')
            .then(async action => {
                if (action === 'Open') {
                    const doc = await vscode.workspace.openTextDocument(uri);
                    await vscode.window.showTextDocument(doc);
                }
            })
            .catch(error => console.error('Failed to open exported data dictionary:', error.message));
    }

    async _exportDataDictionaryFolder(database, title) {
        const { files, indexName } = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title },
            () => this._dataDictionaryService.generateMarkdownFiles(database, { full: true })
        );

        // No native "save folder" dialog, so pick a destination directory and
        // create a named subfolder inside it.
        const picked = await vscode.window.showOpenDialog({
            defaultUri: vscode.Uri.file(this._defaultDir()),
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Export data dictionary here'
        });
        if (!picked || picked.length === 0) {
            this._post({ command: 'dataDictionaryExported', success: false, cancelled: true });
            return;
        }

        const folderName = `${database}-data-dictionary-full`.replace(/[\\/:*?"<>|]+/g, '_');
        const folder = path.join(picked[0].fsPath, folderName);
        await fs.mkdir(folder, { recursive: true });
        for (const file of files) {
            await fs.writeFile(path.join(folder, file.name), file.content, 'utf8');
        }

        const indexPath = path.join(folder, indexName);
        this._post({ command: 'dataDictionaryExported', success: true, path: indexPath });

        vscode.window.showInformationMessage(
            `Data dictionary saved to ${folderName} (${files.length} files)`, 'Open'
        ).then(async action => {
            if (action === 'Open') {
                const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(indexPath));
                await vscode.window.showTextDocument(doc);
            }
        }).catch(error => console.error('Failed to open exported data dictionary:', error.message));
    }

    _defaultDir() {
        const workspaceFolder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
        return workspaceFolder ? workspaceFolder.uri.fsPath : os.homedir();
    }
}

module.exports = ExportHandlers;
