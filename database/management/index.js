'use strict';

// === The actions of the Management tab, by subject ==========================
// Each module of this folder holds one subject: the scripts it writes, the reports it
// reads and the lists its fields offer. The catalogue (webview/managementActions.js)
// describes the same actions to the page.
//
// A script is { scope, context, build }:
//   scope    'server'   no database is needed
//            'named'    the script names the database itself
//            'database' the script runs in the selected database (USE)
//   context  reads what the script needs of the server: async (reader, database, params)
//   build    (params, database, context) => T-SQL, pure
// A report is { scope, sections, note } or { scope, run }: see runReport below.

const { section } = require('../reportHelpers');
const { describeEngine, ENGINE_SQL } = require('../serverVersion');

const MODULES = [
    require('./availability'),
    require('./logShipping'),
    require('./server'),
    require('./events'),
    require('./backup'),
    require('./database'),
    require('./table'),
    require('./module'),
    require('./indexes'),
    require('./security'),
    require('./maintenance')
];

function merge(name) {
    const all = {};
    for (const module of MODULES) {
        for (const [id, value] of Object.entries(module[name] || {})) {
            if (all[id]) throw new Error(`Management: ${id} is defined twice.`);
            all[id] = value;
        }
    }
    return all;
}

const scripts = merge('scripts');
const reports = merge('reports');
const lists = merge('lists');

function firstLine(message) {
    return String(message || '').split(/\r?\n/)[0];
}

// The sections of a report are { title, columns: 'a b c', sql, minVersion, optional }: `sql` is
// a text or a function of the parameters, `optional` a part the server may refuse (a feature
// that is not installed), which is then said in the note instead of failing the report.
async function runReport(source, action, database, params) {
    const report = reports[action];
    const db = report.scope === 'database' ? source.requireDatabase(database) : null;
    if (report.instance) await source.requireInstance(`Report ${action}`);
    if (report.run) return report.run(source, db, params);
    const versioned = report.sections.some(part => part.minVersion);
    const engine = versioned ? describeEngine((await source.rows(null, ENGINE_SQL))[0]) : null;
    const bound = report.params ? report.params(params) : null;
    const sections = [];
    const texts = [];
    const notes = [];
    for (const part of report.sections) {
        if (part.minVersion && engine.version !== null && engine.version < part.minVersion) continue;
        const sql = typeof part.sql === 'function' ? part.sql(params) : part.sql;
        let rows = [];
        try {
            rows = await source.rows(db, sql, bound);
        } catch (error) {
            if (!part.optional) throw error;
            notes.push(`${part.title}: ${firstLine(error.message)}`);
        }
        sections.push(section(part.title, part.columns.split(' '), rows));
        texts.push(sql);
    }
    const note = typeof report.note === 'function' ? report.note(sections, params) : report.note;
    return { sections, sql: texts.join(';\n\n') + ';', note: [note, ...notes].filter(Boolean).join(' ') };
}

module.exports = { scripts, reports, lists, runReport };
