/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === Data Browser helpers ===================================================

function dbEscape(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
}

const DB_STRING_TYPES = new Set(['char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext', 'sysname']);

// === Input masks ============================================================
// A cell is kept to the shape its SQL type accepts while it is typed: digits
// for an integer, yyyy-mm-dd for a date, 0x hex for binary. The mask guides
// the typing only; the extension validates the value again when the script is
// generated (database/dataBrowser.js).

const DB_INTEGER_DIGITS = { bigint: 19, int: 10, smallint: 5, tinyint: 3 };
const DB_MONEY_SPECS = { money: { precision: 19, scale: 4 }, smallmoney: { precision: 10, scale: 4 } };
const DB_NUMERIC_INPUTS = new Set(['integer', 'decimal', 'float', 'bit', 'date', 'time', 'datetime', 'datetimeoffset']);

function dbColumnType(column) {
    const text = String(column && (column.baseType || column.type) || '').trim().toLowerCase();
    const match = /^[a-z_][a-z0-9_]*/.exec(text);
    return match ? match[0] : text;
}

// The arguments of the type: 'decimal(18,2)' -> ['18', '2']. Read from the
// system type when it is given: an alias type's name carries none.
function dbTypeArguments(column) {
    const match = /\(([^)]*)\)/.exec(String(column && (column.storageType || column.type) || ''));
    return match ? match[1].split(',').map(part => part.trim()) : [];
}

function dbTypeNumber(column, index, fallback) {
    const arg = dbTypeArguments(column)[index];
    return arg !== undefined && /^\d+$/.test(arg) ? Number(arg) : fallback;
}

// What the cell of a column accepts while it is typed, or null for free text.
function dbMaskForColumn(column) {
    if (!column) return null;
    const type = dbColumnType(column);
    const declared = String(column.type || '');
    if (DB_STRING_TYPES.has(type)) {
        if (type === 'sysname') return { kind: 'text', maxLength: 128 };
        if (type === 'text' || type === 'ntext') return null;
        const arg = dbTypeArguments(column)[0];
        if (arg === undefined || !/^\d+$/.test(arg)) return null;
        return { kind: 'text', maxLength: Number(arg) };
    }
    if (Object.prototype.hasOwnProperty.call(DB_INTEGER_DIGITS, type)) {
        return {
            kind: 'integer',
            signed: type !== 'tinyint',
            maxDigits: DB_INTEGER_DIGITS[type],
            hint: type === 'tinyint' ? '0 to 255' : type + ' whole number'
        };
    }
    if (type === 'decimal' || type === 'numeric') {
        const precision = dbTypeNumber(column, 0, 18);
        const scale = dbTypeNumber(column, 1, 0);
        return { kind: 'decimal', scale, intDigits: Math.max(0, precision - scale), hint: declared || type };
    }
    if (Object.prototype.hasOwnProperty.call(DB_MONEY_SPECS, type)) {
        const spec = DB_MONEY_SPECS[type];
        return { kind: 'decimal', scale: spec.scale, intDigits: spec.precision - spec.scale, hint: declared || type };
    }
    if (type === 'float' || type === 'real') return { kind: 'float', hint: 'A number, such as 12.5 or 1e-3' };
    if (type === 'bit') return { kind: 'bit', hint: '0 or 1' };
    if (type === 'date') return { kind: 'date', hint: 'yyyy-mm-dd' };
    if (type === 'time') {
        const scale = dbTypeNumber(column, 0, 7);
        return { kind: 'time', scale, hint: 'hh:mm:ss' + (scale > 0 ? '.fff' : '') };
    }
    if (type === 'datetime' || type === 'datetime2' || type === 'smalldatetime') {
        const scale = type === 'datetime' ? 3 : type === 'smalldatetime' ? 0 : dbTypeNumber(column, 0, 7);
        return { kind: 'datetime', scale, hint: 'yyyy-mm-ddThh:mm:ss' + (scale > 0 ? '.fff' : '') };
    }
    if (type === 'datetimeoffset') {
        const scale = dbTypeNumber(column, 0, 7);
        return { kind: 'datetimeoffset', scale, hint: 'yyyy-mm-ddThh:mm:ss' + (scale > 0 ? '.fff' : '') + '+hh:mm' };
    }
    if (type === 'uniqueidentifier') return { kind: 'guid', hint: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' };
    if (type === 'binary' || type === 'varbinary' || type === 'image') {
        let maxBytes = null;
        if (type !== 'image') {
            const arg = dbTypeArguments(column)[0];
            if (arg !== undefined && /^\d+$/.test(arg)) maxBytes = Number(arg);
        }
        return { kind: 'hex', maxBytes, hint: maxBytes === null ? '0x hex digits' : '0x hex digits (up to ' + maxBytes + ' bytes)' };
    }
    return null;
}

function dbDateFromDigits(digits) {
    let out = digits.slice(0, 4);
    if (digits.length > 4) out += '-' + digits.slice(4, 6);
    if (digits.length > 6) out += '-' + digits.slice(6, 8);
    return out;
}

function dbDateTimeFromDigits(digits, scale) {
    let out = dbDateFromDigits(digits);
    if (digits.length > 8) out += 'T' + digits.slice(8, 10);
    if (digits.length > 10) out += ':' + digits.slice(10, 12);
    if (digits.length > 12) out += ':' + digits.slice(12, 14);
    if (digits.length > 14) out += '.' + digits.slice(14, 14 + scale);
    return out;
}

function dbDateTimeOffsetFromText(text, scale) {
    const baseMax = 14 + scale;
    let digits = '';
    let offset = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (digits.length >= 14 && (ch === '+' || ch === '-' || ch === 'Z' || ch === 'z')) {
            offset = text.slice(i);
            break;
        }
        if (digits.length >= baseMax) {
            offset += ch;
            continue;
        }
        if (ch >= '0' && ch <= '9') digits += ch;
    }
    let out = dbDateTimeFromDigits(digits, scale);
    const trimmed = offset.trim();
    if (/z/i.test(trimmed)) {
        out += 'Z';
    } else {
        const sign = /[+-]/.exec(trimmed);
        if (sign) {
            const od = trimmed.slice(sign.index + 1).replace(/\D/g, '').slice(0, 4);
            out += sign[0] + od.slice(0, 2);
            if (od.length > 2) out += ':' + od.slice(2, 4);
        }
    }
    return out;
}

// Keeps typed text to the mask: a character the mask rejects is dropped, and
// the separators a date, a time or a GUID needs are inserted as digits come.
function dbApplyMask(mask, value) {
    const text = String(value == null ? '' : value);
    if (!mask) return text;
    switch (mask.kind) {
        case 'text':
            return mask.maxLength == null ? text : Array.from(text).slice(0, mask.maxLength).join('');
        case 'integer': {
            const negative = !!mask.signed && /^\s*-/.test(text);
            const digits = text.replace(/\D/g, '').slice(0, mask.maxDigits);
            return (negative ? '-' : '') + digits;
        }
        case 'decimal': {
            const negative = /^\s*-/.test(text);
            const body = text.replace(/^\s*-/, '');
            const dot = body.indexOf('.');
            const whole = (dot === -1 ? body : body.slice(0, dot)).replace(/\D/g, '').slice(0, mask.intDigits);
            const hasDot = mask.scale > 0 && dot !== -1;
            const fraction = hasDot ? body.slice(dot + 1).replace(/\D/g, '').slice(0, mask.scale) : '';
            return (negative ? '-' : '') + whole + (hasDot ? '.' + fraction : '');
        }
        case 'float': {
            const negative = /^\s*-/.test(text);
            const body = text.replace(/^\s*-/, '');
            const eIndex = body.search(/[eE]/);
            const mantissaText = eIndex === -1 ? body : body.slice(0, eIndex);
            let dot = false;
            let mantissa = '';
            for (const ch of mantissaText) {
                if (ch >= '0' && ch <= '9') mantissa += ch;
                else if (ch === '.' && !dot) { dot = true; mantissa += ch; }
            }
            let out = (negative ? '-' : '') + mantissa;
            if (eIndex === -1) return out;
            let sign = '';
            let exponent = '';
            for (const ch of body.slice(eIndex + 1)) {
                if ((ch === '+' || ch === '-') && sign === '' && exponent === '') sign = ch;
                else if (ch >= '0' && ch <= '9') exponent += ch;
            }
            return out + 'e' + sign + exponent;
        }
        case 'bit': {
            const trimmed = text.trim();
            if (/^true$/i.test(trimmed)) return '1';
            if (/^false$/i.test(trimmed)) return '0';
            const match = /^[01]/.exec(trimmed);
            return match ? match[0] : '';
        }
        case 'date':
            return dbDateFromDigits(text.replace(/\D/g, '').slice(0, 8));
        case 'time': {
            const digits = text.replace(/\D/g, '').slice(0, 6 + mask.scale);
            let out = digits.slice(0, 2);
            if (digits.length > 2) out += ':' + digits.slice(2, 4);
            if (digits.length > 4) out += ':' + digits.slice(4, 6);
            if (digits.length > 6) out += '.' + digits.slice(6, 6 + mask.scale);
            return out;
        }
        case 'datetime':
            return dbDateTimeFromDigits(text.replace(/\D/g, '').slice(0, 14 + mask.scale), mask.scale);
        case 'datetimeoffset':
            return dbDateTimeOffsetFromText(text, mask.scale);
        case 'guid': {
            const hex = text.replace(/[^0-9a-fA-F]/g, '').slice(0, 32);
            let out = hex.slice(0, 8);
            if (hex.length > 8) out += '-' + hex.slice(8, 12);
            if (hex.length > 12) out += '-' + hex.slice(12, 16);
            if (hex.length > 16) out += '-' + hex.slice(16, 20);
            if (hex.length > 20) out += '-' + hex.slice(20, 32);
            return out;
        }
        case 'hex': {
            // A lone 0 may be the start of a typed "0x": left as it is.
            if (text.trim() === '0') return '0';
            const prefixed = /^\s*0[xX]/.test(text);
            let digits = text.replace(/^\s*0[xX]/, '').replace(/[^0-9a-fA-F]/g, '');
            if (mask.maxBytes != null) digits = digits.slice(0, mask.maxBytes * 2);
            if (digits === '' && !prefixed) return '';
            return '0x' + digits;
        }
        default:
            return text;
    }
}

