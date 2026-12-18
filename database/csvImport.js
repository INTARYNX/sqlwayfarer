/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// CSV and TXT import for the Data Browser: decodes a file (UTF-8, UTF-16 or
// Windows-1252), splits it into records (quoted fields, embedded delimiters
// and newlines), guesses the delimiter and the header row, proposes a column
// mapping and turns the rows into the INSERT script for one table. Pure (no
// connection, no vscode) so it is unit-tested directly; the handler owns the
// file dialog and keeps the parsed rows until the script is generated.

const {
    columnEditable, isStringType, literalFromText, buildChangeScript
} = require('./dataBrowser');

const MAX_IMPORT_ROWS = 10000;
const MAX_IMPORT_CHARS = 20000000;
const SAMPLE_ROWS = 5;
const DELIMITER_CANDIDATES = [',', '\t', ';', '|'];
const DELIMITER_OPTIONS = { auto: null, comma: ',', semicolon: ';', tab: '\t', pipe: '|' };

// === Bytes -> text ==========================================================

function swapUtf16(buffer) {
    const even = buffer.length % 2 === 0 ? buffer : buffer.slice(0, buffer.length - 1);
    const copy = Buffer.from(even);
    copy.swap16();
    return copy.toString('utf16le');
}

// The text of a CSV/TXT file: a byte order mark wins (Excel writes UTF-16
// from some locales), then UTF-8, then Windows-1252 (the ANSI code page of
// Excel's CSV export on Windows).
function decodeImportBuffer(buffer) {
    if (typeof buffer === 'string') return buffer;
    if (!Buffer.isBuffer(buffer)) return String(buffer == null ? '' : buffer);
    if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) return buffer.slice(2).toString('utf16le');
    if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) return swapUtf16(buffer.slice(2));
    if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) return buffer.slice(3).toString('utf8');
    if (typeof TextDecoder !== 'undefined') {
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
        } catch {
            try { return new TextDecoder('windows-1252').decode(buffer); } catch { /* fall through */ }
        }
    }
    return buffer.toString('utf8');
}

// === Delimiter detection ====================================================

// Excel can start a CSV with "sep=;" - that names the delimiter and is not a
// data row.
function sniffSepLine(text) {
    const match = /^sep=(.)\r?\n/i.exec(text);
    if (!match) return null;
    const ch = match[1];
    if (DELIMITER_CANDIDATES.includes(ch)) return { delimiter: ch, length: match[0].length };
    return null;
}

function resolveDelimiterOption(value) {
    if (value === undefined || value === null || value === '' || value === 'auto') return null;
    if (Object.prototype.hasOwnProperty.call(DELIMITER_OPTIONS, value)) return DELIMITER_OPTIONS[value];
    if (DELIMITER_CANDIDATES.includes(value)) return value;
    throw new Error(`Unknown delimiter: ${value}.`);
}

function delimiterOptionName(literal) {
    return Object.keys(DELIMITER_OPTIONS).find(name => DELIMITER_OPTIONS[name] === literal) || 'auto';
}

// Counts each candidate outside quotes over the first records of the file
// (up to 5 record breaks or 64 KB) and picks the most frequent: quoted text
// with commas inside a semicolon file must not swing the guess.
function detectDelimiter(text) {
    const counts = new Map(DELIMITER_CANDIDATES.map(delimiter => [delimiter, 0]));
    let inQuotes = false;
    let breaks = 0;
    const limit = Math.min(text.length, 65536);
    for (let i = 0; i < limit && breaks < 5; i++) {
        const ch = text[i];
        if (ch === '"') {
            if (inQuotes && text[i + 1] === '"') { i++; continue; }
            inQuotes = !inQuotes;
            continue;
        }
        if (inQuotes) continue;
        if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            breaks++;
            continue;
        }
        if (counts.has(ch)) counts.set(ch, counts.get(ch) + 1);
    }
    let best = ',';
    let bestCount = 0;
    for (const delimiter of DELIMITER_CANDIDATES) {
        const count = counts.get(delimiter);
        if (count > bestCount) { best = delimiter; bestCount = count; }
    }
    return best;
}

// === Records ================================================================

