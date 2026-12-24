'use strict';

const { collectSnippetFiles, toStoredSnippet, mergeSnippets, planImport, snippetFolderOf } = require('../../database/snippetImport');
const { parseSqlPromptSnippetFiles } = require('../../database/sqlPromptSnippet');

// The editor API is loaded when a dialog is needed, so the rest of this file
// can be tested without VS Code.
const BUILTIN_NAMES = require('../../webview/builtinSnippets').map(s => s.name);
const vscodeApi = () => require('vscode');

const SNIPPETS_KEY = 'sqlwayfarer.customSnippets';
const FOLDERS_KEY = 'sqlwayfarer.snippetFolders';
const GroupPaths = require('../../webview/groupPaths');

// The fields of the form that may be left out: undefined keeps what is saved.
function applyDetails(snippet, { description, folder } = {}) {
    if (description !== undefined) snippet.description = String(description).trim();
    if (folder !== undefined) snippet.folder = GroupPaths.clean(folder);
    for (const name of ['description', 'folder']) if (!snippet[name]) delete snippet[name];
    return snippet;
}

// Custom snippets are personal productivity templates, not tied to a single
// project, so they're stored in globalState (like the query history and the
// drafts, which follow the connection, not the folder that is open).
class SnippetHandlers {
    constructor(postMessage, globalState, broadcast = postMessage, importUi = null) {
        this._post = postMessage;
        this._globalState = globalState;
        this._importUi = importUi;
        // Snippets live in globalState - already shared by every open tab -
        // but each tab also keeps its own in-memory copy fetched once at
        // load, so a change made in one tab needs to be pushed to every
        // other open tab too, not just posted back to whichever tab made it.
        this._broadcast = broadcast;
    }

    async handleGetSnippets() {
        this._post({ command: 'snippetsLoaded', snippets: this._getSnippets() });
        this._post({ command: 'snippetFoldersLoaded', folders: this._getFolders() });
    }

    // === Folders ============================================================
    // A snippet carries the path of its folder; the folders are kept too, for the empty ones.

    _getFolders() {
        const paths = [...this._globalState.get(FOLDERS_KEY, []), ...this._getSnippets().map(s => s.folder || '')];
        return [...new Set(paths.flatMap(path => GroupPaths.chain(path)))].sort(GroupPaths.compare);
    }

    async _saveFolders(folders, snippets = null) {
        if (snippets) await this._globalState.update(SNIPPETS_KEY, snippets);
        await this._globalState.update(FOLDERS_KEY, folders);
        if (snippets) this._broadcast({ command: 'snippetsLoaded', snippets });
        this._broadcast({ command: 'snippetFoldersLoaded', folders: this._getFolders() });
    }

    _refuse(message) { this._post({ command: 'snippetError', message }); }

    // A new folder, or another name or place for the one at `original`: its snippets follow.
    async handleSaveSnippetFolder({ parent = '', name, original = null }) {
        const leaf = GroupPaths.name(name);
        if (!leaf) return this._refuse('Enter a name.');
        const path = GroupPaths.join(parent, leaf);
        const folders = this._getFolders();
        if (folders.some(other => GroupPaths.same(other, path) && other !== original)) return this._refuse(`There is already a folder named '${leaf}' here.`);
        if (original === null) return this._saveFolders([...folders, path]);
        if (GroupPaths.isInside(parent, original)) return this._refuse('A folder cannot be moved into itself.');
        return this._saveFolders(
            folders.map(folder => GroupPaths.rebase(folder, original, path)),
            this._getSnippets().map(s => s.folder ? { ...s, folder: GroupPaths.rebase(s.folder, original, path) } : s));
    }

    // With the snippets it holds.
    async handleDeleteSnippetFolder(path) {
        return this._saveFolders(
            this._getFolders().filter(folder => !GroupPaths.isInside(folder, path)),
            this._getSnippets().filter(s => !s.folder || !GroupPaths.isInside(s.folder, path)));
    }

    async handleMoveSnippet(name, folder) {
        // The folder it leaves stays, even empty.
        return this._saveFolders(this._getFolders(), this._getSnippets().map(s => s.name === name ? applyDetails({ ...s }, { folder }) : s));
    }

    // window.prompt() isn't implemented in Electron's webview renderer (it
    // silently returns null, no dialog ever shows) - naming/picking a
    // snippet has to go through VS Code's own native input box / quick pick.
    async handlePromptSnippetName() {
        const name = await vscodeApi().window.showInputBox({
            prompt: 'Snippet name',
            placeHolder: 'e.g. Select top 100',
            validateInput: value => (value && value.trim() ? null : 'Name is required')
        });
        this._post({ command: 'snippetNamePrompted', name });
    }

    async handlePromptDeleteSnippet() {
        const snippets = this._getSnippets();
        if (snippets.length === 0) return;
        const picked = await vscodeApi().window.showQuickPick(
            snippets.map(s => s.name),
            { placeHolder: 'Delete which snippet?' }
        );
        if (picked) await this.handleDeleteSnippet(picked);
    }

