'use strict';

const { readDomain, objectsOf, collectFacts, checkDomain } = require('./businessDomain');

// === What Claude can read of a database ====================================
// Only the catalog: names, columns, keys, code, descriptions. No table of the user is
// ever named in a query, so no row can come out. `run(sql, params)` runs one
// query in the database and gives its rows. Every reading gives { text, objects }:
// `objects` are the names that were really given, for the list the user sees.

// Claude Code cuts what is longer than 25 000 tokens.
const MAX_TEXT = 60000;
const PAGE = 60;
const LINES_PER_OBJECT = 4;

const TYPES = { table: ['U'], view: ['V'], procedure: ['P', 'PC'], function: ['FN', 'IF', 'TF', 'FS', 'FT'], trigger: ['TR'] };
const LABELS = Object.fromEntries(Object.entries(TYPES).flatMap(([label, types]) => types.map(type => [type, label])));
const ALL_TYPES = Object.keys(LABELS).map(type => `'${type}'`).join(', ');
const NAME = "s.name + N'.' + o.name";
const OBJECTS = 'sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id';
const MINE = `o.is_ms_shipped = 0 AND o.type IN (${ALL_TYPES})`;

// A mistake Claude can correct: told as it is.
class ReadError extends Error {}

// === What is held back ===

// "Payroll.*, *Salary*": * stands for anything. Without a dot, the name of the object in any schema.
function hider(patterns) {
    const tests = String(patterns || '').split(/[,;\n]/).map(pattern => pattern.trim().replace(/[[\]]/g, '')).filter(Boolean).map(pattern => ({
        full: pattern.includes('.'),
        test: new RegExp(`^${pattern.replace(/[.+?^${}()|\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i')
    }));
    return name => tests.some(({ full, test }) => test.test(full ? name : name.slice(name.indexOf('.') + 1)));
}

const SECRET = '(?:password|passwd|pwd|passphrase|secret|api_?key|access_?key|account_?key|token)';
const MASKS = [
    // PASSWORD = 'x', @password = N'x', DECLARE @pwd varchar(20) = 'x'
    [new RegExp(`(${SECRET}\\w*\\]?(?:\\s+\\w+(?:\\s*\\([^)]*\\))?)?\\s*=\\s*N?)'(?:[^']|'')*'`, 'gi'), "$1'***'"],
    // Password=x; in a connection string
    [new RegExp(`(${SECRET}\\s*=\\s*)(?!N?')[^\\s;'",)@]+(?=\\s*[;'"])`, 'gi'), '$1***'],
    [/((?:EN|DE)CRYPTBYPASSPHRASE\s*\(\s*N?)'(?:[^']|'')*'/gi, "$1'***'"]
];
const mask = text => MASKS.reduce((result, [pattern, by]) => result.replace(pattern, by), String(text));

// === Names ===

