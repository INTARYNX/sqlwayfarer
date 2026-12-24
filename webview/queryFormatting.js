/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// The part of the Query tool that turns a value or a result set into text: the
// value of a cell, CSV and JSON, the comparison used to sort. Mixed into
// QueryManager (see queryManager.js); the static methods become QueryManager's.
class QueryFormattingMethods {
    // === Formatting helpers ===

    // RFC 4180-style: quote fields containing the separator, quotes or newlines.
    // Used with '\t' for clipboard (pastes into Excel) and ',' for CSV export.
    static toDelimited(set, separator) {
        // Excel/LibreOffice/Sheets treat a cell starting with one of these as a
        // formula to evaluate on open - prefix with a literal quote (Excel's own
        // "force text" convention) so a result value like "=cmd|'/C calc'!A0"
        // never executes. Quoting the field for the separator/newline rule below
        // isn't enough on its own: Excel still evaluates a quoted leading '='.
        // A number is not a formula: -4.3 has to stay one.
        const FORMULA_LEADING_RE = /^(?!-\d+(?:[.,]\d+)?(?:e[+-]?\d+)?$)[=+\-@\t\r]/i;
        const escapeField = (value) => {
            let text;
            if (value === null || value === undefined) text = '';
            else if (value instanceof Date) text = value.toISOString();
            else if (typeof value === 'object') text = JSON.stringify(value);
            else text = String(value);
            if (FORMULA_LEADING_RE.test(text)) text = `'${text}`;
            if (text.includes(separator) || text.includes('"') || text.includes('\n') || text.includes('\r')) {
                text = `"${text.replace(/"/g, '""')}"`;
            }
            return text;
        };

        const types = QueryManager.typesByColumn(set);
        const lines = [set.columns.map(escapeField).join(separator)];
        for (const row of set.rows) {
            lines.push(set.columns.map(col => escapeField(QueryManager.narrowTemporal(row[col], types[col]))).join(separator));
        }
        return lines.join('\r\n');
    }

    // The rows as a JSON array of objects, keys in column order (a Date becomes
    // its ISO string, as JSON.stringify does).
    static toJson(set) {
        const types = QueryManager.typesByColumn(set);
        const rows = set.rows.map(row => {
            // Without a prototype: a column may be called __proto__.
            const out = Object.create(null);
            for (const col of set.columns) out[col] = row[col] === undefined ? null : QueryManager.isoText(QueryManager.narrowTemporal(row[col], types[col]), types[col]);
            return out;
        });
        return JSON.stringify(rows, null, 2);
    }

    // Collapse to one line and cap length, for a tooltip that stays readable.
    static truncate(text, maxLength) {
        const flat = text.replace(/\s+/g, ' ').trim();
        return flat.length > maxLength ? `${flat.slice(0, maxLength - 1)}…` : flat;
    }

    formatDuration(ms) {
        if (typeof ms !== 'number') return '?';
        return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
    }

    // { column: type } of a result set, the type being { sql, kind, nullable } as the host
    // describes it (database/columnTypes.js).
    static typesByColumn(set) {
        const byColumn = {};
        (set.columns || []).forEach((col, i) => { if (set.types && set.types[i]) byColumn[col] = set.types[i]; });
        return byColumn;
    }

    // A date column arrives as a full datetime at midnight, a time column on 1970-01-01:
    // keep what the column holds. The seconds of a time(n) follow its scale (3 at most).
    static narrowTemporal(value, type) {
        if (!type || typeof value !== 'string' || !QueryManager.JSON_DATE_RE.test(value)) return value;
        if (type.kind === 'date') return value.slice(0, 10);
        if (type.kind !== 'time') return value;
        const scale = /\((\d)\)/.exec(type.sql || '');
        const digits = scale ? Math.min(Number(scale[1]), 3) : 3;
        return digits > 0 ? `${value.slice(11, 19)}.${value.slice(20, 20 + digits)}` : value.slice(11, 19);
    }

