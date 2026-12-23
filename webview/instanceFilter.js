/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The filter of a folder of the instance tree ============================
// The "Filter Settings" of SSMS: conditions on the name, the schema and the
// dates of the objects of one folder. A filter is { name: { op, value }, ... },
// with only the conditions that say something; null when there is none.

const INSTANCE_TEXT_OPERATORS = [['contains', 'contains'], ['excludes', 'does not contain'], ['starts', 'starts with'], ['equals', 'equals']];
const INSTANCE_DATE_OPERATORS = [['since', 'on or after'], ['before', 'before'], ['on', 'on'], ['between', 'between']];

const INSTANCE_FILTER_FIELDS = [
    { id: 'name', label: 'Name', type: 'text', of: object => object.object_name },
    { id: 'schema', label: 'Schema', type: 'text', of: object => object.schema_name },
    { id: 'created', label: 'Creation date', type: 'date', of: object => object.create_date },
    { id: 'modified', label: 'Modification date', type: 'date', of: object => object.modify_date }
];

const InstanceFilter = {
    operatorsOf: field => (field.type === 'date' ? INSTANCE_DATE_OPERATORS : INSTANCE_TEXT_OPERATORS),

    // "Audit, Log": any of them.
    _words: text => String(text || '').toLowerCase().split(',').map(word => word.trim()).filter(Boolean),

    // The day on the server's clock: the driver gives its local time as UTC.
    _day(date) {
        if (!date) return '';
        return (date instanceof Date ? date.toISOString() : String(date)).slice(0, 10);
    },

    // Without the conditions that are empty; null when nothing is left.
    clean(filter) {
        const kept = {};
        for (const { id, type } of INSTANCE_FILTER_FIELDS) {
            const condition = filter && filter[id];
            if (!condition) continue;
            if (type === 'text' ? InstanceFilter._words(condition.value).length : condition.value || (condition.op === 'between' && condition.to)) kept[id] = condition;
        }
        return Object.keys(kept).length ? kept : null;
    },

    _holds(field, condition, object) {
        if (field.type === 'text') {
            const text = String(field.of(object) || '').toLowerCase();
            const words = InstanceFilter._words(condition.value);
            switch (condition.op) {
                case 'excludes': return !words.some(word => text.includes(word));
                case 'starts': return words.some(word => text.startsWith(word));
                case 'equals': return words.includes(text);
                default: return words.some(word => text.includes(word));
            }
        }
        const day = InstanceFilter._day(field.of(object));
        if (!day) return false;
        switch (condition.op) {
            case 'before': return day < condition.value;
            case 'on': return day === condition.value;
            // One end left empty is an open end.
            case 'between': return (!condition.value || day >= condition.value) && (!condition.to || day <= condition.to);
            default: return day >= condition.value;
        }
    },

    matches(filter, object) {
        return !filter || INSTANCE_FILTER_FIELDS.every(field => !filter[field.id] || InstanceFilter._holds(field, filter[field.id], object));
    },

    // "schema equals Sales, HR and name does not contain tmp"
    describe(filter) {
        return INSTANCE_FILTER_FIELDS.filter(field => filter && filter[field.id]).map(field => {
            const { op, value, to } = filter[field.id];
            const word = InstanceFilter.operatorsOf(field).find(([id]) => id === op)[1];
            const text = op === 'between' ? `${value || '…'} and ${to || '…'}` : value;
            return `${field.label.toLowerCase()} ${word} ${text}`;
        }).join(' and ');
    }
};

// === The dialog =============================================================

