'use strict';

const vscode = require('vscode');
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { readMigrating } = require('../../storage/migrateState');
const textSearch = require('../../database/textSearch');
const { decodeWindows1252, encodeWindows1252, isUtf8 } = require('../../database/windows1252');
const DraftStore = require('../../storage/draftStore');

const DRAFTS_KEY = 'sqlwayfarer.queryDrafts';

const versionOf = buffer => crypto.createHash('sha1').update(buffer).digest('hex');

// Browse/open/save .sql files from the workspace root for the Query tab's
// file-backed sub-tabs, plus a crash-recovery snapshot for unsaved drafts
// (file-backed tabs don't need it - their content already lives on disk).
class QueryFileHandlers {
    constructor(postMessage, state, getConnectionIdentity = () => null, legacyState = null, draftFolder = null) {
        this._post = postMessage;
        this._state = state;
        // Where the drafts used to be kept (per folder): read once, then moved.
        this._legacyState = legacyState;
        this._getConnectionIdentity = getConnectionIdentity;
        // Files chosen in the Save As dialog (resolved paths), outside the workspace or not.
        this._savedAs = new Set();
        // Files the extension itself listed (resolved paths): a junction or a
        // link in the workspace can lead to another drive, and a file the
        // list shows must open wherever it really is.
        this._listed = new Set();
        // What this tab wrote last in each file (path -> version): see handleSaveSqlFile.
        this._written = new Map();
        this._saving = Promise.resolve();
        // The drafts: a file per tab. Without a folder (tests) they stay in the state.
        this._draftStore = draftFolder ? new DraftStore(draftFolder, {
            older: {
                get: identity => readMigrating(this._state, this._legacyState, this._draftsKey(identity), []),
                clear: identity => this._state.update(this._draftsKey(identity), undefined)
            }
        }) : null;
    }

    // Scoped per connection so two tabs on different servers never share, or
    // clobber, each other's autosaved drafts - see connectionIdentity. Falls
    // back to one shared bucket before any connection exists (narrow window:
    // handleGetDraftRecovery fires at webview load, before auto-connect's
    // round trip can possibly have resolved yet).
    _identity() {
        return this._getConnectionIdentity() || '(disconnected)';
    }

    _draftsKey(identity = this._identity()) {
        return `${DRAFTS_KEY}::${identity}`;
    }

    _drafts() {
        if (this._draftStore) return this._draftStore.load(this._identity());
        return readMigrating(this._state, this._legacyState, this._draftsKey(), []);
    }

    _workspaceRoot() {
        const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
        return folder ? folder.uri.fsPath : null;
    }

    // handleListSqlFiles only ever returns paths already under a workspace
    // folder, but the webview sends the path straight back for open/save - the
    // trust boundary is the extension host, not the webview, so re-check it
    // here rather than assuming the round-trip can't be tampered with.
    _isInsideWorkspace(filePath) {
        const folders = vscode.workspace.workspaceFolders || [];
        const resolved = path.resolve(filePath);
        // A file the user picked in the Save As dialog is theirs, wherever it is.
        if (this._savedAs.has(resolved) || this._listed.has(resolved)) return true;
        return folders.some(folder => {
            const root = path.resolve(folder.uri.fsPath);
            return resolved === root || resolved.startsWith(root + path.sep);
        });
    }

    // root defaults to the workspace folder; overridable so tests can point
    // it at a fixture directory without touching vscode.workspace.workspaceFolders.
    async handleListSqlFiles(root = this._workspaceRoot()) {
        if (!root) {
            // Distinct from "workspace open but no .sql files" - the panel
            // needs to tell the two apart instead of showing the same dead end.
            this._post({ command: 'sqlFilesListed', files: [], noWorkspace: true });
            return;
        }

        try {
            const files = [];
            await this._walkSqlFiles(root, root, files, 0);
            files.sort((a, b) => a.relativeDir.localeCompare(b.relativeDir) || a.name.localeCompare(b.name));
            this._listed = new Set(files.map(f => path.resolve(f.path)));
            this._post({ command: 'sqlFilesListed', files });
        } catch (error) {
            console.error('Failed to list SQL files:', error);
            this._post({ command: 'sqlFilesListed', files: [] });
        }
    }

    // The search in the files: a file bigger than this is not read, and the
    // list stops at this many files (the panel says so).
    static get SEARCH_MAX_BYTES() { return 2 * 1024 * 1024; }
    static get SEARCH_MAX_FILES() { return 500; }

    // Delegates to database/textSearch.js, shared with the instance-wide
    // object/definition search of the Instance tab.
    static searchPattern(query, isRegex) {
        return textSearch.searchPattern(query, isRegex);
    }

    static findMatches(text, pattern) {
        return textSearch.findMatches(text, pattern);
    }

