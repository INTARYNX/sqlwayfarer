/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The rows of the tree ===================================================
// The snippets of the user in their folders, then the built-in ones. Pure.
function snippetRows({ snippets, folders, builtin, needle }, isOpen) {
    const matches = snippet => !needle || [snippet.name, snippet.sql, snippet.abbreviation, snippet.description, snippet.folder].some(text => (text || '').toLowerCase().includes(needle));
    const rows = [];
    const byName = (a, b) => GroupPaths.compare(a.name, b.name);
    const snippetRow = (snippet, depth, isBuiltin) => ({
        key: `${isBuiltin ? 'builtin' : 'snippet'}:${snippet.name}`, kind: isBuiltin ? 'builtin' : 'snippet', depth, label: snippet.name, snippet,
        detail: snippet.description || '',
        title: snippet.description || snippet.sql.trim().slice(0, 300),
        icon: 'symbol-snippet', tint: isBuiltin ? '' : 'snippet', renames: !isBuiltin, drags: !isBuiltin,
        badges: snippet.abbreviation && !GroupPaths.same(snippet.abbreviation, snippet.name) ? [{ text: snippet.abbreviation, title: 'Shortcut: type it in the editor to expand the snippet' }] : []
    });
    const mine = snippets.filter(matches);
    const paths = [...new Set([...folders, ...snippets.map(s => s.folder || '')].flatMap(path => GroupPaths.chain(path)))];
    const folderRows = (parent, depth) => {
        for (const path of paths.filter(p => GroupPaths.parent(p) === parent).sort(GroupPaths.compare)) {
            const count = mine.filter(s => s.folder && GroupPaths.isInside(s.folder, path)).length;
            if (needle && count === 0) continue;
            const key = `folder:${path}`;
            const open = !!needle || isOpen(key);
            rows.push({ key, kind: 'folder', depth, label: GroupPaths.leaf(path), path, count, open, icon: open ? 'folder-opened' : 'folder', tint: 'folder', renames: true, drags: true });
            if (open) folderRows(path, depth + 1);
        }
        for (const snippet of mine.filter(s => (s.folder || '') === parent).sort(byName)) rows.push(snippetRow(snippet, depth, false));
    };
    const mineOpen = !!needle || isOpen('mine');
    rows.push({ key: 'mine', kind: 'mine', depth: 0, label: 'My Code Snippets', path: '', count: mine.length, open: mineOpen, icon: 'library', tint: 'root' });
    if (mineOpen) {
        folderRows('', 1);
        if (rows.length === 1) rows.push({ note: needle ? 'No snippet matches.' : 'No snippet yet. Right click to write or import some.', depth: 1 });
    }
    const ready = builtin.filter(matches);
    const builtinOpen = !!needle || isOpen('builtin');
    rows.push({ key: 'builtin', kind: 'builtinRoot', depth: 0, label: 'Built-in', count: ready.length, open: builtinOpen, icon: 'lock', tint: 'root', title: 'Duplicate one to change it' });
    if (builtinOpen) for (const snippet of ready) rows.push(snippetRow(snippet, 1, true));
    return rows;
}

// The Code Snippets Manager of the side panel (see panels/SnippetSidebarProvider.js), reachable
// without a tab open: folders, a preview of the one that is selected, and a form. The
// snippets are global, so a change made here is broadcast to every open tab (see SnippetHandlers).
class SnippetManager {
    constructor() {
        this.customSnippets = [];
        this.folders = [];
        this.editingOriginalName = null;
        this.initDOMElements();
        this.tree = new SidebarTree({
            element: this.elements.list,
            label: 'Snippets',
            stateKey: 'snippetTree',
            rows: () => snippetRows({
                snippets: this.customSnippets, folders: this.folders, builtin: BUILTIN_SNIPPETS,
                needle: this.elements.filter.value.trim().toLowerCase()
            }, (key, byDefault) => this.tree.isOpen(key, byDefault)),
            menuOf: row => this.menuOf(row),
            onOpen: row => this.insert(row),
            onSelect: row => this.showPreview(row),
            onRename: (row, name) => this.rename(row, name),
            onDelete: row => this.remove(row),
            canDrop: (dragged, target) => this.targetsOf(dragged).some(({ key }) => key === target.key),
            onDrop: (dragged, target) => this.targetsOf(dragged).find(({ key }) => key === target.key).move()
        });
        this.initEventListeners();
        vscode.postMessage({ command: 'getSnippets' });
    }