    // Adding a snippet with an existing name overwrites it, so re-saving a
    // tweaked version doesn't pile up duplicates.
    async handleAddSnippet(name, sql, abbreviation, details) {
        if (!name || !name.trim() || !sql || !sql.trim()) return;
        const all = this._getSnippets();
        const snippets = all.filter(s => s.name !== name.trim());
        // Re-saving keeps what the form does not show (description, fields, source).
        const snippet = Object.assign({}, all.find(s => s.name === name.trim()), { name: name.trim(), sql, createdAt: Date.now() });
        if (abbreviation && abbreviation.trim()) snippet.abbreviation = abbreviation.trim();
        else if (abbreviation !== undefined) delete snippet.abbreviation;
        snippets.push(applyDetails(snippet, details));
        snippets.sort((a, b) => a.name.localeCompare(b.name));
        await this._globalState.update(SNIPPETS_KEY, snippets);
        this._broadcast({ command: 'snippetsLoaded', snippets });
    }

    // Rename and/or content update in one go. The webview already refuses to
    // submit a name collision, but never trust that as the only guard against
    // silently destroying a different snippet - if the target name is already
    // used by another snippet, refuse instead of dropping it.
    async handleUpdateSnippet(oldName, newName, sql, abbreviation, details) {
        if (!newName || !newName.trim() || !sql || !sql.trim()) return;
        const trimmedNew = newName.trim();
        const snippets = this._getSnippets();

        if (trimmedNew !== oldName && snippets.some(s => s.name === trimmedNew)) {
            this._post({ command: 'snippetsLoaded', snippets });
            return;
        }

        // What the form does not edit (description, placeholders, where it
        // came from) is kept: an imported snippet must stay a working one.
        const previous = snippets.find(s => s.name === oldName) || {};
        const updated = snippets.filter(s => s.name !== oldName);
        const next = Object.assign({}, previous, { name: trimmedNew, sql, createdAt: Date.now() });
        if (abbreviation !== undefined) {
            if (abbreviation && abbreviation.trim()) next.abbreviation = abbreviation.trim();
            else delete next.abbreviation;
        }
        updated.push(applyDetails(next, details));
        updated.sort((a, b) => a.name.localeCompare(b.name));
        await this._globalState.update(SNIPPETS_KEY, updated);
        this._broadcast({ command: 'snippetsLoaded', snippets: updated });
    }

    async handleDeleteSnippet(name) {
        const snippets = this._getSnippets().filter(s => s.name !== name);
        await this._globalState.update(SNIPPETS_KEY, snippets);
        this._broadcast({ command: 'snippetsLoaded', snippets });
    }

    // Imports the snippets of SSMS (.snippet) and SQL Prompt (.sqlpromptsnippet) from files or a folder:
    // asks what to import, reads it, says what was found, and merges it with
    // the saved snippets once the user agrees.
    // into: the folder they go to.
    async handleImportSnippets(into = '') {
        const ui = this._importUi || require('./snippetImportUi').createVsCodeImportUi(vscodeApi());
        const source = await ui.pickSource();
        if (!source) return;
        const paths = await ui.pickPaths(source);
        if (!paths || paths.length === 0) return;

        const { files, skipped: unreadable, truncated } = await collectSnippetFiles(paths);
        const parsed = parseSqlPromptSnippetFiles(files);
        const skipped = [...unreadable, ...parsed.skipped];
        const imported = parsed.snippets.map(snippet => {
            const found = snippetFolderOf(snippet.source, source === 'folder' ? paths : []);
            return toStoredSnippet({ ...snippet, folder: found && into ? GroupPaths.join(into, found) : found || into });
        });
        if (imported.length === 0) {
            this._post({ command: 'snippetsImported', added: 0, overwritten: 0, leftOut: 0, skippedFiles: skipped.length });
            ui.info(skipped.length
                ? `No snippet could be read (${skipped.length} file${skipped.length === 1 ? '' : 's'} skipped): ${skipped[0].reason}`
                : 'No .snippet or .sqlpromptsnippet file found.');
            return;
        }

        const plan = planImport(this._getSnippets(), imported, BUILTIN_NAMES);
        const choice = await ui.confirmImport({ found: imported.length, duplicates: plan.duplicates.map(s => s.name), skipped, truncated });
        if (!choice) return;

        // Read again: the saved snippets may have changed while the dialog was open.
        const result = mergeSnippets(this._getSnippets(), imported, choice === 'overwrite', BUILTIN_NAMES);
        await this._globalState.update(SNIPPETS_KEY, result.snippets);
        this._broadcast({ command: 'snippetsLoaded', snippets: result.snippets });
        this._broadcast({ command: 'snippetFoldersLoaded', folders: this._getFolders() });
        this._post({ command: 'snippetsImported', added: result.added, overwritten: result.overwritten, leftOut: result.leftOut, skippedFiles: skipped.length });
    }

    _getSnippets() {
        return this._globalState.get(SNIPPETS_KEY, []);
    }
}

module.exports = SnippetHandlers;
