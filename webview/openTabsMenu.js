/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The list under the Query and Explorer tabs =============================
// What is open, one under the other: "New" on top, then the last used first -
// the one on screen, marked, then the one before it. Two lines each: what it is,
// then enough to recognize it. A long list gets a filter; the keyboard does it all.
//
// `source` says what to show and what to do:
//   list()      -> [{ id, active, name, marker, extract, folder, status, database, title, search }]
//   newLabel, newDatabase(), findLabel
//   clean()     -> { count, label, title } or null (the button under the list)
//   onPick(id), onNew(), onClose(id), onClean()

// A list gets a filter from this many.
const OPEN_TABS_FILTER_FROM = 8;

class OpenTabsMenu {
    constructor(element, button, source) {
        this.element = element;
        this.button = button;
        this.source = source;
        this.filter = '';

        element.addEventListener('click', (e) => {
            // The list is drawn again under the click: the document must not take it for one outside.
            e.stopPropagation();
            const close = e.target.closest('[data-qtab-close]');
            if (close) { source.onClose(Number(close.dataset.qtabClose)); return; }
            if (e.target.closest('[data-qtab-add]')) { this.close(); source.onNew(); return; }
            if (e.target.closest('[data-qtab-clean]')) { source.onClean(); return; }
            const item = e.target.closest('.query-tabs-dropdown-item');
            if (item) { this.close(); source.onPick(Number(item.dataset.qtabId)); }
        });
        element.addEventListener('input', (e) => {
            if (!e.target.classList.contains('qtab-filter')) return;
            this.filter = e.target.value;
            this._applyFilter();
        });
        // A middle click closes, like on the tabs of VS Code.
        element.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
        element.addEventListener('auxclick', (e) => {
            const item = e.target.closest('.query-tabs-dropdown-item');
            if (item && e.button === 1) source.onClose(Number(item.dataset.qtabId));
        });
        element.addEventListener('keydown', (e) => this._onKey(e));
    }

    get isOpen() {
        return this.element.classList.contains('visible');
    }

    open() {
        this.filter = '';
        this.render();
        this.element.classList.add('visible');
        // The keyboard is in the list at once: on the filter, or on the one used just before.
        this._first('.qtab-filter', '.query-tabs-dropdown-item:not(.active)', '.query-tabs-dropdown-add').focus();
    }

    close() {
        this.element.classList.remove('visible');
    }

    _first(...selectors) {
        for (const selector of selectors) {
            const found = this.element.querySelector(selector);
            if (found) return found;
        }
        return null;
    }

    render() {
        const e = OpenTabsMenu.escape;
        const focused = this.element.contains(document.activeElement) ? document.activeElement : null;
        const focusedId = focused && focused.dataset.qtabId;
        const wasFiltering = focused && focused.classList.contains('qtab-filter');
        this.items = this.source.list();
        const filterable = this.items.length >= OPEN_TABS_FILTER_FROM;
        if (!filterable) this.filter = '';
        const database = this.source.newDatabase();
        const clean = this.source.clean();

        this.element.innerHTML = `<button type="button" class="query-tabs-dropdown-add" data-qtab-add="1"><i class="codicon codicon-add"></i><span>${e(this.source.newLabel)}</span>`
            + (database ? `<span class="qtab-db" title="Database it opens on">${e(database)}</span>` : '') + '</button>'
            + (filterable ? `<input type="text" class="qtab-filter" placeholder="${e(this.source.findLabel)}" aria-label="${e(this.source.findLabel)}" spellcheck="false" value="${e(this.filter)}">` : '')
            + `<div class="qtab-list">${this.items.map(item => OpenTabsMenu.itemHtml(item)).join('')}</div>`
            + (clean ? `<button type="button" class="query-tabs-dropdown-clean" data-qtab-clean="1" title="${e(clean.title)}">${e(clean.label)} (${clean.count})</button>` : '');
        this._applyFilter();

        if (focusedId) (this._first(`[data-qtab-id="${focusedId}"]`, '.query-tabs-dropdown-item:not(.active)', '.query-tabs-dropdown-add')).focus();
        else if (wasFiltering && filterable) this._first('.qtab-filter').focus();
    }

    // `marker` is markup of the page's own (a dot, an icon); everything else is text.
    static itemHtml(item) {
        const e = OpenTabsMenu.escape;
        return `<div class="query-tabs-dropdown-item${item.active ? ' active' : ''}" data-qtab-id="${item.id}" role="menuitemradio" aria-checked="${!!item.active}" tabindex="-1" title="${e(item.title)}">`
            + (item.marker || '')
            + `<span class="qtab-text"><span class="qtab-name">${e(item.name)}</span>`
            + (item.extract ? `<span class="qtab-extract${item.plain ? ' plain' : ''}">${e(item.extract)}</span>` : '')
            + '</span>'
            + (item.status ? `<span class="qtab-status ${e(item.status)}">${e(item.status)}</span>` : '')
            + `<span class="qtab-db" title="Its database">${e(item.database)}</span>`
            + `<button type="button" class="qtab-close" data-qtab-close="${item.id}" tabindex="-1" title="Close (Delete, or a middle click)" aria-label="Close"><i class="codicon codicon-close"></i></button>`
            + '</div>';
    }

    _applyFilter() {
        const words = this.filter.toLowerCase().split(/\s+/).filter(Boolean);
        this.element.querySelectorAll('.query-tabs-dropdown-item').forEach((node, i) => {
            const item = this.items[i];
            const text = `${item.name} ${item.database || ''} ${item.search || ''}`.toLowerCase();
            node.hidden = !words.every(word => text.includes(word));
        });
    }

    _onKey(event) {
        const stops = [...this.element.querySelectorAll('.query-tabs-dropdown-add, .qtab-filter, .query-tabs-dropdown-item:not([hidden]), .query-tabs-dropdown-clean')];
        const index = stops.indexOf(document.activeElement);
        const item = document.activeElement.closest('.query-tabs-dropdown-item');
        const inFilter = document.activeElement.classList.contains('qtab-filter');
        switch (event.key) {
            case 'ArrowDown': stops[(index + 1) % stops.length].focus(); break;
            case 'ArrowUp': stops[(index - 1 + stops.length) % stops.length].focus(); break;
            case 'Enter': {
                const target = item || (inFilter && stops.find(stop => stop.dataset.qtabId));
                if (!target) return; // a button: its own click
                target.click();
                break;
            }
            case 'Delete':
                if (!item) return;
                this.source.onClose(Number(item.dataset.qtabId));
                break;
            case 'Escape':
                this.close();
                this.button.focus();
                break;
            default: return;
        }
        event.preventDefault();
        event.stopPropagation();
    }

    static escape(text) {
        if (text === null || text === undefined) return '';
        return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    }
}

// Allow unit tests to require() this file; in the webview `module` is undefined.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { OpenTabsMenu };
}
