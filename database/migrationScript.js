'use strict';

const { bracketIdentifier, escapeLiteral } = require('./sqlIdentifier');
const { parseHeader } = require('./sqlHeader');
const { parseType, ownDefinition } = require('./schemaDiff');

// === The re-entrant script of a comparison ===
//
// buildMigrationScript(diff) writes the T-SQL that brings a database that is
// in the state of the reference to the current one. "Re-entrant" is what the
// script is made for, since it is run on databases whose state nobody is sure
// of (production, a copy that was half updated):
//   - every step tests the state it is about to change, never a version number,
//     so a second run changes nothing and a run on a database that is already
//     ahead does no harm;
//   - one statement per batch;
//   - the steps are ordered: what blocks first (foreign keys, indexes), then
//     tables and columns, keys and indexes, checks, foreign keys, then the code.
// What loses data is left out unless it was asked for, and said.

const N = text => `N'${escapeLiteral(text)}'`;
const q = bracketIdentifier;
const tableName = (schema, name) => `${q(schema)}.${q(name)}`;
const objectId = (schema, name) => `OBJECT_ID(${N(tableName(schema, name))})`;
const columnList = columns => columns.map(c => `${q(c.name)}${c.desc ? ' DESC' : ''}`).join(', ');
const plainList = names => names.map(q).join(', ');

const PHASE = {
    SCHEMA: 0,
    USER_TYPE: 1, SYNONYM: 2, SEQUENCE: 3,
    DROP_FOREIGN_KEY: 10, DROP_CHECK: 11, DROP_KEY: 12, DROP_INDEX: 13, DROP_DEFAULT: 14,
    // A type that is changed is dropped and created again after the columns
    // that used it are gone, and before the tables that use the new one.
    USER_TYPE_ALTER: 19.5,
    TABLE: 20,
    KEY: 30,
    INDEX: 40,
    CHECK: 50,
    FOREIGN_KEY: 60,
    MODULE: 70,
    TRIGGER: 80,
    DROP_MODULE: 90, DROP_TABLE: 95, DROP_SYNONYM: 96, DROP_SEQUENCE: 96.5, DROP_USER_TYPE: 97, DROP_SCHEMA: 99
};

// The first SQL Server that has CREATE OR ALTER: 2016 SP1 (13.0.4001).
function supportsCreateOrAlter(version) {
    const [major, , build] = String(version || '').split('.').map(n => parseInt(n, 10));
    return major > 13 || (major === 13 && (build || 0) >= 4001);
}

// === Columns ===

function typeMatches(type, t = 't', c = 'c') {
    const udt = /^\[(.*)\]\.\[(.*)\]$/.exec(type);
    if (udt) {
        const unescape = s => s.replace(/]]/g, ']');
        return `${t}.name = ${N(unescape(udt[2]))} AND ${t}.is_user_defined = 1 AND SCHEMA_NAME(${t}.schema_id) = ${N(unescape(udt[1]))}`;
    }
    const { name, args } = parseType(type);
    const base = `${t}.name = ${N(name)}`;
    const length = (arg, bytesPerChar) => (arg === 'max' ? -1 : Number(arg) * bytesPerChar);
    switch (name) {
        case 'char': case 'varchar': case 'binary': case 'varbinary': return `${base} AND ${c}.max_length = ${length(args[0], 1)}`;
        case 'nchar': case 'nvarchar': return `${base} AND ${c}.max_length = ${length(args[0], 2)}`;
        case 'decimal': case 'numeric': return `${base} AND ${c}.precision = ${Number(args[0])} AND ${c}.scale = ${Number(args[1])}`;
        case 'datetime2': case 'datetimeoffset': case 'time': return `${base} AND ${c}.scale = ${Number(args[0])}`;
        case 'float': return `${base} AND ${c}.precision = ${args[0] ? Number(args[0]) : 53}`;
        default: return base;
    }
}

function defaultClause(def) {
    return def.systemNamed ? `DEFAULT ${def.definition}` : `CONSTRAINT ${q(def.name)} DEFAULT ${def.definition}`;
}

// A column as it is written in a CREATE TABLE or an ADD.
function columnDefinition(column) {
    if (column.computed) return `${q(column.name)} AS ${column.computed.definition}${column.computed.persisted ? ' PERSISTED' : ''}`;
    let text = `${q(column.name)} ${column.type}`;
    if (column.collation) text += ` COLLATE ${column.collation}`;
    if (column.identity) text += ` IDENTITY(${column.identity.seed},${column.identity.increment})`;
    text += column.nullable ? ' NULL' : ' NOT NULL';
    if (column.default) text += ` ${defaultClause(column.default)}`;
    return text;
}

// === Constraints and indexes: how the server's own names are dealt with ===
//
// A constraint with a name the server made up (PK__T__3213E83F) has another
// name in every database, so it is found by what it does, and the script gives
// it no name when it creates it.

const keyColumnsMatch = (alias, columns) => `(SELECT COUNT(*) FROM sys.index_columns ic WHERE ic.object_id = ${alias}.object_id AND ic.index_id = ${alias}.index_id AND ic.is_included_column = 0) = ${columns.length}`
    + columns.map((c, i) => ` AND EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id WHERE ic.object_id = ${alias}.object_id AND ic.index_id = ${alias}.index_id AND ic.key_ordinal = ${i + 1} AND col.name = ${N(c.name)})`).join('');

const uniqueMatch = unique => (unique.systemNamed
    ? `i.is_unique_constraint = 1 AND ${keyColumnsMatch('i', unique.columns)}`
    : `i.is_unique_constraint = 1 AND i.name = ${N(unique.name)}`);

