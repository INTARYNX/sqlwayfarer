'use strict';

// === Server file dialog =====================================================
// The file explorer of the server: places on the left, a sortable list of folders and files, an
// address and a file name that can be typed. The extension reads one folder per message
// (managementListFiles -> managementFiles); nothing is written on the server.

const FILE_ROWS_MAX = 2000;

function fileSizeText(bytes) {
    if (bytes === null || bytes === undefined || !(bytes >= 0)) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${unit && value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function joinServerPath(folder, name) {
    if (!folder || /[\\/]$/.test(folder)) return folder + name;
    return folder + (folder.startsWith('/') ? '/' : '\\') + name;
}

function hasExtension(name, extensions) {
    return !extensions.length || extensions.some(extension => name.toLowerCase().endsWith('.' + extension.toLowerCase()));
}

// Folders first, then the files the dialog asks for; `search` is a part of the name.
function visibleEntries(entries, { extensions, wantsFolder, search, sort, descending }) {
    const text = String(search || '').trim().toLowerCase();
    const way = descending ? -1 : 1;
    return (entries || [])
        .filter(entry => (entry.folder || (!wantsFolder && hasExtension(entry.name, extensions))) && (!text || entry.name.toLowerCase().includes(text)))
        .sort((a, b) => {
            if (a.folder !== b.folder) return a.folder ? -1 : 1;
            const byName = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
            if (sort === 'date') return way * String(a.date || '').localeCompare(String(b.date || '')) || byName;
            if (sort === 'size') return way * ((a.size || 0) - (b.size || 0)) || byName;
            return way * byName;
        });
}

// The path a file name stands for: a name of this folder, or a whole path. A name to save under
// takes the extension of the list when it has none.
function namedPath(folder, name, mode, extensions) {
    const text = String(name || '').trim();
    if (!text) return '';
    const file = mode === 'save' && extensions.length && !/\.[^.\\/]+$/.test(text) ? `${text}.${extensions[0]}` : text;
    return /^([A-Za-z]:[\\/]|\\\\|\/)/.test(file) ? file : joinServerPath(folder, file);
}

class ServerFileDialog {
    constructor() {
        this.requestId = 0;
        this.request = null;
        this.entries = [];
        this.folder = '';
        this.parent = null;
        this.sort = 'name';
        this.descending = false;
        this.selected = null;
        this.shown = [];
    }

    // request: { mode: 'open' | 'save' | 'folder', title, path, filters, places: [{ label, path }],
    // onPick(path), onLocal() }
    open(request) {
        this.build();
        this.request = request;
        this.back = document.activeElement;
        this.wantsFolder = request.mode === 'folder';
        const filters = Object.entries(request.filters || {}).filter(([, list]) => !list.includes('*'));
        this.extensions = filters.flatMap(([, list]) => list);
        this.isBackup = request.mode === 'open' && this.extensions.some(extension => /^(bak|trn)$/i.test(extension));
        this.el.title.textContent = request.title;
        this.el.ok.textContent = this.wantsFolder ? 'Use this folder' : (request.mode === 'save' ? 'Use this name' : 'Open');
        this.el.nameRow.hidden = this.wantsFolder;
        this.el.type.replaceChildren(...[...filters.map(([label, list]) => new Option(`${label} (${list.map(item => '*.' + item).join(', ')})`, 'typed')), new Option('All files (*.*)', 'all')]);
        this.el.search.value = '';
        this.el.name.value = '';
        this.sort = this.isBackup ? 'date' : 'name';
        this.descending = this.isBackup;
        this.entries = [];
        this.drives = [];
        this.recent = [];
        this.folder = '';
        this.parent = null;
        this.renderPlaces();
        this.el.overlay.classList.add('visible');
        this.load(request.path || '', true);
        (request.mode === 'save' ? this.el.name : this.el.list).focus();
    }

    close() {
        if (!this.el || !this.request) return;
        this.el.overlay.classList.remove('visible');
        this.request = null;
        this.requestId++;
        if (this.back && typeof this.back.focus === 'function') this.back.focus();
    }

    // === Reading ============================================================

    load(path, first) {
        this.requestId++;
        this.el.box.classList.add('loading');
        this.el.status.textContent = 'Reading the folder…';
        this.el.status.classList.remove('error');
        vscode.postMessage({ command: 'managementListFiles', requestId: this.requestId, path, file: !this.wantsFolder, places: !!first, backups: !!first && this.isBackup });
    }

    onFiles(message) {
        if (!this.request || message.requestId !== this.requestId) return;
        this.el.box.classList.remove('loading');
        if (message.drives) this.drives = message.drives;
        if (message.recent) this.recent = message.recent;
        // A folder that cannot be read leaves the list where it was, and says why.
        if (message.problem && this.folder) {
            this.el.address.value = this.folder;
            this.say(message.problem, true);
            return;
        }
        this.folder = message.folder || '';
        this.parent = message.parent;
        this.entries = message.entries || [];
        this.problem = message.problem || '';
        this.selected = null;
        this.el.address.value = this.folder;
        this.el.search.value = '';
        if (message.name) this.el.name.value = message.name;
        else if (this.request.mode === 'open') this.el.name.value = '';
        this.renderPlaces();
        this.renderList();
        this.el.list.scrollTop = 0;
    }

    // === Rendering ==========================================================

    build() {
        if (this.el) return;
        const make = (tag, className, attributes, ...children) => {
            const element = document.createElement(tag);
            if (className) element.className = className;
            for (const [name, value] of Object.entries(attributes || {})) element.setAttribute(name, value);
            element.append(...children);
            return element;
        };
        const icon = name => make('i', 'codicon codicon-' + name, { 'aria-hidden': 'true' });
        const button = (className, label, ...children) => make('button', className, { type: 'button', ...(label ? { title: label, 'aria-label': label } : {}) }, ...children);
        const el = this.el = {
            title: make('h3', '', { id: 'serverFilesTitle' }),
            closeBtn: button('modal-close', 'Close', '×'),
            up: button('sf-icon-btn', 'Up one folder (Backspace)', icon('arrow-up')),
            refresh: button('sf-icon-btn', 'Read again', icon('refresh')),
            address: make('input', 'sf-address', { type: 'text', spellcheck: 'false', 'aria-label': 'Folder on the server', title: 'Folder on the server: type a path, then Enter' }),
            search: make('input', 'sf-search', { type: 'search', placeholder: 'Search this folder', 'aria-label': 'Search this folder' }),
            places: make('div', 'sf-places', { role: 'navigation', 'aria-label': 'Places' }),
            head: make('div', 'sf-head'),
            list: make('div', 'sf-list', { role: 'listbox', tabindex: '0', 'aria-label': 'Folders and files' }),
            status: make('div', 'sf-status', { role: 'status' }),
            name: make('input', 'sf-name', { type: 'text', spellcheck: 'false', id: 'serverFilesName' }),
            type: make('select', 'sf-type', { 'aria-label': 'File type' }),
            local: button('sf-local', 'Use the dialog of the computer VS Code runs on', 'This computer…'),
            cancel: button('', '', 'Cancel'),
            ok: button('primary', '')
        };
        for (const [key, label] of [['name', 'Name'], ['date', 'Modified'], ['size', 'Size']]) {
            const column = button('sf-col-' + key, '', label);
            column.dataset.sort = key;
            el.head.append(column);
        }
        el.nameRow = make('div', 'sf-name-row', {}, make('label', '', { for: 'serverFilesName' }, 'File name'), el.name, el.type);
        el.box = make('div', 'modal-dialog modal-dialog-server-files', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'serverFilesTitle' },
            make('div', 'modal-header', {}, el.title, el.closeBtn),
            make('div', 'modal-body sf-body', {},
                make('div', 'sf-bar', {}, el.up, el.refresh, el.address, el.search),
                make('div', 'sf-main', {}, el.places, make('div', 'sf-files', {}, el.head, el.list)),
                el.status, el.nameRow,
                make('div', 'sf-actions', {}, el.local, make('span', 'sf-spacer'), el.cancel, el.ok)));
        el.overlay = make('div', 'modal-overlay server-files-overlay', { id: 'serverFilesOverlay' }, el.box);
        document.body.append(el.overlay);

        el.closeBtn.addEventListener('click', () => this.close());
        el.cancel.addEventListener('click', () => this.close());
        el.ok.addEventListener('click', () => this.accept());
        el.up.addEventListener('click', () => this.goUp());
        el.refresh.addEventListener('click', () => this.load(this.folder));
        el.local.addEventListener('click', () => { const request = this.request; this.close(); request.onLocal(); });
        el.search.addEventListener('input', () => this.renderList());
        el.type.addEventListener('change', () => this.renderList());
        el.name.addEventListener('input', () => { this.select(null); this.renderStatus(); });
        el.head.addEventListener('click', event => {
            const key = event.target.closest('button') && event.target.closest('button').dataset.sort;
            if (!key) return;
            this.descending = this.sort === key ? !this.descending : key !== 'name';
            this.sort = key;
            this.renderList();
        });
        el.places.addEventListener('click', event => {
            const place = event.target.closest('button');
            if (!place) return;
            if (place.dataset.file) this.pick(place.dataset.file);
            else this.load(place.dataset.path);
        });
        const entryOf = event => {
            const row = event.target.closest('.sf-row');
            return row ? this.shown[Number(row.dataset.index)] : null;
        };
        el.list.addEventListener('click', event => { const entry = entryOf(event); if (entry) this.select(entry, true); });
        el.list.addEventListener('dblclick', event => { const entry = entryOf(event); if (entry) this.enter(entry); });
        el.overlay.addEventListener('keydown', event => this.onKey(event));
    }

    renderPlaces() {
        const block = (title, items) => {
            if (!items.length) return [];
            const head = document.createElement('div');
            head.className = 'sf-places-title';
            head.textContent = title;
            return [head, ...items.map(item => {
                const place = document.createElement('button');
                place.type = 'button';
                place.className = 'sf-place';
                place.title = item.title || item.path || item.file;
                if (item.file) place.dataset.file = item.file;
                else place.dataset.path = item.path;
                if (item.path && this.folder && item.path.replace(/[\\/]+$/, '').toLowerCase() === this.folder.replace(/[\\/]+$/, '').toLowerCase()) place.classList.add('current');
                const icon = document.createElement('i');
                icon.className = 'codicon codicon-' + item.icon;
                const text = document.createElement('span');
                text.className = 'sf-place-text';
                text.textContent = item.label;
                place.append(icon, text);
                if (item.note) {
                    const note = document.createElement('span');
                    note.className = 'sf-place-note';
                    note.textContent = item.note;
                    text.append(note);
                }
                return place;
            })];
        };
        // The data and the log are often in the same folder: one place, not two.
        const folders = new Map();
        for (const place of (this.request.places || []).filter(item => item.path)) {
            const key = place.path.replace(/[\\/]+$/, '').toLowerCase();
            const same = folders.get(key);
            folders.set(key, same ? { ...same, label: `${same.label}, ${place.label.toLowerCase()}` } : { ...place, icon: 'folder' });
        }
        this.el.places.replaceChildren(
            ...block('Server folders', [...folders.values()]),
            ...block('Drives', (this.drives || []).map(path => ({ label: path, path, icon: 'server' }))),
            ...block('Last backups', (this.recent || []).map(item => ({ label: item.path.split(/[\\/]/).pop(), note: `${item.database} · ${item.kind} · ${item.date}`, file: item.path, icon: 'history' }))));
    }

    renderList() {
        const all = this.el.type.value === 'all';
        const found = visibleEntries(this.entries, { extensions: all ? [] : this.extensions, wantsFolder: this.wantsFolder, search: this.el.search.value, sort: this.sort, descending: this.descending });
        this.total = found.length;
        this.shown = found.slice(0, FILE_ROWS_MAX);
        for (const column of this.el.head.children) {
            const active = column.dataset.sort === this.sort;
            column.classList.toggle('sorted', active);
            column.classList.toggle('descending', active && this.descending);
        }
        const rows = document.createDocumentFragment();
        this.shown.forEach((entry, index) => {
            const row = document.createElement('div');
            row.className = 'sf-row';
            row.id = 'serverFilesRow' + index;
            row.dataset.index = String(index);
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', 'false');
            row.title = entry.name;
            const name = document.createElement('span');
            name.className = 'sf-cell-name';
            const icon = document.createElement('i');
            icon.className = 'codicon codicon-' + (entry.folder ? 'folder' : 'file');
            const text = document.createElement('span');
            text.textContent = entry.name;
            name.append(icon, text);
            const date = document.createElement('span');
            date.textContent = entry.date || '';
            const size = document.createElement('span');
            size.className = 'sf-cell-size';
            size.textContent = entry.folder ? '' : fileSizeText(entry.size);
            row.append(name, date, size);
            rows.append(row);
        });
        if (!found.length) {
            const empty = document.createElement('div');
            empty.className = 'sf-empty';
            const others = this.wantsFolder || all ? 0 : this.entries.filter(entry => !entry.folder).length;
            empty.textContent = this.problem || (this.el.search.value ? 'Nothing has this name here.'
                : (others ? `No ${this.extensions.map(item => '.' + item).join(' or ')} file here. ` : (this.wantsFolder ? 'No folder in this one.' : 'This folder is empty.')));
            if (!this.problem && !this.el.search.value && others) {
                const more = document.createElement('button');
                more.type = 'button';
                more.className = 'sf-show-all';
                more.textContent = `Show the ${others} other file${others === 1 ? '' : 's'}`;
                more.addEventListener('click', () => { this.el.type.value = 'all'; this.renderList(); this.el.list.focus(); });
                empty.append(more);
            }
            rows.append(empty);
        }
        this.el.list.replaceChildren(rows);
        this.el.up.disabled = this.parent === null || this.parent === undefined;
        this.select(this.shown.find(entry => !entry.folder && entry.name.toLowerCase() === this.el.name.value.trim().toLowerCase()) || null);
        this.renderStatus();
    }

    renderStatus() {
        const existing = this.request.mode === 'save' && this.existing();
        if (existing) return this.say(`${existing.name} already exists on the server: the options of the script say whether it is overwritten.`, false);
        const folders = this.shown.filter(entry => entry.folder).length;
        const files = this.shown.length - folders;
        const count = (number, word) => `${number} ${word}${number === 1 ? '' : 's'}`;
        this.say([count(folders, 'folder'), this.wantsFolder ? '' : count(files, 'file'), this.total > this.shown.length ? `the first ${FILE_ROWS_MAX} of ${this.total}: search for a name` : ''].filter(Boolean).join(' · '), false);
    }

    say(text, error) {
        this.el.status.textContent = text;
        this.el.status.classList.toggle('error', !!error);
    }

    // === Choosing ===========================================================

    // `named`: the file goes to the name field.
    select(entry, named) {
        const index = entry ? this.shown.indexOf(entry) : -1;
        const before = this.el.list.querySelector('.sf-row.selected');
        if (before) { before.classList.remove('selected'); before.setAttribute('aria-selected', 'false'); }
        this.selected = index >= 0 ? entry : null;
        if (index < 0) return this.el.list.removeAttribute('aria-activedescendant');
        const row = this.el.list.children[index];
        row.classList.add('selected');
        row.setAttribute('aria-selected', 'true');
        this.el.list.setAttribute('aria-activedescendant', row.id);
        row.scrollIntoView({ block: 'nearest' });
        if (named && !entry.folder) { this.el.name.value = entry.name; this.renderStatus(); }
        return undefined;
    }

    enter(entry) {
        if (entry.folder) {
            this.load(joinServerPath(this.folder, entry.name));
            this.el.list.focus();
        } else this.pick(joinServerPath(this.folder, entry.name));
    }

    goUp() {
        if (this.parent !== null && this.parent !== undefined) this.load(this.parent);
        this.el.list.focus();
    }

    existing() {
        const name = this.el.name.value.trim();
        const path = namedPath('', name, this.request.mode, this.extensions).toLowerCase();
        return name ? this.entries.find(entry => !entry.folder && entry.name.toLowerCase() === path) : null;
    }

    accept() {
        if (this.el.box.classList.contains('loading')) return;
        if (this.wantsFolder) {
            const folder = this.selected ? joinServerPath(this.folder, this.selected.name) : this.folder;
            if (folder) this.pick(folder);
            return;
        }
        if (this.selected && this.selected.folder) return this.enter(this.selected);
        const name = this.el.name.value.trim();
        if (!name) return this.say(this.request.mode === 'save' ? 'Type a file name.' : 'Choose a file.', true);
        const folder = this.entries.find(entry => entry.folder && entry.name.toLowerCase() === name.toLowerCase());
        if (folder) return this.enter(folder);
        const path = namedPath(this.folder, name, this.request.mode, this.extensions);
        const inFolder = path === joinServerPath(this.folder, name);
        if (this.request.mode === 'open' && inFolder && !this.problem && !this.existing()) return this.say(`There is no ${name} in this folder.`, true);
        this.pick(path);
        return undefined;
    }

    pick(path) {
        const request = this.request;
        this.close();
        request.onPick(path);
    }

    onKey(event) {
        const done = () => { event.preventDefault(); event.stopPropagation(); };
        if (event.key === 'Escape') { done(); return this.close(); }
        if (event.key === 'Tab') {
            const stops = Array.from(this.el.box.querySelectorAll('button, input, select, [tabindex="0"]')).filter(item => !item.disabled && item.offsetParent);
            const edge = event.shiftKey ? stops[0] : stops[stops.length - 1];
            if (document.activeElement === edge) { done(); (event.shiftKey ? stops[stops.length - 1] : stops[0]).focus(); }
            return undefined;
        }
        if (event.key === 'Enter') {
            if (event.target === this.el.address) { done(); return this.load(this.el.address.value.trim()); }
            if (event.target === this.el.name) { done(); return this.accept(); }
            if (event.target === this.el.list || event.target === this.el.search) {
                done();
                const entry = this.selected || (event.target === this.el.search ? this.shown[0] : null);
                return entry ? this.enter(entry) : undefined;
            }
            return undefined;
        }
        const moves = { ArrowDown: 1, ArrowUp: -1, PageDown: 12, PageUp: -12, Home: -Infinity, End: Infinity };
        const onList = event.target === this.el.list;
        if (event.key in moves && (onList || (event.key.startsWith('Arrow') && event.target === this.el.search))) {
            done();
            if (!this.shown.length) return undefined;
            const from = this.selected ? this.shown.indexOf(this.selected) : (moves[event.key] > 0 ? -1 : this.shown.length);
            this.select(this.shown[Math.max(0, Math.min(this.shown.length - 1, from + moves[event.key]))], true);
            return undefined;
        }
        if (onList && event.key === 'Backspace') { done(); return this.goUp(); }
        // A letter goes to the next name that starts with it.
        if (onList && event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
            const start = this.selected ? this.shown.indexOf(this.selected) + 1 : 0;
            const next = [...this.shown.slice(start), ...this.shown.slice(0, start)].find(entry => entry.name.toLowerCase().startsWith(event.key.toLowerCase()));
            if (next) { done(); this.select(next, true); }
        }
        return undefined;
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ServerFileDialog, visibleEntries, namedPath, joinServerPath, fileSizeText };
}
