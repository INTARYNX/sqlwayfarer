'use strict';

// === Business domains ======================================================
// A domain describes one business subject of a database: the few tables it is
// made of, how they are linked, the rules and the traps found in the code, and
// the queries that go with it. It is written by an LLM or by a person, kept as
// a JSON file (*.domain.json), and never trusted: readDomain() keeps only the
// fields it knows, checkDomain() compares every name, link, quote and query
// with the database.

const FORMAT = 'sqlwayfarer.domain';
const FORMAT_VERSION = 1;
const MAX_CHARS = 2000000;

const RULE_KINDS = ['rule', 'trap', 'anomaly', 'inconsistency'];
const RULE_STATUSES = ['proposed', 'accepted', 'rejected'];
// Where a quote is looked for: the code of a module; the checks, defaults and
// computed columns of a table; a description; the table a foreign key points to.
const SOURCE_TYPES = ['code', 'constraint', 'description', 'foreign key'];
const LINK_KINDS = ['foreign key', 'deduced'];
// What has to be done to an object for a rule to matter; nothing: anything.
const RULE_ACTIONS = ['read', 'insert', 'update', 'delete'];
const LIMITS = { about: 20, tables: 60, links: 200, rules: 200, snippets: 60, columns: 200, sources: 10, parameters: 20 };
// Shorter than that, a quote proves nothing.
const MIN_QUOTE = 4;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 4000) => (typeof value === 'string' || typeof value === 'number') ? String(value).trim().slice(0, max) : '';
const name = value => text(value, 260);
const oneOf = (value, allowed, fallback) => allowed.includes(value) ? value : fallback;

// The JSON of a domain, out of what was pasted: an LLM often puts it in a code block.
function jsonOf(source) {
    const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/.exec(source);
    return (fenced ? fenced[1] : source).replace(/^\ufeff/, '').trim();
}

// Reads a domain from text. Throws when it is not one; `problems` says what was left out.
function readDomain(source) {
    if (typeof source !== 'string' || !source.trim()) throw new Error('The file is empty.');
    if (source.length > MAX_CHARS) throw new Error('The file is too large to be a domain.');
    let raw;
    try {
        raw = JSON.parse(jsonOf(source));
    } catch (error) {
        throw new Error(`This is not valid JSON: ${error.message}`);
    }
    if (!isObject(raw) || raw.format !== FORMAT) throw new Error(`This is not a SQL Wayfarer domain ("format" must be "${FORMAT}").`);
    if (raw.formatVersion !== FORMAT_VERSION) throw new Error(`This domain uses version ${text(raw.formatVersion, 20) || '?'} of the format; this version of SQL Wayfarer reads version ${FORMAT_VERSION}.`);
    return normalizeDomain(raw);
}