    // Looks for a text in the .sql files of the workspace. The answer carries
    // the id of the request, so the page ignores one that a newer search has
    // replaced; a search that is replaced stops reading.
    async handleSearchSqlFiles(query, isRegex, id, root = this._workspaceRoot()) {
        this._latestSearch = id;
        const answer = extra => this._post({ command: 'sqlFilesSearched', id, ...extra });
        if (!root || !query) { answer({ results: [] }); return; }

        let pattern;
        try {
            pattern = QueryFileHandlers.searchPattern(query, !!isRegex);
        } catch (error) {
            answer({ results: [], error: `Invalid regular expression: ${error.message}` });
            return;
        }

        const files = [];
        await this._walkSqlFiles(root, root, files, 0);
        const results = [];
        let truncated = false;
        for (const file of files) {
            if (this._latestSearch !== id) return;
            let buffer;
            try {
                buffer = await fs.readFile(file.path);
            } catch {
                continue;
            }
            if (buffer.length > QueryFileHandlers.SEARCH_MAX_BYTES) continue;
            const { count, line } = QueryFileHandlers.findMatches(QueryFileHandlers.decode(buffer), pattern);
            if (count === 0) continue;
            results.push({ path: file.path, count, line });
            if (results.length >= QueryFileHandlers.SEARCH_MAX_FILES) { truncated = true; break; }
        }
        if (this._latestSearch !== id) return;
        answer({ results, truncated });
    }

    // Recurses into subdirectories so the side panel can show the whole
    // workspace tree, not just the root - skips node_modules/dotfolders
    // (noise, and potentially huge) and caps depth against symlink loops.
    async _walkSqlFiles(dir, root, results, depth) {
        if (depth > 8) return;
        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }

