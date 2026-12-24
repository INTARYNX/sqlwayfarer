'use strict';

// === The triggers of the database itself (CREATE TRIGGER ... ON DATABASE) ====
// They fire on an ALTER TABLE, a CREATE, a DROP or a rename, belong to no schema and to no table,
// and are not in sys.objects: the index does not hold them. They are read here, with what their
// code writes, for whoever changes the structure of something: a procedure, or our own scripts.

const { stripCommentsAndStrings } = require('./QueryRiskAnalyzer');

const TRIGGERS_SQL = `
    SELECT t.object_id, t.name, t.modify_date, OBJECT_DEFINITION(t.object_id) AS definition,
           (SELECT te.type_desc AS event FROM sys.trigger_events te WHERE te.object_id = t.object_id FOR JSON PATH) AS events_json,
           (SELECT ISNULL(d.referenced_schema_name, 'dbo') + '.' + d.referenced_entity_name AS name FROM sys.sql_expression_dependencies d
            WHERE d.referencing_class = 12 AND d.referencing_id = t.object_id AND d.referenced_class = 1 AND d.referenced_database_name IS NULL FOR JSON PATH) AS uses_json
    FROM sys.triggers t
    WHERE t.parent_class = 0 AND t.is_disabled = 0 AND t.is_ms_shipped = 0
`;

// The triggers of the whole server: only their names, for the notes of a script.
const SERVER_TRIGGERS_SQL = `
    SELECT t.name, (SELECT te.type_desc AS event FROM sys.server_trigger_events te WHERE te.object_id = t.object_id FOR JSON PATH) AS events_json
    FROM sys.server_triggers t
    WHERE t.is_disabled = 0 AND t.is_ms_shipped = 0
`;

// The modules that may change a structure. Every definition starts with CREATE: another one counts.
// Compared byte by byte: a LIKE with the rules of a language took five times longer.
const CHANGERS_SQL = `
    SELECT SCHEMA_NAME(o.schema_id) + '.' + o.name AS module_name, m.definition
    FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id
    CROSS APPLY (SELECT UPPER(m.definition COLLATE Latin1_General_BIN2) AS code) c
    WHERE o.is_ms_shipped = 0 AND (c.code LIKE '%ALTER[^A-Z_]%' OR c.code LIKE '%DROP[^A-Z_]%' OR c.code LIKE '%CREATE%CREATE[^A-Z_]%'
          OR c.code LIKE '%SP[_]RENAME%' OR c.code LIKE '%EXTENDEDPROPERTY%')
`;

const KINDS = 'TABLE|VIEW|PROC(?:EDURE)?|FUNCTION|TRIGGER|INDEX|SCHEMA|SEQUENCE|SYNONYM|TYPE|STATISTICS|SECURITY\\s+POLICY|USER|ROLE';
const NAME = '((?:\\[(?:[^\\]]|\\]\\])+\\]|"[^"]+"|[\\w@#$]+)(?:\\s*\\.\\s*(?:\\[(?:[^\\]]|\\]\\])+\\]|"[^"]+"|[\\w@#$]+))*)?';
const CHANGE = new RegExp(`\\b(CREATE\\s+OR\\s+ALTER|CREATE|ALTER|DROP)\\s+((?:(?:UNIQUE|CLUSTERED|NONCLUSTERED|COLUMNSTORE|PRIMARY|XML|SPATIAL|EXTERNAL)\\s+)*)(${KINDS})\\s+(?:IF\\s+EXISTS\\s+)?${NAME}(\\s+ON\\s+[[."]*#)?`, 'gi');
const PROPERTY = { add: 'CREATE', update: 'ALTER', drop: 'DROP' };