function normalizeDomain(raw) {
    const problems = [];
    // The entries of a list that `read` accepts, at most LIMITS[key] of them.
    const list = (owner, key, label, read) => {
        const values = Array.isArray(owner[key]) ? owner[key] : [];
        const max = LIMITS[key];
        if (values.length > max) problems.push(`Only the first ${max} ${key} are kept, out of ${values.length}.`);
        const kept = [];
        values.slice(0, max).forEach((value, index) => {
            const entry = read(value, index);
            if (entry) kept.push(entry);
            else problems.push(`${label} ${index + 1} is incomplete and was left out.`);
        });
        return kept;
    };
    const end = value => {
        if (!isObject(value)) return null;
        const at = { table: name(value.table), column: name(value.column) };
        return at.table && at.column ? at : null;
    };
    const source = value => {
        if (!isObject(value) || !SOURCE_TYPES.includes(value.type)) return null;
        const entry = { type: value.type, object: name(value.object), quote: text(value.quote, 2000) };
        if (name(value.column)) entry.column = name(value.column);
        return entry.object && entry.quote ? entry : null;
    };

    const about = value => {
        if (!isObject(value) || !name(value.object)) return null;
        return name(value.column) ? { object: name(value.object), column: name(value.column) } : { object: name(value.object) };
    };

    const domain = {
        format: FORMAT,
        formatVersion: FORMAT_VERSION,
        id: name(raw.id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80),
        title: name(raw.title),
        database: name(raw.database),
        language: text(raw.language, 20),
        summary: text(raw.summary)
    };
    // The tables and their links alone: having no rule is then on purpose.
    if (raw.schemaOnly === true) domain.schemaOnly = true;
    if (!domain.title) throw new Error('The domain has no "title".');
    if (!domain.database) throw new Error('The domain does not say which "database" it describes.');
    if (!domain.id) domain.id = domain.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'domain';

    domain.tables = list(raw, 'tables', 'Table', value => isObject(value) && name(value.name) ? {
        name: name(value.name),
        role: text(value.role, 500),
        columns: list(value, 'columns', `${name(value.name)}: column`, column => name(column) || null)
    } : null);
    domain.links = list(raw, 'links', 'Link', value => {
        const from = isObject(value) && end(value.from);
        const to = isObject(value) && end(value.to);
        if (!from || !to) return null;
        const link = { from, to, kind: oneOf(value.kind, LINK_KINDS, 'deduced') };
        if (text(value.note)) link.note = text(value.note, 500);
        const proof = value.source ? source(value.source) : null;
        if (proof) link.source = proof;
        return link;
    });
    domain.rules = list(raw, 'rules', 'Rule', value => {
        if (!isObject(value) || !text(value.title)) return null;
        const rule = {
            kind: oneOf(value.kind, RULE_KINDS, 'rule'),
            title: text(value.title, 300),
            text: text(value.text),
            status: oneOf(value.status, RULE_STATUSES, 'proposed'),
            about: list(value, 'about', `"${text(value.title, 60)}": object`, about),
            sources: list(value, 'sources', `"${text(value.title, 60)}": source`, source)
        };
        const on = Array.isArray(value.on) ? RULE_ACTIONS.filter(action => value.on.includes(action)) : [];
        if (on.length) rule.on = on;
        // The title of the snippet to use in place of what the rule warns about.
        if (text(value.instead)) rule.instead = text(value.instead, 300);
        if (text(value.tested)) rule.tested = text(value.tested, 1000);
        return rule;
    });
    domain.snippets = list(raw, 'snippets', 'Snippet', value => {
        if (!isObject(value) || !text(value.title) || !text(value.sql, 100000)) return null;
        return {
            title: text(value.title, 300),
            why: text(value.why, 1000),
            about: list(value, 'about', `"${text(value.title, 60)}": object`, about),
            parameters: list(value, 'parameters', `"${text(value.title, 60)}": parameter`, parameter =>
                isObject(parameter) && /^@\w+$/.test(name(parameter.name)) && /^\w+(\s*\([\w\s,]+\))?$/.test(name(parameter.type))
                    ? { name: name(parameter.name), type: name(parameter.type) } : null),
            sql: text(value.sql, 100000)
        };
    });
    if (!domain.tables.length) throw new Error('The domain names no table.');
    return { domain, problems };
}

const serializeDomain = domain => `${JSON.stringify(domain, null, 2)}\n`;

// === What the database says ================================================

const key = value => String(value || '').toLowerCase();
const flat = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
const QUALIFIED = "s.name + N'.' + o.name";

// Every object a domain names, once.
function objectsOf(domain) {
    const names = new Map();
    const add = value => { if (value && !names.has(key(value))) names.set(key(value), value); };
    for (const table of domain.tables) add(table.name);
    for (const link of domain.links) { add(link.from.table); add(link.to.table); if (link.source) add(link.source.object); }
    for (const rule of domain.rules) for (const entry of [...rule.sources, ...rule.about]) add(entry.object);
    for (const snippet of domain.snippets) for (const entry of snippet.about) add(entry.object);
    return [...names.values()];
}

