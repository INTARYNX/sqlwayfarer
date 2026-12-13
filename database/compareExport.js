'use strict';

const yazl = require('yazl');
const { buildMigrationScript } = require('./migrationScript');
const { bracketIdentifier } = require('./sqlIdentifier');

// === The export of a comparison: the picked changes, as files, in a zip ===
//
//   changes.csv           one line per picked change: kind, name, status, risk, files
//   script.sql            the migration script of those changes (as "Script to editor" writes it)
//   README.txt            which folder is which database
//   reference/<kind>/<name>.sql   the whole code of the object in the reference (the "before")
//   current/<kind>/<name>.sql     the whole code of the object in the current database (the "after")
//
// A side that does not exist (the reference of an added object, the current of a removed one)
// has no file. A table has no code: its file is the CREATE TABLE script (with its
// indexes and constraints) of that side. Pure: no connection, no disk.

const RISKS = ['safe', 'caution', 'destructive', 'manual'];
const worstRisk = ops => ops.reduce((worst, op) => (RISKS.indexOf(op.risk) > RISKS.indexOf(worst) ? op.risk : worst), 'safe');

// A name as a file name: the characters Windows refuses become underscores.
const fileName = name => String(name).replace(/[\\/:*?"<>|]/g, '_');

// Two names that differ only by a character Windows refuses become the same
// file name: the second one gets a name of its own, so that one file does not
// overwrite the other.
function uniquePath(path, used) {
    if (!used.has(path)) { used.add(path); return path; }
    const dot = path.lastIndexOf('.');
    const base = dot > 0 ? path.slice(0, dot) : path;
    const ext = dot > 0 ? path.slice(dot) : '';
    let n = 1;
    let candidate = `${base}-2${ext}`;
    while (used.has(candidate)) { n += 1; candidate = `${base}-${n}${ext}`; }
    used.add(candidate);
    return candidate;
}

// A cell that a spreadsheet would read as a formula - a name starting with
// =, +, - or @ - is prefixed with an apostrophe: it stays text.
const csvCell = text => {
    const raw = String(text);
    const safe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
    return (/[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe);
};

// The CREATE script of a table as it is on one side: the migration script of "this table was added".
function tableText(table) {
    const change = { kind: 'table', name: `${table.schema}.${table.name}`, status: 'added', current: table, ops: [{ op: 'createTable', risk: 'safe' }] };
    const { script } = buildMigrationScript({ changes: [change] }, { createOrAlter: true });
    // Only the statements: not the header, which speaks of a comparison, nor the labels and the closing SET lines.
    const statements = script.split('\nGO\n').slice(1).filter(part => !/^(--.*\n?|SET \w+ ON;\n?)+$/.test(part));
    return `${statements.join('\nGO\n').trim()}\n`;
}

// The text of one side of a change, or null when there is none.
function sideText(change, side) {
    const object = change[side];
    if (change.kind === 'schema') {
        const exists = side === 'reference' ? change.status !== 'added' : change.status !== 'removed';
        return exists ? `CREATE SCHEMA ${bracketIdentifier(change.name)};\n` : null;
    }
    if (!object) return null;
    if (change.kind === 'table') return tableText(object);
    if (object.definition === null || object.definition === undefined) return '-- The definition cannot be read (encrypted, or VIEW DEFINITION is missing).\n';
    return /\n$/.test(object.definition) ? object.definition : `${object.definition}\n`;
}

// The files of the zip, as [{ path, content }].
function buildExportFiles(last, { ids, allowDestructive = false, legacy = false, now = new Date() }) {
    const { database, reference, diff, createOrAlter } = last;
    const selected = new Set(Array.isArray(ids) ? ids : []);
    const picked = diff.changes.filter(change => selected.has(`${change.kind}:${change.name}`));
    const files = [];
    const usedPaths = new Set();
    const rows = [['kind', 'name', 'status', 'risk', 'reference', 'current']];
    for (const change of picked) {
        const paths = {};
        for (const side of ['reference', 'current']) {
            const text = sideText(change, side);
            if (text === null) continue;
            paths[side] = uniquePath(`${side}/${change.kind}/${fileName(change.name)}.sql`, usedPaths);
            files.push({ path: paths[side], content: text });
        }
        rows.push([change.kind, change.name, change.status, worstRisk(change.ops), paths.reference || '', paths.current || '']);
    }
    const script = buildMigrationScript(diff, {
        selected, allowDestructive: allowDestructive === true, createOrAlter: legacy === true ? false : createOrAlter,
        reference, current: database, now
    });
    const readme = [
        'SQL Wayfarer: the changes picked in a comparison',
        '',
        `reference/  the code as it is in the reference ${reference} (the "before")`,
        `current/    the code as it is in the database ${database} that was compared (the "after")`,
        'changes.csv  one line per change; the script.sql repeats them on another database',
        'script.sql    it starts with USE [database]: it applies to that database - change the line to another one.',
        'A table has no code: its file is the CREATE TABLE script, with its indexes and constraints.',
        'An object that was added has no file in reference/, one that was removed has none in current/.'
    ].join('\r\n');
    // The exported script says which database it applies to: opened in
    // SSMS, a script that does not say applies to whichever database is open -
    // the wrong one. The line is there to be changed, not to be obeyed.
    const exportedScript = database
        ? `-- The database it applies to: change the line below to another one.\nUSE ${bracketIdentifier(database)};\n\n${script.script}`
        : script.script;
    files.unshift(
        { path: 'README.txt', content: `${readme}\r\n` },
        { path: 'changes.csv', content: `﻿${rows.map(row => row.map(csvCell).join(',')).join('\r\n')}\r\n` },
        { path: 'script.sql', content: exportedScript }
    );
    return { files, count: picked.length, steps: script.steps, skipped: script.skipped };
}

// The zip, as a Buffer.
function zipFiles(files, now = new Date()) {
    return new Promise((resolve, reject) => {
        const zip = new yazl.ZipFile();
        const chunks = [];
        zip.outputStream.on('data', chunk => chunks.push(chunk));
        zip.outputStream.on('error', reject);
        zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
        for (const file of files) zip.addBuffer(Buffer.from(file.content, 'utf8'), file.path, { mtime: now });
        zip.end();
    });
}

module.exports = { buildExportFiles, zipFiles, sideText, fileName };