// What is left of a text once the separators a mask inserts or moves are
// taken out: what the user typed.
function dbSignificant(mask, text) {
    if (mask.kind === 'text') return text;
    if (mask.kind === 'date' || mask.kind === 'time' || mask.kind === 'datetime' || mask.kind === 'datetimeoffset') {
        return text.replace(/\D/g, '');
    }
    return text.replace(/[^0-9a-zA-Z]/g, '');
}

// What the field shows after an edit, and where the caret goes. `raw` and
// `caret` are the field as the edit left it, `previous` what it showed before.
// An insertion that would push characters already typed off the end of a full
// field is refused.
function dbMaskEdit(mask, raw, caret, previous) {
    const tail = raw.slice(caret);
    const value = dbApplyMask(mask, raw);
    if (!dbSignificant(mask, value).endsWith(dbSignificant(mask, tail))) {
        return { value: previous, caret: Math.max(0, previous.length - tail.length) };
    }
    if (!tail) return { value, caret: value.length };
    return { value, caret: Math.min(value.length, dbApplyMask(mask, raw.slice(0, caret)).length) };
}

// The Data Browser tab: a spreadsheet-like view of one table or view. Rows
// are read a page at a time and searched on the server; edits are staged in
// the page (changed cells, rows marked for deletion, new rows) and never sent
// as SQL. Generate SQL asks the extension for the script these changes
// produce and shows it for copy or opening in a query tab: nothing here runs.
// The columns whose text can have several lines.
const DB_TEXT_TYPE = /^(?:n?(?:var)?char|n?text|xml|sysname)\b/i;

class DataBrowserManager {
    constructor() {
        const byId = id => document.getElementById(id);
        this.el = {
            newTable: byId('dbNewTable'),
            designTable: byId('dbDesignTable'),
            importCsv: byId('dbImportCsv'),
            tableTitle: byId('dbTableTitle'),
            tableMeta: byId('dbTableMeta'),
            searchInput: byId('dbSearchInput'),
            refreshData: byId('dbRefreshData'),
            addRow: byId('dbAddRow'),
            deleteRows: byId('dbDeleteRows'),
            revert: byId('dbRevert'),
            generateSql: byId('dbGenerateSql'),
            readOnlyNotice: byId('dbReadOnlyNotice'),
            prevPage: byId('dbPrevPage'),
            nextPage: byId('dbNextPage'),
            pageInfo: byId('dbPageInfo'),
            footer: byId('dbFooter'),
            status: byId('dbStatus'),
            gridWrap: byId('dbGridWrap'),
            grid: byId('dbGrid'),
            gridHead: byId('dbGridHead'),
            gridBody: byId('dbGridBody'),
            empty: byId('dbEmpty'),
            previewModal: byId('dbPreviewModal'),
            previewTitle: byId('dbPreviewTitle'),
            previewSummary: byId('dbPreviewSummary'),
            previewSql: byId('dbPreviewSql'),
            previewError: byId('dbPreviewError'),
            previewCopy: byId('dbPreviewCopy'),
            previewOpenQuery: byId('dbPreviewOpenQuery'),
            previewCancel: byId('dbPreviewCancel'),
            previewClose: byId('dbPreviewClose'),
            importModal: byId('dbImportModal'),
            importTitle: byId('dbImportTitle'),
            importDelimiter: byId('dbImportDelimiter'),
            importHeader: byId('dbImportHeader'),
            importMeta: byId('dbImportMeta'),
            importMapping: byId('dbImportMapping'),
            importPreviewInfo: byId('dbImportPreviewInfo'),
            importPreviewHead: byId('dbImportPreviewHead'),
            importPreviewBody: byId('dbImportPreviewBody'),
            importError: byId('dbImportError'),
            importGenerate: byId('dbImportGenerate'),
            importCancel: byId('dbImportCancel'),
            importClose: byId('dbImportClose')
        };

        this.table = null;            // metadata of the open table/view
        this.rows = [];               // loaded rows of the current page: { id, cells }
        this.loadedById = new Map();
        this.totalRows = 0;
        this.offset = 0;
        this.limit = 100;
        this.search = '';
        this.tableLoading = false;
        this.structureStale = false; // a query changed the schema since the table was read
        this.pending = this.emptyPending();
        this.nextTempId = 1;
        this.selectedRows = new Set();
        this.rowAnchor = null;
        this.active = null;           // { rowId, colIndex }
        this.editor = null;           // { input, rowId, colIndex, column }
        this.requestSeq = 0;
        this.pendingRequest = null;   // { kind, requestId, statusAfter? }
        this.preview = null;          // { script, steps, summary }
        this.previewPayload = null;   // changes (or design) the preview was built from
        this.previewErrorText = '';
        this.importState = null;      // CSV/TXT import dialog: { database, schema, name, fileName, delimiter, hasHeader, headers, columnCount, rowCount, sample, mapping, error }
        this.searchTimer = null;
        this.statusTimer = null;

        this.initEventListeners();
        this.renderToolbar();
        this.renderGrid();
    }

    // === State helpers ======================================================

    emptyPending() {
        return { updates: new Map(), deletes: new Set(), inserts: [] };
    }

    isInserted(rowId) {
        return String(rowId).charAt(0) === 'n';
    }

    findInserted(tempId) {
        return this.pending.inserts.find(insert => insert.tempId === tempId) || null;
    }

    rowExists(rowId) {
        return this.isInserted(rowId) ? !!this.findInserted(rowId) : this.loadedById.has(rowId);
    }

    displayRowIds() {
        const ids = this.rows.map(row => row.id);
        for (const insert of this.pending.inserts) ids.push(insert.tempId);
        return ids;
    }

    changeSummary() {
        let updates = 0;
        for (const cells of this.pending.updates.values()) if (cells.size > 0) updates++;
        return { updates, inserts: this.pending.inserts.length, deletes: this.pending.deletes.size };
    }

    pendingCount() {
        const summary = this.changeSummary();
        return summary.updates + summary.inserts + summary.deletes;
    }

    pendingPayload() {
        const updates = [];
        for (const [rowId, cells] of this.pending.updates.entries()) {
            if (cells.size === 0) continue;
            updates.push({ rowId, cells: [...cells.entries()].map(([column, value]) => ({ column, value })) });
        }
        const inserts = this.pending.inserts.map(insert => ({
            cells: [...insert.cells.entries()].map(([column, value]) => ({ column, value }))
        }));
        return { updates, deletes: [...this.pending.deletes], inserts };
    }

    // === Event wiring =======================================================