// Reads what checkDomain() needs. `run(sql, params)` runs one read-only query
// in the database and gives its rows. No row of a user table is read, and a
// snippet is only described by the server, never run.
async function collectFacts(run, domain) {
    const objects = objectsOf(domain);
    const facts = { columns: new Map(), code: new Map(), constraints: new Map(), descriptions: new Map(), foreignKeys: [], snippets: [] };
    const push = (map, id, value) => { if (!map.has(id)) map.set(id, []); map.get(id).push(value); };

    // Below the 2100 parameters of a query.
    for (let start = 0; start < objects.length; start += 1000) {
        const part = objects.slice(start, start + 1000);
        const params = Object.fromEntries(part.map((value, index) => [`o${index}`, value]));
        const wanted = `${QUALIFIED} IN (${part.map((_, index) => `@o${index}`).join(', ')})`;
        const from = 'FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id';

        for (const row of await run(`SELECT ${QUALIFIED} AS object_name, c.name AS column_name ${from} LEFT JOIN sys.columns c ON c.object_id = o.object_id WHERE ${wanted}`, params)) {
            if (!facts.columns.has(key(row.object_name))) facts.columns.set(key(row.object_name), new Set());
            if (row.column_name !== null) facts.columns.get(key(row.object_name)).add(key(row.column_name));
        }
        for (const row of await run(`SELECT ${QUALIFIED} AS object_name, m.definition ${from} JOIN sys.sql_modules m ON m.object_id = o.object_id WHERE ${wanted}`, params)) {
            facts.code.set(key(row.object_name), row.definition === null ? null : flat(row.definition));
        }
        for (const row of await run(`
            SELECT ${QUALIFIED} AS object_name, d.definition ${from}
            JOIN (SELECT parent_object_id AS id, definition FROM sys.check_constraints
                  UNION ALL SELECT parent_object_id, definition FROM sys.default_constraints
                  UNION ALL SELECT object_id, definition FROM sys.computed_columns) d ON d.id = o.object_id
            WHERE ${wanted}`, params)) push(facts.constraints, key(row.object_name), flat(row.definition));
        for (const row of await run(`
            SELECT ${QUALIFIED} AS object_name, c.name AS column_name, CAST(p.value AS nvarchar(4000)) AS description ${from}
            JOIN sys.extended_properties p ON p.class = 1 AND p.major_id = o.object_id AND p.name = N'MS_Description'
            LEFT JOIN sys.columns c ON c.object_id = p.major_id AND c.column_id = p.minor_id AND p.minor_id > 0
            WHERE ${wanted}`, params)) push(facts.descriptions, key(row.object_name), { column: key(row.column_name), text: flat(row.description) });
        for (const row of await run(`
            SELECT ${QUALIFIED} AS object_name, pc.name AS column_name, rs.name + N'.' + ro.name AS referenced_name, rc.name AS referenced_column ${from}
            JOIN sys.foreign_key_columns k ON k.parent_object_id = o.object_id
            JOIN sys.columns pc ON pc.object_id = k.parent_object_id AND pc.column_id = k.parent_column_id
            JOIN sys.objects ro ON ro.object_id = k.referenced_object_id
            JOIN sys.schemas rs ON rs.schema_id = ro.schema_id
            JOIN sys.columns rc ON rc.object_id = k.referenced_object_id AND rc.column_id = k.referenced_column_id
            WHERE ${wanted}`, params)) {
            facts.foreignKeys.push([row.object_name, row.column_name, row.referenced_name, row.referenced_column].map(key));
        }
    }

    for (const snippet of domain.snippets) {
        const parameters = snippet.parameters.map(p => `${p.name} ${p.type}`).join(', ');
        const rows = await run('SELECT TOP (1) error_number, error_message FROM sys.dm_exec_describe_first_result_set(@sql, @parameters, 0) WHERE error_number IS NOT NULL',
            { sql: snippet.sql, parameters: parameters || null });
        facts.snippets.push(rows.length ? { number: rows[0].error_number, message: rows[0].error_message } : null);
    }
    return facts;
}