// RFC 4180 style records: quoted fields keep delimiters and newlines, "" is a
// literal quote, CRLF/LF/CR end a record. Completely empty lines are dropped.
function parseRows(text, delimiter) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    const pushRecord = () => {
        row.push(field);
        field = '';
        // A line with no value at all (blank, whitespace or only separators)
        // is not a record to import.
        if (!row.every(cell => String(cell).trim() === '')) rows.push(row);
        row = [];
    };
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
            if (ch === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; }
                else inQuotes = false;
            } else {
                field += ch;
            }
            continue;
        }
        if (ch === '"' && field === '') { inQuotes = true; continue; }
        if (ch === delimiter) { row.push(field); field = ''; continue; }
        if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            pushRecord();
            continue;
        }
        field += ch;
    }
    if (field !== '' || row.length > 0) pushRecord();
    return rows;
}

// Parses the whole text. options.delimiter: 'auto' (default), comma,
// semicolon, tab, pipe - or the literal character.
function parseDelimited(text, options = {}) {
    const source = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    if (source.length > MAX_IMPORT_CHARS) throw new Error('The file is too large to import.');
    let body = source;
    let delimiter = resolveDelimiterOption(options.delimiter);
    if (!delimiter) {
        const sep = sniffSepLine(body);
        if (sep) {
            delimiter = sep.delimiter;
            body = body.slice(sep.length);
        } else {
            delimiter = detectDelimiter(body);
        }
    }
    return { delimiter, delimiterName: delimiterOptionName(delimiter), rows: parseRows(body, delimiter) };
}

// === Header and mapping =====================================================

function looksNumeric(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return false;
    return /^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(text);
}

function normalizeColumnKey(value) {
    return String(value == null ? '' : value).trim().toLowerCase().replace(/[\s_-]+/g, '');
}

// Whether the first record names the columns: it matches a table column, or
// it is all text while the next record has numbers.
function guessHeader(rows, columnNames = []) {
    if (!rows || rows.length === 0) return false;
    const first = rows[0];
    if (!first.some(cell => String(cell == null ? '' : cell).trim() !== '')) return false;
    const names = new Set((columnNames || []).map(normalizeColumnKey).filter(Boolean));
    if (names.size > 0 && first.some(cell => names.has(normalizeColumnKey(cell)))) return true;
    if (rows.length < 2) return false;
    return first.every(cell => !looksNumeric(cell)) && rows[1].some(cell => looksNumeric(cell));
}

// One entry per writable table column: { column, sourceIndex }. Header names
// match a column case-insensitively, ignoring spaces, underscores and dashes;
// without headers (or no header matches at all) columns map by position.
function defaultMapping(headers, writable, hasHeader) {
    const mapping = writable.map(column => ({ column: column.name, sourceIndex: null }));
    if (!hasHeader) {
        mapping.forEach((entry, index) => { if (index < headers.length) entry.sourceIndex = index; });
        return mapping;
    }
    const normalizedHeaders = headers.map(normalizeColumnKey);
    let matched = 0;
    mapping.forEach(entry => {
        const index = normalizedHeaders.indexOf(normalizeColumnKey(entry.column));
        if (index !== -1) { entry.sourceIndex = index; matched++; }
    });
    if (matched === 0) {
        mapping.forEach((entry, index) => { if (index < headers.length) entry.sourceIndex = index; });
    }
    return mapping;
}

function writableColumns(meta) {
    return (meta && meta.columns ? meta.columns : []).filter(columnEditable);
}

// Reads the parsed file into what the import dialog shows: headers, a short
// sample, the row count and the proposed mapping. dataRows (all rows) stays
// on the extension side.
function analyzeImport(text, meta, options = {}) {
    if (!meta || meta.type === 'view') throw new Error('Only tables can be imported into.');
    const writable = writableColumns(meta);
    if (writable.length === 0) throw new Error('This table has no writable column to import into.');
    const parsed = parseDelimited(text, { delimiter: options.delimiter });
    if (parsed.rows.length === 0) throw new Error('The file is empty or has no rows.');
    const rows = parsed.rows;
    const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
    const hasHeader = options.hasHeader === undefined || options.hasHeader === null
        ? guessHeader(rows, (meta.columns || []).map(column => column.name))
        : !!options.hasHeader;
    const headerCells = hasHeader ? rows[0] : [];
    const dataRows = hasHeader ? rows.slice(1) : rows;
    if (dataRows.length > MAX_IMPORT_ROWS) {
        throw new Error(`The file has ${dataRows.length} data rows; import at most ${MAX_IMPORT_ROWS} rows at a time.`);
    }
    const headers = [];
    for (let i = 0; i < columnCount; i++) {
        const label = hasHeader && headerCells[i] !== undefined ? String(headerCells[i]).trim() : '';
        headers.push(label || `Column ${i + 1}`);
    }
    const sample = dataRows.slice(0, SAMPLE_ROWS).map(row => {
        const padded = row.slice(0, columnCount);
        while (padded.length < columnCount) padded.push('');
        return padded;
    });
    return {
        delimiter: parsed.delimiterName,
        hasHeader,
        headers,
        columnCount,
        rowCount: dataRows.length,
        sample,
        mapping: defaultMapping(headers, writable, hasHeader),
        dataRows
    };
}