    // "2024-01-01 10:20:30.1234567 +05:30", as the extension sends a date and a time, in the form
    // of ISO 8601 (the T, no blank before the offset), for the formats another program reads.
    static isoText(value, type) {
        if (!type || typeof value !== 'string' || (type.kind !== 'datetime' && type.kind !== 'datetimeoffset')) return value;
        return value.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?)(?: ([+-]\d\d:\d\d))?$/, (all, date, time, offset) => `${date}T${time}${offset || ''}`);
    }

    // The order of two values of one column. A bigint (and any number the driver sends as
    // text) is compared as a number, not as text: "9" before "10".
    static compareValues(a, b, type) {
        if (type && type.kind === 'number' && (typeof a === 'string' || typeof b === 'string')) {
            const whole = /^-?\d+$/;
            if (whole.test(String(a)) && whole.test(String(b))) {
                const x = BigInt(a);
                const y = BigInt(b);
                return x === y ? 0 : (x < y ? -1 : 1);
            }
            const x = Number(a);
            const y = Number(b);
            if (!Number.isNaN(x) && !Number.isNaN(y)) return x === y ? 0 : (x < y ? -1 : 1);
        }
        // By the instant: 10:00 +05:30 is before 06:00 +00:00.
        if (type && type.kind === 'datetimeoffset') {
            const x = Date.parse(QueryManager.isoText(a, type));
            const y = Date.parse(QueryManager.isoText(b, type));
            if (x !== y && !Number.isNaN(x) && !Number.isNaN(y)) return x < y ? -1 : 1;
        }
        // Words in the order of the language of VS Code (Été after eta, not after zoo), dates as they are.
        if (typeof a === 'string' && typeof b === 'string' && (!type || type.kind === 'string')) return QueryManager.collator().compare(a, b) || (a === b ? 0 : (a < b ? -1 : 1));
        return a < b ? -1 : 1;
    }

    // For a search: no case, no accent (ete finds Été).
    static foldText(text) {
        return String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    }

    static collator() {
        QueryManager._collator = QueryManager._collator || new Intl.Collator(undefined, { sensitivity: 'variant' });
        return QueryManager._collator;
    }

    formatValue(value, type) {
        if (value === null || value === undefined) return 'NULL';
        value = QueryManager.narrowTemporal(value, type);
        // SSMS-style "2008-04-30 00:00:00.000" instead of ISO 8601's
        // "2008-04-30T00:00:00.000Z" - same UTC instant (tedious already
        // returns datetime/datetime2 values as the exact stored wall-clock
        // value in UTC, not shifted), just reformatted for how it reads in
        // the grid. CSV/clipboard export (toDelimited) deliberately keeps
        // the unambiguous ISO form instead, for round-tripping into other tools.
        if (value instanceof Date) return value.toISOString().replace('T', ' ').replace('Z', '');
        // The extension host and the webview talk over JSON, so a datetime
        // arrives here as a *string* (JSON.stringify's Date form), never as
        // a Date object - the branch above can therefore never fire for a
        // result set, and the raw "2008-04-30T00:00:00.000Z" is what shows
        // up in the grid. Reformat that exact shape; JSON.stringify always
        // emits milliseconds and the 'Z' suffix, so the pattern is exact.
        if (typeof value === 'string' && QueryManager.JSON_DATE_RE.test(value)) {
            return value.replace('T', ' ').replace('Z', '');
        }
        if (typeof value === 'object') return JSON.stringify(value);
        return String(value);
    }
    // === Export formats beyond CSV and JSON ===

    static xmlEscape(value) {
        return String(value).replace(/[&<>"']/g, ch => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]
        ));
    }

    static plainCell(value, type) {
        if (value === null || value === undefined) return '';
        value = QueryManager.isoText(QueryManager.narrowTemporal(value, type), type);
        if (value instanceof Date) return value.toISOString();
        if (typeof value === 'object') return JSON.stringify(value);
        return String(value);
    }

    // A GitHub-flavoured Markdown table: pipes escaped, newlines as <br>.
    static toMarkdown(set) {
        const types = QueryManager.typesByColumn(set);
        const cell = (value, type) => QueryManager.plainCell(value, type)
            .replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
        const header = '| ' + set.columns.map(col => cell(col)).join(' | ') + ' |';
        const divider = '| ' + set.columns.map(() => '---').join(' | ') + ' |';
        const rows = set.rows.map(row => '| ' + set.columns.map(col => cell(row[col], types[col])).join(' | ') + ' |');
        return [header, divider, ...rows].join('\n');
    }

    // One <row> per row, one <column name="..."> per value (column names are
    // not necessarily valid XML element names), null values marked explicitly.
    static toXml(set) {
        const types = QueryManager.typesByColumn(set);
        const esc = QueryManager.xmlEscape;
        const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<result>'];
        for (const row of set.rows) {
            lines.push('  <row>');
            for (const col of set.columns) {
                const value = row[col];
                if (value === null || value === undefined) {
                    lines.push('    <column name="' + esc(col) + '" null="true"/>');
                } else {
                    lines.push('    <column name="' + esc(col) + '">' + esc(QueryManager.plainCell(value, types[col])) + '</column>');
                }
            }
            lines.push('  </row>');
        }
        lines.push('</result>');
        return lines.join('\n');
    }

    // Plain text, tab separated with a header line.
    static toText(set) {
        return QueryManager.toDelimited(set, '\t');
    }

    // A SpreadsheetML 2003 workbook - what Excel and LibreOffice open without
    // needing a ZIP container (no dependency for a real .xlsx writer).
    static toExcelXml(set) {
        const types = QueryManager.typesByColumn(set);
        const esc = QueryManager.xmlEscape;
        const numberText = /^-?\d+(?:\.\d+)?$/;
        const cell = (value, type) => {
            if (value === null || value === undefined) return '<Cell/>';
            const narrow = QueryManager.narrowTemporal(value, type);
            const isNumeric = (typeof narrow === 'number' && Number.isFinite(narrow))
                || (type && type.kind === 'number' && typeof narrow === 'string'
                    && numberText.test(narrow.trim()) && narrow.trim().length <= 15);
            if (isNumeric) return '<Cell><Data ss:Type="Number">' + esc(narrow) + '</Data></Cell>';
            // A date Excel knows as one (it has none before 1900).
            const iso = String(type && type.kind === 'date' && typeof narrow === 'string' ? `${narrow}T00:00:00.000` : QueryManager.isoText(narrow, type));
            const day = type && (type.kind === 'date' || type.kind === 'datetime') && /^(?:19|[2-9]\d)\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?/.exec(iso);
            if (day) return `<Cell ss:StyleID="${type.kind}"><Data ss:Type="DateTime">${day[0]}</Data></Cell>`;
            const text = narrow instanceof Date ? narrow.toISOString()
                : (typeof narrow === 'object' ? JSON.stringify(narrow) : String(narrow));
            return '<Cell><Data ss:Type="String">' + esc(text) + '</Data></Cell>';
        };
        const lines = [
            '<?xml version="1.0"?>',
            '<?mso-application progid="Excel.Sheet"?>',
            '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"',
            ' xmlns:o="urn:schemas-microsoft-com:office:office"',
            ' xmlns:x="urn:schemas-microsoft-com:office:excel"',
            ' xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
            '<Styles><Style ss:ID="header"><Font ss:Bold="1"/></Style><Style ss:ID="date"><NumberFormat ss:Format="yyyy\\-mm\\-dd"/></Style><Style ss:ID="datetime"><NumberFormat ss:Format="yyyy\\-mm\\-dd\\ hh:mm:ss"/></Style></Styles>',
            '<Worksheet ss:Name="Results"><Table>',
            '<Row>' + set.columns.map(col => '<Cell ss:StyleID="header"><Data ss:Type="String">' + esc(col) + '</Data></Cell>').join('') + '</Row>'
        ];
        for (const row of set.rows) {
            lines.push('<Row>' + set.columns.map(col => cell(row[col], types[col])).join('') + '</Row>');
        }
        lines.push('</Table></Worksheet></Workbook>');
        return lines.join('\n');
    }

    // JSON with its lines and its indentation, every value as it is written: a number that goes
    // through JSON.parse loses its digits (12345678901234567890) or its zeros (1.10).
    static indentJson(text) {
        const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g) || [];
        let out = '';
        let depth = 0;
        const line = () => `\n${'  '.repeat(depth)}`;
        tokens.forEach((token, i) => {
            if (token === '{' || token === '[') {
                const empty = tokens[i + 1] === (token === '{' ? '}' : ']');
                depth++;
                out += token + (empty ? '' : line());
            } else if (token === '}' || token === ']') {
                depth--;
                out += (/[{[]/.test(tokens[i - 1]) && tokens[i - 1].length === 1 ? '' : line()) + token;
            } else if (token === ',') out += token + line();
            else out += token === ':' ? ': ' : token;
        });
        return out;
    }

    // Indented text for the cell viewer: JSON is pretty-printed, the rest stays as-is.
    static prettifyCellValue(value) {
        if (value === null || value === undefined) return '';
        const text = typeof value === 'string' ? value : (typeof value === 'object' ? JSON.stringify(value) : String(value));
        const trimmed = text.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try { JSON.parse(trimmed); return QueryManager.indentJson(trimmed); } catch { /* not JSON */ }
        }
        return text;
    }

    // Count, sum, average, minimum and maximum of the numeric values in a selection.
    static summarizeSelection(values) {
        let cells = 0;
        let numericCount = 0;
        let sum = 0;
        let min = Infinity;
        let max = -Infinity;
        for (const raw of values || []) {
            cells++;
            if (raw === null || raw === undefined || raw === '') continue;
            const n = typeof raw === 'number' ? raw
                : (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : NaN);
            if (!Number.isFinite(n)) continue;
            numericCount++;
            sum += n;
            if (n < min) min = n;
            if (n > max) max = n;
        }
        return {
            cells,
            numericCount,
            sum,
            average: numericCount ? sum / numericCount : null,
            min: numericCount ? min : null,
            max: numericCount ? max : null
        };
    }

}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = QueryFormattingMethods;
}
