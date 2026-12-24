'use strict';

const { bracketIdentifier, escapeLiteral } = require('./sqlIdentifier');
const { parseHeader } = require('./sqlHeader');
const { parseType, ownDefinition } = require('./schemaDiff');
const { alterModuleText, alterModuleSql } = require('./boundModules');
const { codeWords, mentions, keyOf, releasePlan } = require('./migrationDependencies');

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
//   - the steps are ordered: what blocks first (foreign keys, indexes, bound
//     views), then tables and columns, keys and indexes, checks, foreign keys, then
//     the code. A function that a table calls comes before the table;
//   - what stands in the way of a change without being part of it (the foreign
//     key of another table, a statistic, a view bound to the column) goes and comes back,
//     only where the change is still to do.
// What loses data is left out unless it was asked for, and said.

const N = text => `N'${escapeLiteral(text)}'`;
const q = bracketIdentifier;
const tableName = (schema, name) => `${q(schema)}.${q(name)}`;
const objectId = (schema, name) => `OBJECT_ID(${N(tableName(schema, name))})`;
const columnList = columns => columns.map(c => `${q(c.name)}${c.desc ? ' DESC' : ''}`).join(', ');
const plainList = names => names.map(q).join(', ');

const PHASE = {
    SCHEMA: 0,
    USER_TYPE: 1, SYNONYM: 2, RELEASE_SEQUENCE: 2.5, SEQUENCE: 3,
    DROP_FOREIGN_KEY: 10, DROP_CHECK: 11, DROP_KEY: 12, DROP_INDEX: 13, DROP_DEFAULT: 14,
    UNBIND: 14.2, DROP_COMPUTED: 14.4, UNBIND_HELD: 14.6,
    // An object that gives its name to one of another kind.
    REPLACED_MODULE: 14.8, REPLACED_TABLE: 14.9,
    // The functions a column of a table calls.
    EARLY_MODULE: 15,
    DROP_COLUMN: 19,
    // A type that is changed is dropped and created again after the columns
    // that used it are gone, and before the tables that use the new one.
    USER_TYPE_ALTER: 19.5,
    TABLE: 20, DEFAULT: 20.5, COMPUTED: 21,
    KEY: 30,
    INDEX: 40,
    // The functions a check calls, or a column when they read a table of the script themselves.
    LATE_FUNCTION: 45, LATE_COLUMN: 46, LATE_INDEX: 47,
    CHECK: 50,
    FOREIGN_KEY: 60,
    MODULE: 70,
    TRIGGER: 80,
    REFRESH_TYPE: 85,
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
    if (column.sparse) text += ' SPARSE';
    if (column.identity) text += ` IDENTITY(${column.identity.seed},${column.identity.increment})${column.identity.notForReplication ? ' NOT FOR REPLICATION' : ''}`;
    text += column.nullable ? ' NULL' : ' NOT NULL';
    if (column.rowguid) text += ' ROWGUIDCOL';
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
    return actOnFound(schema, name, view, alias, parentColumn, condition, 'DROP CONSTRAINT');
}

