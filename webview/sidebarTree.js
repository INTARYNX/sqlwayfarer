/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The tree of the side panel =============================================
// One component for the registered servers and for the snippets: what is open, the
// selection, the keyboard, the menus, the rename in place and the drag and drop, as in
// the Object Explorer of SSMS. The owner gives the rows and says what they do.
//
// A row: { key, kind, depth, label, detail, title, icon, tint, count, badges: [{ text, icon, dot, title }],
//          open (a boolean when it has something under it), renames, drags, data }
// or a note: { note, depth, loading, error }.
class SidebarTree {
    // element, label (for a screen reader), stateKey (where the folded rows are kept).
    // rows(): the rows, from top to bottom. menuOf(row): the items of its menu.
    // onOpen(row): double click or Enter. onSelect(row). onToggle(row, open).
    // onRename(row, name). onDelete(row). canDrop(dragged, target), onDrop(dragged, target).
    constructor(options) {
        this.options = options;
        this.element = options.element;
        this.menu = new PopupMenuMethods();
        this.selected = null;
        this.rows = [];
        this._dragged = null;
        // The rows that are not in the state they start in.
        this.toggled = new Set(this._saved());
        this.element.setAttribute('role', 'tree');
        this.element.setAttribute('aria-label', options.label);
        this._listen();
    }

    // === What is open =======================================================

    _saved() {
        const state = vscode.getState();
        const saved = state && state[this.options.stateKey];
        return Array.isArray(saved) ? saved : [];
    }

    isOpen(key, byDefault = true) {
        return this.toggled.has(key) !== byDefault;
    }

    setOpen(key, open, byDefault = true) {
        if (open === byDefault) this.toggled.delete(key);
        else this.toggled.add(key);
        vscode.setState(Object.assign({}, vscode.getState(), { [this.options.stateKey]: [...this.toggled] }));
    }

    toggle(row) {
        this.setOpen(row.key, !row.open, row.openByDefault !== false);
        if (this.options.onToggle) this.options.onToggle(row, !row.open);
        this.render();
    }

    // === Drawing ============================================================

    render() {
        // A name being typed is not thrown away by a list that comes back.
        if (this._renaming) { this._late = true; return; }
        const focused = this.element.contains(document.activeElement) && document.activeElement !== this.element;
        this.rows = this.options.rows();
        const top = this.element.scrollTop;
        this.element.replaceChildren(...this.rows.map(row => this._rowElement(row)));
        this.element.scrollTop = top;
        this._setTabStop();
        if (focused) this.focus();
        if (this.selected && !this.rowOf(this.selected)) this.select(null);
    }

    rowOf(key) { return this.rows.find(row => row.key === key) || null; }
    _elementOf(key) { return key === null ? null : [...this.element.children].find(el => el.dataset.key === key) || null; }

    _rowElement(row) {
        const el = document.createElement('div');
        el.style.setProperty('--depth', row.depth);
        if (row.note) {
            el.className = 'sb-tree-note' + (row.error ? ' error' : '');
            if (row.loading) el.appendChild(this._icon('loading codicon-modifier-spin'));
            el.append(row.note);
            return el;
        }
        el.className = 'sb-tree-row' + (row.key === this.selected ? ' selected' : '');
        el.dataset.key = row.key;
        el.dataset.kind = row.kind;
        el.title = row.title || '';
        el.draggable = !!row.drags;
        el.setAttribute('role', 'treeitem');
        el.setAttribute('aria-level', row.depth + 1);
        el.setAttribute('aria-selected', String(row.key === this.selected));
        const opens = typeof row.open === 'boolean';
        if (opens) el.setAttribute('aria-expanded', String(row.open));

        const chevron = this._icon(`chevron-${row.open ? 'down' : 'right'}`);
        chevron.classList.add('sb-tree-chevron');
        if (!opens) chevron.classList.add('leaf');
        const icon = this._icon(row.icon);
        icon.classList.add('sb-tree-icon');
        if (row.tint) icon.dataset.tint = row.tint;
        const name = document.createElement('span');
        name.className = 'sb-tree-name';
        name.textContent = row.label;
        el.append(chevron, icon, name);
        if (typeof row.count === 'number') el.appendChild(this._span('sb-tree-count', `(${row.count})`));
        el.appendChild(this._span('sb-tree-detail', row.detail || ''));
        for (const badge of row.badges || []) {
            const span = this._span(badge.dot ? 'sb-open-dot' : badge.icon ? 'sb-tree-mark' : badge.prod ? 'sb-prod-badge' : 'sb-badge', badge.text || '');
            if (badge.icon) span.appendChild(this._icon(badge.icon));
            span.title = badge.title || '';
            el.appendChild(span);
        }
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'sb-icon-btn sb-tree-more';
        more.tabIndex = -1;
        more.title = 'Actions (also with a right click)';
        more.setAttribute('aria-label', `Actions of ${row.label}`);
        more.appendChild(this._icon('ellipsis'));
        el.appendChild(more);
        return el;
    }

    _icon(name) {
        const icon = document.createElement('i');
        icon.className = `codicon codicon-${name}`;
        icon.setAttribute('aria-hidden', 'true');
        return icon;
    }

    _span(className, text) {
        const span = document.createElement('span');
        span.className = className;
        span.textContent = text;
        return span;
    }

    // === Selection and menus ================================================

    select(key, { focus = false } = {}) {
        this.selected = key;
        this._setTabStop();
        for (const el of this.element.querySelectorAll('.sb-tree-row')) {
            const on = el.dataset.key === key;
            el.classList.toggle('selected', on);
            el.setAttribute('aria-selected', String(on));
            if (on && focus) { el.focus(); el.scrollIntoView({ block: 'nearest' }); }
        }
        if (this.options.onSelect) this.options.onSelect(this.rowOf(key));
    }