const foreignKeyMatch = fk => (fk.systemNamed
    ? `fk.referenced_object_id = ${objectId(fk.refSchema, fk.refTable)} AND (SELECT COUNT(*) FROM sys.foreign_key_columns k WHERE k.constraint_object_id = fk.object_id) = ${fk.columns.length}`
        + fk.columns.map((c, i) => ` AND EXISTS (SELECT 1 FROM sys.foreign_key_columns k JOIN sys.columns pc ON pc.object_id = k.parent_object_id AND pc.column_id = k.parent_column_id JOIN sys.columns rc ON rc.object_id = k.referenced_object_id AND rc.column_id = k.referenced_column_id WHERE k.constraint_object_id = fk.object_id AND pc.name = ${N(c)} AND rc.name = ${N(fk.refColumns[i])})`).join('')
    : `fk.name = ${N(fk.name)}`);

const checkMatch = check => (check.systemNamed ? `cc.definition = ${N(check.definition)}` : `cc.name = ${N(check.name)}`);

// Drops the constraint that is found by a condition, whatever its name is.
function dropFound(schema, name, view, alias, parentColumn, condition) {
    return `DECLARE @n sysname = (SELECT TOP 1 ${alias}.name FROM ${view} ${alias} WHERE ${alias}.${parentColumn} = ${objectId(schema, name)} AND ${condition});\n`
        + `DECLARE @sql nvarchar(max) = N'ALTER TABLE ${escapeLiteral(tableName(schema, name))} DROP CONSTRAINT ' + QUOTENAME(@n);\n`
        + 'IF @n IS NOT NULL EXEC (@sql);';
}

const defaultOnColumn = (schema, name, column) => `dc.parent_column_id = COLUMNPROPERTY(${objectId(schema, name)}, ${N(column)}, 'ColumnId')`;

function referentialClause(fk) {
    const action = value => String(value).replace(/_/g, ' ');
    return `${fk.onDelete && fk.onDelete !== 'NO_ACTION' ? ` ON DELETE ${action(fk.onDelete)}` : ''}${fk.onUpdate && fk.onUpdate !== 'NO_ACTION' ? ` ON UPDATE ${action(fk.onUpdate)}` : ''}`;
}

// === The statements of each operation ===
// Each returns the batches of a step: { sql, first } where first means the
// batch has to start with its own statement (CREATE OR ALTER does).

const batch = sql => ({ sql });

const guarded = (condition, statement) => `IF ${condition}\n    ${statement}`;

const synonymExists = (schema, name) => `EXISTS (SELECT 1 FROM sys.synonyms WHERE schema_id = SCHEMA_ID(${N(schema)}) AND name = ${N(name)})`;
const sequenceExists = (schema, name) => `EXISTS (SELECT 1 FROM sys.sequences WHERE schema_id = SCHEMA_ID(${N(schema)}) AND name = ${N(name)})`;
const userTypeExists = type => `EXISTS (SELECT 1 FROM sys.types WHERE is_user_defined = 1 AND is_table_type = ${type.kind === 'table' ? 1 : 0} AND schema_id = SCHEMA_ID(${N(type.schema)}) AND name = ${N(type.name)})`;

// The target of a synonym: the server stores it as it was written, with the
// brackets when the name needs them. A target that comes from somewhere else
// is bracketed here, part by part, so a name with a space or a reserved word
// is a valid identifier.
function synonymTarget(baseObject) {
    const raw = String(baseObject == null ? '' : baseObject).trim();
    if (!raw) return '';
    if (raw.includes('[')) return raw;
    return raw.split('.').filter(part => part !== '').map(part => q(part)).join('.');
}

function sequenceOptions(seq) {
    let text = ` INCREMENT BY ${seq.increment}`;
    if (seq.min != null) text += ` MINVALUE ${seq.min}`;
    if (seq.max != null) text += ` MAXVALUE ${seq.max}`;
    text += seq.cycling ? ' CYCLE' : ' NO CYCLE';
    if (seq.cached) text += seq.cacheSize != null ? ` CACHE ${seq.cacheSize}` : ' CACHE';
    else text += ' NO CACHE';
    return text;
}

function sequenceCreate(seq) {
    return `CREATE SEQUENCE ${tableName(seq.schema, seq.name)} AS ${seq.type} START WITH ${seq.start}${sequenceOptions(seq)};`;
}

function userTypeCreate(type) {
    const target = tableName(type.schema, type.name);
    if (type.kind === 'table') {
        const lines = (type.columns || []).map(c => `    ${q(c.name)} ${c.type}${c.nullable ? ' NULL' : ' NOT NULL'}`);
        return `CREATE TYPE ${target} AS TABLE (\n${lines.join(',\n')}\n);`;
    }
    return `CREATE TYPE ${target} FROM ${type.type} ${type.nullable ? 'NULL' : 'NOT NULL'};`;
}

function sequenceTypeMatches(type) {
    const { name, args } = parseType(type);
    return `ty.name = ${N(name)}${args.length ? ` AND sq.precision = ${Number(args[0])}` : ''}`;
}