function actOnFound(schema, name, view, alias, parentColumn, condition, action) {
    return `DECLARE @n sysname = (SELECT TOP 1 ${alias}.name FROM ${view} ${alias} WHERE ${alias}.${parentColumn} = ${objectId(schema, name)} AND ${condition});\n`
        + `DECLARE @sql nvarchar(max) = N'ALTER TABLE ${escapeLiteral(tableName(schema, name))} ${action} ' + QUOTENAME(@n);\n`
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

// A batch that only runs where one of the reasons still holds (null: always).
function when(reasons, step) {
    if (!reasons || reasons.size === 0) return step;
    // Not indented: a line can be inside a literal, and the code of a view would change.
    return batch(`IF ${[...reasons].join('\n    OR ')}\nBEGIN\n${step.sql}\nEND`);
}

function indexOptions({ options }) {
    if (!options) return '';
    const list = [
        options.ignoreDupKey && 'IGNORE_DUP_KEY = ON', options.fillFactor && `FILLFACTOR = ${options.fillFactor}`, options.padIndex && 'PAD_INDEX = ON',
        options.noRowLocks && 'ALLOW_ROW_LOCKS = OFF', options.noPageLocks && 'ALLOW_PAGE_LOCKS = OFF'
    ].filter(Boolean);
    return list.length > 0 ? ` WITH (${list.join(', ')})` : '';
}

const keyClause = (key, kind) => `${key.systemNamed ? '' : `CONSTRAINT ${q(key.name)} `}${kind} ${key.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} (${columnList(key.columns)})${indexOptions(key)}`;

// What makes an index, a check and a foreign key, once it is known that they are to be made (see also tableScript.js).
const indexCreate = (target, ix) => `CREATE ${ix.unique ? 'UNIQUE ' : ''}${ix.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} INDEX ${q(ix.name)} ON ${target} (${columnList(ix.columns)})`
    + `${ix.included.length > 0 ? ` INCLUDE (${plainList(ix.included)})` : ''}${ix.filter ? ` WHERE ${ix.filter}` : ''}${indexOptions(ix)};`;
const addConstraint = item => `WITH ${item.disabled || item.untrusted ? 'NOCHECK' : 'CHECK'} ADD ${item.systemNamed ? '' : `CONSTRAINT ${q(item.name)} `}`;
const checkClause = check => `${addConstraint(check)}CHECK ${check.notForReplication ? 'NOT FOR REPLICATION ' : ''}${check.definition}`;
const foreignKeyClause = fk => `${addConstraint(fk)}FOREIGN KEY (${plainList(fk.columns)}) REFERENCES ${tableName(fk.refSchema, fk.refTable)} (${plainList(fk.refColumns)})${referentialClause(fk)}${fk.notForReplication ? ' NOT FOR REPLICATION' : ''}`;

// Whether the index a condition finds is already the wanted one: then it is not dropped and built again.
const sameIndex = (alias, ix) => `${alias}.type = ${ix.clustered ? 1 : 2} AND ${alias}.ignore_dup_key = ${ix.options && ix.options.ignoreDupKey ? 1 : 0}`
    + ` AND ${keyColumnsMatch(alias, ix.columns)}`
    + ix.columns.map((c, i) => ` AND EXISTS (SELECT 1 FROM sys.index_columns ic WHERE ic.object_id = ${alias}.object_id AND ic.index_id = ${alias}.index_id AND ic.key_ordinal = ${i + 1} AND ic.is_descending_key = ${c.desc ? 1 : 0})`).join('');
const sameInclude = (alias, included) => `(SELECT COUNT(*) FROM sys.index_columns ic WHERE ic.object_id = ${alias}.object_id AND ic.index_id = ${alias}.index_id AND ic.is_included_column = 1) = ${included.length}`
    + (included.length > 0 ? ` AND (SELECT COUNT(*) FROM sys.index_columns ic JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id WHERE ic.object_id = ${alias}.object_id AND ic.index_id = ${alias}.index_id AND ic.is_included_column = 1 AND col.name IN (${included.map(N).join(', ')})) = ${included.length}` : '');

const still = {
    primaryKey: (schema, name, pk) => `NOT EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND i.is_primary_key = 1${pk.systemNamed ? '' : ` AND i.name = ${N(pk.name)}`} AND ${sameIndex('i', pk)})`,
    unique: (schema, name, u) => `NOT EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND ${uniqueMatch(u)} AND ${sameIndex('i', u)})`,
    index: (schema, name, ix) => `NOT EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND i.name = ${N(ix.name)} AND i.is_unique = ${ix.unique ? 1 : 0} AND i.is_disabled = ${ix.disabled ? 1 : 0} AND ISNULL(i.filter_definition, N'') = ${N(ix.filter || '')} AND ${sameIndex('i', ix)} AND ${sameInclude('i', ix.included)})`,
    dropColumn: (schema, name, column) => `COL_LENGTH(${N(tableName(schema, name))}, ${N(column)}) IS NOT NULL`,
    alterColumn: (schema, name, to) => `EXISTS (SELECT 1 FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id WHERE c.object_id = ${objectId(schema, name)} AND c.name = ${N(to.name)} AND NOT (${typeMatches(to.type)} AND c.is_nullable = ${to.nullable ? 1 : 0}${to.collation ? ` AND ISNULL(c.collation_name, N'') = ${N(to.collation)}` : ''}))`
};

// The statistics somebody created on a column block it like an index. They go, and come back when
// the column stays (what is in @make), in the batch that changes it.
const releaseStatistics = (schema, name, column) => {
    const target = tableName(schema, name);
    return `DECLARE @drop nvarchar(max) = N'', @make nvarchar(max) = N'';\n`
        + `SELECT @drop = @drop + N'DROP STATISTICS ${escapeLiteral(target)}.' + QUOTENAME(st.name) + N';',\n`
        + `       @make = @make + N'CREATE STATISTICS ' + QUOTENAME(st.name) + N' ON ${escapeLiteral(target)} (' + STUFF((SELECT N', ' + QUOTENAME(c.name) FROM sys.stats_columns sc JOIN sys.columns c ON c.object_id = sc.object_id AND c.column_id = sc.column_id WHERE sc.object_id = st.object_id AND sc.stats_id = st.stats_id ORDER BY sc.stats_column_id FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, N'') + N')' + ISNULL(N' WHERE ' + st.filter_definition, N'') + N';'\n`
        + `FROM sys.stats st WHERE st.object_id = ${objectId(schema, name)} AND st.user_created = 1\n`
        + `  AND EXISTS (SELECT 1 FROM sys.stats_columns sc WHERE sc.object_id = st.object_id AND sc.stats_id = st.stats_id AND sc.column_id = COLUMNPROPERTY(st.object_id, ${N(column)}, 'ColumnId'));\n`
        + 'EXEC (@drop);';
};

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
    if (type.kind !== 'table') return `CREATE TYPE ${target} FROM ${type.type} ${type.nullable ? 'NULL' : 'NOT NULL'};`;
    const key = (k, kind) => `    ${kind} ${k.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} (${columnList(k.columns)})${k.ignoreDupKey ? ' WITH (IGNORE_DUP_KEY = ON)' : ''}`;
    const lines = (type.columns || []).map(c => (c.computed
        ? `    ${q(c.name)} AS ${c.computed.definition}${c.computed.persisted ? ' PERSISTED' : ''}`
        : `    ${q(c.name)} ${c.type}${c.identity ? ` IDENTITY(${c.identity.seed},${c.identity.increment})` : ''}${c.nullable ? ' NULL' : ' NOT NULL'}${c.default ? ` DEFAULT ${c.default}` : ''}`));
    if (type.primaryKey) lines.push(key(type.primaryKey, 'PRIMARY KEY'));
    for (const u of type.uniques || []) lines.push(key(u, 'UNIQUE'));
    for (const ix of type.indexes || []) lines.push(`    INDEX ${q(ix.name)}${ix.unique ? ' UNIQUE' : ''} ${ix.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} (${columnList(ix.columns)})`);
    for (const check of type.checks || []) lines.push(`    CHECK ${check}`);
    return `CREATE TYPE ${target} AS TABLE (\n${lines.join(',\n')}\n);`;
}

// A table type cannot be altered, nor dropped while a parameter uses it. It is renamed, the new one
// takes its name, the code that uses it is read again (sp_refreshsqlmodule), and the old one goes.
// The columns, their types and the number of keys tell whether the target has the new one already.
const REPLACED_TYPE = '_replaced';

function tableTypeIsAs(type) {
    const columns = type.columns || [];
    const id = `(SELECT tt.type_table_object_id FROM sys.table_types tt WHERE tt.schema_id = SCHEMA_ID(${N(type.schema)}) AND tt.name = ${N(type.name)})`;
    const parts = [`(SELECT COUNT(*) FROM sys.columns c WHERE c.object_id = ${id}) = ${columns.length}`];
    for (const column of columns) {
        const extra = column.computed ? ` AND c.is_computed = 1` : ` AND ${typeMatches(column.type)} AND c.is_nullable = ${column.nullable ? 1 : 0}`;
        parts.push(`EXISTS (SELECT 1 FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id WHERE c.object_id = ${id} AND c.name = ${N(column.name)}${extra})`);
    }
    for (const [kind, list] of [['is_primary_key', type.primaryKey ? [type.primaryKey] : []], ['is_unique_constraint', type.uniques || []]]) {
        parts.push(`(SELECT COUNT(*) FROM sys.indexes i WHERE i.object_id = ${id} AND i.${kind} = 1) = ${list.length}`);
        for (const key of list) parts.push(`EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${id} AND i.${kind} = 1 AND ${sameIndex('i', { ...key, options: { ignoreDupKey: key.ignoreDupKey } })})`);
    }
    parts.push(`(SELECT COUNT(*) FROM sys.check_constraints cc WHERE cc.parent_object_id = ${id}) = ${(type.checks || []).length}`);
    parts.push(`(SELECT COUNT(*) FROM sys.default_constraints dc WHERE dc.parent_object_id = ${id}) = ${columns.filter(c => c.default).length}`);
    return parts.join('\n    AND ');
}

function sequenceTypeMatches(type) {
    const { name, args } = parseType(type);
    return `ty.name = ${N(name)}${args.length ? ` AND sq.precision = ${Number(args[0])}` : ''}`;
}

