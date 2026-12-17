'use strict';

const { splitObjectName, literal } = require('./managementScripts');

// === Helpers shared by the reports =========================================

function cleanValue(value) {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    if (typeof value === 'object') {
        if (Buffer.isBuffer(value)) return value.toString('hex');
        return JSON.stringify(value);
    }
    return value;
}

function cleanRows(rows) {
    return (rows || []).map(row => {
        const out = {};
        for (const key of Object.keys(row || {})) out[key] = cleanValue(row[key]);
        return out;
    });
}

function rowsFromResult(result) {
    if (!result) return [];
    if (result.recordset) return result.recordset;
    if (result.recordsets && result.recordsets.length) return result.recordsets[0] || [];
    return [];
}

function rowsetsFromResult(result) {
    if (!result) return [[]];
    if (result.recordsets && result.recordsets.length) return result.recordsets;
    if (result.recordset) return [result.recordset];
    return [[]];
}

// The most rows of a section sent to the tab: a DMV such as the locks or the index
// usage of a big database answers tens of thousands of rows, and the tab renders
// them all. The query opened in a new tab (`sql`) is never capped.
const MAX_REPORT_ROWS = 2000;

function section(title, columns, rows) {
    const list = rows || [];
    const result = { title, columns, rows: cleanRows(list.slice(0, MAX_REPORT_ROWS)) };
    if (list.length > MAX_REPORT_ROWS) {
        result.truncated = true;
        result.total = list.length;
    }
    return result;
}

function columnsOf(rows, fallback) {
    return rows && rows.length ? Object.keys(rows[0]) : fallback;
}

function field(row, ...names) {
    const map = new Map(Object.keys(row || {}).map(key => [key.toLowerCase(), row[key]]));
    for (const name of names) {
        const value = map.get(name.toLowerCase());
        if (value !== undefined) return value;
    }
    return null;
}

function toMb(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number / 1048576 * 100) / 100 : value;
}

function intParam(value, label, min, max, fallback) {
    const raw = String(value == null ? '' : value).trim();
    if (raw === '' && fallback !== undefined) return fallback;
    if (!/^-?\d+$/.test(raw)) throw new Error(`${label} must be a whole number.`);
    const number = Number(raw);
    if (!Number.isFinite(number) || number < min || number > max) {
        throw new Error(`${label} must be between ${min} and ${max}.`);
    }
    return number;
}

function choiceParam(value, label, allowed, fallback) {
    const raw = String(value == null ? '' : value).trim().toUpperCase() || fallback;
    if (!allowed.includes(raw)) throw new Error(`${label} must be one of: ${allowed.join(', ')}.`);
    return raw;
}

function paramHeader(params) {
    const entries = Object.entries(params || {});
    if (entries.length === 0) return '';
    return entries.map(([name, value]) => {
        if (value === null || value === undefined) return `DECLARE @${name} nvarchar(4000) = NULL;`;
        if (typeof value === 'number') return `DECLARE @${name} int = ${Number.isInteger(value) ? value : 0};`;
        return `DECLARE @${name} nvarchar(4000) = ${literal(value)};`;
    }).join('\n') + '\n';
}

function sqlWithParams(sql, params) {
    return paramHeader(params) + sql;
}

function tableFilter(params) {
    const raw = String(params.tableName == null ? '' : params.tableName).trim();
    if (!raw) return { params: { schema: null, tableName: null }, clause: '(@schema IS NULL OR (s.name = @schema AND t.name = @tableName))' };
    const table = splitObjectName(raw, 'Table name');
    return { params: { schema: table.schema, tableName: table.name }, clause: '(s.name = @schema AND t.name = @tableName)' };
}

function propertyRows(pairs) {
    return pairs.map(([property, value]) => ({ property, value: cleanValue(value) }));
}

module.exports = {
    cleanValue,
    cleanRows,
    rowsFromResult,
    rowsetsFromResult,
    MAX_REPORT_ROWS,
    section,
    columnsOf,
    field,
    toMb,
    intParam,
    choiceParam,
    paramHeader,
    sqlWithParams,
    tableFilter,
    propertyRows
};
