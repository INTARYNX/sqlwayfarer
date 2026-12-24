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
    baseType, columnEditable, isStringType, literalFromText, buildChangeScript
} = require('./dataBrowser');
const { decodeWindows1252, fitsWindows1252, isUtf8 } = require('./windows1252');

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
    return isUtf8(buffer) ? buffer.toString('utf8') : decodeWindows1252(buffer);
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

// === The numbers and the dates of another country ===
//
// Excel writes a CSV the way Windows is set: 1'234,50 and 31.12.2026 in half of Europe. A whole
// column is looked at to know how it is written; what could be read in two ways (03/04/2026) is an
// error, unless another value of the file, or its semicolons, tell.

const NUMBER_TYPES = new Set(['decimal', 'numeric', 'money', 'smallmoney', 'float', 'real']);
const DATE_TYPES = new Set(['date', 'datetime', 'datetime2', 'smalldatetime']);
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const COMMA_DECIMAL = /^[+-]?(?:\d+|\d{1,3}(?:[ .'’\u00a0\u202f]\d{3})+)(?:,\d+)?$/;
const POINT_DECIMAL = /^[+-]?\d{1,3}(?:[ ,'’\u00a0\u202f]\d{3})+(?:\.\d+)?$/;
const LOCAL_DATE = /^(\d{1,2})([./-])(\d{1,2})\2(\d{4})(?:[ T](\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/;

// How the numbers of a column are read: { read, note }, or null when they are plain.
function numberReader(values, semicolons) {
    const odd = values.filter(value => !PLAIN_NUMBER.test(value));
    if (odd.length === 0) return null;
    // "1,234" alone is 1234 for some and 1.234 for others.
    const comma = values.every(value => COMMA_DECIMAL.test(value)) && (semicolons || odd.some(value => !POINT_DECIMAL.test(value)));
    if (comma) return { read: value => value.replace(/[ .'’\u00a0\u202f]/g, '').replace(',', '.'), note: 'a decimal comma' };
    const point = odd.every(value => POINT_DECIMAL.test(value)) && odd.some(value => !COMMA_DECIMAL.test(value));
    return point ? { read: value => value.replace(/[ ,'’\u00a0\u202f]/g, ''), note: 'separators between the thousands' } : null;
}

// 'dmy', 'mdy', or null when the values do not tell.
function dateOrder(values) {
    const parts = values.map(value => LOCAL_DATE.exec(value)).filter(Boolean);
    if (parts.length === 0) return null;
    if (parts.some(m => m[2] === '.' || Number(m[1]) > 12)) return 'dmy';
    return parts.some(m => Number(m[3]) > 12) ? 'mdy' : null;
}

function dateReader(values, order) {
    if (!order || !values.some(value => LOCAL_DATE.test(value))) return null;
    return {
        read: value => {
            const m = LOCAL_DATE.exec(value);
            if (!m) return value;
            const [day, month] = order === 'dmy' ? [m[1], m[3]] : [m[3], m[1]];
            return `${m[4]}-${month.padStart(2, '0')}-${day.padStart(2, '0')}${m[5] ? ` ${m[5]}` : ''}`;
        },
        note: order === 'dmy' ? 'the day before the month' : 'the month before the day'
    };
}

// column name -> how its values are read. columns: [{ column, values }].
function readersOf(columns, semicolons) {
    const typeOf = column => baseType(column.baseType || column.type);
    const dates = columns.filter(({ column }) => DATE_TYPES.has(typeOf(column)));
    // One file is written in one country: a column that tells speaks for the others.
    const orders = new Set(dates.map(({ values }) => dateOrder(values)).filter(Boolean));
    const common = orders.size === 1 ? [...orders][0] : (orders.size === 0 && semicolons ? 'dmy' : null);
    const readers = new Map();
    for (const { column, values } of columns) {
        const reader = NUMBER_TYPES.has(typeOf(column)) ? numberReader(values, semicolons)
            : DATE_TYPES.has(typeOf(column)) ? dateReader(values, dateOrder(values) || common) : null;
        if (reader) readers.set(column.name, reader);
    }
    return readers;
}

// The length a text column was declared with, or null when it has none.
function declaredLength(column) {
    const match = /^n?(?:var)?char\((\d+)\)$/i.exec(String(column.storageType || column.type || ''));
    return match ? Number(match[1]) : null;
}

const MAX_IMPORT_ERRORS = 10;

// The INSERT script of the mapped rows. Row numbers in the errors count the
// data rows (the header is not one). Nothing is executed: the same
// transaction-wrapped script as the Data Browser changes.
function buildImportScript(meta, dataRows, rawMapping, { database = '', now = new Date(), columnCount, delimiter = '' } = {}) {
    if (!meta || meta.type === 'view') throw new Error('Only tables can be imported into.');
    const rows = Array.isArray(dataRows) ? dataRows : [];
    if (rows.length === 0) throw new Error('The file has no data rows to import.');
    if (rows.length > MAX_IMPORT_ROWS) {
        throw new Error(`The file has ${rows.length} data rows; import at most ${MAX_IMPORT_ROWS} rows at a time.`);
    }
    const mapping = normalizeMapping(meta, rawMapping, columnCount);
    if (mapping.length === 0) throw new Error('Map at least one CSV column to a table column.');
    const columnOf = new Map((meta.columns || []).map(column => [column.name, column]));
    const columns = mapping.map(entry => {
        const column = columnOf.get(entry.column);
        const valueOf = row => cellValue(column, Array.isArray(row) ? row[entry.sourceIndex] : undefined);
        return { column, valueOf, values: rows.map(valueOf).filter(value => value !== null && value !== '').map(value => value.trim()), length: declaredLength(column) };
    });
    const readers = readersOf(columns, delimiter === 'semicolon');
    const notes = columns.filter(({ column }) => readers.has(column.name)).map(({ column }) => `[${column.name}] was read with ${readers.get(column.name).note}.`);
    const errors = [];
    const lossy = new Set();
    const inserts = rows.map((row, rowIndex) => ({
        cells: columns.map(({ column, valueOf, length }) => {
            const raw = valueOf(row);
            const reader = readers.get(column.name);
            const value = reader && raw ? reader.read(raw.trim()) : raw;
            try {
                literalFromText(column, value);
                if (length !== null && value !== null && value.length > length) throw new Error(`[${column.name}] holds ${length} characters, and this text has ${value.length}.`);
            } catch (error) {
                errors.push(`Row ${rowIndex + 1}: ${error.message}`);
            }
            if (value && /^(?:var)?char\b|^text\b/i.test(column.storageType || column.type) && !fitsWindows1252(value)) lossy.add(column.name);
            return { column: column.name, value };
        })
    }));
    // All at once: a file is corrected in one go.
    if (errors.length > 0) throw new Error([...errors.slice(0, MAX_IMPORT_ERRORS), ...(errors.length > MAX_IMPORT_ERRORS ? [`and ${errors.length - MAX_IMPORT_ERRORS} more.`] : [])].join('\n'));
    for (const name of lossy) notes.push(`[${name}] is not a Unicode column: some letters of the file may become "?" in it, depending on its collation.`);
    return buildChangeScript(meta, { inserts }, { database, now, notes });
}

module.exports = {
    MAX_IMPORT_ROWS, MAX_IMPORT_CHARS, SAMPLE_ROWS, DELIMITER_OPTIONS,
    decodeImportBuffer, resolveDelimiterOption, delimiterOptionName,
    detectDelimiter, parseDelimited, guessHeader, analyzeImport, importPreview,
    normalizeMapping, buildImportScript
};