    initEventListeners() {
        this.el.newTable.addEventListener('click', () => window.tableDesigner.openNew());
        this.el.designTable.addEventListener('click', () => { if (this.table) window.tableDesigner.openTable(this.table.database || appState.currentDatabase, this.table.schema, this.table.name); });
        this.el.importCsv.addEventListener('click', () => this.pickImportFile());

        this.el.searchInput.addEventListener('input', () => this.onSearchInput());
        this.el.searchInput.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null; }
                this.applySearch();
            } else if (event.key === 'Escape') {
                event.preventDefault();
                this.el.searchInput.value = '';
                this.applySearch();
            }
        });

        this.el.prevPage.addEventListener('click', () => this.goPage(-1));
        this.el.nextPage.addEventListener('click', () => this.goPage(1));
        this.el.refreshData.addEventListener('click', () => this.refreshData());
        this.el.addRow.addEventListener('click', () => this.addRow());
        this.el.deleteRows.addEventListener('click', () => this.deleteSelectedRows());
        this.el.revert.addEventListener('click', () => this.revertChanges());
        this.el.generateSql.addEventListener('click', () => this.requestPreview());

        this.el.gridWrap.addEventListener('mousedown', event => this.onGridMouseDown(event));
        this.el.gridWrap.addEventListener('dblclick', event => this.onGridDoubleClick(event));
        this.el.gridWrap.addEventListener('keydown', event => this.onGridKeyDown(event));

        this.el.previewCancel.addEventListener('click', () => this.closePreview());
        this.el.previewClose.addEventListener('click', () => this.closePreview());
        this.el.previewCopy.addEventListener('click', () => this.copyPreviewSql());
        this.el.previewOpenQuery.addEventListener('click', () => this.openPreviewInQuery());
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            // A run or an opening request is not cancelled by closing the dialog.
            if (this.preview) { this.closePreview(); return; }
            if (this.importState) this.closeImport();
        });

        // Import dialog.
        this.el.importClose.addEventListener('click', () => this.closeImport());
        this.el.importCancel.addEventListener('click', () => this.closeImport());
        this.el.importGenerate.addEventListener('click', () => this.requestImportScript());
        this.el.importDelimiter.addEventListener('change', () => this.requestImportOptions());
        this.el.importHeader.addEventListener('change', () => this.requestImportOptions());
    }

    // === Status =============================================================

    setStatus(message, kind) {
        if (this.statusTimer) { clearTimeout(this.statusTimer); this.statusTimer = null; }
        this.el.status.textContent = message || '';
        this.el.status.className = 'db-status' + (kind ? ' ' + kind : '');
        if (message && kind === 'success') {
            this.statusTimer = setTimeout(() => {
                this.statusTimer = null;
                this.el.status.textContent = '';
            }, 5000);
        }
    }

    // === Opening an object and reading pages ================================
    // Tables and views are picked in the shared side panel (its Instance view).

    openObject(database, schema, name, type) {
        database = database || appState.currentDatabase || null;
        if (!database) { this.setStatus('Select a database in the toolbar first.', 'error'); return; }
        // A page still being read does not hold back another table: its answer
        // is dropped, the request numbers no longer match.
        if (this.pendingRequest && this.pendingRequest.kind === 'open') return;
        if (this.editor) this.commitEdit();
        if (this.table && this.table.database === database && this.table.schema === schema && this.table.name === name) {
            this.reloadIfStale();
            return;
        }
        if (this.pendingCount() > 0) {
            this.setStatus('Revert the pending changes before opening another table.', 'error');
            return;
        }
        // A table of another database: the database selector follows it.
        if (database !== appState.currentDatabase && window.explorerManager) {
            window.explorerManager.switchToDatabase(database);
        }
        this.closeTable();
        const requestId = ++this.requestSeq;
        this.pendingRequest = { kind: 'open', requestId };
        this.table = {
            database, schema, name, type,
            columns: [], key: [], editable: false, readOnlyReason: '', loading: true
        };
        this.tableLoading = true;
        this.renderToolbar();
        this.renderGrid();
        this.setStatus('Loading…', '');
        vscode.postMessage({ command: 'dataBrowserOpen', database, schema, name, type, requestId });
    }

    loadPage(offset, options = {}) {
        if (!this.table || this.tableLoading) return;
        if (!this.table.columns || this.table.columns.length === 0) return;
        if (this.editor) this.commitEdit();
        if (this.pendingRequest && this.pendingRequest.kind !== 'preview') return;
        const requestId = ++this.requestSeq;
        const statusAfter = options.statusAfter || null;
        this.pendingRequest = { kind: 'page', requestId, statusAfter };
        this.tableLoading = true;
        if (options.reloadStructure) this.structureStale = false;
        const search = options.search !== undefined ? options.search : this.search;
        this.renderToolbar();
        this.renderGrid();
        this.setStatus(options.loadingMessage || 'Loading…', '');
        vscode.postMessage({
            command: 'dataBrowserPage',
            database: this.table.database,
            schema: this.table.schema,
            name: this.table.name,
            search, offset, limit: this.limit,
            resetCache: options.resetCache === true,
            reloadStructure: options.reloadStructure === true,
            requestId
        });
    }

    onTable(message) {
        if (!this.pendingRequest || this.pendingRequest.kind !== 'open' || this.pendingRequest.requestId !== message.requestId) return;
        this.pendingRequest = null;
        this.tableLoading = false;
        this.table = message.meta;
        this.rows = Array.isArray(message.rows) ? message.rows : [];
        this.loadedById = new Map(this.rows.map(row => [row.id, row]));
        this.totalRows = Number(message.totalRows) || 0;
        this.offset = Number(message.offset) || 0;
        this.limit = Number(message.limit) || this.limit;
        this.search = typeof message.search === 'string' ? message.search : '';
        this.pending = this.emptyPending();
        this.selectedRows.clear();
        this.rowAnchor = null;
        this.active = this.rows.length ? { rowId: this.rows[0].id, colIndex: 0 } : null;
        this.renderToolbar();
        this.renderGrid();
        this.setStatus('', '');
    }

    onPage(message) {
        if (!this.pendingRequest || this.pendingRequest.kind !== 'page' || this.pendingRequest.requestId !== message.requestId) return;
        const request = this.pendingRequest;
        this.pendingRequest = null;
        this.tableLoading = false;
        if (message.meta) this.table = message.meta;
        this.rows = Array.isArray(message.rows) ? message.rows : [];
        this.loadedById = new Map(this.rows.map(row => [row.id, row]));
        this.totalRows = Number(message.totalRows) || 0;
        this.offset = Number(message.offset) || 0;
        this.limit = Number(message.limit) || this.limit;
        this.search = typeof message.search === 'string' ? message.search : this.search;

        const displayed = new Set(this.displayRowIds());
        for (const rowId of [...this.selectedRows]) if (!displayed.has(rowId)) this.selectedRows.delete(rowId);
        const columns = this.table && this.table.columns ? this.table.columns : [];
        if (!this.active || !displayed.has(this.active.rowId)) {
            const ids = this.displayRowIds();
            this.active = ids.length > 0 && columns.length > 0 ? { rowId: ids[0], colIndex: 0 } : null;
        } else if (this.active.colIndex >= columns.length) {
            this.active.colIndex = Math.max(0, columns.length - 1);
        }

        this.renderToolbar();
        this.renderGrid();
        if (request.statusAfter) this.setStatus(request.statusAfter.message, request.statusAfter.kind);
        else this.setStatus('', '');
    }

    closeTable() {
        if (this.editor) this.editor = null;
        this.table = null;
        this.structureStale = false;
        this.rows = [];
        this.loadedById = new Map();
        this.totalRows = 0;
        this.offset = 0;
        this.search = '';
        this.tableLoading = false;
        this.pending = this.emptyPending();
        this.selectedRows.clear();
        this.rowAnchor = null;
        this.active = null;
        this.preview = null;
        this.previewPayload = null;
        this.previewErrorText = '';
        this.importState = null;
        this.pendingRequest = null;
        this.el.searchInput.value = '';
        this.el.previewModal.hidden = true;
        this.el.importModal.hidden = true;
        this.requestSeq++;
        this.renderToolbar();
        this.renderGrid();
    }

    // === Lifecycle ==========================================================

    onActivated() {
        this.renderToolbar();
        // The shared side panel opens on its Instance view, where the tables
        // and views are picked.
        if (window.queryFileManager && window.queryFileManager.showDataBrowserPanel) {
            window.queryFileManager.showDataBrowserPanel();
        }
        this.reloadIfStale();
    }

    onDatabaseChanged() {
        if (this.editor) this.commitEdit();
        this.discardImport();
        // Staged changes are not thrown away by picking another database: the
        // table stays, and everything it posts names its own database.
        if (this.table && this.pendingCount() > 0) {
            this.renderToolbar();
            this.setStatus(`The pending changes on ${this.table.database}.${this.table.schema}.${this.table.name} are kept: generate their SQL or revert them.`, '');
            return;
        }
        const wasOpen = !!this.table;
        this.closeTable();
        if (wasOpen) this.setStatus('The database changed: pick a table or a view in the side panel.', '');
    }

    // A query, a rename or a delete changed the schema: the structure of the
    // open table is read again before it is shown.
    onSchemaChanged(message) {
        if (!this.table || (!message.elsewhere && message.database !== this.table.database)) return;
        this.structureStale = true;
        if (appState.activeTab === 'dataBrowser') this.reloadIfStale();
    }

    reloadIfStale() {
        if (!this.structureStale || !this.table || this.tableLoading || this.pendingRequest) return;
        if (this.pendingCount() > 0) {
            this.setStatus('The schema changed: revert the pending changes, then Refresh.', 'error');
            return;
        }
        this.refreshData();
    }

    reset() {
        this.closeTable();
        this.setStatus('', '');
    }

    // === Toolbar and grid ===================================================

    renderToolbar() {
        const meta = this.table;
        const hasTable = !!(meta && meta.columns && meta.columns.length > 0);
        const pendingCount = this.pendingCount();
        const busyKind = this.pendingRequest ? this.pendingRequest.kind : null;
        const working = this.tableLoading || busyKind === 'open' || busyKind === 'page' || busyKind === 'preview' || busyKind === 'script'
            || busyKind === 'importPick' || busyKind === 'importOptions' || busyKind === 'importScript' || busyKind === 'importOpen';

        this.el.tableTitle.textContent = meta ? `${meta.schema}.${meta.name}` : 'Pick a table or a view';
        this.el.tableMeta.textContent = meta
            ? `${meta.database && meta.database !== appState.currentDatabase ? meta.database + ' · ' : ''}${meta.type === 'view' ? 'View' : 'Table'} · ${meta.key && meta.key.length ? `Key: ${meta.key.join(', ')}` : 'No key'}`
            : '';
        this.el.readOnlyNotice.hidden = !meta || meta.editable !== false || !meta.readOnlyReason;
        this.el.readOnlyNotice.textContent = meta && meta.editable === false ? (meta.readOnlyReason || 'This object is read-only.') : '';

        this.el.newTable.disabled = !appState.isConnected || !appState.currentDatabase;
        this.el.designTable.disabled = !hasTable || !meta || meta.type !== 'table' || this.tableLoading || working;
        this.el.importCsv.disabled = !hasTable || !meta || meta.type !== 'table' || this.tableLoading || working
            || !meta.columns.some(column => column.editable);
        this.el.searchInput.disabled = !hasTable || this.tableLoading;
        this.el.refreshData.disabled = !hasTable || this.tableLoading || working;
        this.el.addRow.disabled = !hasTable || !meta.editable || this.tableLoading || working;
        this.el.prevPage.disabled = !hasTable || this.tableLoading || this.offset <= 0;
        this.el.nextPage.disabled = !hasTable || this.tableLoading || this.rows.length === 0 || this.offset + this.rows.length >= this.totalRows;
        this.el.deleteRows.disabled = this.selectedRows.size === 0 || this.tableLoading || working;
        this.el.revert.disabled = pendingCount === 0 || this.tableLoading || working;
        this.el.generateSql.disabled = pendingCount === 0 || this.tableLoading || working || !meta || !meta.editable;
        this.el.generateSql.innerHTML = pendingCount > 0
            ? `<i class="codicon codicon-code"></i> Generate SQL (${pendingCount})`
            : '<i class="codicon codicon-code"></i> Generate SQL';

        if (!hasTable) {
            this.el.pageInfo.textContent = 'No rows';
        } else if (this.tableLoading && this.rows.length === 0) {
            this.el.pageInfo.textContent = 'Loading…';
        } else if (this.totalRows === 0) {
            this.el.pageInfo.textContent = 'No rows';
        } else {
            const first = this.offset + 1;
            const last = this.offset + this.rows.length;
            const page = Math.floor(this.offset / this.limit) + 1;
            const pages = Math.max(1, Math.ceil(this.totalRows / this.limit));
            this.el.pageInfo.textContent = `Rows ${first}–${last} of ${this.totalRows.toLocaleString()} · page ${page} of ${pages}`;
        }

        if (!hasTable) {
            this.el.footer.textContent = '';
        } else {
            const parts = [];
            const summary = this.changeSummary();
            if (this.search) parts.push(`Search: "${this.search}"`);
            if (summary.updates || summary.inserts || summary.deletes) {
                parts.push(`${summary.updates} update(s), ${summary.inserts} insert(s), ${summary.deletes} delete(s) pending`);
            }
            this.el.footer.textContent = parts.join(' · ');
        }
    }

    renderGrid() {
        const meta = this.table;
        const columns = meta && meta.columns ? meta.columns : [];
        if (!meta || columns.length === 0 || (this.tableLoading && this.rows.length === 0 && this.pending.inserts.length === 0)) {
            this.el.grid.hidden = true;
            this.el.gridHead.innerHTML = '';
            this.el.gridBody.innerHTML = '';
            this.el.empty.hidden = false;
            this.el.empty.textContent = !appState.isConnected
                ? 'Connect to a database to browse its tables.'
                : !appState.currentDatabase
                    ? 'Select a database in the toolbar first.'
                    : this.tableLoading ? 'Loading…' : 'Pick a table or a view on the left.';
            return;
        }
        this.el.grid.hidden = false;
        this.el.empty.hidden = true;

        const headCells = columns.map((column, index) => {
            const flags = [
                column.nullable ? 'NULL' : 'NOT NULL',
                column.identity ? 'IDENTITY' : '',
                column.computed ? 'COMPUTED' : '',
                column.editable ? '' : (column.readOnlyReason || 'read-only')
            ].filter(Boolean).join(' · ');
            const title = `${column.name} · ${column.type} · ${flags}`;
            return `<th class="db-col-head${column.editable ? '' : ' db-col-readonly'}" data-col-index="${index}" title="${dbEscape(title)}"><span class="db-col-name">${dbEscape(column.name)}</span><span class="db-col-type">${dbEscape(column.type)}${column.identity ? ' · identity' : ''}${column.computed ? ' · computed' : ''}</span></th>`;
        }).join('');
        this.el.gridHead.innerHTML = `<tr><th class="db-rownum-head" title="Row">#</th>${headCells}</tr>`;

        const bodyRows = [];
        if (this.tableLoading && this.rows.length === 0 && this.pending.inserts.length === 0) {
            bodyRows.push(`<tr class="db-empty-row"><td colspan="${columns.length + 1}">Loading…</td></tr>`);
        } else if (this.rows.length === 0 && this.pending.inserts.length === 0) {
            const message = this.search
                ? `No rows match "${dbEscape(this.search)}".`
                : 'No rows.';
            bodyRows.push(`<tr class="db-empty-row"><td colspan="${columns.length + 1}">${message}</td></tr>`);
        }
        this.rows.forEach((row, rowIndex) => bodyRows.push(this.renderLoadedRow(row, rowIndex, columns)));
        for (const insert of this.pending.inserts) bodyRows.push(this.renderInsertedRow(insert, columns));
        this.el.gridBody.innerHTML = bodyRows.join('');
    }

    renderLoadedRow(row, rowIndex, columns) {
        const deleted = this.pending.deletes.has(row.id);
        const selected = this.selectedRows.has(row.id);
        const staged = this.pending.updates.get(row.id);
        const tableEditable = !!(this.table && this.table.editable);
        const cells = columns.map((column, colIndex) => {
            const dirty = !deleted && staged && staged.has(column.name);
            const value = dirty ? staged.get(column.name) : row.cells[colIndex];
            const isNull = value === null || value === undefined;
            const text = isNull ? 'NULL' : String(value);
            const classes = ['db-cell'];
            if (isNull) classes.push('db-null');
            if (dirty) classes.push('db-dirty');
            if (!column.editable || !tableEditable) classes.push('db-cell-readonly');
            if (deleted) classes.push('db-cell-deleted');
            if (this.active && this.active.rowId === row.id && this.active.colIndex === colIndex) classes.push('db-cell-active');
            const editable = column.editable && tableEditable && !deleted;
            const title = isNull ? 'NULL' : text;
            return `<td class="${classes.join(' ')}" data-row-id="${row.id}" data-col-index="${colIndex}"${editable ? ' data-editable="1"' : ''} title="${dbEscape(title)}">${dbEscape(text)}</td>`;
        }).join('');
        const rowClasses = ['db-row'];
        if (deleted) rowClasses.push('db-row-deleted');
        if (selected) rowClasses.push('db-row-selected');
        if (this.active && this.active.rowId === row.id) rowClasses.push('db-row-active');
        return `<tr class="${rowClasses.join(' ')}" data-row-id="${row.id}"><td class="db-rownum" data-row-id="${row.id}" title="Select the row (Ctrl/Shift for several)">${this.offset + rowIndex + 1}</td>${cells}</tr>`;
    }

    renderInsertedRow(insert, columns) {
        const selected = this.selectedRows.has(insert.tempId);
        const cells = columns.map((column, colIndex) => {
            const classes = ['db-cell'];
            let text;
            let title;
            if (!column.editable) {
                classes.push('db-cell-readonly', 'db-null');
                text = '—';
                title = column.readOnlyReason || 'Read-only column.';
            } else if (insert.cells.has(column.name)) {
                const value = insert.cells.get(column.name);
                const isNull = value === null || value === undefined;
                classes.push('db-dirty', 'db-new-cell');
                if (isNull) classes.push('db-null');
                text = isNull ? 'NULL' : String(value);
                title = text;
            } else {
                const isNull = !!column.nullable;
                classes.push('db-placeholder');
                if (isNull) classes.push('db-null');
                text = isNull ? 'NULL' : '';
                title = 'Untouched: the column default (or NULL) applies.';
            }
            if (this.active && this.active.rowId === insert.tempId && this.active.colIndex === colIndex) classes.push('db-cell-active');
            return `<td class="${classes.join(' ')}" data-row-id="${insert.tempId}" data-col-index="${colIndex}"${column.editable ? ' data-editable="1"' : ''} title="${dbEscape(title)}">${dbEscape(text)}</td>`;
        }).join('');
        const rowClasses = ['db-row', 'db-row-new'];
        if (selected) rowClasses.push('db-row-selected');
        if (this.active && this.active.rowId === insert.tempId) rowClasses.push('db-row-active');
        return `<tr class="${rowClasses.join(' ')}" data-row-id="${insert.tempId}"><td class="db-rownum" data-row-id="${insert.tempId}" title="New row, not saved yet">+</td>${cells}</tr>`;
    }

    // === Cell selection and keyboard navigation =============================

    findCell(rowId, colIndex) {
        return this.el.gridBody.querySelector(`tr[data-row-id="${rowId}"] td.db-cell[data-col-index="${colIndex}"]`);
    }

    isCellEditable(rowId, colIndex) {
        const meta = this.table;
        if (!meta || !meta.editable || !meta.columns) return false;
        const column = meta.columns[colIndex];
        if (!column || !column.editable) return false;
        if (this.isInserted(rowId)) return !!this.findInserted(rowId);
        if (this.pending.deletes.has(rowId)) return false;
        return this.loadedById.has(rowId);
    }

    setActive(rowId, colIndex, { focus = true } = {}) {
        if (!this.table || !this.table.columns || this.table.columns.length === 0) return;
        const ids = this.displayRowIds();
        if (!ids.includes(rowId)) return;
        const col = Math.min(this.table.columns.length - 1, Math.max(0, colIndex));
        const previous = this.active;
        if (previous) {
            const previousCell = this.findCell(previous.rowId, previous.colIndex);
            if (previousCell) previousCell.classList.remove('db-cell-active');
            const previousRow = this.el.gridBody.querySelector(`tr[data-row-id="${previous.rowId}"]`);
            if (previousRow) previousRow.classList.remove('db-row-active');
        }
        this.active = { rowId, colIndex: col };
        const cell = this.findCell(rowId, col);
        if (cell) {
            cell.classList.add('db-cell-active');
            const row = cell.closest('tr');
            if (row) row.classList.add('db-row-active');
        }
        if (focus) this.el.gridWrap.focus({ preventScroll: true });
        if (cell) cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    moveActive(dRow, dCol) {
        if (!this.table || !this.table.columns || this.table.columns.length === 0) return;
        const ids = this.displayRowIds();
        if (ids.length === 0) return;
        const currentRow = this.active ? ids.indexOf(this.active.rowId) : -1;
        const currentCol = this.active ? this.active.colIndex : 0;
        const nextRow = currentRow === -1
            ? (dRow < 0 ? ids.length - 1 : 0)
            : Math.min(ids.length - 1, Math.max(0, currentRow + dRow));
        const nextCol = Math.min(this.table.columns.length - 1, Math.max(0, currentCol + dCol));
        this.setActive(ids[nextRow], nextCol);
    }

    moveTab(shift) {
        if (!this.table || !this.table.columns || this.table.columns.length === 0) return;
        const ids = this.displayRowIds();
        if (ids.length === 0) return;
        const columns = this.table.columns.length;
        let rowIndex = this.active ? ids.indexOf(this.active.rowId) : 0;
        if (rowIndex === -1) rowIndex = 0;
        let col = this.active ? this.active.colIndex : 0;
        if (shift) {
            col--;
            if (col < 0) { col = columns - 1; rowIndex = Math.max(0, rowIndex - 1); }
        } else {
            col++;
            if (col >= columns) { col = 0; rowIndex = Math.min(ids.length - 1, rowIndex + 1); }
        }
        this.setActive(ids[rowIndex], col);
    }

    onGridKeyDown(event) {
        if (this.editor) return;
        if (!this.table || this.tableLoading || !this.table.columns || this.table.columns.length === 0) return;
        const ids = this.displayRowIds();
        if (ids.length === 0) return;
        const columns = this.table.columns.length;
        if (!this.active || !ids.includes(this.active.rowId) || this.active.colIndex >= columns) {
            this.setActive(ids[0], 0, { focus: false });
        }
        const key = event.key;
        switch (key) {
            case 'ArrowDown': event.preventDefault(); this.moveActive(1, 0); return;
            case 'ArrowUp': event.preventDefault(); this.moveActive(-1, 0); return;
            case 'ArrowLeft': event.preventDefault(); this.moveActive(0, -1); return;
            case 'ArrowRight': event.preventDefault(); this.moveActive(0, 1); return;
            case 'Tab': event.preventDefault(); this.moveTab(event.shiftKey); return;
            case 'Enter': event.preventDefault(); this.moveActive(event.shiftKey ? -1 : 1, 0); return;
            case 'Home': event.preventDefault(); this.setActive(this.active.rowId, 0); return;
            case 'End': event.preventDefault(); this.setActive(this.active.rowId, columns - 1); return;
            case 'PageDown': event.preventDefault(); this.moveActive(10, 0); return;
            case 'PageUp': event.preventDefault(); this.moveActive(-10, 0); return;
            case 'F2': event.preventDefault(); this.startEdit(this.active.rowId, this.active.colIndex); return;
            case 'Delete':
            case 'Backspace': event.preventDefault(); this.clearActiveCell(); return;
            case 'Escape':
                if (this.selectedRows.size > 0) {
                    this.selectedRows.clear();
                    this.rowAnchor = null;
                    this.renderGrid();
                    this.renderToolbar();
                }
                return;
            default:
                break;
        }
        if (!event.ctrlKey && !event.metaKey && !event.altKey && key.length === 1) {
            event.preventDefault();
            this.startEdit(this.active.rowId, this.active.colIndex, key);
        }
    }

    onGridMouseDown(event) {
        if (event.button !== 0) return;
        if (event.target.closest('.db-cell-input')) return;
        const rowNumber = event.target.closest('td.db-rownum[data-row-id]');
        if (rowNumber) {
            event.preventDefault();
            if (this.editor) this.commitEdit();
            this.toggleRowSelection(rowNumber.dataset.rowId, event);
            this.el.gridWrap.focus({ preventScroll: true });
            return;
        }
        const cell = event.target.closest('td.db-cell');
        if (!cell) return;
        event.preventDefault();
        if (this.editor) this.commitEdit();
        this.setActive(cell.dataset.rowId, Number(cell.dataset.colIndex));
    }

    onGridDoubleClick(event) {
        const cell = event.target.closest('td.db-cell');
        if (!cell) return;
        if (this.editor) return;
        const rowId = cell.dataset.rowId;
        const colIndex = Number(cell.dataset.colIndex);
        if (!this.isCellEditable(rowId, colIndex)) return;
        this.setActive(rowId, colIndex);
        this.startEdit(rowId, colIndex);
    }

    // === Row selection and deletion =========================================

    toggleRowSelection(rowId, event) {
        const ids = this.displayRowIds();
        if (event.shiftKey && this.rowAnchor && ids.includes(this.rowAnchor)) {
            const from = ids.indexOf(this.rowAnchor);
            const to = ids.indexOf(rowId);
            if (to !== -1) {
                const [start, end] = from < to ? [from, to] : [to, from];
                this.selectedRows = new Set(ids.slice(start, end + 1));
            }
        } else if (event.ctrlKey || event.metaKey) {
            if (this.selectedRows.has(rowId)) this.selectedRows.delete(rowId);
            else this.selectedRows.add(rowId);
            this.rowAnchor = rowId;
        } else {
            this.selectedRows = new Set([rowId]);
            this.rowAnchor = rowId;
        }
        this.renderGrid();
        this.renderToolbar();
    }

    deleteSelectedRows() {
        if (!this.table || this.tableLoading) return;
        if (this.pendingRequest) return;
        if (this.editor) this.commitEdit();
        const targets = new Set(this.selectedRows);
        if (targets.size === 0 && this.active) targets.add(this.active.rowId);
        if (targets.size === 0) return;
        let marked = 0;
        let unmarked = 0;
        let removed = 0;
        for (const rowId of targets) {
            if (this.isInserted(rowId)) {
                const index = this.pending.inserts.findIndex(insert => insert.tempId === rowId);
                if (index !== -1) { this.pending.inserts.splice(index, 1); removed++; }
            } else if (this.pending.deletes.has(rowId)) {
                this.pending.deletes.delete(rowId);
                unmarked++;
            } else {
                this.pending.deletes.add(rowId);
                this.pending.updates.delete(rowId);
                marked++;
            }
        }
        this.selectedRows.clear();
        this.rowAnchor = null;
        const displayed = new Set(this.displayRowIds());
        if (this.active && !displayed.has(this.active.rowId)) {
            this.active = null;
            const ids = this.displayRowIds();
            if (ids.length > 0) this.active = { rowId: ids[0], colIndex: 0 };
        }
        this.renderGrid();
        this.renderToolbar();
        const parts = [];
        if (marked) parts.push(`${marked} row(s) marked for deletion`);
        if (unmarked) parts.push(`${unmarked} deletion(s) undone`);
        if (removed) parts.push(`${removed} new row(s) removed`);
        this.setStatus(parts.length ? `${parts.join(', ')}. The DELETE is included in the generated SQL.` : '', '');
    }

    // === Inline editing =====================================================

    startEdit(rowId, colIndex, initialText) {
        if (!this.isCellEditable(rowId, colIndex)) return;
        if (this.editor) return;
        const column = this.table.columns[colIndex];
        const cell = this.findCell(rowId, colIndex);
        if (!cell) return;

        let currentText = '';
        let placeholder = '';
        if (this.isInserted(rowId)) {
            const insert = this.findInserted(rowId);
            if (insert && insert.cells.has(column.name)) {
                const value = insert.cells.get(column.name);
                currentText = value === null || value === undefined ? '' : String(value);
                placeholder = column.nullable ? 'NULL' : '';
            } else {
                placeholder = column.nullable ? 'NULL' : '';
            }
        } else {
            const row = this.loadedById.get(rowId);
            const staged = this.pending.updates.get(rowId);
            const value = staged && staged.has(column.name) ? staged.get(column.name) : row.cells[colIndex];
            currentText = value === null || value === undefined ? '' : String(value);
            placeholder = value === null ? 'NULL' : '';
        }

        const mask = dbMaskForColumn(column);
        let startText = initialText !== undefined ? initialText : currentText;
        if (mask && initialText !== undefined) {
            startText = dbApplyMask(mask, startText);
            // The first typed character is not accepted by the mask: stay on the grid.
            if (startText === '') return;
        }

        // A text can have several lines: a one-line field would join them.
        const multiline = DB_TEXT_TYPE.test(column.baseType || column.type);
        const input = document.createElement(multiline ? 'textarea' : 'input');
        if (multiline) {
            input.rows = Math.min(8, startText.split('\n').length);
            input.title = 'Alt+Enter: a new line';
        } else input.type = 'text';
        input.className = 'db-cell-input';
        input.spellcheck = false;
        input.autocomplete = 'off';
        input.value = startText;
        if (mask && mask.hint) {
            input.title = 'Format: ' + mask.hint;
            if (DB_NUMERIC_INPUTS.has(mask.kind)) input.inputMode = 'numeric';
            if (!placeholder) placeholder = mask.hint;
        }
        input.placeholder = placeholder;
        if (mask) {
            let accepted = input.value;
            input.addEventListener('input', () => {
                const raw = input.value;
                const caret = input.selectionStart === null ? raw.length : input.selectionStart;
                const next = dbMaskEdit(mask, raw, caret, accepted);
                accepted = next.value;
                if (next.value === raw) return;
                input.value = next.value;
                input.setSelectionRange(next.caret, next.caret);
            });
        }
        input.addEventListener('keydown', event => this.onEditorKeyDown(event));
        input.addEventListener('blur', () => {
            if (this.editor && this.editor.input === input) this.commitEdit();
        });

        this.editor = { input, rowId, colIndex, column, currentText, shown: input.value, typed: initialText !== undefined };
        cell.textContent = '';
        cell.classList.add('db-cell-editing');
        cell.appendChild(input);
        input.focus();
        if (initialText !== undefined) input.setSelectionRange(input.value.length, input.value.length);
        else input.select();
    }

    onEditorKeyDown(event) {
        if (!this.editor) return;
        const key = event.key;
        if (key === 'Enter' && event.altKey && this.editor.input.tagName === 'TEXTAREA') {
            event.preventDefault();
            event.stopPropagation();
            const { input } = this.editor;
            input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end');
            input.rows = Math.min(8, input.value.split('\n').length);
            return;
        }
        if (key !== 'Enter' && key !== 'Tab' && key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        if (key === 'Escape') {
            this.cancelEdit();
            this.el.gridWrap.focus({ preventScroll: true });
            return;
        }
        const shift = event.shiftKey;
        this.commitEdit();
        this.el.gridWrap.focus({ preventScroll: true });
        if (key === 'Tab') this.moveTab(shift);
        else this.moveActive(shift ? -1 : 1, 0);
    }

    cancelEdit() {
        if (!this.editor) return;
        this.editor = null;
        this.renderGrid();
    }

    commitEdit() {
        if (!this.editor) return;
        const { input, rowId, colIndex, column, currentText, shown, typed } = this.editor;
        this.editor = null;
        // Opened and left as it was: nothing changes, not even an empty text into NULL.
        if (!typed && input.value === shown) { this.renderGrid(); return; }
        // The field only holds "\n": the text gets back the line ends it had, those of Windows for a new one.
        const raw = input.tagName === 'TEXTAREA' && !/(^|[^\r])\n/.test(currentText) ? input.value.replace(/\n/g, '\r\n') : input.value;
        // Empty cell: NULL when the column allows it, an empty string for a
        // NOT NULL text column; anything else is reported by the extension
        // when the SQL is generated.
        const value = raw === '' ? (column.nullable ? null : '') : raw;
        if (this.isInserted(rowId)) {
            const insert = this.findInserted(rowId);
            if (insert) insert.cells.set(column.name, value);
        } else {
            this.stageLoadedCell(rowId, column, colIndex, value);
        }
        this.renderGrid();
        this.renderToolbar();
    }

    stageLoadedCell(rowId, column, colIndex, value) {
        const row = this.loadedById.get(rowId);
        if (!row) return;
        const original = row.cells[colIndex];
        const same = original === null ? value === null : String(original) === value;
        let cells = this.pending.updates.get(rowId);
        if (same) {
            if (cells) {
                cells.delete(column.name);
                if (cells.size === 0) this.pending.updates.delete(rowId);
            }
            return;
        }
        if (!cells) {
            cells = new Map();
            this.pending.updates.set(rowId, cells);
        }
        cells.set(column.name, value);
    }

    clearActiveCell() {
        if (!this.active || !this.table || this.tableLoading) return;
        const { rowId, colIndex } = this.active;
        const column = this.table.columns[colIndex];
        if (!column || !column.editable) return;
        if (this.pendingRequest && this.pendingRequest.kind !== 'preview') return;
        if (!column.nullable && !DB_STRING_TYPES.has(String(column.baseType || '').toLowerCase())) {
            this.setStatus(`[${column.name}] does not allow NULL: type a value (F2 edits the cell).`, 'error');
            return;
        }
        const value = column.nullable ? null : '';
        if (this.isInserted(rowId)) {
            const insert = this.findInserted(rowId);
            if (!insert) return;
            insert.cells.set(column.name, value);
        } else if (!this.pending.deletes.has(rowId)) {
            this.stageLoadedCell(rowId, column, colIndex, value);
        } else {
            return;
        }
        this.renderGrid();
        this.renderToolbar();
    }

    // === Row actions ========================================================

    addRow() {
        if (!this.table || !this.table.editable || this.tableLoading) return;
        if (this.pendingRequest) return;
        if (this.editor) this.commitEdit();
        const tempId = `n${this.nextTempId++}`;
        this.pending.inserts.push({ tempId, cells: new Map() });
        this.renderGrid();
        this.renderToolbar();
        const firstColumn = this.table.columns.findIndex(column => column.editable);
        if (firstColumn !== -1) this.setActive(tempId, firstColumn);
        this.setStatus('New row added: edit its cells (untouched cells take the column default), then Generate SQL.', '');
    }

    revertChanges() {
        if (this.pendingCount() === 0) return;
        if (this.pendingRequest) return;
        this.editor = null;
        this.pending = this.emptyPending();
        this.selectedRows.clear();
        this.rowAnchor = null;
        const ids = this.displayRowIds();
        if (this.active && !ids.includes(this.active.rowId)) this.active = null;
        this.renderGrid();
        this.renderToolbar();
        this.setStatus('Pending changes discarded.', '');
    }

    // === Search and paging ==================================================

    onSearchInput() {
        if (this.searchTimer) clearTimeout(this.searchTimer);
        this.searchTimer = setTimeout(() => {
            this.searchTimer = null;
            this.applySearch();
        }, 350);
    }

    applySearch() {
        if (!this.table || this.tableLoading || !this.table.columns || this.table.columns.length === 0) return;
        if (this.editor) this.commitEdit();
        if (this.pendingCount() > 0) {
            this.el.searchInput.value = this.search;
            this.setStatus('Revert the pending changes before searching.', 'error');
            return;
        }
        const next = (this.el.searchInput.value || '').trim();
        if (next === this.search) return;
        this.search = next;
        this.offset = 0;
        this.active = null;
        this.selectedRows.clear();
        this.rowAnchor = null;
        this.loadPage(0, { search: this.search, resetCache: true });
    }

    refreshData() {
        if (!this.table || this.tableLoading) return;
        if (this.editor) this.commitEdit();
        if (this.pendingCount() > 0) {
            this.setStatus('Revert the pending changes before refreshing.', 'error');
            return;
        }
        this.loadPage(this.offset, { search: this.search, resetCache: true, reloadStructure: true, loadingMessage: 'Refreshing…' });
    }

    goPage(delta) {
        if (!this.table || this.tableLoading) return;
        if (this.editor) this.commitEdit();
        const target = this.offset + delta * this.limit;
        if (target < 0 || target >= this.totalRows) return;
        this.loadPage(target, { search: this.search, resetCache: false });
    }

    // === Generate SQL: preview the script, copy or open in a query tab ======

    requestPreview() {
        if (!this.table || !this.table.editable || this.tableLoading) return;
        if (this.pendingRequest) return;
        if (this.editor) this.commitEdit();
        if (this.pendingCount() === 0) return;
        const payload = this.pendingPayload();
        const requestId = ++this.requestSeq;
        this.pendingRequest = { kind: 'preview', requestId };
        this.preview = null;
        this.previewPayload = payload;
        this.previewErrorText = '';
        this.renderToolbar();
        this.setStatus('Generating the SQL…', '');
        vscode.postMessage({
            command: 'dataBrowserPreview',
            database: this.table.database,
            schema: this.table.schema,
            name: this.table.name,
            changes: payload,
            requestId
        });
    }

    onPreview(message) {
        if (!this.pendingRequest || this.pendingRequest.kind !== 'preview' || this.pendingRequest.requestId !== message.requestId) return;
        this.pendingRequest = null;
        this.preview = { script: message.script, steps: message.steps, summary: message.summary };
        this.previewErrorText = '';
        this.renderPreview();
        this.renderToolbar();
        this.setStatus('', '');
    }

    renderPreview() {
        const visible = !!this.preview;
        this.el.previewModal.hidden = !visible;
        if (!visible) return;
        if (this.preview.kind === 'import') {
            const target = `${this.preview.schema}.${this.preview.name}`;
            const summary = this.preview.summary || { updates: 0, inserts: 0, deletes: 0 };
            this.el.previewTitle.textContent = `SQL generated from ${this.preview.fileName || 'the file'}`;
            this.el.previewSummary.textContent = `${summary.inserts || 0} insert(s) into ${target} in ${this.preview.database}. The script runs in one transaction. Only the SQL script is generated: nothing runs. Copy it or open it in a query tab.`;
        } else {
            const summary = this.preview.summary || { updates: 0, inserts: 0, deletes: 0 };
            const total = (summary.updates || 0) + (summary.inserts || 0) + (summary.deletes || 0);
            const tableLabel = this.table ? `${this.table.schema}.${this.table.name}` : '';
            const databaseLabel = this.table ? ` in ${this.table.database}` : '';
            this.el.previewTitle.textContent = 'SQL generated for the pending changes';
            this.el.previewSummary.textContent = `${total} change(s) on ${tableLabel}${databaseLabel}: ${summary.updates || 0} update(s), ${summary.inserts || 0} insert(s), ${summary.deletes || 0} delete(s). The script runs in one transaction. Only the SQL script is generated: nothing runs. Copy it or open it in a query tab.`;
        }
        this.el.previewSql.textContent = this.preview.script;
        this.el.previewError.hidden = !this.previewErrorText;
        this.el.previewError.textContent = this.previewErrorText || '';
        const busyKind = this.pendingRequest ? this.pendingRequest.kind : null;
        const busy = busyKind === 'script' || busyKind === 'importOpen';
        this.el.previewCancel.textContent = 'Close';
        this.el.previewCancel.disabled = busy;
        this.el.previewClose.disabled = busy;
        this.el.previewOpenQuery.disabled = busy;
        this.el.previewCopy.disabled = busy;
        this.el.previewOpenQuery.innerHTML = busy
            ? '<i class="codicon codicon-loading"></i> Opening…'
            : '<i class="codicon codicon-file-code"></i> Open in query tab';
    }

    closePreview() {
        if (this.pendingRequest && (this.pendingRequest.kind === 'script' || this.pendingRequest.kind === 'importOpen')) return;
        this.preview = null;
        this.previewPayload = null;
        this.previewErrorText = '';
        this.el.previewModal.hidden = true;
        this.renderToolbar();
    }

    openPreviewInQuery() {
        if (!this.preview || !this.previewPayload) return;
        if (this.pendingRequest && (this.pendingRequest.kind === 'script' || this.pendingRequest.kind === 'importOpen')) return;
        if (this.preview.kind === 'import') {
            const requestId = ++this.requestSeq;
            this.pendingRequest = { kind: 'importOpen', requestId };
            this.previewErrorText = '';
            this.renderPreview();
            this.renderToolbar();
            vscode.postMessage({
                command: 'dataBrowserImportOpenQuery',
                database: this.preview.database,
                schema: this.preview.schema,
                name: this.preview.name,
                requestId
            });
            return;
        }
        if (!this.table) return;
        const requestId = ++this.requestSeq;
        this.pendingRequest = { kind: 'script', requestId };
        this.previewErrorText = '';
        this.renderPreview();
        this.renderToolbar();
        vscode.postMessage({
            command: 'dataBrowserOpenQuery',
            database: this.table.database,
            schema: this.table.schema,
            name: this.table.name,
            changes: this.previewPayload,
            requestId
        });
    }

    onScriptOpened(message) {
        if (this.pendingRequest && this.pendingRequest.kind === 'importOpen' && this.pendingRequest.requestId === message.requestId) {
            this.pendingRequest = null;
            this.preview = null;
            this.previewPayload = null;
            this.previewErrorText = '';
            this.el.previewModal.hidden = true;
            this.renderToolbar();
            this.setStatus('The SQL was opened in a new query tab: review it and run it there.', 'success');
            return;
        }
        if (!this.pendingRequest || this.pendingRequest.kind !== 'script' || this.pendingRequest.requestId !== message.requestId) return;
        this.pendingRequest = null;
        this.preview = null;
        this.previewPayload = null;
        this.previewErrorText = '';
        this.el.previewModal.hidden = true;
        this.renderToolbar();
        this.setStatus('The SQL was opened in a new query tab: review it and run it there.', 'success');
    }

    // === CSV / TXT import: dialog, mapping, INSERT script ===================
    // The extension reads and parses the file once; the dialog shows the
    // mapping and a short preview, re-parses when the delimiter or the header
    // option changes and builds the INSERT script. Like the other Data Browser
    // scripts, the script is only generated: the preview dialog offers Copy
    // SQL and Open in query tab, and nothing runs here.

    pickImportFile() {
        const meta = this.table;
        if (!meta || meta.type !== 'table' || this.tableLoading || this.pendingRequest) return;
        if (!(meta.columns || []).some(column => column.editable)) {
            this.setStatus('This table has no writable column to import into.', 'error');
            return;
        }
        if (this.importState) return;
        if (this.editor) this.commitEdit();
        const requestId = ++this.requestSeq;
        this.pendingRequest = { kind: 'importPick', requestId };
        this.renderToolbar();
        this.setStatus('Choose the CSV or TXT file…', '');
        vscode.postMessage({
            command: 'dataBrowserImportPick',
            database: meta.database,
            schema: meta.schema,
            name: meta.name,
            requestId
        });
    }

    onImportReady(message) {
        const request = this.pendingRequest;
        if (!request || (request.kind !== 'importPick' && request.kind !== 'importOptions') || request.requestId !== message.requestId) return;
        this.pendingRequest = null;
        if (request.kind === 'importOptions' && !this.importState) {
            this.renderToolbar();
            return;
        }
        const preview = message.preview || {};
        this.importState = {
            database: message.database,
            schema: message.schema,
            name: message.name,
            fileName: message.fileName || 'file',
            delimiter: preview.delimiter || 'auto',
            hasHeader: !!preview.hasHeader,
            headers: Array.isArray(preview.headers) ? preview.headers : [],
            columnCount: Number(preview.columnCount) || 0,
            rowCount: Number(preview.rowCount) || 0,
            sample: Array.isArray(preview.sample) ? preview.sample : [],
            mapping: (Array.isArray(preview.mapping) ? preview.mapping : []).map(entry => ({
                column: entry.column,
                sourceIndex: entry.sourceIndex === undefined ? null : entry.sourceIndex
            })),
            error: ''
        };
        this.renderImport();
        this.renderToolbar();
        this.setStatus('', '');
        if (request.kind === 'importPick') {
            const target = this.el.importGenerate.disabled ? this.el.importCancel : this.el.importGenerate;
            target.focus();
        }
    }

    onImportCancelled(message) {
        if (!this.pendingRequest || this.pendingRequest.kind !== 'importPick' || this.pendingRequest.requestId !== message.requestId) return;
        this.pendingRequest = null;
        this.renderToolbar();
        this.setStatus('Import cancelled.', '');
    }

    onImportPreview(message) {
        if (!this.pendingRequest || this.pendingRequest.kind !== 'importScript' || this.pendingRequest.requestId !== message.requestId) return;
        this.pendingRequest = null;
        this.importState = null;
        this.el.importModal.hidden = true;
        this.preview = {
            kind: 'import',
            script: message.script,
            steps: message.steps,
            summary: message.summary,
            fileName: message.fileName,
            database: message.database,
            schema: message.schema,
            name: message.name
        };
        this.previewPayload = { database: message.database, schema: message.schema, name: message.name };
        this.previewErrorText = '';
        this.renderPreview();
        this.renderToolbar();
        this.setStatus('', '');
    }

    renderImport() {
        const state = this.importState;
        if (!state) {
            this.el.importModal.hidden = true;
            return;
        }
        this.el.importModal.hidden = false;
        this.el.importTitle.textContent = `Import ${state.fileName} into ${state.schema}.${state.name}`;
        this.el.importDelimiter.value = state.delimiter || 'auto';
        this.el.importHeader.checked = !!state.hasHeader;
        this.el.importMeta.textContent = `${state.rowCount.toLocaleString()} data row(s), ${state.columnCount} column(s) in the file · target ${state.database}.${state.schema}.${state.name}`;
        this.renderImportMapping();
        this.renderImportPreview();
        this.el.importError.hidden = !state.error;
        this.el.importError.textContent = state.error || '';
        this.renderImportFooter();
    }

    renderImportMapping() {
        const state = this.importState;
        if (!state) return;
        const container = this.el.importMapping;
        container.innerHTML = '';
        if (state.mapping.length === 0) {
            container.innerHTML = '<p class="db-designer-empty">This table has no writable column to import into.</p>';
            return;
        }
        const tableColumns = this.table && this.table.columns ? this.table.columns : [];
        const options = state.headers.map((header, index) => `<option value="${index}">${dbEscape(`${index + 1}: ${header}`)}</option>`).join('');
        for (const entry of state.mapping) {
            const column = tableColumns.find(col => col.name === entry.column);
            const typeText = column ? `${column.type}${column.nullable === false ? ' · NOT NULL' : ''}` : '';
            const row = document.createElement('div');
            row.className = 'db-import-map-row';
            row.dataset.column = entry.column;
            row.innerHTML = `
                <span class="db-import-map-col">
                    <span class="db-import-map-name">${dbEscape(entry.column)}</span>
                    <span class="db-import-map-type">${dbEscape(typeText)}</span>
                </span>
                <select class="db-des-input db-import-source" aria-label="File column imported into ${dbEscape(entry.column)}">
                    <option value="">— Not imported —</option>
                    ${options}
                </select>`;
            const select = row.querySelector('.db-import-source');
            select.value = entry.sourceIndex === null || entry.sourceIndex === undefined ? '' : String(entry.sourceIndex);
            select.addEventListener('change', () => {
                entry.sourceIndex = select.value === '' ? null : Number(select.value);
                state.error = '';
                this.el.importError.hidden = true;
                this.el.importError.textContent = '';
                this.renderImportPreview();
                this.renderImportFooter();
            });
            container.appendChild(row);
        }
    }

    renderImportPreview() {
        const state = this.importState;
        if (!state) return;
        const head = this.el.importPreviewHead;
        const body = this.el.importPreviewBody;
        head.innerHTML = '';
        body.innerHTML = '';
        const mapped = state.mapping.filter(entry =>
            entry.sourceIndex !== null && entry.sourceIndex !== undefined
            && entry.sourceIndex >= 0 && entry.sourceIndex < state.columnCount);
        this.el.importPreviewInfo.textContent = mapped.length === 0
            ? 'No column mapped yet'
            : `${mapped.length} column(s) mapped · ${state.sample.length} of ${state.rowCount.toLocaleString()} row(s) shown`;
        if (mapped.length === 0) {
            const row = document.createElement('tr');
            row.innerHTML = '<td class="db-import-empty-cell">Map a file column to a table column to see the preview.</td>';
            body.appendChild(row);
            return;
        }
        const headRow = document.createElement('tr');
        headRow.innerHTML = mapped.map(entry => {
            const source = state.headers[entry.sourceIndex] || `Column ${entry.sourceIndex + 1}`;
            return `<th title="From the file column: ${dbEscape(source)}">${dbEscape(entry.column)} <span class="db-import-preview-src">← ${dbEscape(source)}</span></th>`;
        }).join('');
        head.appendChild(headRow);
        for (const sampleRow of state.sample) {
            const tr = document.createElement('tr');
            tr.innerHTML = mapped.map(entry => {
                const raw = Array.isArray(sampleRow) ? sampleRow[entry.sourceIndex] : undefined;
                const text = raw === undefined || raw === null ? '' : String(raw);
                return text === ''
                    ? '<td class="db-import-empty-cell">(empty)</td>'
                    : `<td>${dbEscape(text)}</td>`;
            }).join('');
            body.appendChild(tr);
        }
    }

    renderImportFooter() {
        const state = this.importState;
        if (!state) return;
        const busyKind = this.pendingRequest ? this.pendingRequest.kind : null;
        const busy = busyKind === 'importOptions' || busyKind === 'importScript';
        const mapped = state.mapping.some(entry => entry.sourceIndex !== null && entry.sourceIndex !== undefined);
        this.el.importDelimiter.disabled = busy;
        this.el.importHeader.disabled = busy;
        this.el.importGenerate.disabled = busy || !mapped || state.rowCount === 0;
        this.el.importGenerate.innerHTML = busyKind === 'importScript'
            ? '<i class="codicon codicon-loading"></i> Generating…'
            : '<i class="codicon codicon-code"></i> Generate SQL';
        this.el.importCancel.disabled = busy;
        this.el.importClose.disabled = busy;
    }

    requestImportOptions() {
        const state = this.importState;
        if (!state || this.pendingRequest) return;
        const delimiter = this.el.importDelimiter.value;
        const hasHeader = this.el.importHeader.checked;
        if (delimiter === state.delimiter && hasHeader === state.hasHeader) return;
        const requestId = ++this.requestSeq;
        state.error = '';
        this.pendingRequest = { kind: 'importOptions', requestId };
        this.el.importError.hidden = true;
        this.el.importError.textContent = '';
        this.renderImportFooter();
        this.setStatus('Reading the file again…', '');
        vscode.postMessage({
            command: 'dataBrowserImportOptions',
            database: state.database,
            schema: state.schema,
            name: state.name,
            delimiter,
            hasHeader,
            requestId
        });
    }

    requestImportScript() {
        const state = this.importState;
        if (!state || this.pendingRequest) return;
        const mapped = state.mapping.some(entry => entry.sourceIndex !== null && entry.sourceIndex !== undefined);
        if (!mapped) {
            state.error = 'Map at least one file column to a table column.';
            this.renderImport();
            return;
        }
        const requestId = ++this.requestSeq;
        state.error = '';
        this.pendingRequest = { kind: 'importScript', requestId };
        this.renderImport();
        this.setStatus('Generating the SQL…', '');
        vscode.postMessage({
            command: 'dataBrowserImportScript',
            database: state.database,
            schema: state.schema,
            name: state.name,
            mapping: state.mapping.map(entry => ({ column: entry.column, sourceIndex: entry.sourceIndex })),
            requestId
        });
    }

    closeImport() {
        if (!this.importState) return;
        if (this.pendingRequest && (this.pendingRequest.kind === 'importScript' || this.pendingRequest.kind === 'importOpen')) return;
        if (this.pendingRequest && (this.pendingRequest.kind === 'importOptions' || this.pendingRequest.kind === 'importPick')) {
            this.pendingRequest = null;
        }
        this.importState = null;
        this.el.importModal.hidden = true;
        this.el.importError.hidden = true;
        this.el.importError.textContent = '';
        this.renderToolbar();
        this.setStatus('', '');
    }

    discardImport() {
        if (this.pendingRequest && (this.pendingRequest.kind === 'importPick' || this.pendingRequest.kind === 'importOptions')) {
            this.pendingRequest = null;
        }
        this.importState = null;
        if (this.el.importModal) this.el.importModal.hidden = true;
        if (this.el.importError) {
            this.el.importError.hidden = true;
            this.el.importError.textContent = '';
        }
        this.renderToolbar();
    }

    async copyPreviewSql() {
        if (!this.preview) return;
        let ok = false;
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(this.preview.script);
                ok = true;
            }
        } catch { ok = false; }
        if (!ok) {
            try {
                const textarea = document.createElement('textarea');
                textarea.value = this.preview.script;
                textarea.style.position = 'fixed';
                textarea.style.opacity = '0';
                document.body.appendChild(textarea);
                textarea.select();
                ok = document.execCommand('copy');
                textarea.remove();
            } catch { ok = false; }
        }
        this.el.previewCopy.innerHTML = ok
            ? '<i class="codicon codicon-check"></i> Copied'
            : '<i class="codicon codicon-copy"></i> Copy SQL';
        setTimeout(() => {
            this.el.previewCopy.innerHTML = '<i class="codicon codicon-copy"></i> Copy SQL';
        }, 1500);
    }

    // === Answers and errors from the extension ==============================

    onError(message) {
        const action = message.action;
        if (action === 'importPick') {
            if (!this.pendingRequest || this.pendingRequest.kind !== 'importPick' || this.pendingRequest.requestId !== message.requestId) return;
            this.pendingRequest = null;
            this.renderToolbar();
            this.setStatus(message.message, 'error');
            return;
        }
        if (action === 'importOptions' || action === 'importScript') {
            const kind = action === 'importOptions' ? 'importOptions' : 'importScript';
            if (!this.pendingRequest || this.pendingRequest.kind !== kind || this.pendingRequest.requestId !== message.requestId) return;
            this.pendingRequest = null;
            if (this.importState) {
                this.importState.error = message.message;
                this.renderImport();
            }
            this.renderToolbar();
            this.setStatus(message.message, 'error');
            return;
        }
        if (action === 'importQuery') {
            if (!this.pendingRequest || this.pendingRequest.kind !== 'importOpen' || this.pendingRequest.requestId !== message.requestId) return;
            this.pendingRequest = null;
            this.previewErrorText = message.message;
            this.renderPreview();
            this.renderToolbar();
            this.setStatus(message.message, 'error');
            return;
        }
        const request = this.pendingRequest;
        const kindForAction = { open: 'open', page: 'page', preview: 'preview', script: 'script' }[action];
        if (!request || !kindForAction || request.kind !== kindForAction || request.requestId !== message.requestId) return;
        this.pendingRequest = null;

        if (action === 'open') {
            this.tableLoading = false;
            this.table = null;
            this.rows = [];
            this.loadedById = new Map();
            this.totalRows = 0;
            this.offset = 0;
            this.active = null;
            this.selectedRows.clear();
            this.renderToolbar();
            this.renderGrid();
            this.setStatus(message.message, 'error');
            return;
        }
        if (action === 'page') {
            this.tableLoading = false;
            this.renderToolbar();
            this.renderGrid();
            this.setStatus(message.message, 'error');
            return;
        }
        if (action === 'preview') {
            this.preview = null;
            this.previewPayload = null;
            this.renderToolbar();
            this.setStatus(message.message, 'error');
            return;
        }
        // script: keep the SQL dialog open with the error on it.
        this.previewErrorText = message.message;
        this.renderPreview();
        this.renderToolbar();
        this.setStatus(message.message, 'error');
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { DataBrowserManager, dbEscape, dbMaskForColumn, dbApplyMask, dbMaskEdit };
}