// What goes to the page: everything except the full data rows.
function importPreview(analysis) {
    return {
        delimiter: analysis.delimiter,
        hasHeader: analysis.hasHeader,
        headers: analysis.headers,
        columnCount: analysis.columnCount,
        rowCount: analysis.rowCount,
        sample: analysis.sample,
        mapping: analysis.mapping
    };
}

// === Rows -> INSERT script ==================================================

function normalizeMapping(meta, rawMapping, columnCount) {
    const writable = writableColumns(meta);
    const byName = new Map(writable.map(column => [String(column.name).toLowerCase(), column]));
    const chosen = new Map();
    for (const entry of Array.isArray(rawMapping) ? rawMapping : []) {
        if (!entry || entry.column === undefined || entry.column === null) continue;
        const column = byName.get(String(entry.column).toLowerCase());
        if (!column) throw new Error(`Unknown or read-only column: ${entry.column}.`);
        if (entry.sourceIndex === null || entry.sourceIndex === undefined || entry.sourceIndex === '') continue;
        const index = Number(entry.sourceIndex);
        if (!Number.isInteger(index) || index < 0) throw new Error(`Invalid CSV column for [${column.name}].`);
        if (columnCount !== undefined && index >= columnCount) {
            throw new Error(`The CSV column ${index + 1} mapped to [${column.name}] does not exist in the file.`);
        }
        chosen.set(column.name, index);
    }
    return writable.filter(column => chosen.has(column.name))
        .map(column => ({ column: column.name, sourceIndex: chosen.get(column.name) }));
}

// An empty cell is NULL when the column allows it, the empty string for a
// NOT NULL string column; anything else is left for literalFromText to check.
function cellValue(column, raw) {
    if (raw === undefined || raw === null || raw === '') {
        if (column.nullable) return null;
        return isStringType(column.baseType || column.type) ? '' : null;
    }
    return String(raw);
}

// The INSERT script of the mapped rows. Row numbers in the errors count the
// data rows (the header is not one). Nothing is executed: the same
// transaction-wrapped script as the Data Browser changes.
function buildImportScript(meta, dataRows, rawMapping, { database = '', now = new Date(), columnCount } = {}) {
    if (!meta || meta.type === 'view') throw new Error('Only tables can be imported into.');
    const rows = Array.isArray(dataRows) ? dataRows : [];
    if (rows.length === 0) throw new Error('The file has no data rows to import.');
    if (rows.length > MAX_IMPORT_ROWS) {
        throw new Error(`The file has ${rows.length} data rows; import at most ${MAX_IMPORT_ROWS} rows at a time.`);
    }
    const mapping = normalizeMapping(meta, rawMapping, columnCount);
    if (mapping.length === 0) throw new Error('Map at least one CSV column to a table column.');
    const columnOf = new Map((meta.columns || []).map(column => [column.name, column]));
    const inserts = rows.map((row, rowIndex) => {
        const cells = mapping.map(entry => {
            const column = columnOf.get(entry.column);
            const raw = Array.isArray(row) ? row[entry.sourceIndex] : undefined;
            const value = cellValue(column, raw);
            try {
                literalFromText(column, value);
            } catch (error) {
                throw new Error(`Row ${rowIndex + 1}: ${error.message}`);
            }
            return { column: entry.column, value };
        });
        return { cells };
    });
    return buildChangeScript(meta, { inserts }, { database, now });
}

module.exports = {
    MAX_IMPORT_ROWS, MAX_IMPORT_CHARS, SAMPLE_ROWS, DELIMITER_OPTIONS,
    decodeImportBuffer, resolveDelimiterOption, delimiterOptionName,
    detectDelimiter, parseDelimited, guessHeader, analyzeImport, importPreview,
    normalizeMapping, buildImportScript
};