const sql = {
    createSchema: schema => batch(`IF SCHEMA_ID(${N(schema)}) IS NULL EXEC (N'CREATE SCHEMA ${escapeLiteral(q(schema))}');`),
    dropSchema: schema => batch(`IF SCHEMA_ID(${N(schema)}) IS NOT NULL EXEC (N'DROP SCHEMA ${escapeLiteral(q(schema))}');`),

    createTable(table) {
        const lines = table.columns.map(c => `    ${columnDefinition(c)}`);
        if (table.primaryKey) lines.push(`    ${table.primaryKey.systemNamed ? '' : `CONSTRAINT ${q(table.primaryKey.name)} `}PRIMARY KEY ${table.primaryKey.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} (${columnList(table.primaryKey.columns)})`);
        for (const u of table.uniques) lines.push(`    ${u.systemNamed ? '' : `CONSTRAINT ${q(u.name)} `}UNIQUE ${u.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} (${columnList(u.columns)})`);
        return batch(`IF OBJECT_ID(${N(tableName(table.schema, table.name))}, N'U') IS NULL\nBEGIN\n    CREATE TABLE ${tableName(table.schema, table.name)} (\n${lines.join(',\n')}\n    );\nEND`);
    },
    dropTable: (schema, name) => batch(`IF OBJECT_ID(${N(tableName(schema, name))}, N'U') IS NOT NULL\n    DROP TABLE ${tableName(schema, name)};`),

    addColumn: (schema, name, column) => batch(guarded(`COL_LENGTH(${N(tableName(schema, name))}, ${N(column.name)}) IS NULL`, `ALTER TABLE ${tableName(schema, name)} ADD ${columnDefinition(column)};`)),
    dropColumn: (schema, name, column) => batch(guarded(`COL_LENGTH(${N(tableName(schema, name))}, ${N(column.name)}) IS NOT NULL`, `ALTER TABLE ${tableName(schema, name)} DROP COLUMN ${q(column.name)};`)),
    alterColumn(schema, name, to) {
        const mismatch = [`NOT (${typeMatches(to.type)} AND c.is_nullable = ${to.nullable ? 1 : 0}${to.collation ? ` AND ISNULL(c.collation_name, N'') = ${N(to.collation)}` : ''})`];
        const exists = `EXISTS (SELECT 1 FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id WHERE c.object_id = ${objectId(schema, name)} AND c.name = ${N(to.name)} AND ${mismatch[0]})`;
        return batch(guarded(exists, `ALTER TABLE ${tableName(schema, name)} ALTER COLUMN ${q(to.name)} ${to.type}${to.collation ? ` COLLATE ${to.collation}` : ''}${to.nullable ? ' NULL' : ' NOT NULL'};`));
    },

    addDefault: (schema, name, column, def) => batch(guarded(`NOT EXISTS (SELECT 1 FROM sys.default_constraints dc WHERE dc.parent_object_id = ${objectId(schema, name)} AND ${defaultOnColumn(schema, name, column)})`,
        `ALTER TABLE ${tableName(schema, name)} ADD ${defaultClause(def)} FOR ${q(column)};`)),
    dropDefault: (schema, name, column) => batch(dropFound(schema, name, 'sys.default_constraints', 'dc', 'parent_object_id', defaultOnColumn(schema, name, column))),

    addPrimaryKey: (schema, name, pk) => batch(guarded(`NOT EXISTS (SELECT 1 FROM sys.key_constraints kc WHERE kc.parent_object_id = ${objectId(schema, name)} AND kc.type = 'PK')`,
        `ALTER TABLE ${tableName(schema, name)} ADD ${pk.systemNamed ? '' : `CONSTRAINT ${q(pk.name)} `}PRIMARY KEY ${pk.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} (${columnList(pk.columns)});`)),
    dropPrimaryKey: (schema, name) => batch(dropFound(schema, name, 'sys.key_constraints', 'kc', 'parent_object_id', "kc.type = 'PK'")),

    addUnique: (schema, name, u) => batch(guarded(`NOT EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND ${uniqueMatch(u)})`,
        `ALTER TABLE ${tableName(schema, name)} ADD ${u.systemNamed ? '' : `CONSTRAINT ${q(u.name)} `}UNIQUE ${u.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} (${columnList(u.columns)});`)),
    dropUnique: (schema, name, u) => batch(dropFound(schema, name, 'sys.indexes', 'i', 'object_id', uniqueMatch(u))),

    addIndex(schema, name, ix) {
        const include = ix.included.length > 0 ? ` INCLUDE (${plainList(ix.included)})` : '';
        const filter = ix.filter ? ` WHERE ${ix.filter}` : '';
        const create = guarded(`NOT EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND i.name = ${N(ix.name)})`,
            `CREATE ${ix.unique ? 'UNIQUE ' : ''}${ix.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} INDEX ${q(ix.name)} ON ${tableName(schema, name)} (${columnList(ix.columns)})${include}${filter};`);
        return ix.disabled
            ? [batch(create), batch(guarded(`EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND i.name = ${N(ix.name)} AND i.is_disabled = 0)`, `ALTER INDEX ${q(ix.name)} ON ${tableName(schema, name)} DISABLE;`))]
            : batch(create);
    },
    dropIndex: (schema, name, ix) => batch(guarded(`EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND i.name = ${N(ix.name)})`, `DROP INDEX ${q(ix.name)} ON ${tableName(schema, name)};`)),

    addCheck: (schema, name, ck) => batch(guarded(`NOT EXISTS (SELECT 1 FROM sys.check_constraints cc WHERE cc.parent_object_id = ${objectId(schema, name)} AND ${checkMatch(ck)})`,
        `ALTER TABLE ${tableName(schema, name)} WITH CHECK ADD ${ck.systemNamed ? '' : `CONSTRAINT ${q(ck.name)} `}CHECK ${ck.definition};`)),
    dropCheck: (schema, name, ck) => batch(dropFound(schema, name, 'sys.check_constraints', 'cc', 'parent_object_id', checkMatch(ck))),

    addForeignKey: (schema, name, fk) => batch(guarded(`NOT EXISTS (SELECT 1 FROM sys.foreign_keys fk WHERE fk.parent_object_id = ${objectId(schema, name)} AND ${foreignKeyMatch(fk)})`,
        `ALTER TABLE ${tableName(schema, name)} WITH CHECK ADD ${fk.systemNamed ? '' : `CONSTRAINT ${q(fk.name)} `}FOREIGN KEY (${plainList(fk.columns)}) REFERENCES ${tableName(fk.refSchema, fk.refTable)} (${plainList(fk.refColumns)})${referentialClause(fk)};`)),
    dropForeignKey: (schema, name, fk) => batch(dropFound(schema, name, 'sys.foreign_keys', 'fk', 'parent_object_id', foreignKeyMatch(fk))),

    addSynonym: synonym => batch(guarded(`NOT ${synonymExists(synonym.schema, synonym.name)}`,
        `CREATE SYNONYM ${tableName(synonym.schema, synonym.name)} FOR ${synonymTarget(synonym.baseObject)};`)),
    dropSynonym: (schema, name) => batch(guarded(synonymExists(schema, name), `DROP SYNONYM ${tableName(schema, name)};`)),

    addSequence: sequence => batch(guarded(`NOT ${sequenceExists(sequence.schema, sequence.name)}`, sequenceCreate(sequence))),
    dropSequence: (schema, name) => batch(guarded(sequenceExists(schema, name), `DROP SEQUENCE ${tableName(schema, name)};`)),
    alterSequence(from, to) {
        const target = tableName(to.schema, to.name);
        const where = `sq.schema_id = SCHEMA_ID(${N(to.schema)}) AND sq.name = ${N(to.name)}`;
        const down = String(to.increment).trim().startsWith('-');
        // ALTER SEQUENCE cannot change the data type: the sequence is dropped and created again,
        // and goes on after the last number the target gave, or the numbers would come back.
        if (lowerType(from.type) !== lowerType(to.type)) {
            const created = `CREATE SEQUENCE ${target} AS ${to.type} START WITH `;
            return [batch([
                `DECLARE @start decimal(38, 0) = (SELECT CASE WHEN CONVERT(decimal(38, 0), sq.current_value) + (${to.increment}) ${down ? '<' : '>'} ${to.start} THEN CONVERT(decimal(38, 0), sq.current_value) + (${to.increment}) ELSE ${to.start} END`,
                `    FROM sys.sequences sq JOIN sys.types ty ON ty.user_type_id = sq.user_type_id WHERE ${where} AND NOT (${sequenceTypeMatches(to.type)}));`,
                `DECLARE @sql nvarchar(max) = N'${escapeLiteral(created)}' + CONVERT(nvarchar(40), @start) + N'${escapeLiteral(sequenceOptions(to))};';`,
                'IF @start IS NOT NULL',
                'BEGIN',
                `    DROP SEQUENCE ${target};`,
                '    EXEC (@sql);',
                'END'
            ].join('\n')), sql.addSequence(to)];
        }
        const batches = [];
        const optionsChanged = ['increment', 'min', 'max', 'cycling', 'cached', 'cacheSize'].some(key => from[key] !== to[key]);
        if (optionsChanged) {
            const differs = [
                `ISNULL(CONVERT(varchar(40), sq.increment), '') <> ${N(String(to.increment))}`,
                `ISNULL(CONVERT(varchar(40), sq.minimum_value), '') <> ${N(String(to.min == null ? '' : to.min))}`,
                `ISNULL(CONVERT(varchar(40), sq.maximum_value), '') <> ${N(String(to.max == null ? '' : to.max))}`,
                `sq.is_cycling <> ${to.cycling ? 1 : 0}`,
                `sq.is_cached <> ${to.cached ? 1 : 0}`,
                `ISNULL(CONVERT(varchar(40), sq.cache_size), '') <> ${N(String(to.cacheSize == null ? '' : to.cacheSize))}`
            ].join(' OR ');
            batches.push(batch(guarded(`EXISTS (SELECT 1 FROM sys.sequences sq WHERE ${where} AND (${differs}))`, `ALTER SEQUENCE ${target}${sequenceOptions(to)};`)));
        }
        // RESTART moves the counter: only forward. Behind the last number that was given, the
        // sequence would give again the numbers of rows that exist.
        if (from.start !== to.start && to.start != null) {
            const ahead = `CONVERT(decimal(38, 0), sq.current_value) ${down ? '>' : '<'} ${to.start}`;
            batches.push(batch(`${guarded(`EXISTS (SELECT 1 FROM sys.sequences sq WHERE ${where} AND ${ahead})`, `ALTER SEQUENCE ${target} RESTART WITH ${to.start};`)}\n`
                + `ELSE IF EXISTS (SELECT 1 FROM sys.sequences sq WHERE ${where} AND CONVERT(varchar(40), sq.start_value) <> ${N(String(to.start))})\n`
                + `    PRINT ${N(`Sequence ${to.schema}.${to.name}: its counter is already past ${to.start}, so it was not started again.`)};`));
        }
        return batches;
    },

    addUserType: type => batch(guarded(`NOT ${userTypeExists(type)}`, userTypeCreate(type))),
    dropUserType: type => batch(guarded(userTypeExists(type), `DROP TYPE ${tableName(type.schema, type.name)};`))
};

