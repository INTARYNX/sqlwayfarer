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

// A line of the text that reads as "GO" would cut the script in two for the tools that
// split it without looking at the quotes (sqlcmd, SSMS): its line break is written apart.
const N = text => {
    const whole = `N'${escapeLiteral(text)}'`;
    if (!/\n/.test(text) || !text.split('\n').some(line => GO_LINE_RE.test(line))) return whole;
    // The first piece is an nvarchar(max), or what is over 4000 characters would be cut.
    return `(CAST(N'' AS nvarchar(max)) + ${text.split('\n').map(line => `N'${escapeLiteral(line)}'`).join(' + NCHAR(10) + ')})`;
};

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
    return `CONVERT(${type}, ${N(text)}, 127)`;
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
    if (DATETIME_TYPES.has(type)) return `CONVERT(${type}, ${N(String(value))}, 121)`;
    return N(String(value));
}

module.exports = { sqlLiteral };