const sql = {
    createSchema: schema => batch(`IF SCHEMA_ID(${N(schema)}) IS NULL EXEC (N'CREATE SCHEMA ${escapeLiteral(q(schema))}');`),
    dropSchema: schema => batch(`IF SCHEMA_ID(${N(schema)}) IS NOT NULL EXEC (N'DROP SCHEMA ${escapeLiteral(q(schema))}');`),

    // late: the columns, and the defaults, that call a function which is created after the table.
    createTable(table, late = () => false) {
        const columns = table.columns.filter(c => !(c.computed && late(c.computed.definition)))
            .map(c => (c.default && late(c.default.definition) ? { ...c, default: null } : c));
        const lines = columns.map(c => `    ${columnDefinition(c)}`);
        if (table.primaryKey) lines.push(`    ${keyClause(table.primaryKey, 'PRIMARY KEY')}`);
        for (const u of table.uniques) lines.push(`    ${keyClause(u, 'UNIQUE')}`);
        return batch(`IF OBJECT_ID(${N(tableName(table.schema, table.name))}, N'U') IS NULL\nBEGIN\n    CREATE TABLE ${tableName(table.schema, table.name)} (\n${lines.join(',\n')}\n    );\nEND`);
    },
    dropTable: (schema, name) => batch(`IF OBJECT_ID(${N(tableName(schema, name))}, N'U') IS NOT NULL\n    DROP TABLE ${tableName(schema, name)};`),

    addColumn: (schema, name, column) => batch(guarded(`COL_LENGTH(${N(tableName(schema, name))}, ${N(column.name)}) IS NULL`, `ALTER TABLE ${tableName(schema, name)} ADD ${columnDefinition(column)};`)),
    dropColumn: (schema, name, column) => [
        when(new Set([still.dropColumn(schema, name, column.name)]), batch(releaseStatistics(schema, name, column.name))),
        batch(guarded(still.dropColumn(schema, name, column.name), `ALTER TABLE ${tableName(schema, name)} DROP COLUMN ${q(column.name)};`))
    ],
    alterColumn: (schema, name, to) => batch(`IF ${still.alterColumn(schema, name, to)}\nBEGIN\n${[
        releaseStatistics(schema, name, to.name),
        `ALTER TABLE ${tableName(schema, name)} ALTER COLUMN ${q(to.name)} ${to.type}${to.collation ? ` COLLATE ${to.collation}` : ''}${to.nullable ? ' NULL' : ' NOT NULL'};`,
        'EXEC (@make);'
    ].join('\n').replace(/^/gm, '    ')}\nEND`),
    columnSetting: (schema, name, column, setting, on) => batch(guarded(`EXISTS (SELECT 1 FROM sys.columns c WHERE c.object_id = ${objectId(schema, name)} AND c.name = ${N(column)} AND c.${setting === 'sparse' ? 'is_sparse' : 'is_rowguidcol'} = ${on ? 0 : 1})`,
        `ALTER TABLE ${tableName(schema, name)} ALTER COLUMN ${q(column)} ${on ? 'ADD' : 'DROP'} ${setting === 'sparse' ? 'SPARSE' : 'ROWGUIDCOL'};`)),

    addDefault: (schema, name, column, def) => batch(guarded(`NOT EXISTS (SELECT 1 FROM sys.default_constraints dc WHERE dc.parent_object_id = ${objectId(schema, name)} AND ${defaultOnColumn(schema, name, column)})`,
        `ALTER TABLE ${tableName(schema, name)} ADD ${defaultClause(def)} FOR ${q(column)};`)),
    dropDefault: (schema, name, column) => batch(dropFound(schema, name, 'sys.default_constraints', 'dc', 'parent_object_id', defaultOnColumn(schema, name, column))),

    addPrimaryKey: (schema, name, pk) => batch(guarded(`NOT EXISTS (SELECT 1 FROM sys.key_constraints kc WHERE kc.parent_object_id = ${objectId(schema, name)} AND kc.type = 'PK')`,
        `ALTER TABLE ${tableName(schema, name)} ADD ${keyClause(pk, 'PRIMARY KEY')};`)),
    dropPrimaryKey: (schema, name) => batch(dropFound(schema, name, 'sys.key_constraints', 'kc', 'parent_object_id', "kc.type = 'PK'")),

    addUnique: (schema, name, u) => batch(guarded(`NOT EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND ${uniqueMatch(u)})`,
        `ALTER TABLE ${tableName(schema, name)} ADD ${keyClause(u, 'UNIQUE')};`)),
    dropUnique: (schema, name, u) => batch(dropFound(schema, name, 'sys.indexes', 'i', 'object_id', uniqueMatch(u))),

    addIndex(schema, name, ix) {
        const create = guarded(`NOT EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND i.name = ${N(ix.name)})`,
            indexCreate(tableName(schema, name), ix));
        return ix.disabled
            ? [batch(create), batch(guarded(`EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND i.name = ${N(ix.name)} AND i.is_disabled = 0)`, `ALTER INDEX ${q(ix.name)} ON ${tableName(schema, name)} DISABLE;`))]
            : batch(create);
    },
    dropIndex: (schema, name, ix) => batch(guarded(`EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = ${objectId(schema, name)} AND i.name = ${N(ix.name)})`, `DROP INDEX ${q(ix.name)} ON ${tableName(schema, name)};`)),

    addCheck(schema, name, ck) {
        const create = batch(guarded(`NOT EXISTS (SELECT 1 FROM sys.check_constraints cc WHERE cc.parent_object_id = ${objectId(schema, name)} AND ${checkMatch(ck)})`,
            `ALTER TABLE ${tableName(schema, name)} ${checkClause(ck)};`));
        return ck.disabled ? [create, batch(actOnFound(schema, name, 'sys.check_constraints', 'cc', 'parent_object_id', `cc.is_disabled = 0 AND ${checkMatch(ck)}`, 'NOCHECK CONSTRAINT'))] : create;
    },
    dropCheck: (schema, name, ck) => batch(dropFound(schema, name, 'sys.check_constraints', 'cc', 'parent_object_id', checkMatch(ck))),

    addForeignKey(schema, name, fk) {
        const create = batch(guarded(`NOT EXISTS (SELECT 1 FROM sys.foreign_keys fk WHERE fk.parent_object_id = ${objectId(schema, name)} AND ${foreignKeyMatch(fk)})`,
            `ALTER TABLE ${tableName(schema, name)} ${foreignKeyClause(fk)};`));
        return fk.disabled ? [create, batch(actOnFound(schema, name, 'sys.foreign_keys', 'fk', 'parent_object_id', `fk.is_disabled = 0 AND ${foreignKeyMatch(fk)}`, 'NOCHECK CONSTRAINT'))] : create;
    },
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
    replaceTableType: type => batch(`IF ${userTypeExists(type)}\n    AND NOT (${tableTypeIsAs(type)})\nBEGIN\n`
        + `    IF TYPE_ID(${N(tableName(type.schema, type.name + REPLACED_TYPE))}) IS NULL EXEC sys.sp_rename ${N(tableName(type.schema, type.name))}, ${N(type.name + REPLACED_TYPE)}, N'USERDATATYPE';\n`
        + `    EXEC (N'${escapeLiteral(userTypeCreate(type))}');\nEND`),
    dropReplacedType(type) {
        const old = tableName(type.schema, type.name + REPLACED_TYPE);
        return batch(`IF TYPE_ID(${N(old)}) IS NOT NULL\nBEGIN\n    DECLARE @module nvarchar(600);\n`
            + `    DECLARE modules CURSOR LOCAL STATIC FOR SELECT QUOTENAME(referencing_schema_name) + N'.' + QUOTENAME(referencing_entity_name) FROM sys.dm_sql_referencing_entities(${N(tableName(type.schema, type.name))}, N'TYPE');\n`
            + '    OPEN modules;\n    FETCH NEXT FROM modules INTO @module;\n    WHILE @@FETCH_STATUS = 0\n    BEGIN\n        EXEC sys.sp_refreshsqlmodule @module;\n        FETCH NEXT FROM modules INTO @module;\n    END\n    CLOSE modules;\n'
            + `    DROP TYPE ${old};\nEND`);
    },
    dropUserType: type => batch(guarded(userTypeExists(type), `DROP TYPE ${tableName(type.schema, type.name)};`))
};