    openMenu(row, at) {
        const items = this.options.menuOf(row);
        if (items.length) this.menu._openPopupMenu(this._elementOf(row.key), items, { at });
    }

    // === Rename in place ====================================================

    rename(row) {
        const el = this._elementOf(row.key);
        if (!el || !row.renames || this._renaming) return;
        const name = el.querySelector('.sb-tree-name');
        const input = document.createElement('input');
        input.className = 'sb-input sb-tree-rename';
        input.value = row.label;
        input.setAttribute('aria-label', `New name of ${row.label}`);
        el.draggable = false;
        name.replaceWith(input);
        this._renaming = true;
        input.focus();
        input.select();
        const end = save => {
            if (!this._renaming) return;
            this._renaming = false;
            const value = input.value.trim();
            const changed = save && value && value !== row.label;
            input.replaceWith(name);
            el.draggable = !!row.drags;
            if (this._late) { this._late = false; this.render(); }
            this.select(row.key, { focus: true });
            if (changed) this.options.onRename(row, value);
        };
        input.addEventListener('blur', () => end(true));
        input.addEventListener('keydown', event => {
            event.stopPropagation();
            if (event.key === 'Enter') end(true);
            else if (event.key === 'Escape') end(false);
        });
    }

    // === Events =============================================================
    // The rows are drawn again at every change: the listeners are on the tree.

    _listen() {
        const rowAt = event => {
            const el = event.target.closest('.sb-tree-row');
            return el ? this.rowOf(el.dataset.key) : null;
        };
        const on = (type, listener) => this.element.addEventListener(type, listener);
        on('click', event => {
            const row = rowAt(event);
            if (!row || event.target.closest('.sb-tree-rename')) return;
            this.select(row.key, { focus: true });
            const more = event.target.closest('.sb-tree-more');
            if (more) {
                const box = more.getBoundingClientRect();
                this.openMenu(row, { x: box.left, y: box.bottom });
            } else if (typeof row.open === 'boolean' && event.detail < 2) this.toggle(row);
        });
        on('dblclick', event => {
            const row = rowAt(event);
            if (row && typeof row.open !== 'boolean' && !event.target.closest('.sb-tree-rename, .sb-tree-more')) this.options.onOpen(row);
        });
        on('contextmenu', event => {
            event.preventDefault();
            const row = rowAt(event);
            if (!row) return;
            this.select(row.key, { focus: true });
            this.openMenu(row, { x: event.clientX, y: event.clientY });
        });
        on('keydown', event => this._onKey(event));

        on('dragstart', event => {
            this._dragged = rowAt(event);
            if (!this._dragged) return;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', this._dragged.label);
        });
        on('dragover', event => {
            const row = this._dropTarget(rowAt(event));
            this._markDrop(row);
            if (row) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; }
        });
        on('dragleave', event => { if (!this.element.contains(event.relatedTarget)) this._markDrop(null); });
        on('dragend', () => { this._dragged = null; this._markDrop(null); });
        on('drop', event => {
            const row = this._dropTarget(rowAt(event));
            const dragged = this._dragged;
            this._dragged = null;
            this._markDrop(null);
            if (!row) return;
            event.preventDefault();
            this.options.onDrop(dragged, row);
        });
    }

    _dropTarget(row) {
        return row && this._dragged && row.key !== this._dragged.key && this.options.canDrop(this._dragged, row) ? row : null;
    }

    _markDrop(row) {
        for (const el of this.element.querySelectorAll('.sb-tree-row')) el.classList.toggle('drop', !!row && el.dataset.key === row.key);
    }

    // One row takes the focus of the Tab key: the selected one, or the first.
    _setTabStop() {
        const rows = [...this.element.querySelectorAll('.sb-tree-row')];
        const stop = rows.find(el => el.dataset.key === this.selected) || rows[0];
        for (const el of rows) el.tabIndex = el === stop ? 0 : -1;
    }

    focus() {
        const row = this.rowOf(this.selected) || this.rows.find(other => !other.note);
        if (row) this.select(row.key, { focus: true });
    }

    _onKey(event) {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const el = event.target.closest('.sb-tree-row');
        const row = el ? this.rowOf(el.dataset.key) : null;
        if (!row) return;
        const rows = this.rows.filter(other => !other.note);
        const index = rows.indexOf(row);
        const opens = typeof row.open === 'boolean';
        let target = null;
        switch (event.key) {
            case 'ArrowDown': target = rows[index + 1]; break;
            case 'ArrowUp': target = rows[index - 1]; break;
            case 'Home': target = rows[0]; break;
            case 'End': target = rows[rows.length - 1]; break;
            case 'ArrowRight':
                if (opens && !row.open) this.toggle(row);
                else if (opens) target = rows[index + 1];
                break;
            case 'ArrowLeft':
                if (opens && row.open) this.toggle(row);
                else target = rows.slice(0, index).reverse().find(other => other.depth < row.depth);
                break;
            case 'Enter':
                if (opens) this.toggle(row);
                else this.options.onOpen(row);
                break;
            case 'F2': this.rename(row); break;
            case 'Delete': this.options.onDelete(row); break;
            case 'F10':
                if (!event.shiftKey) return;
                // falls through
            case 'ContextMenu': {
                const box = el.getBoundingClientRect();
                this.openMenu(row, { x: box.left + 24, y: box.bottom });
                break;
            }
            default: return;
        }
        event.preventDefault();
        if (target) this.select(target.key, { focus: true });
    }

    // Closes everything, but for the roots.
    collapseAll() {
        for (const row of this.options.rows()) if (typeof row.open === 'boolean' && row.open && row.depth > 0) this.setOpen(row.key, false, row.openByDefault !== false);
        this.render();
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { SidebarTree };
