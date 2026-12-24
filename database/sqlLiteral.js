'use strict';

const { escapeLiteral } = require('./sqlIdentifier');

// === A JS value (as the `mssql` driver returns it) as a T-SQL literal ===
//
// Used by the data-compare script builder (dataScript.js) to write the
// VALUES of a MERGE and the key predicate of a DELETE. sqlType is the
// column's T-SQL type name (its length/precision, if any, is ignored: only
// the base name decides how the value is written).
//
// A value that JavaScript cannot hold (a decimal of 38 digits, the seconds past the
// millisecond of a datetime2(7), the offset of a datetimeoffset) comes as the
// exact text the server wrote of it (see exactText() in dataDiff.js): it is written
// back as it is. A plain JS Date is written with style 127, to the millisecond.

const { GO_LINE_RE } = require('./sqlBatches');

// A text as a literal, that stays itself wherever the script goes. The editor only holds "\n", so a
// line that ends with "\r\n" would lose half of its end; and a line that reads as "GO" would cut the
// script in two for the tools that split it without looking at the quotes (sqlcmd, SSMS). Both
// are written apart. The nvarchar(max) keeps what is over 4000 characters from being cut.
function textLiteral(text) {
    const quoted = part => `N'${escapeLiteral(part)}'`;
    const lines = text.split(/\r\n|\r|\n/);
    const hasGo = lines.length > 1 && lines.some(line => GO_LINE_RE.test(line));
    if (!hasGo && !text.includes('\r')) return quoted(text);
    if (!hasGo && !/\r(?!\n)|(?:^|[^\r])\n/.test(text)) return `REPLACE(CAST(${quoted(text.replace(/\r\n/g, '\n'))} AS nvarchar(max)), NCHAR(10), NCHAR(13) + NCHAR(10))`;
    const parts = text.split(/(\r\n|\r|\n)/).map(part => ({ '\r\n': 'NCHAR(13) + NCHAR(10)', '\r': 'NCHAR(13)', '\n': 'NCHAR(10)' }[part] || (part && quoted(part)))).filter(Boolean);
    return `(CAST(N'' AS nvarchar(max)) + ${parts.join(' + ')})`;
}

function baseType(sqlType) {
    const match = /^[a-z_]+[0-9]*/i.exec(String(sqlType).trim());
    return (match ? match[0] : String(sqlType)).toLowerCase();
}

// Style 127 (ISO 8601) is accepted by CONVERT for all of these; datetimeoffset
// needs the offset suffix, the others don't (and have none to give).
const DATETIME_TYPES = new Set(['date', 'time', 'smalldatetime', 'datetime', 'datetime2', 'datetimeoffset']);

function dateLiteral(value, type) {
    const iso = value.toISOString(); // e.g. 2024-01-01T13:30:05.123Z
    const text = type === 'datetimeoffset' ? `${iso.slice(0, -1)}+00:00` : iso.slice(0, -1);
    return `CONVERT(${type}, ${textLiteral(text)}, 127)`;
}

const NUMBER_TYPES = new Set(['decimal', 'numeric', 'money', 'smallmoney', 'bigint']);
const NUMBER_RE = /^-?\d+(\.\d+)?$/;

// A float is written with an exponent: without, the server reads a decimal, and a number of 17
// digits is rounded on the way.
const floatLiteral = value => (/e/i.test(String(value)) ? String(value) : `${value}e0`);

function sqlLiteral(value, sqlType) {
    if (value === null || value === undefined) return 'NULL';
    if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`;
    if (value instanceof Date) {
        const type = baseType(sqlType);
        return dateLiteral(value, DATETIME_TYPES.has(type) ? type : 'datetime2');
    }
    if (typeof value === 'boolean') return value ? '1' : '0';
    if (typeof value === 'bigint') return value.toString();
    const type = baseType(sqlType);
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return 'NULL';
        return type === 'float' || type === 'real' ? floatLiteral(value) : String(value);
    }
    // The exact text of the server: a number stays a number, a date is read with the style it was written with.
    if (NUMBER_TYPES.has(type) && NUMBER_RE.test(value)) return String(value);
    if (DATETIME_TYPES.has(type)) return `CONVERT(${type}, ${textLiteral(String(value))}, 121)`;
    return textLiteral(String(value));
}

module.exports = { sqlLiteral, textLiteral };
