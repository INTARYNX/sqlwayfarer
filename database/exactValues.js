'use strict';

// === Values as the server has them ===
//
// JavaScript has one kind of number (15 significant digits are safe) and dates to the
// millisecond, without a time zone. What the driver rounds is put right where it is read:
//   - a decimal or money of more than 15 digits comes as its text, the others as a number;
//   - a datetimeoffset keeps its offset, in `offsetMinutes` of the Date;
//   - cellValue() writes a date as the server does (seven decimals, the offset) and a binary
//     as 0x..., for the grid, the exports and the scripts of a result.

const SAFE_DIGITS = 15;

// The text of an integer of the driver, with the decimal point where the scale says.
function scaledText(digits, scale, negative) {
    const padded = digits.padStart(scale + 1, '0');
    const text = scale > 0 ? `${padded.slice(0, -scale)}.${padded.slice(-scale)}` : padded;
    return (negative && /[1-9]/.test(text) ? '-' : '') + text;
}

// A number when nothing is lost, its text otherwise.
function exactNumber(text) {
    return String(text).replace(/^-?0*\.?0*|\./g, '').length <= SAFE_DIGITS ? Number(text) : String(text);
}

function unsignedLE(buf, offset, length) {
    let value = 0n;
    for (let i = length - 1; i >= 0; i--) value = (value << 8n) | BigInt(buf[offset + i]);
    return value;
}

// The value of a decimal, numeric or money at `offset`; end is where the driver says it stops.
function exactDecimal(typeName, buf, offset, end, scale) {
    if (/Money/.test(typeName)) {
        const length = typeName === 'MoneyN' ? buf[offset] : end - offset;
        const start = end - length;
        // A money is its high half, then its low half.
        const units = length === 4 ? BigInt(buf.readInt32LE(start)) : (BigInt(buf.readInt32LE(start)) << 32n) | BigInt(buf.readUInt32LE(start + 4));
        return exactNumber(scaledText((units < 0n ? -units : units).toString(), 4, units < 0n));
    }
    const length = buf[offset];
    return exactNumber(scaledText(unsignedLE(buf, offset + 2, length - 1).toString(), scale, buf[offset + 1] === 0));
}

const DECIMALS = new Set(['Decimal', 'DecimalN', 'Numeric', 'NumericN', 'Money', 'SmallMoney', 'MoneyN']);

// Replaces the reader of the driver by one that gives exact values. Once for the process.
function readExactValues(valueParser = require('tedious/lib/value-parser')) {
    const read = valueParser.readValue;
    if (read.exact) return;
    const exact = (buf, offset, metadata, options) => {
        const result = read(buf, offset, metadata, options);
        const name = metadata.type && metadata.type.name;
        if (result.value === null || result.value === undefined) return result;
        if (DECIMALS.has(name)) result.value = exactDecimal(name, buf, offset, result.offset, metadata.scale || 0);
        else if (name === 'DateTimeOffset') setOffset(result.value, buf.readInt16LE(result.offset - 2));
        return result;
    };
    exact.exact = true;
    valueParser.readValue = exact;
}

function setOffset(date, minutes) {
    Object.defineProperty(date, 'offsetMinutes', { enumerable: false, value: minutes });
    return date;
}

// What the Windows authentication helper sends: 2024-01-01T10:20:30.1234567, and +05:30 or Z.
function parseExactDate(text) {
    const match = /^(.*T\d\d:\d\d:\d\d\.\d{3})(\d{4})(Z|[+-]\d\d:\d\d)$/.exec(text);
    if (!match) return new Date(text);
    const date = new Date(`${match[1]}${match[3]}`);
    Object.defineProperty(date, 'nanosecondsDelta', { enumerable: false, value: Number(match[2]) / 1e7 });
    const offset = /^([+-])(\d\d):(\d\d)$/.exec(match[3]);
    return offset ? setOffset(date, (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3]))) : date;
}

const pad = (n, length = 2) => String(n).padStart(length, '0');

// A Date of the driver, written the way SQL Server writes its type.
function dateText(value, sql) {
    if (Number.isNaN(value.getTime())) return null;
    const [, type = '', scaleText] = /^(\w+)(?:\((\d)\))?/.exec(String(sql || '')) || [];
    const offset = type === 'datetimeoffset' ? value.offsetMinutes || 0 : 0;
    const at = offset ? new Date(value.getTime() + offset * 60000) : value;
    const date = `${pad(at.getUTCFullYear(), 4)}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
    if (type === 'date') return date;
    const scale = type === 'smalldatetime' ? 0 : (['datetime2', 'datetimeoffset', 'time'].includes(type) ? Number(scaleText === undefined ? 7 : scaleText) : 3);
    const units = pad(Math.round((value.nanosecondsDelta || 0) * 1e7), 4);
    const fraction = scale > 0 ? `.${(pad(at.getUTCMilliseconds(), 3) + units).slice(0, scale)}` : '';
    const time = `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())}${fraction}`;
    if (type === 'time') return time;
    if (type !== 'datetimeoffset') return `${date} ${time}`;
    const minutes = Math.abs(offset);
    return `${date} ${time} ${offset < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

// A cell of a result, as the page gets it. sql: the type of the column (columnTypes.js).
function cellValue(value, sql) {
    if (value instanceof Date) return dateText(value, sql);
    if (Buffer.isBuffer(value)) return `0x${value.toString('hex').toUpperCase()}`;
    return value;
}

module.exports = { readExactValues, exactNumber, parseExactDate, cellValue };