// === Code objects ===

const KIND_KEYWORD = { view: 'VIEW', procedure: 'PROCEDURE', function: 'FUNCTION', trigger: 'TRIGGER' };

// What of the table uses a column: a key, a unique, an index, a foreign key.
// The server refuses to change the type of a column one of them uses ("one
// or more objects access this column"), so they have to be dropped first and
// created again after.
function dependentOn(table, column) {
    const name = String(column || '').toLowerCase();
    const uses = columns => (columns || []).some(c => String(typeof c === 'string' ? c : c.name).toLowerCase() === name);
    const model = table || {};
    return {
        primaryKey: model.primaryKey && uses(model.primaryKey.columns) ? model.primaryKey : null,
        uniques: (model.uniques || []).filter(u => uses(u.columns)),
        indexes: (model.indexes || []).filter(ix => uses([...(ix.columns || []), ...(ix.included || [])])),
        foreignKeys: (model.foreignKeys || []).filter(fk => uses(fk.columns))
    };
}

function moduleExists(module) {
    const id = tableName(module.schema, module.name);
    switch (module.type) {
        case 'view': return `OBJECT_ID(${N(id)}, N'V') IS NOT NULL`;
        case 'procedure': return `OBJECT_ID(${N(id)}, N'P') IS NOT NULL`;
        case 'trigger': return `OBJECT_ID(${N(id)}, N'TR') IS NOT NULL`;
        default: return `(OBJECT_ID(${N(id)}, N'FN') IS NOT NULL OR OBJECT_ID(${N(id)}, N'IF') IS NOT NULL OR OBJECT_ID(${N(id)}, N'TF') IS NOT NULL)`;
    }
}

function dropModule(module) {
    return batch(`IF ${moduleExists(module)}\n    DROP ${KIND_KEYWORD[module.type]} ${tableName(module.schema, module.name)};`);
}

// The SET options the module was made with, before it.
function setOptions(module) {
    return batch(`SET ANSI_NULLS ${module.ansiNulls ? 'ON' : 'OFF'};\nSET QUOTED_IDENTIFIER ${module.quotedIdentifier ? 'ON' : 'OFF'};`);
}