// The server cannot describe a batch that uses a temporary table or dynamic SQL: not an error of the query.
const NOT_DESCRIBED = [11513, 11514, 11525, 11526, 11527, 11528];

// Compares a domain with the database. Each list follows the one of the domain;
// an entry is null when all is well, or says what is wrong.
function checkDomain(domain, facts) {
    const columnProblem = (table, column) => {
        const columns = facts.columns.get(key(table));
        if (!columns) return `${table} does not exist`;
        return columns.has(key(column)) ? null : `${table} has no column ${column}`;
    };
    const sourceProblem = source => {
        const id = key(source.object);
        if (!facts.columns.has(id)) return `${source.object} does not exist`;
        const quote = flat(source.quote);
        if (quote.length < MIN_QUOTE) return 'the quote is too short to prove anything';
        if (source.type === 'foreign key') {
            return facts.foreignKeys.some(([table, , referenced]) => table === id && referenced === quote) ? null : `${source.object} has no foreign key to ${source.quote}`;
        }
        if (source.type === 'code') {
            if (!facts.code.has(id)) return `${source.object} has no code`;
            if (facts.code.get(id) === null) return `the code of ${source.object} cannot be read (encrypted, or not allowed)`;
            return facts.code.get(id).includes(quote) ? null : `the quote is not in the code of ${source.object}`;
        }
        if (source.type === 'constraint') {
            return (facts.constraints.get(id) || []).some(value => value.includes(quote)) ? null : `the quote is in no constraint of ${source.object}`;
        }
        const column = key(source.column);
        return (facts.descriptions.get(id) || []).some(entry => entry.column === column && entry.text.includes(quote))
            ? null : `the quote is not in the description of ${source.object}${source.column ? `.${source.column}` : ''}`;
    };

    const aboutProblem = entry => {
        if (entry.column) return columnProblem(entry.object, entry.column);
        return facts.columns.has(key(entry.object)) ? null : `${entry.object} does not exist`;
    };

    const result = {
        tables: domain.tables.map(table => {
            const columns = facts.columns.get(key(table.name));
            if (!columns) return `${table.name} does not exist`;
            const missing = table.columns.filter(column => !columns.has(key(column)));
            return missing.length ? `no column ${missing.join(', ')}` : null;
        }),
        links: domain.links.map(link => {
            const problem = columnProblem(link.from.table, link.from.column) || columnProblem(link.to.table, link.to.column);
            if (problem) return problem;
            if (link.kind === 'foreign key') {
                const wanted = [link.from.table, link.from.column, link.to.table, link.to.column].map(key).join('\n');
                return facts.foreignKeys.some(found => found.join('\n') === wanted) ? null : 'no such foreign key';
            }
            return link.source ? sourceProblem(link.source) : null;
        }),
        rules: domain.rules.map(rule => {
            const problems = rule.sources.length ? rule.sources.map(sourceProblem) : ['no source is given'];
            problems.push(...rule.about.map(aboutProblem));
            if (rule.instead && !domain.snippets.some(snippet => snippet.title === rule.instead)) problems.push(`there is no snippet "${rule.instead}"`);
            return problems.filter(Boolean).join('; ') || null;
        }),
        snippets: facts.snippets.map((error, index) => {
            const unknown = domain.snippets[index].about.map(aboutProblem).filter(Boolean);
            if (unknown.length) return unknown.join('; ');
            if (!error) return null;
            return NOT_DESCRIBED.includes(error.number) ? null : error.message;
        })
    };
    result.problems = [result.tables, result.links, result.rules, result.snippets].flat().filter(Boolean).length;
    return result;
}

module.exports = { FORMAT, FORMAT_VERSION, RULE_ACTIONS, RULE_KINDS, RULE_STATUSES, SOURCE_TYPES, readDomain, serializeDomain, objectsOf, collectFacts, checkDomain };
