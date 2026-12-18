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

// Table designer choices. They mirror database/tableDesigner.js; the
// extension validates the design once more before it writes the script.
const DB_DESIGNER_TYPES = [
    'bigint', 'int', 'smallint', 'tinyint', 'bit', 'decimal', 'numeric', 'money', 'smallmoney',
    'float', 'real', 'date', 'time', 'datetime', 'datetime2', 'smalldatetime', 'datetimeoffset',
    'char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext', 'binary', 'varbinary', 'image',
    'uniqueidentifier', 'xml'
];
const DB_DESIGNER_TYPE_DEFAULTS = {
    char: '10', varchar: '50', nchar: '10', nvarchar: '50', binary: '16', varbinary: '50',
    decimal: '18,2', numeric: '18,2', time: '7', datetime2: '7', datetimeoffset: '7'
};
const DB_DESIGNER_INTEGER_TYPES = new Set(['bigint', 'int', 'smallint', 'tinyint']);
const DB_DESIGNER_ACTIONS = ['NO ACTION', 'CASCADE', 'SET NULL', 'SET DEFAULT'];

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
            designerModal: byId('dbDesignerModal'),
            designerTitle: byId('dbDesignerTitle'),
            designerSchema: byId('dbDesignerSchema'),
            designerName: byId('dbDesignerName'),
            designerModeLabel: byId('dbDesignerModeLabel'),
            designerColumns: byId('dbDesignerColumns'),
            designerAddColumn: byId('dbDesignerAddColumn'),
            designerIndexes: byId('dbDesignerIndexes'),
            designerAddIndex: byId('dbDesignerAddIndex'),
            designerForeignKeys: byId('dbDesignerForeignKeys'),
            designerAddFk: byId('dbDesignerAddFk'),
            designerChecks: byId('dbDesignerChecks'),
            designerAddCheck: byId('dbDesignerAddCheck'),
            designerError: byId('dbDesignerError'),
            designerCancel: byId('dbDesignerCancel'),
            designerGenerate: byId('dbDesignerGenerate'),
            designerClose: byId('dbDesignerClose'),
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
        this.preview = null;          // { script, steps, summary } or { kind: 'designer', script, steps, mode, ... }
        this.previewPayload = null;   // changes (or design) the preview was built from
        this.previewErrorText = '';
        this.designer = null;         // table designer form state
        this.designerLoadRequest = null;
        this.designerRowKey = 1;
        this.designerColumnRequests = new Map(); // requestId -> 'schema.table' of a referenced table
        this.designerPendingKeys = new Set();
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
        this.el.newTable.addEventListener('click', () => this.openDesignerNew());
        this.el.designTable.addEventListener('click', () => this.openDesignerExisting());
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
            if (this.importState) { this.closeImport(); return; }
            if (this.designer) this.closeDesigner();
        });

        // Designer dialog.
        this.el.designerClose.addEventListener('click', () => this.closeDesigner());
        this.el.designerCancel.addEventListener('click', () => this.closeDesigner());
        this.el.designerGenerate.addEventListener('click', () => this.requestDesignerScript());
        this.el.designerAddColumn.addEventListener('click', () => this.addDesignerColumn());
        this.el.designerAddIndex.addEventListener('click', () => this.addDesignerIndex());
        this.el.designerAddFk.addEventListener('click', () => this.addDesignerForeignKey());
        this.el.designerAddCheck.addEventListener('click', () => this.addDesignerCheck());
        this.el.designerSchema.addEventListener('input', () => {
            if (!this.designer) return;
            this.designer.schema = this.el.designerSchema.value;
            this.clearDesignerError();
        });
        this.el.designerName.addEventListener('input', () => {
            if (!this.designer) return;
            this.designer.name = this.el.designerName.value;
            this.clearDesignerError();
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
        this.discardDesigner();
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
        this.discardDesigner();
        this.setStatus('', '');
    }

    // === Toolbar and grid ===================================================

    renderToolbar() {
        const meta = this.table;
        const hasTable = !!(meta && meta.columns && meta.columns.length > 0);
        const pendingCount = this.pendingCount();
        const busyKind = this.pendingRequest ? this.pendingRequest.kind : null;
        const working = this.tableLoading || busyKind === 'open' || busyKind === 'page' || busyKind === 'preview' || busyKind === 'script'
            || busyKind === 'designerPreview' || busyKind === 'designerScript'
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

        const input = document.createElement('input');
        input.type = 'text';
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

        this.editor = { input, rowId, colIndex, column };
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
        const { input, rowId, colIndex, column } = this.editor;
        this.editor = null;
        const raw = input.value;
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
        if (this.preview.kind === 'designer') {
            const target = `${this.preview.schema}.${this.preview.name}`;
            this.el.previewTitle.textContent = this.preview.mode === 'create'
                ? `SQL generated for new table ${target}`
                : `SQL generated for ${target}`;
            this.el.previewSummary.textContent = `${this.preview.steps} statement(s) in ${this.preview.database}. Only the SQL script is generated: nothing runs. Copy it or open it in a query tab.`;
        } else if (this.preview.kind === 'import') {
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
        const busy = busyKind === 'script' || busyKind === 'designerScript' || busyKind === 'importOpen';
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
        if (this.pendingRequest && (this.pendingRequest.kind === 'script' || this.pendingRequest.kind === 'designerScript' || this.pendingRequest.kind === 'importOpen')) return;
        this.preview = null;
        this.previewPayload = null;
        this.previewErrorText = '';
        this.el.previewModal.hidden = true;
        this.renderToolbar();
    }

    openPreviewInQuery() {
        if (!this.preview || !this.previewPayload) return;
        if (this.pendingRequest && (this.pendingRequest.kind === 'script' || this.pendingRequest.kind === 'designerScript' || this.pendingRequest.kind === 'importOpen')) return;
        if (this.preview.kind === 'designer') {
            if (!this.designer) return;
            const requestId = ++this.requestSeq;
            this.pendingRequest = { kind: 'designerScript', requestId };
            this.previewErrorText = '';
            this.renderPreview();
            this.renderDesignerFooter();
            this.setStatus('Opening the SQL in a query tab…', '');
            vscode.postMessage({
                command: 'dataBrowserDesignerOpenQuery',
                database: this.preview.database,
                mode: this.preview.mode,
                design: this.previewPayload,
                requestId
            });
            return;
        }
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
        if (this.pendingRequest && this.pendingRequest.kind === 'designerScript' && this.pendingRequest.requestId === message.requestId) {
            this.pendingRequest = null;
            this.preview = null;
            this.previewPayload = null;
            this.previewErrorText = '';
            this.el.previewModal.hidden = true;
            this.discardDesigner();
            this.renderToolbar();
            this.setStatus('The SQL was opened in a new query tab: review it and run it there.', 'success');
            return;
        }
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
        if (this.designer || this.importState) return;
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

    // === Table designer: new/alter table, indexes, foreign keys =============
    // Every action of the designer only generates a SQL script. The script is
    // shown in the preview dialog with Copy SQL and Open in query tab; there is
    // no Run button.

    // The referenced tables offered by the foreign key editor come from the
    // shared side panel's instance tree, which already lists the objects of
    // the database the designer works on.
    designerTables(database) {
        const tree = window.instanceTree;
        const objects = tree && tree.objects ? tree.objects.get(database) : null;
        if (!Array.isArray(objects)) return [];
        return objects
            .filter(object => object.object_type === 'Table')
            .map(object => ({ schema: object.schema_name || 'dbo', name: object.object_name }));
    }

    ensureDesignerTables(database) {
        const tree = window.instanceTree;
        if (!tree || !tree.objects) return;
        if (!Array.isArray(tree.objects.get(database))) tree.refreshDatabase(database);
    }

    // The instance tree finished reading a database: the foreign key picker
    // follows when it is the one the designer works on.
    onInstanceObjects(database) {
        if (this.designer && this.designer.database === database && this.designer.newForeignKeys.length > 0) {
            this.renderDesignerForeignKeys();
        }
    }

    openDesignerNew() {
        const database = appState.currentDatabase || null;
        if (!database) { this.setStatus('Select a database in the toolbar first.', 'error'); return; }
        if (this.pendingCount() > 0) {
            this.setStatus('Revert the pending changes before designing a table.', 'error');
            return;
        }
        this.designer = {
            mode: 'create',
            database,
            schema: 'dbo',
            name: '',
            original: null,
            columns: [this.newDesignerColumn({ name: 'Id', type: 'int', args: '', nullable: false, identity: true, primaryKey: true })],
            existingIndexes: [], dropIndexes: new Set(), newIndexes: [],
            existingForeignKeys: [], dropForeignKeys: new Set(), newForeignKeys: [],
            existingChecks: [], dropChecks: new Set(), newChecks: [],
            targetColumns: new Map(),
            targetErrors: new Map(),
            generating: false,
            error: ''
        };
        this.ensureDesignerTables(database);
        this.renderDesigner();
        this.el.designerModal.hidden = false;
        this.el.designerName.focus();
    }

    openDesignerExisting() {
        const meta = this.table;
        if (!meta || meta.type !== 'table') return;
        const database = meta.database || appState.currentDatabase || null;
        if (!database) { this.setStatus('Select a database in the toolbar first.', 'error'); return; }
        if (this.editor) this.commitEdit();
        if (this.pendingCount() > 0) {
            this.setStatus('Revert the pending changes before designing the table.', 'error');
            return;
        }
        if (this.designerLoadRequest) return;
        if (this.pendingRequest && (this.pendingRequest.kind === 'designerPreview' || this.pendingRequest.kind === 'designerScript')) return;
        const requestId = ++this.requestSeq;
        this.designerLoadRequest = { requestId };
        this.setStatus('Reading the table definition…', '');
        vscode.postMessage({ command: 'dataBrowserDesignerOpen', database, schema: meta.schema, name: meta.name, requestId });
    }

    onDesignerTable(message) {
        if (!this.designerLoadRequest || this.designerLoadRequest.requestId !== message.requestId) return;
        this.designerLoadRequest = null;
        const original = message.original || {};
        const pkLower = new Set(((original.primaryKey && original.primaryKey.columns) || []).map(name => String(name).toLowerCase()));
        this.designer = {
            mode: 'alter',
            database: message.database,
            schema: original.schema,
            name: original.name,
            original,
            columns: (original.columns || []).map(col => this.newDesignerColumn({
                originalName: col.name,
                name: col.name,
                type: col.type,
                args: col.args || '',
                nullable: !!col.nullable,
                identity: !!col.identity,
                primaryKey: pkLower.has(String(col.name).toLowerCase()),
                default: col.defaultValue || '',
                computed: !!col.computed
            })),
            existingIndexes: (original.indexes || []).map(ix => ({ name: ix.name, unique: !!ix.unique, columns: [...(ix.columns || [])], isConstraint: !!ix.isConstraint })),
            dropIndexes: new Set(),
            newIndexes: [],
            existingForeignKeys: (original.foreignKeys || []).map(fk => ({
                name: fk.name,
                columns: [...(fk.columns || [])],
                refSchema: fk.refSchema,
                refTable: fk.refTable,
                refColumns: [...(fk.refColumns || [])],
                onDelete: fk.onDelete || 'NO ACTION',
                onUpdate: fk.onUpdate || 'NO ACTION'
            })),
            dropForeignKeys: new Set(),
            newForeignKeys: [],
            existingChecks: (original.checks || []).map(check => ({ name: check.name, expression: check.expression || '' })),
            dropChecks: new Set(),
            newChecks: [],
            targetColumns: new Map(),
            targetErrors: new Map(),
            generating: false,
            error: ''
        };
        this.ensureDesignerTables(message.database);
        this.renderDesigner();
        this.el.designerModal.hidden = false;
        this.setStatus('', '');
    }

    newDesignerColumn(overrides = {}) {
        const column = {
            key: 'c' + (this.designerRowKey++),
            originalName: null,
            name: '',
            type: 'int',
            args: '',
            nullable: true,
            identity: false,
            primaryKey: false,
            default: '',
            computed: false,
            ...overrides
        };
        if (column.identity || column.primaryKey) column.nullable = false;
        return column;
    }

    closeDesigner() {
        if (!this.designer) return;
        if (this.pendingRequest && (this.pendingRequest.kind === 'designerPreview' || this.pendingRequest.kind === 'designerScript')) return;
        this.discardDesigner();
        this.setStatus('', '');
    }

    discardDesigner() {
        this.designer = null;
        this.designerLoadRequest = null;
        this.designerPendingKeys.clear();
        this.designerColumnRequests.clear();
        if (this.el.designerModal) this.el.designerModal.hidden = true;
        if (this.el.designerError) {
            this.el.designerError.hidden = true;
            this.el.designerError.textContent = '';
        }
        if (this.preview && this.preview.kind === 'designer') {
            this.preview = null;
            this.previewPayload = null;
            this.previewErrorText = '';
            this.el.previewModal.hidden = true;
        }
    }

    clearDesignerError() {
        if (!this.designer) return;
        if (!this.designer.error) return;
        this.designer.error = '';
        this.renderDesignerError();
    }

    renderDesignerError() {
        const message = this.designer && this.designer.error ? this.designer.error : '';
        this.el.designerError.hidden = !message;
        this.el.designerError.textContent = message;
    }

    renderDesigner() {
        const d = this.designer;
        if (!d) {
            this.el.designerModal.hidden = true;
            return;
        }
        this.el.designerTitle.textContent = d.mode === 'create' ? 'New table' : `Design ${d.schema}.${d.name}`;
        this.el.designerSchema.value = d.schema;
        this.el.designerSchema.disabled = d.mode === 'alter';
        this.el.designerName.value = d.name;
        this.el.designerName.disabled = d.mode === 'alter';
        this.el.designerModeLabel.textContent = d.mode === 'create'
            ? 'Generates a CREATE TABLE script only; nothing is run.'
            : 'Generates the ALTER TABLE script only; nothing is run.';
        this.el.designerModal.hidden = false;
        this.renderDesignerError();
        this.renderDesignerColumns();
        this.renderDesignerIndexes();
        this.renderDesignerForeignKeys();
        this.renderDesignerChecks();
        this.renderDesignerFooter();
    }

    renderDesignerFooter() {
        const d = this.designer;
        if (!d) return;
        const busyKind = this.pendingRequest ? this.pendingRequest.kind : null;
        const generating = !!d.generating || busyKind === 'designerPreview' || busyKind === 'designerScript';
        this.el.designerGenerate.disabled = generating;
        this.el.designerGenerate.innerHTML = generating
            ? '<i class="codicon codicon-loading"></i> Generating…'
            : '<i class="codicon codicon-code"></i> Generate SQL';
        this.el.designerCancel.disabled = generating;
        this.el.designerClose.disabled = generating;
    }

    renderDesignerColumns() {
        const d = this.designer;
        if (!d) return;
        this.el.designerColumns.innerHTML = '';
        d.columns.forEach(col => {
            const isComputed = !!col.computed;
            const isExisting = !!col.originalName;
            const currentType = String(col.type || 'int');
            const typeOptions = DB_DESIGNER_TYPES.slice();
            if (!typeOptions.some(t => t.toLowerCase() === currentType.toLowerCase())) typeOptions.push(currentType);
            const optionsHtml = typeOptions.map(t => `<option value="${dbEscape(t)}">${dbEscape(t)}</option>`).join('');
            const tr = document.createElement('tr');
            tr.dataset.key = col.key;
            if (isComputed) tr.className = 'db-designer-computed';
            tr.innerHTML = `
                <td><input type="text" class="db-des-input db-des-name" placeholder="Column name" spellcheck="false" autocomplete="off"></td>
                <td><select class="db-des-input db-des-type">${optionsHtml}</select></td>
                <td><input type="text" class="db-des-input db-des-args" spellcheck="false" autocomplete="off" title="Length, precision/scale, or max"></td>
                <td class="db-des-center"><input type="checkbox" class="db-des-null"></td>
                <td class="db-des-center"><input type="checkbox" class="db-des-pk"></td>
                <td class="db-des-center"><input type="checkbox" class="db-des-identity"></td>
                <td><input type="text" class="db-des-input db-des-default" placeholder="0, GETDATE(), N'x'" spellcheck="false" autocomplete="off"></td>
                <td class="db-des-center"><button type="button" class="db-icon-btn db-des-remove" title="Remove this column"><i class="codicon codicon-trash"></i></button></td>`;
            this.el.designerColumns.appendChild(tr);

            const nameInput = tr.querySelector('.db-des-name');
            const typeSelect = tr.querySelector('.db-des-type');
            const argsInput = tr.querySelector('.db-des-args');
            const nullCheck = tr.querySelector('.db-des-null');
            const pkCheck = tr.querySelector('.db-des-pk');
            const identityCheck = tr.querySelector('.db-des-identity');
            const defaultInput = tr.querySelector('.db-des-default');

            nameInput.value = col.name;
            const matchedType = [...typeSelect.options].find(option => option.value.toLowerCase() === currentType.toLowerCase());
            if (matchedType) typeSelect.value = matchedType.value;
            argsInput.value = col.args == null ? '' : col.args;
            defaultInput.value = col.default == null ? '' : col.default;

            const syncState = () => {
                nameInput.disabled = isComputed;
                nameInput.title = isComputed ? 'Computed columns cannot be altered here; you can drop the column.' : '';
                const typeLocked = isComputed || (isExisting && col.identity);
                typeSelect.disabled = typeLocked;
                argsInput.disabled = typeLocked;
                typeSelect.title = typeLocked && !isComputed ? 'Identity columns cannot be altered; only their name can change.' : 'Data type';
                argsInput.placeholder = DB_DESIGNER_TYPE_DEFAULTS[String(col.type || '').toLowerCase()] || '—';
                nullCheck.checked = !!col.nullable;
                nullCheck.disabled = isComputed || (isExisting && col.identity) || col.identity || col.primaryKey;
                nullCheck.title = 'Allow NULL';
                pkCheck.checked = !!col.primaryKey;
                pkCheck.disabled = isComputed;
                pkCheck.title = 'Part of the primary key (columns in list order)';
                identityCheck.checked = !!col.identity;
                identityCheck.disabled = isComputed || isExisting;
                identityCheck.title = isExisting
                    ? 'Identity cannot be changed on an existing column.'
                    : 'Auto increment: IDENTITY(1,1), integer types only';
                defaultInput.disabled = isComputed || col.identity;
                defaultInput.title = col.identity ? 'An identity column cannot have a default value.' : 'Default value: a SQL expression';
            };
            syncState();

            nameInput.addEventListener('input', () => {
                col.name = nameInput.value;
                this.clearDesignerError();
                this.renderDesignerIndexes();
                this.renderDesignerForeignKeys();
            });
            typeSelect.addEventListener('change', () => {
                col.type = typeSelect.value;
                col.args = DB_DESIGNER_TYPE_DEFAULTS[col.type.toLowerCase()] || '';
                argsInput.value = col.args;
                syncState();
                this.clearDesignerError();
            });
            argsInput.addEventListener('input', () => {
                col.args = argsInput.value;
                this.clearDesignerError();
            });
            nullCheck.addEventListener('change', () => {
                col.nullable = nullCheck.checked;
                this.clearDesignerError();
            });
            pkCheck.addEventListener('change', () => {
                col.primaryKey = pkCheck.checked;
                if (col.primaryKey) col.nullable = false;
                syncState();
                this.clearDesignerError();
            });
            identityCheck.addEventListener('change', () => {
                col.identity = identityCheck.checked;
                if (col.identity) {
                    if (!DB_DESIGNER_INTEGER_TYPES.has(String(col.type || '').toLowerCase())) {
                        col.type = 'int';
                        col.args = '';
                        const matched = [...typeSelect.options].find(option => option.value.toLowerCase() === 'int');
                        if (matched) typeSelect.value = matched.value;
                        argsInput.value = '';
                    }
                    col.nullable = false;
                    col.default = '';
                    defaultInput.value = '';
                    if (!d.columns.some(other => other !== col && other.primaryKey)) col.primaryKey = true;
                }
                syncState();
                this.clearDesignerError();
            });
            defaultInput.addEventListener('input', () => {
                col.default = defaultInput.value;
                this.clearDesignerError();
            });
            tr.querySelector('.db-des-remove').addEventListener('click', () => this.removeDesignerColumn(col.key));
        });
    }

    addDesignerColumn() {
        const d = this.designer;
        if (!d) return;
        d.columns.push(this.newDesignerColumn({ name: '', type: 'int', args: '', nullable: true }));
        this.clearDesignerError();
        this.renderDesignerColumns();
        this.renderDesignerIndexes();
        this.renderDesignerForeignKeys();
        const rows = this.el.designerColumns.querySelectorAll('tr');
        const last = rows[rows.length - 1];
        if (last) {
            const input = last.querySelector('.db-des-name');
            if (input) input.focus();
        }
    }

    removeDesignerColumn(key) {
        const d = this.designer;
        if (!d) return;
        const index = d.columns.findIndex(col => col.key === key);
        if (index === -1) return;
        d.columns.splice(index, 1);
        for (const ix of d.newIndexes) ix.columns = ix.columns.filter(k => k !== key);
        for (const fk of d.newForeignKeys) fk.localColumns = fk.localColumns.filter(k => k !== key);
        this.clearDesignerError();
        this.renderDesignerColumns();
        this.renderDesignerIndexes();
        this.renderDesignerForeignKeys();
    }

    // === Designer: indexes and foreign keys =================================

    addDesignerIndex() {
        const d = this.designer;
        if (!d) return;
        d.newIndexes.push({ key: 'i' + (this.designerRowKey++), name: '', unique: false, columns: [] });
        this.clearDesignerError();
        this.renderDesignerIndexes();
    }

    addDesignerForeignKey() {
        const d = this.designer;
        if (!d) return;
        d.newForeignKeys.push({
            key: 'f' + (this.designerRowKey++),
            name: '',
            localColumns: [],
            refSchema: '',
            refTable: '',
            refColumns: [],
            onDelete: 'NO ACTION',
            onUpdate: 'NO ACTION'
        });
        this.clearDesignerError();
        this.renderDesignerForeignKeys();
    }

    renderDesignerIndexes() {
        const d = this.designer;
        if (!d) return;
        const container = this.el.designerIndexes;
        container.innerHTML = '';
        if (d.existingIndexes.length === 0 && d.newIndexes.length === 0) {
            container.innerHTML = '<p class="db-designer-empty">No indexes yet. Add one to index one or several columns.</p>';
        }
        for (const ix of d.existingIndexes) {
            const dropped = d.dropIndexes.has(ix.name);
            const item = document.createElement('div');
            item.className = 'db-designer-item db-designer-existing' + (dropped ? ' db-designer-dropping' : '');
            item.innerHTML = `
                <div class="db-designer-item-head">
                    <span class="db-designer-item-name">${dbEscape(ix.name)}</span>
                    ${ix.unique ? '<span class="db-designer-badge">unique</span>' : ''}
                    ${ix.isConstraint ? '<span class="db-designer-badge">constraint</span>' : ''}
                    <span class="db-designer-item-cols">(${ix.columns.map(dbEscape).join(', ')})</span>
                    <span class="db-designer-item-grow"></span>
                    <button type="button" class="db-btn db-des-drop">${dropped ? 'Undo drop' : 'Drop'}</button>
                </div>`;
            item.querySelector('.db-des-drop').addEventListener('click', () => {
                if (dropped) d.dropIndexes.delete(ix.name);
                else d.dropIndexes.add(ix.name);
                this.clearDesignerError();
                this.renderDesignerIndexes();
            });
            container.appendChild(item);
        }
        for (const ix of d.newIndexes) {
            const chosen = ix.columns.map(key => d.columns.find(col => col.key === key)).filter(Boolean);
            const available = d.columns.filter(col => col.name.trim() && !ix.columns.includes(col.key));
            const chips = chosen.length > 0
                ? chosen.map(col => `<span class="db-des-chip">${dbEscape(col.name.trim() || '(unnamed)')}<button type="button" class="db-des-chip-remove" data-col-key="${dbEscape(col.key)}" title="Remove this column">×</button></span>`).join('')
                : '<span class="db-designer-empty-inline">No column yet</span>';
            const item = document.createElement('div');
            item.className = 'db-designer-item';
            item.dataset.key = ix.key;
            item.innerHTML = `
                <div class="db-designer-item-head">
                    <input type="text" class="db-des-input db-des-index-name" placeholder="Index name (auto if empty)" spellcheck="false" autocomplete="off">
                    <label class="db-des-check"><input type="checkbox" class="db-des-index-unique"> Unique</label>
                    <span class="db-designer-item-cols">${chips}</span>
                    <select class="db-des-input db-des-addcol" title="Add a column to the index; add several for a composite index">
                        <option value="">+ Add column…</option>
                        ${available.map(col => `<option value="${dbEscape(col.key)}">${dbEscape(col.name.trim())}</option>`).join('')}
                    </select>
                    <span class="db-designer-item-grow"></span>
                    <button type="button" class="db-icon-btn db-des-item-remove" title="Remove this index"><i class="codicon codicon-trash"></i></button>
                </div>`;
            container.appendChild(item);
            const nameInput = item.querySelector('.db-des-index-name');
            const uniqueCheck = item.querySelector('.db-des-index-unique');
            nameInput.value = ix.name;
            uniqueCheck.checked = !!ix.unique;
            nameInput.addEventListener('input', () => { ix.name = nameInput.value; this.clearDesignerError(); });
            uniqueCheck.addEventListener('change', () => { ix.unique = uniqueCheck.checked; this.clearDesignerError(); });
            item.querySelectorAll('.db-des-chip-remove').forEach(button => {
                button.addEventListener('click', () => {
                    ix.columns = ix.columns.filter(key => key !== button.dataset.colKey);
                    this.clearDesignerError();
                    this.renderDesignerIndexes();
                });
            });
            const addSelect = item.querySelector('.db-des-addcol');
            addSelect.addEventListener('change', () => {
                if (!addSelect.value) return;
                if (!ix.columns.includes(addSelect.value)) ix.columns.push(addSelect.value);
                this.clearDesignerError();
                this.renderDesignerIndexes();
            });
            item.querySelector('.db-des-item-remove').addEventListener('click', () => {
                d.newIndexes = d.newIndexes.filter(entry => entry.key !== ix.key);
                this.clearDesignerError();
                this.renderDesignerIndexes();
            });
        }
    }

    // === Designer: check constraints =========================================

    addDesignerCheck() {
        const d = this.designer;
        if (!d) return;
        d.newChecks.push({ key: 'k' + (this.designerRowKey++), name: '', expression: '' });
        this.clearDesignerError();
        this.renderDesignerChecks();
        const rows = this.el.designerChecks.querySelectorAll('.db-designer-item');
        const last = rows[rows.length - 1];
        if (last) {
            const input = last.querySelector('.db-des-check-expression');
            if (input) input.focus();
        }
    }

    renderDesignerChecks() {
        const d = this.designer;
        if (!d) return;
        const container = this.el.designerChecks;
        container.innerHTML = '';
        if (d.existingChecks.length === 0 && d.newChecks.length === 0) {
            container.innerHTML = '<p class="db-designer-empty">No check constraints yet. Add one to restrict the values of a row.</p>';
        }
        for (const check of d.existingChecks) {
            const dropped = d.dropChecks.has(check.name);
            const item = document.createElement('div');
            item.className = 'db-designer-item db-designer-existing' + (dropped ? ' db-designer-dropping' : '');
            item.innerHTML = `
                <div class="db-designer-item-head">
                    <span class="db-designer-item-name">${dbEscape(check.name)}</span>
                    <span class="db-designer-item-cols">CHECK (${dbEscape(check.expression)})</span>
                    <span class="db-designer-item-grow"></span>
                    <button type="button" class="db-btn db-des-drop">${dropped ? 'Undo drop' : 'Drop'}</button>
                </div>`;
            item.querySelector('.db-des-drop').addEventListener('click', () => {
                if (dropped) d.dropChecks.delete(check.name);
                else d.dropChecks.add(check.name);
                this.clearDesignerError();
                this.renderDesignerChecks();
            });
            container.appendChild(item);
        }
        for (const check of d.newChecks) {
            const item = document.createElement('div');
            item.className = 'db-designer-item';
            item.dataset.key = check.key;
            item.innerHTML = `
                <div class="db-designer-item-head">
                    <input type="text" class="db-des-input db-des-check-name" placeholder="Check name (auto if empty)" spellcheck="false" autocomplete="off">
                    <input type="text" class="db-des-input db-des-check-expression db-designer-item-grow" placeholder="Expression, e.g. Price > 0 AND Name <> ''" spellcheck="false" autocomplete="off">
                    <button type="button" class="db-icon-btn db-des-item-remove" title="Remove this check constraint"><i class="codicon codicon-trash"></i></button>
                </div>`;
            container.appendChild(item);
            const nameInput = item.querySelector('.db-des-check-name');
            const expressionInput = item.querySelector('.db-des-check-expression');
            nameInput.value = check.name;
            expressionInput.value = check.expression;
            nameInput.addEventListener('input', () => { check.name = nameInput.value; this.clearDesignerError(); });
            expressionInput.addEventListener('input', () => { check.expression = expressionInput.value; this.clearDesignerError(); });
            item.querySelector('.db-des-item-remove').addEventListener('click', () => {
                d.newChecks = d.newChecks.filter(entry => entry.key !== check.key);
                this.clearDesignerError();
                this.renderDesignerChecks();
            });
        }
    }

    renderDesignerForeignKeys() {
        const d = this.designer;
        if (!d) return;
        const container = this.el.designerForeignKeys;
        container.innerHTML = '';
        if (d.existingForeignKeys.length === 0 && d.newForeignKeys.length === 0) {
            container.innerHTML = '<p class="db-designer-empty">No foreign keys yet. Add one to link a column to another table.</p>';
        }
        for (const fk of d.existingForeignKeys) {
            const dropped = d.dropForeignKeys.has(fk.name);
            const actions = [
                fk.onDelete && fk.onDelete !== 'NO ACTION' ? `ON DELETE ${fk.onDelete}` : '',
                fk.onUpdate && fk.onUpdate !== 'NO ACTION' ? `ON UPDATE ${fk.onUpdate}` : ''
            ].filter(Boolean).join(' ');
            const item = document.createElement('div');
            item.className = 'db-designer-item db-designer-existing' + (dropped ? ' db-designer-dropping' : '');
            item.innerHTML = `
                <div class="db-designer-item-head">
                    <span class="db-designer-item-name">${dbEscape(fk.name)}</span>
                    <span class="db-designer-item-cols">(${fk.columns.map(dbEscape).join(', ')}) → ${dbEscape(fk.refSchema)}.${dbEscape(fk.refTable)} (${fk.refColumns.map(dbEscape).join(', ')})${actions ? ' ' + dbEscape(actions) : ''}</span>
                    <span class="db-designer-item-grow"></span>
                    <button type="button" class="db-btn db-des-drop">${dropped ? 'Undo drop' : 'Drop'}</button>
                </div>`;
            item.querySelector('.db-des-drop').addEventListener('click', () => {
                if (dropped) d.dropForeignKeys.delete(fk.name);
                else d.dropForeignKeys.add(fk.name);
                this.clearDesignerError();
                this.renderDesignerForeignKeys();
            });
            container.appendChild(item);
        }
        const tables = this.designerTables(d.database);
        for (const fk of d.newForeignKeys) {
            const item = document.createElement('div');
            item.className = 'db-designer-item';
            item.dataset.key = fk.key;
            const tableOptions = tables.map(object => {
                const selected = object.schema === fk.refSchema && object.name === fk.refTable;
                return `<option value="${dbEscape(JSON.stringify([object.schema, object.name]))}"${selected ? ' selected' : ''}>${dbEscape(object.schema)}.${dbEscape(object.name)}</option>`;
            });
            const targetKnown = tables.some(object => object.schema === fk.refSchema && object.name === fk.refTable);
            if (fk.refTable && !targetKnown) {
                tableOptions.push(`<option value="${dbEscape(JSON.stringify([fk.refSchema, fk.refTable]))}" selected>${dbEscape(fk.refSchema)}.${dbEscape(fk.refTable)}</option>`);
            }
            const localChips = fk.localColumns.map(key => d.columns.find(col => col.key === key)).filter(Boolean)
                .map(col => `<span class="db-des-chip">${dbEscape(col.name.trim() || '(unnamed)')}<button type="button" class="db-des-chip-remove" data-kind="local" data-col-key="${dbEscape(col.key)}" title="Remove this column">×</button></span>`).join('');
            const availableLocal = d.columns.filter(col => col.name.trim() && !fk.localColumns.includes(col.key));
            let refHtml = '';
            const targetKey = fk.refSchema && fk.refTable ? `${fk.refSchema}.${fk.refTable}` : '';
            if (!fk.refTable) {
                refHtml = '<span class="db-designer-empty-inline">Choose the referenced table first.</span>';
            } else {
                const targets = d.targetColumns.get(targetKey);
                if (!targets) {
                    const failed = d.targetErrors && d.targetErrors.get(targetKey);
                    if (failed) {
                        refHtml = `<span class="db-designer-empty-inline">Could not load the columns: ${dbEscape(failed)}</span>`;
                    } else {
                        this.ensureDesignerTargetColumns(fk);
                        refHtml = '<span class="db-designer-empty-inline">Loading columns…</span>';
                    }
                } else {
                    const refChips = fk.refColumns.map(name => `<span class="db-des-chip">${dbEscape(name)}<button type="button" class="db-des-chip-remove" data-kind="ref" data-ref-name="${dbEscape(name)}" title="Remove this column">×</button></span>`).join('');
                    const availableRef = targets.filter(target => !fk.refColumns.some(name => String(name).toLowerCase() === String(target.name).toLowerCase()));
                    const refSelect = `<select class="db-des-input db-des-fk-addref"><option value="">+ Add column…</option>${availableRef.map(target => `<option value="${dbEscape(target.name)}">${dbEscape(target.name)} (${dbEscape(target.type)})</option>`).join('')}</select>`;
                    refHtml = refChips + ' ' + refSelect;
                }
            }
            item.innerHTML = `
                <div class="db-designer-item-head">
                    <input type="text" class="db-des-input db-des-fk-name" placeholder="Foreign key name (auto if empty)" spellcheck="false" autocomplete="off">
                    <button type="button" class="db-icon-btn db-des-item-remove" title="Remove this foreign key"><i class="codicon codicon-trash"></i></button>
                </div>
                <div class="db-designer-fk-grid">
                    <span class="db-designer-fk-label">Columns</span>
                    <span class="db-designer-item-cols">
                        ${localChips || '<span class="db-designer-empty-inline">No column yet</span>'}
                        <select class="db-des-input db-des-fk-addlocal"><option value="">+ Add column…</option>${availableLocal.map(col => `<option value="${dbEscape(col.key)}">${dbEscape(col.name.trim())}</option>`).join('')}</select>
                    </span>
                    <span class="db-designer-fk-label">References</span>
                    <select class="db-des-input db-des-fk-table"><option value="">Choose a table…</option>${tableOptions.join('')}</select>
                    <span class="db-designer-fk-label"></span>
                    <span class="db-designer-item-cols">${refHtml}</span>
                    <span class="db-designer-fk-label">On delete / update</span>
                    <span class="db-designer-fk-actions">
                        <select class="db-des-input db-des-fk-ondelete" title="ON DELETE action">${DB_DESIGNER_ACTIONS.map(action => `<option value="${dbEscape(action)}"${action === fk.onDelete ? ' selected' : ''}>${dbEscape(action)}</option>`).join('')}</select>
                        <select class="db-des-input db-des-fk-onupdate" title="ON UPDATE action">${DB_DESIGNER_ACTIONS.map(action => `<option value="${dbEscape(action)}"${action === fk.onUpdate ? ' selected' : ''}>${dbEscape(action)}</option>`).join('')}</select>
                    </span>
                </div>`;
            container.appendChild(item);

            const nameInput = item.querySelector('.db-des-fk-name');
            nameInput.value = fk.name;
            nameInput.addEventListener('input', () => { fk.name = nameInput.value; this.clearDesignerError(); });
            item.querySelector('.db-des-item-remove').addEventListener('click', () => {
                d.newForeignKeys = d.newForeignKeys.filter(entry => entry.key !== fk.key);
                this.clearDesignerError();
                this.renderDesignerForeignKeys();
            });
            item.querySelectorAll('.db-des-chip-remove').forEach(button => {
                button.addEventListener('click', () => {
                    if (button.dataset.kind === 'local') {
                        fk.localColumns = fk.localColumns.filter(key => key !== button.dataset.colKey);
                    } else {
                        const refName = button.dataset.refName;
                        fk.refColumns = fk.refColumns.filter(name => name !== refName);
                    }
                    this.clearDesignerError();
                    this.renderDesignerForeignKeys();
                });
            });
            const addLocal = item.querySelector('.db-des-fk-addlocal');
            addLocal.addEventListener('change', () => {
                if (!addLocal.value) return;
                if (!fk.localColumns.includes(addLocal.value)) fk.localColumns.push(addLocal.value);
                this.clearDesignerError();
                this.renderDesignerForeignKeys();
            });
            const tableSelect = item.querySelector('.db-des-fk-table');
            tableSelect.addEventListener('change', () => {
                if (!tableSelect.value) {
                    fk.refSchema = '';
                    fk.refTable = '';
                    fk.refColumns = [];
                } else {
                    try {
                        const [refSchema, refTable] = JSON.parse(tableSelect.value);
                        fk.refSchema = refSchema;
                        fk.refTable = refTable;
                    } catch {
                        fk.refSchema = '';
                        fk.refTable = '';
                    }
                    fk.refColumns = [];
                }
                if (d.targetErrors) d.targetErrors.delete(fk.refSchema && fk.refTable ? `${fk.refSchema}.${fk.refTable}` : '');
                this.clearDesignerError();
                this.renderDesignerForeignKeys();
            });
            const addRef = item.querySelector('.db-des-fk-addref');
            if (addRef) {
                addRef.addEventListener('change', () => {
                    if (!addRef.value) return;
                    if (!fk.refColumns.includes(addRef.value)) fk.refColumns.push(addRef.value);
                    this.clearDesignerError();
                    this.renderDesignerForeignKeys();
                });
            }
            item.querySelector('.db-des-fk-ondelete').addEventListener('change', event => {
                fk.onDelete = event.target.value;
                this.clearDesignerError();
            });
            item.querySelector('.db-des-fk-onupdate').addEventListener('change', event => {
                fk.onUpdate = event.target.value;
                this.clearDesignerError();
            });
        }
    }

    ensureDesignerTargetColumns(fk) {
        const d = this.designer;
        if (!d || !fk.refSchema || !fk.refTable) return;
        const key = `${fk.refSchema}.${fk.refTable}`;
        if (d.targetColumns.has(key) || this.designerPendingKeys.has(key)) return;
        if (d.targetErrors && d.targetErrors.has(key)) return;
        const requestId = ++this.requestSeq;
        this.designerPendingKeys.add(key);
        this.designerColumnRequests.set(requestId, key);
        vscode.postMessage({ command: 'dataBrowserDesignerColumns', database: d.database, schema: fk.refSchema, name: fk.refTable, requestId });
    }

    onDesignerColumns(message) {
        const key = this.designerColumnRequests.get(message.requestId);
        if (!key) return;
        this.designerColumnRequests.delete(message.requestId);
        this.designerPendingKeys.delete(key);
        const d = this.designer;
        if (!d) return;
        if (d.targetErrors) d.targetErrors.delete(key);
        const columns = Array.isArray(message.columns) ? message.columns : [];
        d.targetColumns.set(key, columns);
        const names = new Set(columns.map(col => String(col.name).toLowerCase()));
        for (const fk of d.newForeignKeys) {
            if (`${fk.refSchema}.${fk.refTable}` === key) {
                fk.refColumns = fk.refColumns.filter(name => names.has(String(name).toLowerCase()));
            }
        }
        this.renderDesignerForeignKeys();
    }

    designerPayload() {
        const d = this.designer;
        const columnName = key => {
            const column = d.columns.find(col => col.key === key);
            return column ? column.name.trim() : '';
        };
        const payload = {
            schema: String(d.schema || '').trim(),
            name: String(d.name || '').trim(),
            columns: d.columns.map(col => ({
                originalName: col.originalName || null,
                name: String(col.name || '').trim(),
                type: String(col.type || '').trim(),
                args: String(col.args == null ? '' : col.args).trim(),
                nullable: !!col.nullable,
                identity: !!col.identity,
                primaryKey: !!col.primaryKey,
                default: String(col.default || '').trim(),
                computed: !!col.computed
            })),
            indexes: d.newIndexes.map(ix => ({
                name: String(ix.name || '').trim(),
                unique: !!ix.unique,
                columns: ix.columns.map(columnName).filter(Boolean)
            })),
            foreignKeys: d.newForeignKeys.map(fk => ({
                name: String(fk.name || '').trim(),
                columns: fk.localColumns.map(columnName).filter(Boolean),
                refSchema: fk.refSchema || '',
                refTable: fk.refTable || '',
                refColumns: [...fk.refColumns],
                onDelete: fk.onDelete,
                onUpdate: fk.onUpdate
            })),
            checks: d.newChecks.map(check => ({
                name: String(check.name || '').trim(),
                expression: String(check.expression || '').trim()
            }))
        };
        if (d.mode === 'alter') {
            payload.dropIndexes = [...d.dropIndexes];
            payload.dropForeignKeys = [...d.dropForeignKeys];
            payload.dropChecks = [...d.dropChecks];
        }
        return payload;
    }

    requestDesignerScript() {
        const d = this.designer;
        if (!d) return;
        if (d.generating || this.pendingRequest) return;
        const design = this.designerPayload();
        const requestId = ++this.requestSeq;
        d.generating = true;
        d.error = '';
        this.pendingRequest = { kind: 'designerPreview', requestId };
        this.renderDesignerError();
        this.renderDesignerFooter();
        this.setStatus('Generating the SQL…', '');
        vscode.postMessage({ command: 'dataBrowserDesignerScript', database: d.database, mode: d.mode, design, requestId });
    }

    onDesignerPreview(message) {
        if (!this.pendingRequest || this.pendingRequest.kind !== 'designerPreview' || this.pendingRequest.requestId !== message.requestId) return;
        const d = this.designer;
        if (!d) { this.pendingRequest = null; return; }
        const design = this.designerPayload();
        this.pendingRequest = null;
        d.generating = false;
        d.error = '';
        this.renderDesignerError();
        this.renderDesignerFooter();
        this.preview = {
            kind: 'designer',
            script: message.script,
            steps: message.steps,
            mode: message.mode,
            schema: message.schema,
            name: message.name,
            database: message.database
        };
        this.previewPayload = design;
        this.previewErrorText = '';
        this.renderPreview();
        this.setStatus('', '');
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
        if (action === 'designerLoad') {
            if (this.designerLoadRequest && this.designerLoadRequest.requestId === message.requestId) {
                this.designerLoadRequest = null;
                this.setStatus(message.message, 'error');
            }
            return;
        }
        if (action === 'designerColumns') {
            if (!this.designerColumnRequests.has(message.requestId)) return;
            const key = this.designerColumnRequests.get(message.requestId);
            this.designerColumnRequests.delete(message.requestId);
            this.designerPendingKeys.delete(key);
            if (this.designer) {
                if (this.designer.targetErrors) this.designer.targetErrors.set(key, message.message);
                this.designer.error = message.message;
                this.renderDesignerError();
                this.renderDesignerFooter();
                this.renderDesignerForeignKeys();
            }
            this.setStatus(message.message, 'error');
            return;
        }
        if (action === 'designerScript') {
            if (!this.pendingRequest || this.pendingRequest.kind !== 'designerPreview' || this.pendingRequest.requestId !== message.requestId) return;
            this.pendingRequest = null;
            if (this.designer) {
                this.designer.generating = false;
                this.designer.error = message.message;
                this.renderDesignerError();
                this.renderDesignerFooter();
            }
            this.setStatus(message.message, 'error');
            return;
        }
        if (action === 'designerQuery') {
            if (!this.pendingRequest || this.pendingRequest.kind !== 'designerScript' || this.pendingRequest.requestId !== message.requestId) return;
            this.pendingRequest = null;
            this.previewErrorText = message.message;
            this.renderPreview();
            this.renderDesignerFooter();
            this.setStatus(message.message, 'error');
            return;
        }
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