// The events a text raises, as sys.trigger_events names them. `own` says that the text is a module,
// whose first CREATE is itself.
function eventsOf(sql, own = false) {
    const text = String(sql || '');
    const code = stripCommentsAndStrings(text);
    const events = new Set();
    let first = own;
    for (const [, verb, options, kind, name, onTemporary] of code.matchAll(CHANGE)) {
        if (first) { first = false; continue; }
        // A temporary table raises nothing.
        if (/^[["\s]*#/.test(name || '') || onTemporary) continue;
        const what = /^PROC/i.test(kind) ? 'PROCEDURE' : `${/XML/i.test(options) ? 'XML_' : /SPATIAL/i.test(options) ? 'SPATIAL_' : ''}${kind.toUpperCase().replace(/\s+/g, '_')}`;
        for (const one of verb.toUpperCase().split(/\s+OR\s+/)) events.add(`${one}_${what}`);
    }
    if (/\bsp_rename\b/i.test(code)) events.add('RENAME');
    for (const [, verb] of code.matchAll(/\bsp_(add|update|drop)extendedproperty\b/gi)) events.add(`${PROPERTY[verb.toLowerCase()]}_EXTENDED_PROPERTY`);
    // The statements our scripts hold in a text, to have them read later.
    const whole = stripCommentsAndStrings(text, true);
    for (const [, inside] of whole.matchAll(/\bsp_executesql\s+N?'((?:[^']|'')*)'/gi)) for (const event of eventsOf(inside.replace(/''/g, "'"))) events.add(event);
    return events;
}

const list = (json, key) => { try { return JSON.parse(json || '[]').map(item => item[key]); } catch { return []; } };

// What the code of each trigger does, kept until it changes.
const analyses = new Map();

function entryOf(row) {
    const known = analyses.get(row.definition);
    if (known) return known;
    // Only here: the parser is heavy, and most databases have no such trigger.
    const BabelfishSqlParser = require('./BabelfishSqlParser');
    const parser = new BabelfishSqlParser();
    parser.setEnabled(true);
    const analysis = row.definition ? parser.analyzeDefinition(row.definition) : null;
    const entry = analysis
        ? { columnRefs: analysis.columns, tableWrites: analysis.writes, tableWriteOps: analysis.writeOps, tableWriteConditional: analysis.conditionalWrites, conditionalCalls: analysis.conditionalCalls, dynamicUnread: analysis.dynamicUnread, ops: analysis.ops, parseErrors: analysis.errors }
        : { columnRefs: {}, tableWrites: [], tableWriteOps: {}, tableWriteConditional: [], ops: {}, parseErrors: [], unreadable: true };
    if (analyses.size > 200) analyses.clear();
    analyses.set(row.definition, entry);
    return entry;
}

// [{ name, events: Set, entry }], the entry being shaped like those of the index.
async function readDdlTriggers(connectionManager, database) {
    if (!connectionManager) return [];
    try {
        const rows = (await connectionManager.executeQueryInDatabase(database, TRIGGERS_SQL)).recordset || [];
        return rows.filter(row => row.name && row.events_json).map(row => ({
            name: row.name, events: new Set(list(row.events_json, 'event')),
            entry: { ...entryOf(row), name: row.name, schema: 'dbo', qualifiedName: row.name, type: 'TR', dependencies: [...new Set(list(row.uses_json, 'name'))], possibleRefs: [] }
        }));
    } catch (error) {
        console.warn(`[ddlTriggers] Could not read the triggers of ${database}: ${error.message}`);
        return [];
    }
}

// { module: Set of events }, the modules that change a structure.
async function readChangers(connectionManager, database) {
    const rows = (await connectionManager.executeQueryInDatabase(database, CHANGERS_SQL)).recordset || [];
    return Object.fromEntries(rows.filter(row => row.definition).map(row => [String(row.module_name).toLowerCase(), eventsOf(row.definition, true)]).filter(([, events]) => events.size > 0));
}

async function readServerTriggers(connectionManager, database) {
    try {
        const rows = (await connectionManager.executeQueryInDatabase(database, SERVER_TRIGGERS_SQL)).recordset || [];
        return rows.filter(row => row.name && row.events_json).map(row => ({ name: row.name, server: true, events: new Set(list(row.events_json, 'event')), entry: { tableWrites: [] } }));
    } catch {
        return []; // Azure SQL Database has none, and a small account may not see them.
    }
}

const firedBy = (triggers, events) => triggers.filter(trigger => [...events].some(event => trigger.events.has(event)));

// The lines that say, at the top of a script, what else it starts.
function scriptNotes(triggers, script) {
    return firedBy(triggers, eventsOf(script)).map(trigger => {
        // The parser gives keys in lower case; the server, the names as they are.
        const real = new Map((trigger.entry.dependencies || []).map(name => [name.toLowerCase(), name]));
        const writes = (trigger.entry.tableWrites || []).map(name => real.get(name.toLowerCase()) || name);
        const does = writes.length ? `, which writes ${writes.join(', ')}` : trigger.entry.unreadable ? ', whose code cannot be read' : '';
        return `-- Fires ${trigger.name}, a DDL trigger of the ${trigger.server ? 'server' : 'database'}${does}`;
    });
}

module.exports = { eventsOf, readDdlTriggers, readServerTriggers, readChangers, firedBy, scriptNotes };