        for (const entry of entries) {
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await this._walkSqlFiles(full, root, results, depth + 1);
            } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.sql')) {
                const relativeDir = path.relative(root, dir).split(path.sep).join('/');
                results.push({ name: entry.name, path: full, relativeDir });
            }
        }
    }

    // The encoding of a file, by its byte order mark: SSMS saves UTF-16 by
    // default. Without a mark the file is UTF-8, unless its bytes cannot be: then it is
    // Windows-1252, and reading it as UTF-8 would lose every accent at the first save.
    static detectEncoding(buffer) {
        if (buffer[0] === 0xFF && buffer[1] === 0xFE) return 'utf16le';
        if (buffer[0] === 0xFE && buffer[1] === 0xFF) return 'utf16be';
        if (buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) return 'utf8bom';
        return isUtf8(buffer) ? 'utf8' : 'windows1252';
    }

    static decode(buffer) {
        switch (QueryFileHandlers.detectEncoding(buffer)) {
            case 'utf16le': return buffer.subarray(2).toString('utf16le');
            case 'utf16be': return Buffer.from(buffer.subarray(2)).swap16().toString('utf16le');
            case 'utf8bom': return buffer.subarray(3).toString('utf8');
            case 'windows1252': return decodeWindows1252(buffer);
            default: return buffer.toString('utf8');
        }
    }

    // The line ends of a text: the editor holds "\n" only, the file keeps its own.
    static detectEol(text) {
        return text.includes('\r\n') ? 'crlf' : 'lf';
    }

    static applyEol(text, eol) {
        return eol === 'crlf' ? text.replace(/\r?\n/g, '\r\n') : text;
    }

    // The bytes of a text in the encoding the file was opened with.
    static encode(text, encoding) {
        switch (encoding) {
            case 'utf16le': return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]);
            case 'utf16be': return Buffer.concat([Buffer.from([0xFE, 0xFF]), Buffer.from(text, 'utf16le').swap16()]);
            case 'utf8bom': return Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')]);
            case 'windows1252': return encodeWindows1252(text);
            default: return Buffer.from(text, 'utf8');
        }
    }

    async handleOpenSqlFile(filePath, line) {
        if (!this._isInsideWorkspace(filePath)) {
            this._post({ command: 'sqlFileError', message: `Refusing to open a file outside the workspace: ${filePath}` });
            return;
        }
        try {
            const buffer = await fs.readFile(filePath);
            const encoding = QueryFileHandlers.detectEncoding(buffer);
            const content = QueryFileHandlers.decode(buffer);
            this._post({ command: 'sqlFileOpened', path: filePath, name: path.basename(filePath), content, encoding, eol: QueryFileHandlers.detectEol(content), version: versionOf(buffer), line });
        } catch (error) {
            this._post({ command: 'sqlFileError', message: `Could not open ${path.basename(filePath)}: ${error.message}` });
        }
    }

    // Asked when another program wrote the file since it was opened; overridable in tests.
    async _confirmOverwrite(name) {
        const answer = await vscode.window.showWarningMessage(
            `"${name}" was changed on the disk by another program since you opened it.`,
            { modal: true, detail: 'Saving replaces what it wrote with the text of the editor. To keep both, cancel and use Save As.' },
            'Overwrite'
        );
        return answer === 'Overwrite';
    }

    // version: of the file the text of the editor comes from (see handleOpenSqlFile). One save at a time:
    // the second of two quick ones must not take the first for the work of another program.
    handleSaveSqlFile(filePath, content, encoding, eol, version) {
        this._saving = this._saving.then(() => this._saveSqlFile(filePath, content, encoding, eol, version));
        return this._saving;
    }

    async _saveSqlFile(filePath, content, encoding, eol, version) {
        const refuse = message => this._post({ command: 'sqlFileSaved', path: filePath, success: false, message });
        if (!this._isInsideWorkspace(filePath)) {
            refuse(`Refusing to save a file outside the workspace: ${filePath}`);
            return;
        }
        try {
            const bytes = QueryFileHandlers.encode(QueryFileHandlers.applyEol(content, eol), encoding);
            const onDisk = version ? await fs.readFile(filePath).then(versionOf, () => null) : null;
            const known = [version, this._written.get(filePath), versionOf(bytes)];
            if (onDisk && !known.includes(onDisk) && !(await this._confirmOverwrite(path.basename(filePath)))) {
                refuse('the file was changed by another program, and is left as it is.');
                return;
            }
            await fs.writeFile(filePath, bytes);
            this._written.set(filePath, versionOf(bytes));
            this._post({ command: 'sqlFileSaved', path: filePath, success: true, version: versionOf(bytes) });
        } catch (error) {
            refuse(error.message);
        }
    }

    // The Save As dialog: resolves to the chosen uri, or undefined.
    _pickSaveFile(defaultPath) {
        return vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(defaultPath), filters: { SQL: ['sql'] } });
    }

    async handleSaveSqlFileAs(content, suggestedName, encoding, eol) {
        const root = this._workspaceRoot();
        const defaultDir = root || require('os').homedir();
        try {
            const name = suggestedName || 'query.sql';
            const uri = await this._pickSaveFile(path.isAbsolute(name) ? name : path.join(defaultDir, name));
            if (!uri) {
                this._post({ command: 'sqlFileSavedAs', cancelled: true });
                return;
            }
            // The editor holds "\n" only: the line ends of the file the text
            // comes from (the eol the page sent along) are applied here, like
            // the normal save does - without them a CRLF file is rewritten
            // with LF line ends.
            const text = QueryFileHandlers.applyEol(content, eol);
            const bytes = QueryFileHandlers.encode(text, encoding);
            await fs.writeFile(uri.fsPath, bytes);
            this._savedAs.add(path.resolve(uri.fsPath));
            this._post({ command: 'sqlFileSavedAs', path: uri.fsPath, name: path.basename(uri.fsPath), success: true, version: versionOf(bytes) });
        } catch (error) {
            this._post({ command: 'sqlFileSavedAs', success: false, message: error.message });
        }
    }

    // Closing a modified file-backed tab asks for confirmation through the
    // native warning dialog, same idiom as QueryHandlers._confirmRisks -
    // window.confirm() doesn't work inside a webview.
    async handleConfirmDiscardChanges(name) {
        const selection = await vscode.window.showWarningMessage(
            `"${name}" has unsaved changes.`,
            { modal: true },
            'Save', 'Discard'
        );
        this._post({ command: 'discardConfirmed', discard: selection === 'Discard', save: selection === 'Save' });
    }

    async handleGetDraftRecovery() {
        this._post({ command: 'draftRecoveryLoaded', drafts: this._drafts() });
    }

    // recovered: the page took the drafts it was offered, they are in this list.
    async handleSaveDraftRecovery(drafts, recovered = false) {
        const list = Array.isArray(drafts) ? drafts : [];
        if (this._draftStore) await this._draftStore.save(this._identity(), list, recovered);
        else await this._state.update(this._draftsKey(), list);
    }

    // The tab is closed: what it kept is for the next one.
    dispose() {
        if (this._draftStore) this._draftStore.release();
    }

    // Called after a successful connect (see SqlWayfarerPanel's
    // panelController.onConnectionChanged): handleGetDraftRecovery already
    // ran at webview load, before this panel had a connection (and so before
    // _draftsKey() could resolve to anything but the shared pre-connect
    // bucket) - re-check now that the real per-connection bucket is
    // resolvable, so a previous crashed session on this same server is still
    // recoverable. The webview only applies this if its tabs are still
    // pristine, so it can never clobber SQL the user already typed.
    async maybeOfferRecoveryForCurrentIdentity() {
        const drafts = this._drafts();
        if (drafts.length === 0) return;
        this._post({ command: 'draftRecoveryLoaded', drafts });
    }
}

module.exports = QueryFileHandlers;