    initDOMElements() {
        const byId = id => document.getElementById(id);
        this.elements = {
            listView: byId('snippetListView'),
            formView: byId('snippetFormView'),
            newBtn: byId('newSnippetBtn'),
            newFolderBtn: byId('newSnippetFolderBtn'),
            importBtn: byId('importSnippetsBtn'),
            collapseBtn: byId('collapseSnippetsBtn'),
            status: byId('snippetsStatus'),
            abbrInput: byId('snippetAbbrInput'),
            descriptionInput: byId('snippetDescriptionInput'),
            folderInput: byId('snippetFolderInput'),
            folderChoices: byId('snippetFolderChoices'),
            filter: byId('snippetFilter'),
            list: byId('snippetManagerList'),
            preview: byId('snippetPreview'),
            previewName: byId('snippetPreviewName'),
            previewAbbr: byId('snippetPreviewAbbr'),
            previewDescription: byId('snippetPreviewDescription'),
            previewSql: byId('snippetPreviewSql'),
            insertBtn: byId('insertSnippetBtn'),
            backBtn: byId('snippetFormBackBtn'),
            formTitle: byId('snippetFormTitle'),
            saveBtn: byId('saveSnippetBtn'),
            nameInput: byId('snippetNameInput'),
            sqlInput: byId('snippetSqlInput'),
            formStatus: byId('snippetFormStatus')
        };
    }

