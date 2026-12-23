'use strict';

const { bracketIdentifier } = require('../sqlIdentifier');
const scripts = require('../managementScripts');

// === What the script builders share =========================================

const YES_NO = ['NO', 'YES'];

function yes(value, label = 'Value') {
    return scripts.choice(value, label, YES_NO, 'NO') === 'YES';
}

// A list typed one per line, or separated by commas.
function names(value) {
    return String(value == null ? '' : value).split(/[\r\n,]+/).map(item => item.trim()).filter(Boolean);
}

function requiredNames(value, label) {
    const list = names(value);
    if (!list.length) throw new Error(`${label} is required.`);
    return list;
}

function lines(...parts) {
    return parts.flat().filter(part => part !== null && part !== undefined && part !== false && part !== '').join('\n');
}

// A name that goes in the script as it is (an algorithm, an event): one word.
function word(value, label) {
    const raw = scripts.required(value, label);
    if (!/^[A-Za-z_][\w.]*$/.test(raw)) throw new Error(`${label} must be one word.`);
    return raw;
}

function options(rows, label) {
    return { options: rows.map(row => ({ value: String(row.name), label: label ? label(row) : String(row.name) })) };
}

// Columns typed in a field, each with its direction: "Date DESC, Id".
function keyColumns(raw, label = 'Columns') {
    return requiredNames(raw, label).map(item => {
        const [, name, direction] = /^(.*?)(?:\s+(ASC|DESC))?$/i.exec(item);
        return scripts.indexColumn({ name: name.replace(/^\[(.*)\]$/, '$1'), descending: /desc/i.test(direction || '') });
    }).join(', ');
}

// A list of the database the fields of the page offer.
function databaseList(sql, label) {
    return { scope: 'database', read: async (reader, database) => options(await reader.rows(database, sql), label) };
}

function folderPath(folder, name) {
    const base = folder.replace(/[\\/]+$/, '');
    return `${base}${base.startsWith('/') ? '/' : '\\'}${name}`;
}

module.exports = { ...scripts, id: bracketIdentifier, YES_NO, yes, names, requiredNames, lines, word, options, keyColumns, databaseList, folderPath };