class InstanceFilterDialog {
    // objects: what the folder holds, to count while the conditions are typed.
    // fields: the ids that make sense for it (a database only has a name).
    open({ title, filter, objects, fields = INSTANCE_FILTER_FIELDS.map(field => field.id), onApply }) {
        this.close();
        this._objects = objects;
        this._onApply = onApply;
        this._fields = INSTANCE_FILTER_FIELDS.filter(field => fields.includes(field.id));
        this._returnFocus = document.activeElement;
        const make = (tag, className, props = {}, ...children) => {
            const el = Object.assign(document.createElement(tag), props);
            if (className) el.className = className;
            el.append(...children);
            return el;
        };
        const button = (label, className, onclick) => make('button', className, { type: 'button', textContent: label, onclick });

        const grid = make('div', 'instance-filter-grid');
        for (const field of this._fields) {
            const condition = (filter && filter[field.id]) || {};
            const op = make('select', '', { ariaLabel: `${field.label}: condition` }, ...InstanceFilter.operatorsOf(field).map(([value, label]) => new Option(label, value)));
            if (condition.op) op.value = condition.op;
            op.dataset.op = field.id;
            const input = (part, label) => {
                const el = make('input', '', { type: field.type, value: condition[part] || '', ariaLabel: label, spellcheck: false });
                if (field.type === 'text') el.placeholder = this._example(field);
                el.dataset[part] = field.id;
                return el;
            };
            const values = make('div', 'instance-filter-values', {}, input('value', field.label));
            if (field.type === 'date') values.append(make('span', '', { textContent: 'and' }), input('to', `${field.label}: until`));
            grid.append(make('span', 'instance-filter-label', { textContent: field.label }), op, values);
        }

        this._count = make('span', 'instance-filter-count', { role: 'status' });
        const close = button('×', 'modal-close', () => this.close());
        close.setAttribute('aria-label', 'Close');
        const box = make('div', 'modal-dialog instance-filter-dialog', {},
            make('div', 'modal-header', {}, make('h3', '', { id: 'instanceFilterTitle', textContent: title }), close),
            make('div', 'modal-body', {}, grid, make('p', 'instance-filter-hint', { textContent: 'Every condition has to hold. Several values, separated by commas: any of them.' })),
            make('div', 'modal-footer', {}, this._count, button('Clear', 'btn-secondary', () => this._clear()), button('Cancel', 'btn-secondary', () => this.close()), button('OK', 'btn-primary', () => this._apply())));
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-labelledby', 'instanceFilterTitle');
        this._box = box;
        this.overlay = make('div', 'modal-overlay instance-filter-overlay', {}, box);
        this.overlay.addEventListener('mousedown', event => { if (event.target === this.overlay) this.close(); });
        this.overlay.addEventListener('keydown', event => this._onKey(event));
        box.addEventListener('input', () => this._update());
        document.body.appendChild(this.overlay);
        this._update();
        box.querySelector('input').focus();
    }

    close() {
        if (!this.overlay) return;
        this.overlay.remove();
        this.overlay = null;
        if (this._returnFocus && this._returnFocus.isConnected) this._returnFocus.focus();
    }

    // The schemas that are there, rather than an example that is not.
    _example(field) {
        if (field.id !== 'schema') return '';
        return [...new Set(this._objects.map(field.of))].slice(0, 4).join(', ');
    }

    _read() {
        const filter = {};
        for (const { id, type } of this._fields) {
            const get = part => this._box.querySelector(`[data-${part}="${id}"]`).value.trim();
            filter[id] = { op: get('op'), value: get('value') };
            if (type === 'date' && filter[id].op === 'between') filter[id].to = get('to');
        }
        return InstanceFilter.clean(filter);
    }

    _update() {
        for (const { id, type } of this._fields) {
            if (type !== 'date') continue;
            const to = this._box.querySelector(`[data-to="${id}"]`);
            to.hidden = to.previousSibling.hidden = this._box.querySelector(`[data-op="${id}"]`).value !== 'between';
        }
        const filter = this._read();
        this._count.textContent = `${this._objects.filter(object => InstanceFilter.matches(filter, object)).length} of ${this._objects.length}`;
    }

    _clear() {
        this._box.querySelectorAll('input').forEach(input => { input.value = ''; });
        this._update();
        this._box.querySelector('input').focus();
    }

    _apply() {
        const filter = this._read();
        this.close();
        this._onApply(filter);
    }

    _onKey(event) {
        if (event.key === 'Escape') { event.stopPropagation(); this.close(); return; }
        if (event.key === 'Enter' && event.target.tagName !== 'BUTTON') { event.preventDefault(); this._apply(); return; }
        if (event.key !== 'Tab') return;
        const stops = [...this._box.querySelectorAll('button, select, input')].filter(el => !el.hidden);
        const edge = event.shiftKey ? stops[0] : stops[stops.length - 1];
        if (document.activeElement !== edge) return;
        event.preventDefault();
        (event.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { InstanceFilter, InstanceFilterDialog, INSTANCE_FILTER_FIELDS };
}