// === Code objects ===

const KIND_KEYWORD = { view: 'VIEW', procedure: 'PROCEDURE', function: 'FUNCTION', trigger: 'TRIGGER' };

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

// A function that a table calls cannot be altered while it does, not even into itself: it is only
// written where its text is another one (what follows CREATE, which each server keeps in its own way).
function calledFunctionBatches(module, createOrAlter) {
    const definition = ownDefinition(module);
    const header = parseHeader(definition);
    if (!header) return null;
    const tail = definition.slice(header.end);
    const id = objectId(module.schema, module.name);
    const settings = `${module.quotedIdentifier ? '' : 'SET QUOTED_IDENTIFIER OFF; '}${module.ansiNulls ? '' : 'SET ANSI_NULLS OFF; '}`;
    const code = withHeader(definition, createOrAlter ? 'CREATE OR ALTER' : 'CREATE');
    const run = `EXEC sys.sp_executesql ${N(settings ? `${settings}EXEC (${N(code)});` : code)};`;
    return [batch(`IF ISNULL(RIGHT(OBJECT_DEFINITION(${id}), ${tail.length}), N'') COLLATE Latin1_General_BIN2 <> ${N(tail)}\nBEGIN\n${createOrAlter ? '' : `${dropModule(module).sql}\n`}${run}\nEND`)];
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
        for (const word of codeWords(module.definition)) {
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
        for (const word of codeWords(change.current.definition)) {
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

// The models of the two sides, from the changes alone when the diff was not made by diffModels.
function modelsOf(diff) {
    if (diff.models) return diff.models;
    const side = which => {
        const model = { tables: {}, modules: {} };
        for (const change of diff.changes) {
            if (change.kind === 'table' && change[which]) model.tables[change.name] = change[which];
            else if (KIND_KEYWORD[change.kind] && change[which]) model.modules[change.name] = change[which];
        }
        return model;
    };
    return { reference: side('reference'), current: side('current') };
}

const GONE_FOR_GOOD = new Set(['dropTable', 'dropColumn', 'dropModule', 'dropSequence', 'dropSynonym', 'dropUserType', 'dropSchema']);
const isComputedRebuild = op => op.op === 'alterColumn' && op.changes.includes('computed') && op.to.computed;

// The item of a table that comes back in the place of the one that was released: the same name, or for
// a name the server made up, the same thing.
function counterpart(table, kind, item) {
    if (kind === 'primaryKey') return table.primaryKey;
    if (kind === 'default') { const column = table.columns.find(c => c.name.toLowerCase() === item.column.toLowerCase()); return column && column.default ? { ...column.default, column: column.name } : null; }
    const list = { unique: table.uniques, index: table.indexes, foreignKey: table.foreignKeys, check: table.checks }[kind];
    const signature = o => JSON.stringify([o.definition, (o.columns || []).map(c => (typeof c === 'string' ? c : c.name).toLowerCase()), o.refTable, o.refColumns]);
    return list.find(o => o.name && item.name && o.name.toLowerCase() === item.name.toLowerCase()) || list.find(o => o.systemNamed && item.systemNamed && signature(o) === signature(item)) || null;
}

function buildMigrationScript(diff, options = {}) {
    const { selected = null, allowDestructive = false, createOrAlter = true, reference = '', current = '', now = new Date() } = options;
    const steps = [];
    const skipped = [];
    const warnings = [];
    const included = [];
    // What the target loses: said before the script is applied.
    const lost = [];
    const models = modelsOf(diff);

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

    const runs = op => op.risk !== 'manual' && (op.risk !== 'destructive' || allowDestructive);
    // Two changes can ask for the same thing (the index of two columns that change): it is done once.
    const asked = new Set();
    const add = (phase, change, op, batches, label) => {
        if (op.risk === 'manual') { skipped.push({ change: changeId(change), op: op.op, label, reason: op.reason || 'It cannot be done in place: it needs the column to be rebuilt by hand.' }); return; }
        if (!runs(op)) { skipped.push({ change: changeId(change), op: op.op, label, reason: 'It loses data, and destructive changes were not asked for.' }); return; }
        const list = [].concat(batches);
        const text = list.map(b => b.sql).join('\n');
        if (asked.has(text)) return;
        asked.add(text);
        steps.push({ phase, change: changeId(change), risk: op.risk, label, batches: list });
        if (GONE_FOR_GOOD.has(op.op) || (op.op === 'alterColumn' && op.risk === 'destructive' && !isComputedRebuild(op))) lost.push(label);
        if (op.op === 'dropColumn' && op.column) droppedColumns.add(`${String(change.name)}.${String(op.column.name)}`.toLowerCase());
    };

    // A change that is left out, with the reason why it is not in the script.
    const skip = (change, op, label, reason) => { skipped.push({ change: changeId(change), op: op.op, label, reason }); };

    // The columns the script really drops: a type whose columns are gone can
    // be dropped, one that is still used cannot.
    const droppedColumns = new Set();

    // A name that goes from an object to one of another kind (a table that becomes a view): the first
    // one has to go before the second is created, and the second cannot come if the first stays.
    const removedNames = new Map(diff.changes.filter(c => c.status === 'removed' && c.kind !== 'schema' && c.kind !== 'userType').map(c => [c.name.toLowerCase(), c]));
    const wanted = diff.changes.filter(change => !selected || selected.has(changeId(change)));
    const isWanted = new Set(wanted);
    const replaced = new Set();
    const picked = wanted.filter(change => {
        if (change.status !== 'added' || change.kind === 'schema' || change.kind === 'userType') return true;
        const other = removedNames.get(change.name.toLowerCase());
        if (!other) return true;
        if (isWanted.has(other) && runs(other.ops[0])) { replaced.add(other); replaced.add(change); return true; }
        skip(change, change.ops[0], `create ${change.kind} ${change.name}`, `The ${other.kind} ${other.name} has its name, and ${isWanted.has(other) ? 'is only dropped with the destructive changes' : 'its removal was not picked'}.`);
        return false;
    });
    const pickedTables = new Map(picked.filter(c => c.kind === 'table').map(c => [c.name.toLowerCase(), c]));
    const moduleChanges = picked.filter(c => KIND_KEYWORD[c.kind]);
    const isRewritten = c => c.status === 'added' || (c.status === 'modified' && c.ops[0].what.some(w => w !== 'disabled' && w !== 'indexes'));
    const rewritten = moduleChanges.filter(isRewritten);

    // --- What stands in the way ---
    const columns = new Map();
    const changedModules = new Map();
    const keys = [];
    for (const change of pickedTables.values()) {
        const list = new Map();
        const put = (name, why) => list.set(name.toLowerCase(), why);
        if (change.status === 'modified') {
            const { schema, name } = change.current;
            for (const op of change.ops.filter(runs)) {
                const table = change.name.toLowerCase();
                if (op.op === 'alterPrimaryKey') keys.push({ table, item: op.from, why: still.primaryKey(schema, name, op.to) });
                else if (op.op === 'alterUnique') keys.push({ table, item: op.from, why: still.unique(schema, name, op.to) });
                else if (op.op === 'alterIndex' && op.from.unique) keys.push({ table, item: op.from, why: still.index(schema, name, op.to) });
                else if (['dropPrimaryKey', 'dropUnique', 'dropIndex'].includes(op.op) && (!op.index || op.index.unique)) keys.push({ table, item: op.primaryKey || op.unique || op.index, why: null });
                if (op.op === 'dropColumn') put(op.column.name, still.dropColumn(schema, name, op.column.name));
                else if (isComputedRebuild(op)) put(op.name, null);
                else if (op.op === 'alterColumn' && op.changes.some(c => c === 'type' || c === 'nullable' || c === 'collation')) put(op.name, still.alterColumn(schema, name, op.to));
            }
        } else if (replaced.has(change) && change.status === 'removed') for (const column of change.reference.columns) put(column.name, null);
        if (list.size > 0) columns.set(change.name.toLowerCase(), list);
    }
    for (const change of moduleChanges) if (change.status === 'removed' || (change.status === 'modified' && isRewritten(change))) changedModules.set(change.name.toLowerCase(), true);
    const plan = releasePlan(models.reference, { columns, modules: changedModules, keys });

    // A table once the script ran: the current one if it was picked, what it is now if not.
    const tableAfter = table => {
        const change = pickedTables.get(keyOf(table));
        if (!change) return table;
        return change.status === 'removed' ? null : change.current;
    };
    const releaseChange = table => pickedTables.get(keyOf(table)) || { kind: 'table', name: `${table.schema}.${table.name}` };
    const releaseOp = { op: 'release', risk: 'safe' };
    const restoredTexts = [];
    const restored = [];
    const DROPS = {
        primaryKey: [PHASE.DROP_KEY, (s, n) => sql.dropPrimaryKey(s, n), () => 'primary key'], unique: [PHASE.DROP_KEY, sql.dropUnique, u => `unique ${u.name}`],
        index: [PHASE.DROP_INDEX, sql.dropIndex, ix => `index ${ix.name}`], foreignKey: [PHASE.DROP_FOREIGN_KEY, sql.dropForeignKey, fk => `foreign key ${fk.name}`],
        check: [PHASE.DROP_CHECK, sql.dropCheck, ck => `check ${ck.name}`], default: [PHASE.DROP_DEFAULT, (s, n, d) => sql.dropDefault(s, n, d.column), d => `default of ${d.column}`]
    };
    const ADDS = {
        primaryKey: [PHASE.KEY, sql.addPrimaryKey, () => 'primary key'], unique: [PHASE.KEY, sql.addUnique, u => `unique ${u.name}`],
        index: [PHASE.INDEX, sql.addIndex, ix => `index ${ix.name}`], foreignKey: [PHASE.FOREIGN_KEY, sql.addForeignKey, fk => `foreign key ${fk.name}`],
        check: [PHASE.CHECK, sql.addCheck, ck => `check ${ck.name}`], default: [PHASE.DEFAULT, (s, n, d) => sql.addDefault(s, n, d.column, d), d => `default of ${d.column}`]
    };
    const giveBack = (table, kind, item) => {
        const after = tableAfter(table);
        const back = after && counterpart(after, kind, item);
        if (back) { restored.push({ table: after, kind, item: back }); restoredTexts.push({ text: back.definition, column: kind === 'default' }); }
    };
    for (const { table, kind, item, reasons } of plan.constraints) {
        const [phase, drop, name] = DROPS[kind];
        add(phase, releaseChange(table), releaseOp, when(reasons, drop(table.schema, table.name, item)), `drop ${name(item)} of ${table.schema}.${table.name} (it stands in the way)`);
        giveBack(table, kind, item);
    }
    for (const { table, column, reasons } of plan.computed) {
        const change = pickedTables.get(keyOf(table));
        const own = change && change.status === 'modified' && change.ops.some(op => isComputedRebuild(op) && op.name.toLowerCase() === column.name.toLowerCase());
        if (own) continue;
        add(PHASE.DROP_COMPUTED, releaseChange(table), releaseOp, sql.dropColumn(table.schema, table.name, column).map(b => when(reasons, b)), `drop computed column ${column.name} of ${table.schema}.${table.name} (it stands in the way)`);
        const after = tableAfter(table);
        const back = after && after.columns.find(c => c.computed && c.name.toLowerCase() === column.name.toLowerCase());
        if (back) { restored.push({ table: after, kind: 'computed', item: back }); restoredTexts.push({ text: back.computed.definition, column: true }); }
    }
    // The defaults that take their number from a sequence that is created again.
    for (const change of picked.filter(c => c.kind === 'sequence' && c.status === 'modified' && lowerType(c.reference.type) !== lowerType(c.current.type))) {
        for (const table of Object.values(models.reference.tables)) {
            for (const column of table.columns.filter(c => c.default && mentions(c.default.definition, change.reference.name))) {
                const item = { ...column.default, column: column.name };
                add(PHASE.RELEASE_SEQUENCE, releaseChange(table), releaseOp, sql.dropDefault(table.schema, table.name, column.name), `drop default of ${column.name} of ${table.schema}.${table.name} (it stands in the way)`);
                giveBack(table, 'default', item);
            }
        }
    }
    // The foreign keys that point to a table that goes: the server refuses to drop it, even when theirs goes too.
    for (const change of pickedTables.values()) {
        if (change.status !== 'removed' || !runs(change.ops[0])) continue;
        for (const table of Object.values(models.reference.tables)) {
            for (const fk of table.foreignKeys) {
                if (`${fk.refSchema}.${fk.refTable}`.toLowerCase() !== change.name.toLowerCase() || keyOf(table) === keyOf(change.reference)) continue;
                add(PHASE.DROP_FOREIGN_KEY, releaseChange(table), releaseOp, sql.dropForeignKey(table.schema, table.name, fk), `drop foreign key ${fk.name} of ${table.schema}.${table.name} (${change.name} goes)`);
            }
        }
    }

    // The views and functions bound to what changes: the binding is taken away, and given back when
    // the script does not rewrite them itself.
    const rewrittenNames = new Set(moduleChanges.filter(c => c.status === 'removed' || isRewritten(c)).map(c => c.name.toLowerCase()));
    for (const { module, reasons, held } of plan.bound) {
        const name = `${module.schema}.${module.name}`;
        if (!alterModuleText(module, false)) { warnings.push(`${name}: it is bound to what changes (WITH SCHEMABINDING), and its code could not be read to take the binding away.`); continue; }
        const change = { kind: module.type, name };
        const isBound = `OBJECTPROPERTY(${objectId(module.schema, module.name)}, 'IsSchemaBound')`;
        const unbind = when(reasons, batch(`IF ${isBound} = 1\n    ${alterModuleSql(module, false)}`));
        add(held ? PHASE.UNBIND_HELD : PHASE.UNBIND, change, releaseOp, unbind, `take the binding of ${module.type} ${name} away`);
        if (rewrittenNames.has(name.toLowerCase())) continue;
        rewritten.push({ kind: module.type, name, status: 'bound', current: module, ops: [releaseOp], batches: [batch(`IF ${isBound} = 0\n    ${alterModuleSql(module, true)}`)] });
    }

    // --- The code: its order, and which functions the tables wait for ---
    // The kind order is the base (views, then functions, then procedures, then triggers), each kind
    // after what it reads - and a module that reads a module of a later kind comes after it.
    const ordered = orderModulesAcrossKinds(rewritten);
    const texts = [...restoredTexts];
    for (const change of pickedTables.values()) {
        if (change.status === 'removed') continue;
        for (const column of change.current.columns) {
            if (column.computed) texts.push({ text: column.computed.definition, column: true });
            if (column.default) texts.push({ text: column.default.definition, column: true });
        }
        for (const check of change.current.checks) texts.push({ text: check.definition, column: false });
    }
    const baseOf = modulePhases(ordered, texts, pickedTables);
    const lateFunctions = ordered.filter(c => c.kind === 'function' && baseOf.get(c) === PHASE.LATE_FUNCTION).map(c => c.current.name);
    const late = text => lateFunctions.some(name => mentions(text, name));

    const indexPhase = (table, ix) => {
        const own = new Set([...ix.columns.map(c => c.name), ...ix.included].map(n => n.toLowerCase()));
        return table.columns.some(c => own.has(c.name.toLowerCase()) && c.computed && late(c.computed.definition)) ? PHASE.LATE_INDEX : PHASE.INDEX - (ix.clustered ? 0.5 : 0);
    };
    for (const { table, kind, item } of restored) {
        const label = `${table.schema}.${table.name}`;
        if (kind === 'computed') {
            add(late(item.computed.definition) ? PHASE.LATE_COLUMN : PHASE.COMPUTED, releaseChange(table), releaseOp, sql.addColumn(table.schema, table.name, item), `add computed column ${item.name} to ${label}`);
            continue;
        }
        const [phase, create, name] = ADDS[kind];
        const at = kind === 'index' ? indexPhase(table, item) : kind === 'default' && late(item.definition) ? PHASE.LATE_COLUMN : phase;
        add(at, releaseChange(table), releaseOp, create(table.schema, table.name, item), `add ${name(item)} on ${label}`);
    }

    for (const change of picked) {
        included.push(changeId(change));
        if (change.kind === 'schema') {
            if (change.status === 'added') add(PHASE.SCHEMA, change, change.ops[0], sql.createSchema(change.name), `create schema ${change.name}`);
            else add(PHASE.DROP_SCHEMA, change, change.ops[0], sql.dropSchema(change.name), `drop schema ${change.name}`);
        } else if (change.kind === 'table') {
            tableSteps(change, add, { warnings, noteTypes, late, indexPhase, replaces: replaced.has(change) });
        } else if (change.kind === 'synonym') {
            synonymSteps(change, add, replaced.has(change));
        } else if (change.kind === 'sequence') {
            sequenceSteps(change, add, warnings, replaced.has(change));
        } else if (change.kind === 'userType') {
            userTypeSteps(change, add, skip, droppedColumns);
        }
    }

    // --- The modules ---
    const total = Math.max(ordered.length, 1);
    ordered.forEach((change, index) => {
        const op = change.ops[0];
        const module = change.current;
        const batches = change.batches || (baseOf.get(change) < PHASE.MODULE ? calledFunctionBatches(module, createOrAlter) : moduleBatches(module, createOrAlter));
        if (!batches) { skipped.push({ change: changeId(change), op: op.op, label: `${change.kind} ${change.name}`, reason: 'Its definition cannot be read (encrypted, or VIEW DEFINITION is missing).' }); return; }
        // The phase follows the order: what a module reads comes first.
        const phase = baseOf.get(change) + 0.8 * index / (total + 1);
        // A trigger that moved to another table is dropped before it is created again.
        if (op.what && op.what.includes('parent')) add(phase - 0.0001, change, op, dropModule(change.reference), `drop trigger ${change.name} (it moves to another table)`);
        // A scalar function cannot be altered into a table-valued one.
        if (op.what && op.what.includes('kind')) {
            warnings.push(`${change.name}: a function cannot be altered from scalar to table-valued. It is dropped and created again: its permissions are lost.`);
            add(phase - 0.0001, change, op, dropModule(change.reference), `drop function ${change.name} (it changes from ${change.reference.code} to ${module.code})`);
        }
        const verb = change.status === 'added' ? 'create' : change.status === 'bound' ? 'bind again' : 'alter';
        add(phase, change, op, batches, `${verb} ${change.kind} ${change.name}`);
        // The server drops the indexes of a view that is altered.
        for (const ix of clusteredFirst(module.indexes)) add(phase + 0.0001, change, { op: 'addIndex', risk: 'safe' }, sql.addIndex(module.schema, module.name, ix), `create index ${ix.name} on ${change.name}`);
    });
    for (const change of moduleChanges.filter(c => c.kind === 'view' && c.status === 'modified' && !isRewritten(c) && c.ops[0].what.includes('indexes'))) {
        const { schema, name } = change.current;
        const wantedIndexes = new Map((change.current.indexes || []).map(ix => [ix.name.toLowerCase(), ix]));
        // The clustered index of a view holds the others: it goes last.
        for (const ix of clusteredFirst(change.reference.indexes).reverse()) {
            const to = wantedIndexes.get(ix.name.toLowerCase());
            const drop = sql.dropIndex(schema, name, ix);
            add(PHASE.MODULE + 0.9, change, change.ops[0], to ? when(new Set([still.index(schema, name, to)]), drop) : drop, `drop index ${ix.name} of ${change.name}`);
        }
        for (const ix of clusteredFirst(change.current.indexes)) add(PHASE.MODULE + 0.95, change, change.ops[0], sql.addIndex(schema, name, ix), `create index ${ix.name} on ${change.name}`);
    }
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
    // What is dropped: what reads the others first.
    const gone = moduleChanges.filter(c => c.status === 'removed');
    const goneOf = new Map(gone.map(c => [c.reference, c]));
    orderModules(gone.map(c => c.reference)).reverse().forEach((module, index) => {
        const change = goneOf.get(module);
        add((replaced.has(change) ? PHASE.REPLACED_MODULE : PHASE.DROP_MODULE) + 0.09 * index / (gone.length + 1), change, change.ops[0], dropModule(module), `drop ${change.kind} ${change.name}`);
    });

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
        warnings,
        lost: [...new Set(lost)]
    };
}

const lowerType = value => String(value == null ? '' : value).toLowerCase();

function synonymSteps(change, add, replaces) {
    if (change.status === 'added') add(replaces ? PHASE.DROP_COLUMN : PHASE.SYNONYM, change, change.ops[0], sql.addSynonym(change.current), `create synonym ${change.name}`);
    else if (change.status === 'removed') add(replaces ? PHASE.REPLACED_MODULE : PHASE.DROP_SYNONYM, change, change.ops[0], sql.dropSynonym(change.reference.schema, change.reference.name), `drop synonym ${change.name}`);
    else add(PHASE.SYNONYM, change, change.ops[0], [sql.dropSynonym(change.reference.schema, change.reference.name), sql.addSynonym(change.current)], `alter synonym ${change.name}`);
}

function sequenceSteps(change, add, warnings, replaces) {
    if (change.status === 'added') add(replaces ? PHASE.DROP_COLUMN : PHASE.SEQUENCE, change, change.ops[0], sql.addSequence(change.current), `create sequence ${change.name}`);
    else if (change.status === 'removed') add(replaces ? PHASE.REPLACED_MODULE : PHASE.DROP_SEQUENCE, change, change.ops[0], sql.dropSequence(change.reference.schema, change.reference.name), `drop sequence ${change.name}`);
    else {
        const { reference, current } = change;
        if (lowerType(reference.type) !== lowerType(current.type)) warnings.push(`${change.name}: the type of a sequence cannot be changed. It is dropped and created again, and goes on after the last number the target gave; its permissions are lost.`);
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
        if (change.current.kind === 'table') {
            add(PHASE.USER_TYPE_ALTER, change, change.ops[0], [sql.replaceTableType(change.current), sql.addUserType(change.current)], `alter type ${change.name}`);
            add(PHASE.REFRESH_TYPE, change, change.ops[0], sql.dropReplacedType(change.current), `refresh the code that uses the type ${change.name}, and drop the old one`);
            return;
        }
        if (inUse) { skip(change, change.ops[0], `alter type ${change.name}`, inUse); return; }
        add(PHASE.USER_TYPE_ALTER, change, change.ops[0], [sql.dropUserType(change.reference), sql.addUserType(change.current)], `alter type ${change.name}`);
    }
}

const clusteredFirst = indexes => [...(indexes || [])].sort((a, b) => Number(b.clustered) - Number(a.clustered));

// Where each module goes. Most come after the tables. A function that a column calls comes before
// them, unless it reads a table of the script itself: the column then waits for it. One that only a
// check calls comes between the two. What such a function reads comes with it.
function modulePhases(ordered, texts, pickedTables) {
    const byName = new Map();
    for (const change of ordered) {
        const name = change.current.name.toLowerCase();
        byName.set(name, (byName.get(name) || []).concat(change));
    }
    const readsNewTable = change => {
        const read = codeWords(change.current.definition);
        for (const table of pickedTables.values()) {
            if (table.status === 'removed' || !read.has(table.current.name.toLowerCase())) continue;
            if (table.status === 'added') return true;
            const touched = table.ops.filter(op => op.op === 'addColumn' || op.op === 'alterColumn').map(op => (op.name || op.column.name).toLowerCase());
            if (touched.some(name => read.has(name))) return true;
        }
        return false;
    };
    // A module and all it reads among the ones of the script.
    const closure = change => {
        const found = new Set();
        const visit = item => {
            if (found.has(item)) return;
            found.add(item);
            for (const word of codeWords(item.current.definition)) for (const other of byName.get(word) || []) if (other !== item) visit(other);
        };
        visit(change);
        return found;
    };
    const phases = new Map(ordered.map(change => [change, PHASE.MODULE]));
    const functions = ordered.filter(c => c.kind === 'function');
    if (functions.length === 0) return phases;
    const called = column => { const all = new Set(); for (const t of texts) if (t.column === column) for (const word of codeWords(t.text)) all.add(word); return all; };
    const [inColumns, inChecks] = [called(true), called(false)];
    for (const change of functions) {
        const name = change.current.name.toLowerCase();
        if (!inColumns.has(name) && !inChecks.has(name)) continue;
        const group = closure(change);
        const phase = inColumns.has(name) && ![...group].some(readsNewTable) ? PHASE.EARLY_MODULE : PHASE.LATE_FUNCTION;
        for (const item of group) phases.set(item, Math.min(phases.get(item), phase));
    }
    return phases;
}

// The steps of the operations of one table.
function tableSteps(change, add, { warnings, noteTypes, late, indexPhase, replaces }) {
    const label = `table ${change.name}`;
    if (change.status === 'added') {
        const table = change.current;
        const own = op => ({ op, risk: 'safe' });
        noteTypes(table.columns, change.name);
        add(PHASE.TABLE, change, change.ops[0], sql.createTable(table, late), `create ${label}`);
        for (const column of table.columns) {
            if (column.computed && late(column.computed.definition)) add(PHASE.LATE_COLUMN, change, own('addColumn'), sql.addColumn(table.schema, table.name, column), `add column ${column.name} to ${change.name}`);
            else if (column.default && late(column.default.definition)) add(PHASE.LATE_COLUMN, change, own('addDefault'), sql.addDefault(table.schema, table.name, column.name, column.default), `add default on ${change.name}.${column.name}`);
        }
        for (const ix of table.indexes) add(indexPhase(table, ix), change, own('addIndex'), sql.addIndex(table.schema, table.name, ix), `create index ${ix.name} on ${change.name}`);
        for (const ck of table.checks) add(PHASE.CHECK, change, own('addCheck'), sql.addCheck(table.schema, table.name, ck), `add check on ${change.name}`);
        for (const fk of table.foreignKeys) add(PHASE.FOREIGN_KEY, change, own('addForeignKey'), sql.addForeignKey(table.schema, table.name, fk), `add foreign key on ${change.name}`);
        return;
    }
    if (change.status === 'removed') {
        const table = change.reference;
        add(replaces ? PHASE.REPLACED_TABLE : PHASE.DROP_TABLE, change, change.ops[0], sql.dropTable(table.schema, table.name), `drop ${label}`);
        return;
    }
    const table = change.current;
    const { schema, name } = table;
    const columnPhase = column => ((column.computed && late(column.computed.definition)) || (column.default && late(column.default.definition)) ? PHASE.LATE_COLUMN : column.computed ? PHASE.COMPUTED : PHASE.TABLE);
    for (const op of change.ops) {
        switch (op.op) {
            case 'dropColumn':
                add(PHASE.DROP_COLUMN, change, op, [sql.dropDefault(schema, name, op.column.name), ...sql.dropColumn(schema, name, op.column)], `drop column ${op.column.name} of ${change.name}`);
                break;
            case 'addColumn':
                if (op.needsDefault) warnings.push(`${change.name}.${op.column.name}: NOT NULL without a default fails when the table has rows.`);
                noteTypes([op.column], change.name);
                add(columnPhase(op.column), change, op, sql.addColumn(schema, name, op.column), `add column ${op.column.name} to ${change.name}`);
                break;
            case 'alterColumn': {
                if (isComputedRebuild(op)) {
                    // A computed column has no value of its own: it is dropped and added with its new expression.
                    add(PHASE.DROP_COMPUTED, change, op, [sql.dropDefault(schema, name, op.name), ...sql.dropColumn(schema, name, op.from)], `drop column ${op.name} of ${change.name} (its expression changes)`);
                    add(columnPhase(op.to), change, op, sql.addColumn(schema, name, op.to), `add column ${op.name} to ${change.name}`);
                    break;
                }
                const rebuild = op.changes.filter(c => c === 'computed' || c === 'identity');
                if (rebuild.length > 0) {
                    add(PHASE.TABLE, change, Object.assign({}, op, { risk: 'manual' }), [], `change ${rebuild.join(' and ')} of column ${op.name} of ${change.name}`);
                    break;
                }
                const steps = [];
                noteTypes([op.to], change.name);
                const altered = op.changes.some(c => c === 'type' || c === 'nullable' || c === 'collation');
                // A default has to be out of the way for the type to change, then comes back.
                if (op.to.default && op.changes.includes('type')) steps.push(sql.dropDefault(schema, name, op.name));
                // NOT SPARSE before it can be NOT NULL; SPARSE once it can be NULL.
                for (const setting of ['sparse', 'rowguid']) if (op.changes.includes(setting) && !op.to[setting]) steps.push(sql.columnSetting(schema, name, op.name, setting, false));
                if (altered) steps.push(sql.alterColumn(schema, name, op.to));
                for (const setting of ['sparse', 'rowguid']) if (op.changes.includes(setting) && op.to[setting]) steps.push(sql.columnSetting(schema, name, op.name, setting, true));
                if (op.to.default && op.changes.includes('type')) steps.push(sql.addDefault(schema, name, op.name, op.to.default));
                add(PHASE.TABLE, change, op, steps, `alter column ${op.name} of ${change.name}`);
                break;
            }
            case 'addDefault': add(late(op.default.definition) ? PHASE.LATE_COLUMN : PHASE.DEFAULT, change, op, sql.addDefault(schema, name, op.column, op.default), `add default on ${change.name}.${op.column}`); break;
            case 'dropDefault': add(PHASE.DROP_DEFAULT, change, op, sql.dropDefault(schema, name, op.column), `drop default on ${change.name}.${op.column}`); break;
            case 'alterDefault':
                add(late(op.to.definition) ? PHASE.LATE_COLUMN : PHASE.DEFAULT, change, op, [sql.dropDefault(schema, name, op.column), sql.addDefault(schema, name, op.column, op.to)], `change default on ${change.name}.${op.column}`);
                break;
            case 'addPrimaryKey': add(PHASE.KEY, change, op, sql.addPrimaryKey(schema, name, op.primaryKey), `add primary key on ${change.name}`); break;
            case 'dropPrimaryKey': add(PHASE.DROP_KEY, change, op, sql.dropPrimaryKey(schema, name), `drop primary key of ${change.name}`); break;
            case 'alterPrimaryKey':
                add(PHASE.DROP_KEY, change, op, when(new Set([still.primaryKey(schema, name, op.to)]), sql.dropPrimaryKey(schema, name)), `drop primary key of ${change.name}`);
                add(PHASE.KEY, change, op, sql.addPrimaryKey(schema, name, op.to), `add primary key on ${change.name}`);
                break;
            case 'addUnique': add(PHASE.KEY, change, op, sql.addUnique(schema, name, op.unique), `add unique on ${change.name}`); break;
            case 'dropUnique': add(PHASE.DROP_KEY, change, op, sql.dropUnique(schema, name, op.unique), `drop unique of ${change.name}`); break;
            case 'alterUnique':
                add(PHASE.DROP_KEY, change, op, when(new Set([still.unique(schema, name, op.to)]), sql.dropUnique(schema, name, op.from)), `drop unique of ${change.name}`);
                add(PHASE.KEY, change, op, sql.addUnique(schema, name, op.to), `add unique on ${change.name}`);
                break;
            case 'addIndex': add(indexPhase(table, op.index), change, op, sql.addIndex(schema, name, op.index), `create index ${op.index.name} on ${change.name}`); break;
            case 'dropIndex': add(PHASE.DROP_INDEX, change, op, sql.dropIndex(schema, name, op.index), `drop index ${op.index.name} on ${change.name}`); break;
            case 'alterIndex':
                add(PHASE.DROP_INDEX, change, op, when(new Set([still.index(schema, name, op.to)]), sql.dropIndex(schema, name, op.from)), `drop index ${op.from.name} on ${change.name}`);
                add(indexPhase(table, op.to), change, op, sql.addIndex(schema, name, op.to), `create index ${op.to.name} on ${change.name}`);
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

module.exports = {
    buildMigrationScript, changeId, supportsCreateOrAlter, withHeader, orderModules, typeMatches,
    columnDefinition, keyClause, indexCreate, checkClause, foreignKeyClause
};