    initEventListeners() {
        const e = this.elements;
        e.newBtn.addEventListener('click', () => this.openForm(null, this.currentFolder()));
        e.newFolderBtn.addEventListener('click', () => this.newFolder(this.currentFolder()));
        e.importBtn.addEventListener('click', () => this.importInto(this.currentFolder()));
        e.collapseBtn.addEventListener('click', () => this.tree.collapseAll());
        e.insertBtn.addEventListener('click', () => {
            const row = this.tree.rowOf(this.tree.selected);
            if (row) this.insert(row);
        });
        e.backBtn.addEventListener('click', () => this.closeForm());
        e.saveBtn.addEventListener('click', () => this.saveForm());
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !e.formView.hidden) this.closeForm();
        });
        e.filter.addEventListener('input', () => this.renderList());
        e.filter.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                e.filter.value = '';
                this.renderList();
            } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                this.tree.focus();
            }
        });
    }

    // === What the rows do ===================================================

    // At the caret of the query of the last tab used.
    insert(row) {
        if (!row.snippet) return;
        const { sql, placeholders } = row.snippet;
        vscode.postMessage({ command: 'insertSnippetInQuery', snippet: { sql, placeholders: placeholders || [] } });
    }

    importInto(folder) {
        this.showStatus('', '');
        vscode.postMessage({ command: 'importSnippets', folder });
    }

    currentFolder() {
        const row = this.tree.rowOf(this.tree.selected);
        if (!row) return '';
        return row.kind === 'folder' ? row.path : row.kind === 'snippet' ? row.snippet.folder || '' : '';
    }

    // Made with a name of its own, then renamed in place.
    newFolder(parent) {
        let name = 'New folder';
        const taken = path => this.folders.some(folder => GroupPaths.same(folder, path));
        for (let n = 2; taken(GroupPaths.join(parent, name)); n++) name = `New folder (${n})`;
        const path = GroupPaths.join(parent, name);
        this._renameNext = `folder:${path}`;
        this.tree.setOpen('mine', true);
        for (const part of GroupPaths.chain(parent)) this.tree.setOpen(`folder:${part}`, true);
        vscode.postMessage({ command: 'saveSnippetFolder', parent, name });
    }

    rename(row, name) {
        this.showStatus('', '');
        if (row.kind === 'folder') {
            this.tree.selected = `folder:${GroupPaths.join(GroupPaths.parent(row.path), GroupPaths.name(name))}`;
            vscode.postMessage({ command: 'saveSnippetFolder', parent: GroupPaths.parent(row.path), name, original: row.path });
        } else {
            const clash = this.nameClash(name, row.snippet.name);
            if (clash) this.showStatus(clash, 'error');
            else {
                this.tree.selected = `snippet:${name}`;
                vscode.postMessage({ command: 'updateSnippet', oldName: row.snippet.name, newName: name, sql: row.snippet.sql });
            }
        }
    }

    // The extension asks first: a webview cannot show a dialog of its own.
    remove(row) {
        if (row.kind === 'snippet') vscode.postMessage({ command: 'confirmDeleteSnippet', name: row.snippet.name });
        else if (row.kind === 'folder') {
            const count = this.customSnippets.filter(s => s.folder && GroupPaths.isInside(s.folder, row.path)).length;
            vscode.postMessage({ command: 'confirmDeleteSnippetFolder', path: row.path, count });
        }
    }

    // Where a row can go, with the mouse or from the menu.
    targetsOf(row) {
        if (row.kind !== 'snippet' && row.kind !== 'folder') return [];
        const from = row.kind === 'folder' ? GroupPaths.parent(row.path) : row.snippet.folder || '';
        return ['', ...this.folders].filter(path => path !== from && (row.kind === 'snippet' || !GroupPaths.isInside(path, row.path))).map(path => ({
            key: path ? `folder:${path}` : 'mine',
            label: path ? path.split('/').join(' / ') : 'My Code Snippets',
            move: () => vscode.postMessage(row.kind === 'snippet'
                ? { command: 'moveSnippet', name: row.snippet.name, folder: path }
                : { command: 'saveSnippetFolder', parent: path, name: GroupPaths.leaf(row.path), original: row.path })
        }));
    }

    menuOf(row) {
        const targets = this.targetsOf(row);
        const edit = [
            ...(targets.length ? [{ label: 'Move To', separatorBefore: true, submenu: targets.map(({ label, move }) => ({ label, onClick: move })) }] : []),
            { label: 'Rename', separatorBefore: !targets.length, onClick: () => this.tree.rename(row) },
            { label: 'Delete', onClick: () => this.remove(row) }
        ];
        if (row.kind === 'mine' || row.kind === 'folder') {
            return [
                { label: 'New Snippet…', onClick: () => this.openForm(null, row.path) },
                { label: 'New Folder', onClick: () => this.newFolder(row.path) },
                ...(row.kind === 'folder' ? edit : []),
                { label: 'Import…', separatorBefore: true, onClick: () => this.importInto(row.path) }
            ];
        }
        if (!row.snippet) return [];
        return [
            { label: 'Insert in the Query', onClick: () => this.insert(row) },
            { label: 'Copy the SQL', onClick: () => vscode.postMessage({ command: 'copyText', text: row.snippet.sql }) },
            { label: 'Duplicate…', onClick: () => this.duplicate(row.snippet) },
            ...(row.kind === 'snippet' ? [...edit, { label: 'Properties…', separatorBefore: true, onClick: () => this.openForm(row.snippet) }] : [])
        ];
    }

    // === List and preview ===================================================

    onSnippetsLoaded(snippets) {
        this.customSnippets = snippets || [];
        this.renderList();
    }

    onFoldersLoaded(folders) {
        this.folders = folders || [];
        this.renderList();
        const row = this._renameNext && this.tree.rowOf(this._renameNext);
        if (!row) return;
        this._renameNext = null;
        this.tree.select(row.key, { focus: true });
        this.tree.rename(row);
    }

    // The answer of an import: what came in, in a line.
    onSnippetsImported(message) {
        const parts = [];
        if (message.added) parts.push(`${message.added} imported`);
        if (message.overwritten) parts.push(`${message.overwritten} overwritten`);
        if (message.leftOut) parts.push(`${message.leftOut} already existed and were kept`);
        if (message.skippedFiles) parts.push(`${message.skippedFiles} file${message.skippedFiles === 1 ? '' : 's'} could not be read`);
        const failed = !message.added && !message.overwritten;
        this.showStatus(parts.length ? `Snippets: ${parts.join(', ')}.` : 'Nothing imported.', failed ? 'error' : 'success');
    }

    showStatus(message, type) {
        this.elements.status.className = 'sb-status ' + type;
        this.elements.status.textContent = message;
    }

    renderList() {
        this.tree.render();
        this.showPreview(this.tree.rowOf(this.tree.selected));
    }

    showPreview(row) {
        const e = this.elements;
        const snippet = row && row.snippet;
        e.preview.hidden = !snippet;
        if (!snippet) return;
        e.previewName.textContent = snippet.name;
        e.previewAbbr.textContent = snippet.abbreviation || '';
        e.previewAbbr.hidden = !snippet.abbreviation;
        e.previewDescription.textContent = snippet.description || '';
        e.previewSql.textContent = snippet.sql;
    }

    // === Form ===============================================================

    openForm(snippet = null, folder = '') {
        const e = this.elements;
        this.editingOriginalName = snippet ? snippet.name : null;
        e.formTitle.textContent = snippet ? `Properties of ${snippet.name}` : 'New snippet';
        e.nameInput.value = snippet ? snippet.name : '';
        e.sqlInput.value = snippet ? snippet.sql : '';
        e.abbrInput.value = snippet && snippet.abbreviation ? snippet.abbreviation : '';
        e.descriptionInput.value = snippet && snippet.description ? snippet.description : '';
        e.folderInput.value = snippet ? snippet.folder || '' : folder;
        e.folderChoices.replaceChildren(...this.folders.map(path => Object.assign(document.createElement('option'), { value: path })));
        this.showFormStatus('', '');
        e.listView.hidden = true;
        e.formView.hidden = false;
        e.nameInput.focus();
    }

    closeForm() {
        this.elements.formView.hidden = true;
        this.elements.listView.hidden = false;
        this.editingOriginalName = null;
    }

    duplicate(source) {
        const e = this.elements;
        this.openForm(null, source.folder || '');
        e.nameInput.value = `${source.name} (copy)`;
        e.sqlInput.value = source.sql;
        e.descriptionInput.value = source.description || '';
        e.nameInput.select();
    }

    nameClash(name, original) {
        if (name === original) return '';
        if (BUILTIN_SNIPPETS.some(s => s.name === name)) return 'That name is already used by a built-in snippet.';
        return this.customSnippets.some(s => s.name === name) ? 'A custom snippet with that name already exists.' : '';
    }

    saveForm() {
        const e = this.elements;
        const name = e.nameInput.value.trim();
        const sql = e.sqlInput.value.trim();
        const clash = !name ? 'Name is required.' : !sql ? 'SQL is required.' : this.nameClash(name, this.editingOriginalName);
        if (clash) {
            this.showFormStatus(clash, 'error');
            return;
        }
        const abbreviation = e.abbrInput.value.trim();
        const details = { description: e.descriptionInput.value.trim(), folder: GroupPaths.clean(e.folderInput.value) };
        // An edit always goes through update, renamed or not: it keeps what
        // the form does not show (placeholders) of an imported snippet.
        if (this.editingOriginalName) {
            vscode.postMessage({ command: 'updateSnippet', oldName: this.editingOriginalName, newName: name, sql, abbreviation, details });
        } else {
            vscode.postMessage({ command: 'addSnippet', name, sql, abbreviation, details });
        }
        this.closeForm();
    }

    showFormStatus(message, type) {
        this.elements.formStatus.className = 'sb-status ' + type;
        this.elements.formStatus.textContent = message;
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { snippetRows, SnippetManager };