// The definition with another header: CREATE OR ALTER, ALTER or CREATE.
function withHeader(definition, keyword) {
    const header = parseHeader(definition);
    if (!header) return null;
    return `${definition.slice(0, header.start)}${keyword}${definition.slice(header.end)}`;
}

// The batches that create or change a module. With CREATE OR ALTER it is
// one; before 2016 SP1 a procedure or a view gets an empty stand-in first and
// is altered (which keeps its permissions), a function or a trigger is dropped
// and created again.
function moduleBatches(module, createOrAlter) {
    // Under the name the object has now: sp_rename leaves the old one in the text, and running it
    // would overwrite the object that has that name.
    const definition = ownDefinition(module);
    const text = createOrAlter ? withHeader(definition, 'CREATE OR ALTER') : null;
    if (createOrAlter) return text ? [setOptions(module), { sql: text, first: true }] : null;

    if (module.type === 'procedure' || module.type === 'view') {
        const alter = withHeader(definition, 'ALTER');
        if (!alter) return null;
        const stub = module.type === 'procedure' ? 'CREATE PROCEDURE ' + tableName(module.schema, module.name) + ' AS RETURN 0' : 'CREATE VIEW ' + tableName(module.schema, module.name) + ' AS SELECT 1 AS stub';
        return [setOptions(module), batch(`IF NOT ${moduleExists(module)}\n    EXEC (N'${escapeLiteral(stub)}');`), { sql: alter, first: true }];
    }
    const create = withHeader(definition, 'CREATE');
    return create ? [setOptions(module), dropModule(module), { sql: create, first: true }] : null;
}