const plain = name => String(name || '').replace(/[[\]"]/g, '').trim();
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// The objects asked for, as the database spells them.
async function find(run, names, hidden) {
    const wanted = [...new Set(names.map(plain).filter(Boolean).map(name => (name.includes('.') ? name : `dbo.${name}`)))];
    if (!wanted.length) throw new ReadError('No name was given.');
    const params = Object.fromEntries(wanted.map((name, index) => [`n${index}`, name]));
    const rows = await run(`SELECT o.object_id AS id, ${NAME} AS name, RTRIM(o.type) AS type, ps.name + N'.' + p.name AS parent
        FROM ${OBJECTS} LEFT JOIN sys.objects p ON p.object_id = o.parent_object_id AND o.type = 'TR' LEFT JOIN sys.schemas ps ON ps.schema_id = p.schema_id
        WHERE ${MINE} AND ${NAME} IN (${wanted.map((_, index) => `@n${index}`).join(', ')})`, params);
    const found = rows.filter(row => !isHidden(row, hidden));
    // An object held back is said to be missing, like any other.
    const missing = wanted.filter(name => !found.some(row => same(row.name, name)));
    return { found, missing };
}

// The trigger of a hidden table tells what is in it.
const isHidden = (row, hidden) => hidden(row.name) || (!!row.parent && hidden(row.parent));

// === The tools ===

async function overview(run, hidden) {
    const objects = (await run(`SELECT ${NAME} AS name, s.name AS schema_name, RTRIM(o.type) AS type, ps.name + N'.' + p.name AS parent
        FROM ${OBJECTS} LEFT JOIN sys.objects p ON p.object_id = o.parent_object_id AND o.type = 'TR' LEFT JOIN sys.schemas ps ON ps.schema_id = p.schema_id WHERE ${MINE}`)).filter(row => !isHidden(row, hidden));
    const used = (await run(`SELECT ${NAME} AS name,
            ISNULL(d.uses, 0) AS code, ISNULL(k.uses, 0) AS keys
        FROM ${OBJECTS}
        LEFT JOIN (SELECT referenced_id AS id, COUNT(DISTINCT referencing_id) AS uses FROM sys.sql_expression_dependencies GROUP BY referenced_id) d ON d.id = o.object_id
        LEFT JOIN (SELECT referenced_object_id AS id, COUNT(*) AS uses FROM sys.foreign_keys GROUP BY referenced_object_id) k ON k.id = o.object_id
        WHERE o.is_ms_shipped = 0 AND o.type = 'U'`)).filter(row => !hidden(row.name))
        .sort((a, b) => (b.code + b.keys) - (a.code + a.keys)).slice(0, 50);
    const schemas = new Map();
    for (const row of objects) {
        if (!schemas.has(row.schema_name)) schemas.set(row.schema_name, new Map());
        const counts = schemas.get(row.schema_name);
        counts.set(LABELS[row.type], (counts.get(LABELS[row.type]) || 0) + 1);
    }
    return {
        text: ['Schemas:', ...[...schemas].map(([name, counts]) => `  ${name}: ${[...counts].map(([label, count]) => `${count} ${label}${count > 1 ? 's' : ''}`).join(', ')}`),
            '', 'Tables used most:', ...used.map(row => `  ${row.name} (${row.code} in code, ${row.keys} foreign keys to it)`)].join('\n'),
        objects: []
    };
}

async function search(run, { text = '', in: where = 'everywhere', type, offset = 0 }, hidden) {
    const wanted = String(text).trim();
    if (!wanted && !type) throw new ReadError('Give a text, a type, or both.');
    if (type && !TYPES[type]) throw new ReadError(`Unknown type: ${type}`);
    const start = Math.max(0, Math.floor(Number(offset)) || 0);
    const like = `%${wanted.replace(/[\\%_[]/g, '\\$&')}%`;
    const match = column => `${column} COLLATE Latin1_General_100_CI_AS LIKE @text ESCAPE N'\\'`;
    const tests = {
        names: match(NAME),
        columns: `EXISTS (SELECT 1 FROM sys.columns c WHERE c.object_id = o.object_id AND ${match('c.name')})`,
        code: `EXISTS (SELECT 1 FROM sys.sql_modules m WHERE m.object_id = o.object_id AND ${match('m.definition')})`,
        descriptions: `EXISTS (SELECT 1 FROM sys.extended_properties e WHERE e.class = 1 AND e.major_id = o.object_id AND e.name = N'MS_Description' AND ${match('CAST(e.value AS nvarchar(4000))')})`
    };
    if (where !== 'everywhere' && !tests[where]) throw new ReadError(`Unknown place: ${where}`);
    const rows = (await run(`SELECT o.object_id AS id, ${NAME} AS name, RTRIM(o.type) AS type, ps.name + N'.' + p.name AS parent
        FROM ${OBJECTS} LEFT JOIN sys.objects p ON p.object_id = o.parent_object_id AND o.type = 'TR' LEFT JOIN sys.schemas ps ON ps.schema_id = p.schema_id
        WHERE ${MINE} ${type ? `AND o.type IN (${TYPES[type].map(value => `'${value}'`).join(', ')})` : ''}
          AND ${wanted ? `(${where === 'everywhere' ? Object.values(tests).join(' OR ') : tests[where]})` : '1 = 1'}
        ORDER BY s.name, o.name`, wanted ? { text: like } : {})).filter(row => !isHidden(row, hidden));
    const page = rows.slice(start, start + PAGE);
    if (!page.length) return { text: rows.length ? `Only ${rows.length} objects match.` : 'Nothing matches.', objects: [] };

    const details = new Map(page.map(row => [row.id, []]));
    if (wanted) {
        const ids = page.map(row => Number(row.id)).join(', ');
        const needle = wanted.toLowerCase();
        const has = value => String(value || '').toLowerCase().includes(needle);
        if (where === 'everywhere' || where === 'columns') {
            for (const row of await run(`SELECT c.object_id AS id, c.name FROM sys.columns c WHERE c.object_id IN (${ids}) ORDER BY c.column_id`)) if (has(row.name)) details.get(row.id).push(`column ${row.name}`);
        }
        if (where === 'everywhere' || where === 'descriptions') {
            for (const row of await run(`SELECT e.major_id AS id, c.name, CAST(e.value AS nvarchar(4000)) AS value FROM sys.extended_properties e
                LEFT JOIN sys.columns c ON c.object_id = e.major_id AND c.column_id = e.minor_id AND e.minor_id > 0
                WHERE e.class = 1 AND e.name = N'MS_Description' AND e.major_id IN (${ids})`)) {
                const value = mask(row.value);
                if (has(value)) details.get(row.id).push(`description${row.name ? ` of ${row.name}` : ''}: ${value.replace(/\s+/g, ' ').slice(0, 200)}`);
            }
        }
        if (where === 'everywhere' || where === 'code') {
            for (const row of await run(`SELECT m.object_id AS id, m.definition FROM sys.sql_modules m WHERE m.object_id IN (${ids})`)) {
                // Looked for in what may be shown: a password is not found by guessing it.
                const lines = mask(row.definition || '').split(/\r?\n/).map((line, index) => ({ line, number: index + 1 })).filter(({ line }) => has(line));
                details.get(row.id).push(...lines.slice(0, LINES_PER_OBJECT).map(({ line, number }) => `line ${number}: ${line.trim().slice(0, 200)}`));
                if (lines.length > LINES_PER_OBJECT) details.get(row.id).push(`and ${lines.length - LINES_PER_OBJECT} more lines`);
            }
        }
    }
    const next = start + PAGE < rows.length ? `\n\nNext page: offset ${start + PAGE}.` : '';
    return {
        text: `${rows.length} object${rows.length > 1 ? 's' : ''}${rows.length > page.length ? `, ${start + 1} to ${start + page.length}` : ''}:\n`
            + page.map(row => [`${row.name} (${LABELS[row.type]}${row.parent ? ` on ${row.parent}` : ''})`, ...details.get(row.id).map(line => `    ${line}`)].join('\n')).join('\n') + next,
        // A line of the code was given: it counts as read.
        objects: page.filter(row => details.get(row.id).some(line => line.startsWith('line '))).map(row => row.name)
    };
}

async function readObjects(run, { names, from_line: fromLine }, hidden) {
    if (!Array.isArray(names) || !names.length) throw new ReadError('Give the names of the objects.');
    if (names.length > 30) throw new ReadError('At most 30 objects at once.');
    const { found, missing } = await find(run, names, hidden);
    const parts = [];
    const read = [];
    const left = [];
    let room = MAX_TEXT;
    for (const object of found) {
        // Something is always given of the first one.
        if (room < 2000) { left.push(object.name); continue; }
        const text = object.type === 'U' ? await describeTable(run, object, hidden) : await describeCode(run, object, found.length === 1 ? fromLine : 1, room);
        if (text.length > room && parts.length) { left.push(object.name); continue; }
        const shown = text.slice(0, MAX_TEXT);
        parts.push(shown);
        read.push(object.name);
        room -= shown.length;
    }
    if (left.length) parts.push(`Not given, the answer would be too long. Ask again for: ${left.join(', ')}`);
    if (missing.length) parts.push(`Not found: ${missing.join(', ')}. The schema is needed (Schema.Name); the user may also have kept it out of reach.`);
    return { text: parts.join('\n\n'), objects: read, isError: !found.length };
}

const descriptionsOf = async (run, id) => {
    const rows = await run(`SELECT e.minor_id AS column_id, CAST(e.value AS nvarchar(4000)) AS value FROM sys.extended_properties e WHERE e.class = 1 AND e.name = N'MS_Description' AND e.major_id = ${Number(id)}`);
    return new Map(rows.map(row => [row.column_id, mask(row.value).replace(/\s+/g, ' ').trim()]));
};

async function describeTable(run, table, hidden) {
    const id = Number(table.id);
    const descriptions = await descriptionsOf(run, id);
    const said = column => (descriptions.get(column) ? ` -- ${descriptions.get(column)}` : '');
    const columns = await run(`SELECT c.column_id, c.name, CASE WHEN t.is_user_defined = 1 THEN ts.name + N'.' + t.name ELSE t.name END AS type_name, bt.name AS base_type,
            c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, cc.definition AS computed, dc.definition AS default_value
        FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id JOIN sys.schemas ts ON ts.schema_id = t.schema_id
        LEFT JOIN sys.types bt ON bt.user_type_id = c.system_type_id
        LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
        LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
        WHERE c.object_id = ${id} ORDER BY c.column_id`);
    const keys = await run(`SELECT i.name, i.is_primary_key, c.name AS column_name FROM sys.indexes i
        JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
        JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE i.object_id = ${id} AND i.is_unique = 1 ORDER BY i.is_primary_key DESC, i.name, ic.key_ordinal`);
    const checks = await run(`SELECT name, definition, is_disabled FROM sys.check_constraints WHERE parent_object_id = ${id} ORDER BY name`);
    const foreign = await run(`SELECT k.name, k.is_disabled, k.delete_referential_action_desc AS on_delete, pc.name AS column_name, rc.name AS referenced_column,
            ps.name + N'.' + po.name AS parent, rs.name + N'.' + ro.name AS referenced
        FROM sys.foreign_keys k JOIN sys.foreign_key_columns kc ON kc.constraint_object_id = k.object_id
        JOIN sys.columns pc ON pc.object_id = kc.parent_object_id AND pc.column_id = kc.parent_column_id
        JOIN sys.columns rc ON rc.object_id = kc.referenced_object_id AND rc.column_id = kc.referenced_column_id
        JOIN sys.objects po ON po.object_id = k.parent_object_id JOIN sys.schemas ps ON ps.schema_id = po.schema_id
        JOIN sys.objects ro ON ro.object_id = k.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = ro.schema_id
        WHERE k.parent_object_id = ${id} OR k.referenced_object_id = ${id} ORDER BY k.name, kc.constraint_column_id`);
    const triggers = await run(`SELECT t.name, t.is_disabled, t.is_instead_of_trigger AS instead, e.type_desc AS event FROM sys.triggers t
        JOIN sys.trigger_events e ON e.object_id = t.object_id WHERE t.parent_id = ${id} ORDER BY t.name, e.type`);

    const group = (rows, key) => { const map = new Map(); for (const row of rows) { if (!map.has(row[key])) map.set(row[key], []); map.get(row[key]).push(row); } return [...map.values()]; };
    const schema = table.name.slice(0, table.name.indexOf('.'));
    const out = [`TABLE ${table.name}${said(0)}`];
    for (const column of columns) {
        const type = column.computed ? `AS ${mask(column.computed)}` : `${typeOf(column)}${column.is_identity ? ' identity' : ''}${column.is_nullable ? '' : ' NOT NULL'}${column.default_value ? ` DEFAULT ${mask(column.default_value)}` : ''}`;
        out.push(`  ${column.name} ${type}${said(column.column_id)}`);
    }
    for (const rows of group(keys, 'name')) out.push(`${rows[0].is_primary_key ? 'PRIMARY KEY' : 'UNIQUE'} (${rows.map(row => row.column_name).join(', ')})`);
    for (const row of checks) out.push(`CHECK ${row.name} ${mask(row.definition)}${row.is_disabled ? ' (disabled)' : ''}`);
    for (const rows of group(foreign, 'name')) {
        const [{ parent, referenced, is_disabled: disabled, on_delete: action }] = rows;
        if (hidden(parent) || hidden(referenced)) continue;
        const notes = `${disabled ? ' (disabled)' : ''}${action !== 'NO_ACTION' ? ` ON DELETE ${action.replace('_', ' ')}` : ''}`;
        if (same(parent, table.name)) out.push(`FOREIGN KEY (${rows.map(row => row.column_name).join(', ')}) -> ${referenced} (${rows.map(row => row.referenced_column).join(', ')})${notes}`);
        else out.push(`REFERENCED BY ${parent} (${rows.map(row => row.column_name).join(', ')})${notes}`);
    }
    for (const rows of group(triggers, 'name')) out.push(`TRIGGER ${schema}.${rows[0].name} ${rows[0].instead ? 'INSTEAD OF' : 'AFTER'} ${rows.map(row => row.event).join(', ')}${rows[0].is_disabled ? ' (disabled)' : ''}`);
    return out.join('\n');
}

// The type as the table was written; an alias type with what it stands for.
function typeOf({ type_name: name, base_type: base, max_length: length, precision, scale }) {
    const real = base || name;
    const size = (value, unit) => (value === -1 ? '(max)' : `(${value / unit})`);
    let written = real;
    if (['varchar', 'char', 'varbinary', 'binary'].includes(real)) written += size(length, 1);
    else if (['nvarchar', 'nchar'].includes(real)) written += size(length, 2);
    else if (['decimal', 'numeric'].includes(real)) written += `(${precision},${scale})`;
    else if (['datetime2', 'time', 'datetimeoffset'].includes(real)) written += `(${scale})`;
    return name === real ? written : `${name} (${written})`;
}

async function describeCode(run, object, fromLine, room) {
    const [module] = await run(`SELECT definition FROM sys.sql_modules WHERE object_id = ${Number(object.id)}`);
    const said = (await descriptionsOf(run, object.id)).get(0);
    const title = `${LABELS[object.type].toUpperCase()} ${object.name}${object.parent ? ` ON ${object.parent}` : ''}${said ? ` -- ${said}` : ''}`;
    if (!module || module.definition === null) return `${title}\n(its code cannot be read: encrypted, compiled, or not allowed to this login)`;
    const lines = mask(module.definition).split(/\r?\n/);
    const start = Math.max(1, Math.floor(Number(fromLine)) || 1);
    if (start > lines.length) return `${title}\n(it has ${lines.length} lines)`;
    const out = [];
    let size = title.length + 100;
    let next = start - 1;
    for (; next < lines.length; next++) {
        // A line longer than the whole answer still has to go through.
        const line = lines[next].slice(0, 10000);
        if (out.length && size + line.length + 1 > Math.max(room, 2000)) break;
        out.push(line);
        size += line.length + 1;
    }
    return `${title}${start > 1 ? ` (from line ${start})` : ''}\n${out.join('\n')}${next < lines.length ? `\n(${lines.length} lines in all: go on with from_line ${next + 1}, this name alone)` : ''}`;
}

async function whoUses(run, { name }, hidden) {
    const { found: [object], missing } = await find(run, [name], hidden);
    if (!object) throw new ReadError(`Not found: ${missing.join(', ')}`);
    const id = Number(object.id);
    const users = await run(`SELECT DISTINCT ${NAME} AS name, RTRIM(o.type) AS type, ps.name + N'.' + p.name AS parent FROM sys.sql_expression_dependencies d JOIN sys.objects o ON o.object_id = d.referencing_id JOIN sys.schemas s ON s.schema_id = o.schema_id
        LEFT JOIN sys.objects p ON p.object_id = o.parent_object_id AND o.type = 'TR' LEFT JOIN sys.schemas ps ON ps.schema_id = p.schema_id
        WHERE d.referenced_id = ${id} AND ${MINE} ORDER BY name`);
    const used = await run(`SELECT DISTINCT COALESCE(${NAME}, ISNULL(d.referenced_server_name + N'.', N'') + ISNULL(d.referenced_database_name + N'.', N'') + ISNULL(d.referenced_schema_name + N'.', N'') + d.referenced_entity_name) AS name, RTRIM(o.type) AS type
        FROM sys.sql_expression_dependencies d LEFT JOIN (${OBJECTS}) ON o.object_id = d.referenced_id WHERE d.referencing_id = ${id} AND d.referenced_entity_name IS NOT NULL ORDER BY name`);
    const keys = await run(`SELECT DISTINCT ps.name + N'.' + po.name AS parent, rs.name + N'.' + ro.name AS referenced FROM sys.foreign_keys k
        JOIN sys.objects po ON po.object_id = k.parent_object_id JOIN sys.schemas ps ON ps.schema_id = po.schema_id
        JOIN sys.objects ro ON ro.object_id = k.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = ro.schema_id
        WHERE k.parent_object_id = ${id} OR k.referenced_object_id = ${id}`);
    const list = (title, rows) => [`${title}:`, ...(rows.length ? rows.map(row => `  ${row}`) : ['  nothing'])];
    const label = row => `${row.name}${LABELS[row.type] ? ` (${LABELS[row.type]}${row.parent ? ` on ${row.parent}` : ''})` : ''}`;
    return {
        text: [
            ...list(`Code that uses ${object.name}`, users.filter(row => !isHidden(row, hidden) && !same(row.name, object.name)).map(label)),
            ...list('Foreign keys', keys.filter(row => !hidden(row.parent) && !hidden(row.referenced)).map(row => `${row.parent} -> ${row.referenced}`)),
            ...list(`Used by ${object.name}`, used.filter(row => !hidden(row.name) && !same(row.name, object.name)).map(label)),
            'What dynamic SQL uses is not in this list: search for the name in the code too.'
        ].join('\n').slice(0, MAX_TEXT),
        objects: []
    };
}

// Reads the domain Claude wrote and compares it with the database.
// Gives { domain, problems: [text] }: nothing is saved here.
async function checkWritten(run, database, value, hidden) {
    let read;
    try {
        // The database is the one the user allowed, whatever the text says.
        read = readDomain(JSON.stringify({ ...value, database }));
    } catch (error) {
        throw new ReadError(error.message);
    }
    const { domain, problems } = read;
    for (const rule of domain.rules) {
        // Claude can neither test a rule nor accept it for the user.
        rule.status = 'proposed';
        delete rule.tested;
        if (!rule.about.length) problems.push(`rule "${rule.title}": "about" is empty, nobody would ever see it`);
    }
    if (domain.schemaOnly) {
        if (!domain.links.length) problems.push('there is no link between the tables: tell the user instead of saving it');
        if (domain.rules.length || domain.snippets.length) problems.push('"schemaOnly" has neither rules nor snippets');
    } else if (!domain.rules.length) problems.push('there is no rule');
    const listed = new Set(domain.tables.map(table => table.name.toLowerCase()));
    for (const { from, to, kind, source } of domain.links) {
        const link = `link ${from.table}.${from.column} -> ${to.table}.${to.column}`;
        // The map would leave it out without a word.
        for (const { table } of [from, to]) if (!listed.has(table.toLowerCase())) problems.push(`${link}: ${table} is not in "tables"`);
        if (kind === 'deduced' && !source) problems.push(`${link}: a deduced link needs its source`);
    }
    const kept = objectsOf(domain).filter(hidden);
    if (kept.length) return { domain, problems: [...problems, ...kept.map(name => `${name} does not exist`)] };
    const result = checkDomain(domain, await collectFacts(run, domain));
    const name = { tables: entry => `table ${entry.name}`, links: entry => `link ${entry.from.table}.${entry.from.column} -> ${entry.to.table}.${entry.to.column}`, rules: entry => `rule "${entry.title}"`, snippets: entry => `snippet "${entry.title}"` };
    for (const list of Object.keys(name)) result[list].forEach((problem, index) => { if (problem) problems.push(`${name[list](domain[list][index])}: ${problem}`); });
    return { domain, problems };
}

module.exports = { ReadError, hider, mask, overview, search, readObjects, whoUses, checkWritten };
