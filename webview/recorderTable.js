/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === A table of many rows ===
//
// Only the rows on screen are in the page: a recording can hold 50 000 of them. The rows
// have one height. A column is { id, label, width, value(row), text(row), number, title, bar }:
// `value` sorts, `text` is shown, `bar` ({ left, width }, in percent) draws a bar instead.

const REC_ROW = 22;

class RecorderTable {
    constructor(host, { onSelect, onOpen }) {
        this.host = host;
        this.onSelect = onSelect;
        this.onOpen = onOpen;
        this.columns = [];
        this.rows = [];
        this.sort = null;        // { id, down }
        this.selected = null;    // the key of a row
        this.keyOf = row => row;
        host.tabIndex = 0;
        host.setAttribute('role', 'grid');
        const make = className => { const element = document.createElement('div'); element.className = className; host.appendChild(element); return element; };
        this.head = make('rec-row rec-head');
        this.space = make('rec-space');
        this.empty = make('placeholder-text rec-empty');
        host.addEventListener('scroll', () => this.draw());
        new ResizeObserver(() => this.draw()).observe(host);
        this.head.addEventListener('click', event => {
            const cell = event.target.closest('[data-column]');
            if (cell) this.sortBy(cell.dataset.column);
        });
        // The rows are drawn again by the first click: a "dblclick" would not find its row.
        this.space.addEventListener('click', event => this._pick(event, row => (event.detail === 2 ? this.onOpen(row) : this.select(this.keyOf(row)))));
        host.addEventListener('keydown', event => this._onKey(event));
    }

    _pick(event, action) {
        const element = event.target.closest('[data-index]');
        if (element && this.shown[element.dataset.index]) action(this.shown[element.dataset.index]);
    }

    // `rows` in their own order; the sort of the header applies to them.
    show({ columns, rows, keyOf, sort, empty }) {
        if (columns !== this.columns) {
            this.columns = columns;
            this.sort = sort || null;
            this.selected = null;
            this.host.scrollTop = 0;
            this.host.scrollLeft = 0;
            this.host.style.setProperty('--rec-columns', columns.map(c => c.width).join(' '));
            // Each row is a grid of its own: they line up because they all have this width, and not
            // the one of their text.
            const least = columns.reduce((sum, c) => sum + Number(/\d+/.exec(c.width)[0]), 0);
            this.host.style.setProperty('--rec-least', `${least}px`);
        }
        this.rows = rows;
        this.keyOf = keyOf;
        this.empty.textContent = rows.length ? '' : empty || '';
        this._drawHead();
        this._order();
    }

    sortBy(id) {
        const column = this.columns.find(c => c.id === id);
        if (!column || !column.value) return;
        const down = this.sort && this.sort.id === id ? !this.sort.down : !!column.number;
        this.sort = { id, down };
        this._drawHead();
        this._order();
    }

    _order() {
        const column = this.sort && this.columns.find(c => c.id === this.sort.id);
        // At the bottom of a list that grows, the last rows stay in sight.
        const atEnd = this.shown && this.shown.length > 0 && this.host.scrollTop > 0 && this.host.scrollTop + this.host.clientHeight >= this.host.scrollHeight - REC_ROW;
        this.shown = column ? RecorderTable.sorted(this.rows, column, this.sort.down) : this.rows;
        // The rows of before would keep the scroll further than the new ones go.
        this.space.textContent = '';
        this.space.style.height = `${this.shown.length * REC_ROW}px`;
        if (atEnd) this.host.scrollTop = this.host.scrollHeight;
        this.draw();
    }

    static sorted(rows, { value, number }, down) {
        const sign = down ? -1 : 1;
        return rows.map(row => [value(row), row])
            .sort(([a], [b]) => sign * (number ? a - b : String(a).localeCompare(String(b))))
            .map(([, row]) => row);
    }

    _drawHead() {
        this.head.textContent = '';
        for (const column of this.columns) {
            const cell = document.createElement('button');
            const sorted = this.sort && this.sort.id === column.id;
            cell.type = 'button';
            cell.tabIndex = -1;
            cell.className = `rec-cell${column.number ? ' number' : ''}`;
            cell.dataset.column = column.id;
            cell.textContent = `${column.label}${sorted ? (this.sort.down ? ' ↓' : ' ↑') : ''}`;
            if (column.title) cell.title = column.title;
            this.head.appendChild(cell);
        }
    }

    draw() {
        if (!this.shown || !this.host.clientHeight) return;
        const from = Math.max(0, Math.floor(this.host.scrollTop / REC_ROW) - 5);
        const to = Math.min(this.shown.length, from + Math.ceil(this.host.clientHeight / REC_ROW) + 12);
        const drawn = document.createDocumentFragment();
        for (let index = from; index < to; index++) drawn.appendChild(this._row(this.shown[index], index));
        this.space.textContent = '';
        this.space.appendChild(drawn);
    }

    _row(row, index) {
        const element = document.createElement('div');
        element.className = `rec-row${this.keyOf(row) === this.selected ? ' active' : ''}${row.result === 'error' || row.result === 'aborted' ? ' failed' : ''}`;
        element.style.top = `${index * REC_ROW}px`;
        element.dataset.index = index;
        element.setAttribute('role', 'row');
        for (const column of this.columns) {
            const cell = document.createElement('span');
            cell.className = `rec-cell${column.number ? ' number' : ''}${column.code ? ' code' : ''}`;
            if (column.bar) {
                const { left, width } = column.bar(row);
                const bar = document.createElement('i');
                bar.className = 'rec-bar';
                bar.style.left = `${left}%`;
                bar.style.width = `max(2px, ${width}%)`;
                cell.appendChild(bar);
            }
            if (column.text) cell.appendChild(document.createTextNode(String(column.text(row) ?? '').slice(0, 400)));
            element.appendChild(cell);
        }
        return element;
    }

    select(key) {
        this.selected = key;
        const index = this.shown.findIndex(row => this.keyOf(row) === key);
        // Before the scroll: what is said of the row takes room from the table.
        this.onSelect(index < 0 ? null : this.shown[index]);
        if (index >= 0) {
            const top = index * REC_ROW, view = this.host.clientHeight - REC_ROW;
            if (top < this.host.scrollTop) this.host.scrollTop = top;
            else if (top + REC_ROW > this.host.scrollTop + view) this.host.scrollTop = top + REC_ROW - view;
        }
        this.draw();
    }

    _onKey(event) {
        const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 15, PageUp: -15, Home: -Infinity, End: Infinity }[event.key];
        const at = this.shown.findIndex(row => this.keyOf(row) === this.selected);
        if (event.key === 'Enter' && at >= 0) this.onOpen(this.shown[at]);
        else if (step && this.shown.length) this.select(this.keyOf(this.shown[Math.min(this.shown.length - 1, Math.max(0, at < 0 && step < 2 ? 0 : at + step))]));
        else return;
        event.preventDefault();
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = RecorderTable;
}