// What the code of a module mentions of the other modules that change in the
// same script, so that a view is created after the views it reads. The words of
// each definition are looked up in an index of the names: one pass over the
// text, not one search per pair of modules.
function orderModules(modules) {
    const byName = new Map();
    modules.forEach((module, i) => {
        const key = module.name.toLowerCase();
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(i);
    });
    const waitingFor = modules.map((module, i) => {
        const found = new Set();
        for (const word of String(module.definition || '').toLowerCase().match(/[\w@#$]+/g) || []) {
            const hits = byName.get(word);
            if (hits) for (const j of hits) if (j !== i) found.add(j);
        }
        return found;
    });
    const dependents = modules.map(() => []);
    waitingFor.forEach((set, i) => set.forEach(j => dependents[j].push(i)));
    const missing = waitingFor.map(set => set.size);

    const ordered = [];
    const queued = new Array(modules.length).fill(false);
    const queue = [];
    const push = i => { queued[i] = true; queue.push(i); };
    missing.forEach((count, i) => { if (count === 0) push(i); });
    for (let head = 0; ordered.length < modules.length;) {
        if (head >= queue.length) {
            // A cycle: the first of what is left goes, in the order it came.
            push(queued.indexOf(false));
        }
        const i = queue[head++];
        ordered.push(modules[i]);
        for (const dependent of dependents[i]) {
            if (!queued[dependent] && --missing[dependent] === 0) push(dependent);
        }
    }
    return ordered;
}

// The modules of the script, in the order they have to be created: the
// kind order (views, then functions, then procedures, then triggers), each
// kind after what it reads, and a module that reads a module of a later kind
// after it.
function orderModulesAcrossKinds(changes) {
    const ordered = [];
    for (const kind of ['view', 'function', 'procedure', 'trigger']) {
        const ofKind = changes.filter(c => c.kind === kind);
        const changeOf = new Map(ofKind.map(c => [c.current, c]));
        ordered.push(...orderModules(ofKind.map(c => c.current)).map(m => changeOf.get(m)));
    }
    // What each module reads of the others.
    const byName = new Map();
    for (const change of ordered) {
        const key = change.current.name.toLowerCase();
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(change);
    }
    const reads = new Map();
    for (const change of ordered) {
        const found = new Set();
        for (const word of String(change.current.definition || '').toLowerCase().match(/[\w@#$]+/g) || []) {
            const hits = byName.get(word);
            if (hits) for (const other of hits) if (other !== change) found.add(other);
        }
        reads.set(change, found);
    }
    // A module that reads a module that comes later comes after it.
    for (let round = 0; round <= ordered.length; round++) {
        const position = new Map(ordered.map((c, i) => [c, i]));
        let offender = null;
        let target = null;
        for (const change of ordered) {
            const later = [...reads.get(change)].filter(d => position.get(d) > position.get(change));
            if (later.length === 0) continue;
            offender = change;
            target = later.sort((a, b) => position.get(b) - position.get(a))[0];
            break;
        }
        if (!offender) break;
        ordered.splice(ordered.indexOf(offender), 1);
        ordered.splice(ordered.indexOf(target) + 1, 0, offender);
    }
    return ordered;
}

// === The script ===

// The key a change is picked by in the interface.
const changeId = change => `${change.kind}:${change.name}`;

function buildMigrationScript(diff, options = {}) {
    const { selected = null, allowDestructive = false, createOrAlter = true, reference = '', current = '', now = new Date() } = options;
    const steps = [];
    const skipped = [];
    const warnings = [];
    const included = [];

    // A column of a user-defined type needs its type on the target: the type
    // is compared too, and this says so when only the table was picked.
    const warnedTypes = new Set();
    const noteTypes = (columns, owner) => {
        for (const column of columns) {
            if (column.computed || !String(column.type).startsWith('[')) continue;
            const key = `${owner}.${column.name}`;
            if (warnedTypes.has(key)) continue;
            warnedTypes.add(key);
            warnings.push(`${key}: the type ${column.type} has to exist on the target (its own change creates or alters the user-defined type).`);
        }
    };

    const add = (phase, change, op, batches, label) => {
        for (const item of [op.foreignKey, op.check, op.to, op.index]) {
            if (item && item.disabled === true && (op.op === 'addForeignKey' || op.op === 'addCheck' || op.op === 'alterForeignKey' || op.op === 'alterCheck')) warnings.push(`${label}: it is disabled in the current state; the script creates it enabled.`);
        }
        if (op.risk === 'manual') { skipped.push({ change: changeId(change), op: op.op, label, reason: 'It cannot be done in place: it needs the column to be rebuilt by hand.' }); return; }
        if (op.risk === 'destructive' && !allowDestructive) { skipped.push({ change: changeId(change), op: op.op, label, reason: 'It loses data, and destructive changes were not asked for.' }); return; }
        steps.push({ phase, change: changeId(change), risk: op.risk, label, batches: [].concat(batches) });
        if (op.op === 'dropColumn' && op.column) droppedColumns.add(`${String(change.name)}.${String(op.column.name)}`.toLowerCase());
    };

    // A change that is left out, with the reason why it is not in the script.
    const skip = (change, op, label, reason) => { skipped.push({ change: changeId(change), op: op.op, label, reason }); };

    // The columns the script really drops: a type whose columns are gone can
    // be dropped, one that is still used cannot.
    const droppedColumns = new Set();

    const picked = diff.changes.filter(change => !selected || selected.has(changeId(change)));
    const moduleChanges = [];

    for (const change of picked) {
        included.push(changeId(change));
        if (change.kind === 'schema') {
            if (change.status === 'added') add(PHASE.SCHEMA, change, change.ops[0], sql.createSchema(change.name), `create schema ${change.name}`);
            else add(PHASE.DROP_SCHEMA, change, change.ops[0], sql.dropSchema(change.name), `drop schema ${change.name}`);
        } else if (change.kind === 'table') {
            tableSteps(change, add, warnings, noteTypes);
        } else if (change.kind === 'synonym') {
            synonymSteps(change, add);
        } else if (change.kind === 'sequence') {
            sequenceSteps(change, add, warnings);
        } else if (change.kind === 'userType') {
            userTypeSteps(change, add, skip, droppedColumns);
        } else {
            moduleChanges.push(change);
        }
    }

    // Code: the modules ordered by what they read. The kind order is the
    // base (views, then functions, then procedures, then triggers), each kind
    // after what it reads - and a module that reads a module of a later kind
    // comes after it (a view that reads a table-valued function cannot be
    // created before it).
    const rewritten = moduleChanges.filter(c => c.status === 'added' || (c.status === 'modified' && c.ops[0].what.some(w => w !== 'disabled')));
    const ordered = orderModulesAcrossKinds(rewritten);
    const total = Math.max(ordered.length, 1);
    ordered.forEach((change, index) => {
        const op = change.ops[0];
        const batches = moduleBatches(change.current, createOrAlter);
        if (!batches) { skipped.push({ change: changeId(change), op: op.op, label: `${change.kind} ${change.name}`, reason: 'Its definition cannot be read (encrypted, or VIEW DEFINITION is missing).' }); return; }
        // The phase follows the order: what a module reads comes first.
        const phase = PHASE.MODULE + index / (total + 1);
        // A trigger that moved to another table is dropped before it is created again.
        if (op.what && op.what.includes('parent')) add(phase - 0.001, change, op, dropModule(change.reference), `drop trigger ${change.name} (it moves to another table)`);
        add(phase, change, op, batches, `${change.status === 'added' ? 'create' : 'alter'} ${change.kind} ${change.name}`);
    });
    // Enabled or disabled, as the trigger is in the current state.
    for (const change of moduleChanges.filter(c => c.kind === 'trigger' && c.status !== 'removed')) {
        const module = change.current;
        const op = change.ops[0];
        const changed = change.status === 'added' ? module.disabled : op.what.includes('disabled');
        if (!changed) continue;
        if (!module.parent) {
            // A trigger on the database or on the server: this script does not
            // enable or disable it, and says so rather than staying silent.
            skipped.push({ change: changeId(change), op: op.op, label: `trigger ${change.name}`, reason: 'It is a trigger on the database or on the server: this script does not enable or disable it.' });
            continue;
        }
        const parent = module.parent.split('.');
        const guard = `EXISTS (SELECT 1 FROM sys.triggers tr WHERE tr.object_id = OBJECT_ID(${N(tableName(module.schema, module.name))}) AND tr.is_disabled = ${module.disabled ? 0 : 1})`;
        add(PHASE.TRIGGER + 1, change, op, batch(guarded(guard, `${module.disabled ? 'DISABLE' : 'ENABLE'} TRIGGER ${tableName(module.schema, module.name)} ON ${tableName(parent[0], parent.slice(1).join('.'))};`)), `${module.disabled ? 'disable' : 'enable'} trigger ${change.name}`);
    }
    for (const change of moduleChanges.filter(c => c.status === 'removed')) {
        add(PHASE.DROP_MODULE, change, change.ops[0], dropModule(change.reference), `drop ${change.kind} ${change.name}`);
    }

    steps.sort((a, b) => a.phase - b.phase);

    // One batch per statement.
    const blocks = [];
    let lastLabel = null;
    for (const step of steps) {
        if (step.label !== lastLabel) { blocks.push(`-- ${step.label}${step.risk === 'caution' ? '   (caution: can fail on the data that is there)' : ''}`); lastLabel = step.label; }
        for (const b of step.batches) blocks.push(b.sql);
    }

    const header = [
        '-- SQL Wayfarer: the changes between two states of a database',
        `-- From: ${reference || '(reference)'}   To: ${current || '(current)'}   Generated: ${now.toISOString()}`,
        '-- Re-entrant: every step tests the state it changes, so the script can be run again,',
        '-- on a database that is already up to date or half way.',
        `-- ${steps.length} step(s)${skipped.length > 0 ? `, ${skipped.length} left out (see below)` : ''}.`
    ];
    const leftOut = skipped.map(s => `-- Left out: ${s.label}. ${s.reason}`);
    const parts = [header.join('\n')];
    if (leftOut.length > 0) parts.push(leftOut.join('\n'));
    if (steps.length > 0) {
        parts.push(...blocks);
        // The session goes back to its defaults: a module can have been created with an option off.
        parts.push('SET ANSI_NULLS ON;\nSET QUOTED_IDENTIFIER ON;');
    }
    return {
        script: `${parts.join('\nGO\n')}\n`,
        steps: steps.length,
        included,
        skipped,
        warnings
    };
}

const lowerType = value => String(value == null ? '' : value).toLowerCase();

function synonymSteps(change, add) {
    if (change.status === 'added') add(PHASE.SYNONYM, change, change.ops[0], sql.addSynonym(change.current), `create synonym ${change.name}`);
    else if (change.status === 'removed') add(PHASE.DROP_SYNONYM, change, change.ops[0], sql.dropSynonym(change.reference.schema, change.reference.name), `drop synonym ${change.name}`);
    else add(PHASE.SYNONYM, change, change.ops[0], [sql.dropSynonym(change.reference.schema, change.reference.name), sql.addSynonym(change.current)], `alter synonym ${change.name}`);
}

function sequenceSteps(change, add, warnings) {
    if (change.status === 'added') add(PHASE.SEQUENCE, change, change.ops[0], sql.addSequence(change.current), `create sequence ${change.name}`);
    else if (change.status === 'removed') add(PHASE.DROP_SEQUENCE, change, change.ops[0], sql.dropSequence(change.reference.schema, change.reference.name), `drop sequence ${change.name}`);
    else {
        const { reference, current } = change;
        if (lowerType(reference.type) !== lowerType(current.type)) warnings.push(`${change.name}: the type of a sequence cannot be changed. It is dropped and created again, and goes on after the last number the target gave; its permissions are lost, and a default that uses it has to be dropped first.`);
        else if (reference.start !== current.start) warnings.push(`${change.name}: the sequence is only started at ${current.start} where its counter has not reached it yet. A counter never goes back.`);
        add(PHASE.SEQUENCE, change, change.ops[0], sql.alterSequence(reference, current), `alter sequence ${change.name}`);
    }
}

function userTypeSteps(change, add, skip, droppedColumns) {
    // A type that a column still uses cannot be dropped: the server refuses it
    // ("Cannot drop type ... because it is being referenced by table ...").
    // The change is then left out, with the columns that hold it, instead of
    // stopping the script on the first step of the migration. The columns the
    // script drops itself are not in the way any more.
    const dropped = droppedColumns || new Set();
    const usedBy = (change.usedBy || []).filter(name => !dropped.has(String(name).toLowerCase()));
    const inUse = usedBy.length
        ? `A column still uses this type (${usedBy.join(', ')}): SQL Server cannot drop a type that is in use. The column has to be rebuilt by hand first.`
        : '';
    if (change.status === 'added') add(PHASE.USER_TYPE, change, change.ops[0], sql.addUserType(change.current), `create type ${change.name}`);
    else if (change.status === 'removed') {
        if (inUse) { skip(change, change.ops[0], `drop type ${change.name}`, inUse); return; }
        add(PHASE.DROP_USER_TYPE, change, change.ops[0], sql.dropUserType(change.reference), `drop type ${change.name}`);
    } else {
        if (inUse) { skip(change, change.ops[0], `alter type ${change.name}`, inUse); return; }
        add(PHASE.USER_TYPE_ALTER, change, change.ops[0], [sql.dropUserType(change.reference), sql.addUserType(change.current)], `alter type ${change.name}`);
    }
}

// The steps of the operations of one table.
function tableSteps(change, add, warnings, noteTypes) {
    const label = `table ${change.name}`;
    if (change.status === 'added') {
        const table = change.current;
        noteTypes(table.columns, change.name);
        add(PHASE.TABLE, change, change.ops[0], sql.createTable(table), `create ${label}`);
        for (const ix of table.indexes) add(PHASE.INDEX, change, { op: 'addIndex', risk: 'safe' }, sql.addIndex(table.schema, table.name, ix), `create index ${ix.name} on ${change.name}`);
        for (const ck of table.checks) add(PHASE.CHECK, change, { op: 'addCheck', risk: 'safe' }, sql.addCheck(table.schema, table.name, ck), `add check on ${change.name}`);
        for (const fk of table.foreignKeys) add(PHASE.FOREIGN_KEY, change, { op: 'addForeignKey', risk: 'safe' }, sql.addForeignKey(table.schema, table.name, fk), `add foreign key on ${change.name}`);
        return;
    }
    if (change.status === 'removed') {
        const table = change.reference;
        add(PHASE.DROP_TABLE, change, change.ops[0], sql.dropTable(table.schema, table.name), `drop ${label}`);
        return;
    }
    const { schema, name } = change.current;
    for (const op of change.ops) {
        switch (op.op) {
            case 'dropColumn':
                add(PHASE.TABLE - 1, change, op, [sql.dropDefault(schema, name, op.column.name), sql.dropColumn(schema, name, op.column)], `drop column ${op.column.name} of ${change.name}`);
                break;
            case 'addColumn':
                if (op.needsDefault) warnings.push(`${change.name}.${op.column.name}: NOT NULL without a default fails when the table has rows.`);
                noteTypes([op.column], change.name);
                add(PHASE.TABLE, change, op, sql.addColumn(schema, name, op.column), `add column ${op.column.name} to ${change.name}`);
                break;
            case 'alterColumn': {
                const rebuild = op.changes.filter(c => c !== 'type' && c !== 'nullable' && c !== 'collation');
                if (rebuild.length > 0) {
                    add(PHASE.TABLE, change, Object.assign({}, op, { risk: 'manual' }), [], `change ${rebuild.join(' and ')} of column ${op.name} of ${change.name}`);
                    break;
                }
                const steps = [];
                noteTypes([op.to], change.name);
                // A default has to be out of the way for the type to change, then comes back.
                if (op.to.default && op.changes.includes('type')) steps.push(sql.dropDefault(schema, name, op.name));
                // So do the keys, the indexes and the foreign keys of the column:
                // the server refuses the ALTER COLUMN while they are there, and
                // the script would stop with the rest of the changes unapplied.
                const dependent = dependentOn(change.current, op.name);
                if (dependent.primaryKey) {
                    warnings.push(`${change.name}: the primary key is dropped and created again for the type of ${op.name} to change; a foreign key of another table that uses it has to be dropped first.`);
                    add(PHASE.DROP_KEY, change, op, sql.dropPrimaryKey(schema, name), `drop primary key of ${change.name} (the type of ${op.name} changes)`);
                }
                for (const u of dependent.uniques) add(PHASE.DROP_KEY, change, op, sql.dropUnique(schema, name, u), `drop unique ${u.name} of ${change.name} (the type of ${op.name} changes)`);
                for (const ix of dependent.indexes) add(PHASE.DROP_INDEX, change, op, sql.dropIndex(schema, name, ix), `drop index ${ix.name} of ${change.name} (the type of ${op.name} changes)`);
                for (const fk of dependent.foreignKeys) add(PHASE.DROP_FOREIGN_KEY, change, op, sql.dropForeignKey(schema, name, fk), `drop foreign key ${fk.name} of ${change.name} (the type of ${op.name} changes)`);
                steps.push(sql.alterColumn(schema, name, op.to));
                if (op.to.default && op.changes.includes('type')) steps.push(sql.addDefault(schema, name, op.name, op.to.default));
                add(PHASE.TABLE, change, op, steps, `alter column ${op.name} of ${change.name}`);
                // And they come back, once the column is changed.
                if (dependent.primaryKey) add(PHASE.KEY, change, op, sql.addPrimaryKey(schema, name, dependent.primaryKey), `add primary key on ${change.name}`);
                for (const u of dependent.uniques) add(PHASE.KEY, change, op, sql.addUnique(schema, name, u), `add unique ${u.name} on ${change.name}`);
                for (const ix of dependent.indexes) add(PHASE.INDEX, change, op, sql.addIndex(schema, name, ix), `create index ${ix.name} on ${change.name}`);
                for (const fk of dependent.foreignKeys) add(PHASE.FOREIGN_KEY, change, op, sql.addForeignKey(schema, name, fk), `add foreign key ${fk.name} on ${change.name}`);
                break;
            }
            case 'addDefault': add(PHASE.TABLE + 0.5, change, op, sql.addDefault(schema, name, op.column, op.default), `add default on ${change.name}.${op.column}`); break;
            case 'dropDefault': add(PHASE.DROP_DEFAULT, change, op, sql.dropDefault(schema, name, op.column), `drop default on ${change.name}.${op.column}`); break;
            case 'alterDefault':
                add(PHASE.TABLE + 0.5, change, op, [sql.dropDefault(schema, name, op.column), sql.addDefault(schema, name, op.column, op.to)], `change default on ${change.name}.${op.column}`);
                break;
            case 'addPrimaryKey': add(PHASE.KEY, change, op, sql.addPrimaryKey(schema, name, op.primaryKey), `add primary key on ${change.name}`); break;
            case 'dropPrimaryKey': add(PHASE.DROP_KEY, change, op, sql.dropPrimaryKey(schema, name), `drop primary key of ${change.name}`); break;
            case 'alterPrimaryKey':
                add(PHASE.DROP_KEY, change, op, sql.dropPrimaryKey(schema, name), `drop primary key of ${change.name}`);
                add(PHASE.KEY, change, op, sql.addPrimaryKey(schema, name, op.to), `add primary key on ${change.name}`);
                break;
            case 'addUnique': add(PHASE.KEY, change, op, sql.addUnique(schema, name, op.unique), `add unique on ${change.name}`); break;
            case 'dropUnique': add(PHASE.DROP_KEY, change, op, sql.dropUnique(schema, name, op.unique), `drop unique of ${change.name}`); break;
            case 'alterUnique':
                add(PHASE.DROP_KEY, change, op, sql.dropUnique(schema, name, op.from), `drop unique of ${change.name}`);
                add(PHASE.KEY, change, op, sql.addUnique(schema, name, op.to), `add unique on ${change.name}`);
                break;
            case 'addIndex': add(PHASE.INDEX, change, op, sql.addIndex(schema, name, op.index), `create index ${op.index.name} on ${change.name}`); break;
            case 'dropIndex': add(PHASE.DROP_INDEX, change, op, sql.dropIndex(schema, name, op.index), `drop index ${op.index.name} on ${change.name}`); break;
            case 'alterIndex':
                add(PHASE.DROP_INDEX, change, op, sql.dropIndex(schema, name, op.from), `drop index ${op.from.name} on ${change.name}`);
                add(PHASE.INDEX, change, op, sql.addIndex(schema, name, op.to), `create index ${op.to.name} on ${change.name}`);
                break;
            case 'addCheck': add(PHASE.CHECK, change, op, sql.addCheck(schema, name, op.check), `add check on ${change.name}`); break;
            case 'dropCheck': add(PHASE.DROP_CHECK, change, op, sql.dropCheck(schema, name, op.check), `drop check of ${change.name}`); break;
            case 'alterCheck':
                add(PHASE.DROP_CHECK, change, op, sql.dropCheck(schema, name, op.from), `drop check of ${change.name}`);
                add(PHASE.CHECK, change, op, sql.addCheck(schema, name, op.to), `add check on ${change.name}`);
                break;
            case 'addForeignKey': add(PHASE.FOREIGN_KEY, change, op, sql.addForeignKey(schema, name, op.foreignKey), `add foreign key on ${change.name}`); break;
            case 'dropForeignKey': add(PHASE.DROP_FOREIGN_KEY, change, op, sql.dropForeignKey(schema, name, op.foreignKey), `drop foreign key of ${change.name}`); break;
            case 'alterForeignKey':
                add(PHASE.DROP_FOREIGN_KEY, change, op, sql.dropForeignKey(schema, name, op.from), `drop foreign key of ${change.name}`);
                add(PHASE.FOREIGN_KEY, change, op, sql.addForeignKey(schema, name, op.to), `add foreign key on ${change.name}`);
                break;
            default: break;
        }
    }
}

module.exports = { buildMigrationScript, changeId, supportsCreateOrAlter, withHeader, orderModules, typeMatches };
