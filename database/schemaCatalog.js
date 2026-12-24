'use strict';

const { bracketIdentifier } = require('./sqlIdentifier');

// === The schema of a database, read from its catalog ===
//
// One round trip of a few SELECTs on sys.* (never one query per table), put in
// a plain model that can be compared, written as JSON and read back. The same
// reader serves the database being worked on and a snapshot of it.
//
// What the model holds: schemas; user-defined types (alias and table types);
// tables with their columns (type, nullability, identity, computed, default,
// collation), primary key, unique constraints, indexes (rowstore, INCLUDE,
// filter, options), foreign keys and check constraints; views (with their indexes), procedures, functions
// and DML triggers with their definition; synonyms; sequences (on servers
// that have them).
// What it does not hold is counted in notCompared, so a comparison never says
// "identical" about things it did not look at.

const FORMAT_VERSION = 2;

const INFO_QUERY = `
SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(32)) AS version,
       CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)) AS collation`;

const SCHEMAS_QUERY = `
SELECT name FROM sys.schemas
WHERE schema_id > 4 AND schema_id < 16384
ORDER BY name`;

const COLUMNS_QUERY = `
SELECT s.name AS schema_name, t.name AS table_name, c.column_id, c.name AS column_name,
       ty.name AS type_name, ty.is_user_defined, ts.name AS type_schema,
       c.max_length, c.precision, c.scale, c.is_nullable,
       c.is_identity, CAST(ic.seed_value AS varchar(40)) AS seed, CAST(ic.increment_value AS varchar(40)) AS increment,
       c.is_computed, cc.definition AS computed_definition, cc.is_persisted,
       c.collation_name, c.is_sparse, c.is_rowguidcol, ic.is_not_for_replication AS identity_nfr,
       dc.name AS default_name, dc.definition AS default_definition, dc.is_system_named AS default_system_named
FROM sys.tables t
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.columns c ON c.object_id = t.object_id
JOIN sys.types ty ON ty.user_type_id = c.user_type_id
JOIN sys.schemas ts ON ts.schema_id = ty.schema_id
LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
WHERE t.is_ms_shipped = 0
ORDER BY s.name, t.name, c.column_id`;

const INDEXES_QUERY = `
SELECT s.name AS schema_name, t.name AS table_name, RTRIM(t.type) AS parent_type, i.index_id, i.name AS index_name, i.type_desc,
       i.is_unique, i.is_primary_key, i.is_unique_constraint, i.has_filter, i.filter_definition, i.is_disabled,
       i.ignore_dup_key, i.fill_factor, i.is_padded, i.allow_row_locks, i.allow_page_locks,
       kc.is_system_named AS constraint_system_named,
       ic.key_ordinal, ic.is_descending_key, ic.is_included_column, c.name AS column_name
FROM sys.objects t
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.indexes i ON i.object_id = t.object_id
LEFT JOIN sys.key_constraints kc ON kc.parent_object_id = i.object_id AND kc.unique_index_id = i.index_id
JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
WHERE t.is_ms_shipped = 0 AND t.type IN ('U', 'V') AND i.type > 0
ORDER BY s.name, t.name, i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`;

const FOREIGN_KEYS_QUERY = `
SELECT s.name AS schema_name, t.name AS table_name, fk.name AS fk_name, fk.is_system_named, fk.is_disabled, fk.is_not_trusted, fk.is_not_for_replication,
       fk.delete_referential_action_desc AS on_delete, fk.update_referential_action_desc AS on_update,
       rs.name AS ref_schema, rt.name AS ref_table, pc.name AS column_name, rc.name AS ref_column
FROM sys.foreign_keys fk
JOIN sys.tables t ON t.object_id = fk.parent_object_id
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id
JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
WHERE t.is_ms_shipped = 0
ORDER BY s.name, t.name, fk.name, fkc.constraint_column_id`;

const CHECKS_QUERY = `
SELECT s.name AS schema_name, t.name AS table_name, cc.name AS check_name, cc.definition,
       cc.is_system_named, cc.is_disabled, cc.is_not_trusted, cc.is_not_for_replication
FROM sys.check_constraints cc
JOIN sys.tables t ON t.object_id = cc.parent_object_id
JOIN sys.schemas s ON s.schema_id = t.schema_id
WHERE t.is_ms_shipped = 0
ORDER BY s.name, t.name, cc.name`;

const MODULES_QUERY = `
SELECT s.name AS schema_name, o.name AS object_name, o.type AS type_code,
       m.definition, m.uses_ansi_nulls, m.uses_quoted_identifier, m.is_schema_bound,
       ps.name AS parent_schema, po.name AS parent_name, tr.is_disabled
FROM sys.objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
LEFT JOIN sys.sql_modules m ON m.object_id = o.object_id
LEFT JOIN sys.objects po ON po.object_id = o.parent_object_id
LEFT JOIN sys.schemas ps ON ps.schema_id = po.schema_id
LEFT JOIN sys.triggers tr ON tr.object_id = o.object_id
WHERE o.is_ms_shipped = 0 AND o.type IN ('V', 'P', 'FN', 'IF', 'TF', 'TR')
ORDER BY s.name, o.name`;

const SYNONYMS_QUERY = `
SELECT s.name AS schema_name, sn.name AS synonym_name, sn.base_object_name
FROM sys.synonyms sn
JOIN sys.schemas s ON s.schema_id = sn.schema_id
ORDER BY s.name, sn.name`;

const SEQUENCES_QUERY = `
SELECT s.name AS schema_name, sq.name AS sequence_name, ty.name AS type_name,
       sq.precision, sq.scale,
       CAST(sq.start_value AS varchar(40)) AS start_value,
       CAST(sq.increment AS varchar(40)) AS increment_value,
       CAST(sq.minimum_value AS varchar(40)) AS min_value,
       CAST(sq.maximum_value AS varchar(40)) AS max_value,
       CAST(sq.cache_size AS varchar(40)) AS cache_size,
       sq.is_cycling, sq.is_cached
FROM sys.sequences sq
JOIN sys.schemas s ON s.schema_id = sq.schema_id
JOIN sys.types ty ON ty.user_type_id = sq.user_type_id
ORDER BY s.name, sq.name`;

const USER_TYPES_QUERY = `
SELECT s.name AS schema_name, t.name AS type_name, t.is_table_type, t.is_nullable,
       bt.name AS base_type, t.max_length, t.precision, t.scale
FROM sys.types t
JOIN sys.schemas s ON s.schema_id = t.schema_id
LEFT JOIN sys.types bt ON bt.user_type_id = t.system_type_id
WHERE t.is_user_defined = 1 AND t.is_assembly_type = 0
ORDER BY s.name, t.name`;

const TABLE_TYPE_COLUMNS_QUERY = `
SELECT s.name AS schema_name, tt.name AS table_type_name, c.column_id, c.name AS column_name,
       ty.name AS column_type, ty.is_user_defined, ts.name AS type_schema,
       c.max_length, c.precision, c.scale, c.is_nullable, c.collation_name,
       ic.is_identity, CAST(ic.seed_value AS varchar(40)) AS seed, CAST(ic.increment_value AS varchar(40)) AS increment,
       cc.definition AS computed_definition, cc.is_persisted, dc.definition AS default_definition
FROM sys.table_types tt
JOIN sys.schemas s ON s.schema_id = tt.schema_id
JOIN sys.columns c ON c.object_id = tt.type_table_object_id
JOIN sys.types ty ON ty.user_type_id = c.user_type_id
JOIN sys.schemas ts ON ts.schema_id = ty.schema_id
LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
ORDER BY s.name, tt.name, c.column_id`;

// The keys, the indexes and the checks of the table types: a row by column of a key or index, or by check.
const TABLE_TYPE_PARTS_QUERY = `
SELECT s.name AS schema_name, tt.name AS table_type_name, i.index_id AS part_id, i.name AS index_name, i.type_desc,
       i.is_unique, i.is_primary_key, i.is_unique_constraint, i.ignore_dup_key,
       ic.key_ordinal, ic.is_descending_key, c.name AS column_name, CAST(NULL AS nvarchar(max)) AS check_definition
FROM sys.table_types tt
JOIN sys.schemas s ON s.schema_id = tt.schema_id
JOIN sys.indexes i ON i.object_id = tt.type_table_object_id AND i.type IN (1, 2)
JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.key_ordinal > 0
JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
UNION ALL
SELECT s.name, tt.name, cc.object_id, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, cc.definition
FROM sys.table_types tt
JOIN sys.schemas s ON s.schema_id = tt.schema_id
JOIN sys.check_constraints cc ON cc.parent_object_id = tt.type_table_object_id
ORDER BY 1, 2, 3, 10`;

// What the model does not hold, counted.
const NOT_COMPARED_QUERY = `
SELECT 'clrObjects' AS kind, COUNT(*) AS n FROM sys.objects WHERE type IN ('PC', 'FS', 'FT', 'AF', 'TA') AND is_ms_shipped = 0
UNION ALL SELECT 'ddlTriggers', COUNT(*) FROM sys.triggers WHERE parent_class = 0
UNION ALL SELECT 'otherIndexes', COUNT(*) FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id WHERE t.is_ms_shipped = 0 AND i.type NOT IN (0, 1, 2)
UNION ALL SELECT 'partitionedTables', COUNT(DISTINCT p.object_id) FROM sys.partitions p JOIN sys.tables t ON t.object_id = p.object_id WHERE t.is_ms_shipped = 0 AND p.index_id IN (0, 1) AND p.partition_number > 1
UNION ALL SELECT 'permissions', COUNT(*) FROM sys.database_permissions WHERE class IN (1, 3, 6) AND major_id > 0
UNION ALL SELECT 'descriptions', COUNT(*) FROM sys.extended_properties WHERE class IN (1, 2, 3, 6, 7) AND name = 'MS_Description'
UNION ALL SELECT 'userStatistics', COUNT(*) FROM sys.stats st JOIN sys.objects o ON o.object_id = st.object_id WHERE o.is_ms_shipped = 0 AND o.type IN ('U', 'V') AND st.user_created = 1
UNION ALL SELECT 'boundDefaults', (SELECT COUNT(*) FROM sys.columns c JOIN sys.tables t ON t.object_id = c.object_id WHERE c.rule_object_id <> 0)
    + (SELECT COUNT(*) FROM sys.columns c JOIN sys.objects d ON d.object_id = c.default_object_id WHERE d.parent_object_id = 0)
UNION ALL SELECT 'numberedProcedures', COUNT(*) FROM sys.numbered_procedures
UNION ALL SELECT 'securityPolicies', COUNT(*) FROM sys.objects WHERE type = 'SP'`;

// What only exists from a given version is asked only where it exists, so the
// reader works on the old servers as well.
function versionedSequences(major) {
    return major >= 11 ? SEQUENCES_QUERY : '';
}

// The tables a CREATE TABLE written from the catalog would not rebuild (the
// period of a temporal table, memory-optimized storage, a graph or file table):
// they are left out of the model, and counted.
function versionedSpecialTables(major) {
    const from = 'FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE';
    const parts = [];
    if (major >= 11) parts.push(`SELECT 'fileTables' AS kind, s.name AS schema_name, t.name AS table_name ${from} t.is_filetable = 1`);
    if (major >= 12) parts.push(`SELECT 'memoryOptimizedTables', s.name, t.name ${from} t.is_memory_optimized = 1`);
    if (major >= 13) parts.push(`SELECT 'temporalTables', s.name, t.name ${from} t.temporal_type <> 0`);
    if (major >= 14) parts.push(`SELECT 'graphTables', s.name, t.name ${from} (t.is_node = 1 OR t.is_edge = 1)`);
    return parts.join('\nUNION ALL ');
}

// What the model does not hold, on the servers that have it.
function versionedCounts(major) {
    return major >= 13 ? "SELECT 'maskedColumns' AS kind, COUNT(*) AS n FROM sys.masked_columns WHERE is_masked = 1" : '';
}

const MODULE_TYPES = { V: 'view', P: 'procedure', FN: 'function', IF: 'function', TF: 'function', TR: 'trigger' };
const ROWSTORE_INDEX_TYPES = new Set(['CLUSTERED', 'NONCLUSTERED']);

// "nvarchar(50)", "decimal(10,2)", "[dbo].[MyType]" - the type of a column as
// it would be written in a CREATE TABLE.
function formatColumnType(row) {
    const name = row.type_name;
    if (row.is_user_defined) return `${bracketIdentifier(row.type_schema)}.${bracketIdentifier(name)}`;
    switch (name) {
        case 'char': case 'varchar': case 'binary': case 'varbinary':
            return `${name}(${row.max_length === -1 ? 'max' : row.max_length})`;
        case 'nchar': case 'nvarchar':
            return `${name}(${row.max_length === -1 ? 'max' : row.max_length / 2})`;
        case 'decimal': case 'numeric':
            return `${name}(${row.precision},${row.scale})`;
        case 'datetime2': case 'datetimeoffset': case 'time':
            return `${name}(${row.scale})`;
        case 'float':
            return row.precision === 53 ? 'float' : `float(${row.precision})`;
        default:
            return name;
    }
}

const tableKey = (schema, name) => `${schema}.${name}`;
const flag = value => value === true || value === 1;

function groupBy(rows, keyOf) {
    const groups = new Map();
    for (const row of rows) {
        const key = keyOf(row);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }
    return groups;
}

// What is not the default of an index, for the script that creates it.
function indexOptions(row) {
    const options = {};
    if (flag(row.ignore_dup_key)) options.ignoreDupKey = true;
    if (Number(row.fill_factor) > 0 && Number(row.fill_factor) < 100) options.fillFactor = Number(row.fill_factor);
    if (flag(row.is_padded)) options.padIndex = true;
    if (row.allow_row_locks === false) options.noRowLocks = true;
    if (row.allow_page_locks === false) options.noPageLocks = true;
    return Object.keys(options).length > 0 ? { options } : {};
}

// The rowstore indexes, whose rows come one per column: each as a key (primary, unique) and as an index.
function readIndexes(rows) {
    const found = [];
    for (const group of groupBy(rows, r => `${tableKey(r.schema_name, r.table_name)}\u0000${r.index_id}`).values()) {
        const row = group[0];
        if (!ROWSTORE_INDEX_TYPES.has(row.type_desc)) continue;
        // The column of a partition scheme that is not in the key comes with ordinal 0.
        const columns = group.filter(r => !flag(r.is_included_column) && r.key_ordinal !== 0).map(r => ({ name: r.column_name, desc: flag(r.is_descending_key) }));
        const clustered = row.type_desc === 'CLUSTERED';
        found.push({
            row,
            key: { name: row.index_name, systemNamed: flag(row.constraint_system_named), clustered, columns, ...indexOptions(row) },
            index: {
                name: row.index_name,
                unique: flag(row.is_unique),
                clustered,
                columns,
                included: group.filter(r => flag(r.is_included_column)).map(r => r.column_name),
                filter: flag(row.has_filter) ? row.filter_definition : null,
                disabled: flag(row.is_disabled),
                ...indexOptions(row)
            }
        });
    }
    return found;
}

// How a constraint was left: enabled on rows that were never checked, or not for replication.
const constraintExtras = row => ({
    ...(flag(row.is_not_trusted) && !flag(row.is_disabled) ? { untrusted: true } : {}),
    ...(flag(row.is_not_for_replication) ? { notForReplication: true } : {})
});

function buildTables(columns, indexes, foreignKeys, checks, databaseCollation) {
    const tables = {};
    const table = (schema, name) => {
        const key = tableKey(schema, name);
        if (!tables[key]) tables[key] = { schema, name, columns: [], primaryKey: null, uniques: [], indexes: [], foreignKeys: [], checks: [] };
        return tables[key];
    };

    for (const row of columns) {
        const column = {
            name: row.column_name,
            type: formatColumnType(row),
            nullable: flag(row.is_nullable),
            identity: flag(row.is_identity) ? { seed: String(row.seed), increment: String(row.increment), ...(flag(row.identity_nfr) ? { notForReplication: true } : {}) } : null,
            computed: flag(row.is_computed) ? { definition: row.computed_definition, persisted: flag(row.is_persisted) } : null,
            default: row.default_name ? { name: row.default_name, definition: row.default_definition, systemNamed: flag(row.default_system_named) } : null,
            // Only when it is not the one of the database: the same table in two databases
            // of another collation is not a difference of the table.
            collation: row.collation_name && row.collation_name !== databaseCollation ? row.collation_name : null
        };
        // The settings nearly no column has are only in the model of the ones that do.
        if (flag(row.is_sparse)) column.sparse = true;
        if (flag(row.is_rowguidcol)) column.rowguid = true;
        table(row.schema_name, row.table_name).columns.push(column);
    }

    for (const { row, key, index } of readIndexes(indexes.filter(r => r.parent_type !== 'V'))) {
        const target = table(row.schema_name, row.table_name);
        if (flag(row.is_primary_key)) target.primaryKey = key;
        else if (flag(row.is_unique_constraint)) target.uniques.push(key);
        else target.indexes.push(index);
    }

    const byForeignKey = groupBy(foreignKeys, r => `${tableKey(r.schema_name, r.table_name)}\u0000${r.fk_name}`);
    for (const rows of byForeignKey.values()) {
        const first = rows[0];
        table(first.schema_name, first.table_name).foreignKeys.push({
            name: first.fk_name,
            systemNamed: flag(first.is_system_named),
            columns: rows.map(r => r.column_name),
            refSchema: first.ref_schema,
            refTable: first.ref_table,
            refColumns: rows.map(r => r.ref_column),
            onDelete: first.on_delete,
            onUpdate: first.on_update,
            disabled: flag(first.is_disabled),
            ...constraintExtras(first)
        });
    }

    for (const row of checks) {
        table(row.schema_name, row.table_name).checks.push({
            name: row.check_name,
            systemNamed: flag(row.is_system_named),
            definition: row.definition,
            disabled: flag(row.is_disabled),
            ...constraintExtras(row)
        });
    }

    // Whatever order the server answered in, the model comes out the same.
    for (const t of Object.values(tables)) {
        t.uniques.sort((a, b) => a.name.localeCompare(b.name));
        t.indexes.sort((a, b) => a.name.localeCompare(b.name));
        t.foreignKeys.sort((a, b) => a.name.localeCompare(b.name));
        t.checks.sort((a, b) => a.name.localeCompare(b.name));
    }
    return Object.fromEntries(Object.entries(tables).sort(([a], [b]) => a.localeCompare(b)));
}

function buildModules(rows, indexes) {
    const modules = {};
    for (const row of rows) {
        const type = MODULE_TYPES[String(row.type_code).trim()];
        if (!type) continue;
        const module = {
            schema: row.schema_name,
            name: row.object_name,
            type,
            // null: encrypted, or not readable with the rights of the login.
            definition: row.definition === null || row.definition === undefined ? null : row.definition,
            ansiNulls: flag(row.uses_ansi_nulls),
            quotedIdentifier: flag(row.uses_quoted_identifier)
        };
        if (type === 'function') module.code = String(row.type_code).trim();
        if (flag(row.is_schema_bound)) module.schemaBound = true;
        if (type === 'trigger') {
            module.parent = row.parent_name ? tableKey(row.parent_schema, row.parent_name) : null;
            module.disabled = flag(row.is_disabled);
        }
        modules[tableKey(row.schema_name, row.object_name)] = module;
    }
    // The indexes of the views: the server drops them when the view is altered.
    for (const { row, index } of readIndexes(indexes.filter(r => r.parent_type === 'V'))) {
        const view = modules[tableKey(row.schema_name, row.table_name)];
        if (view) (view.indexes = view.indexes || []).push(index);
    }
    return Object.fromEntries(Object.entries(modules).sort(([a], [b]) => a.localeCompare(b)));
}

function formatSequenceType(row) {
    const name = String(row.type_name || '');
    if (name === 'decimal' || name === 'numeric') return `${name}(${Number(row.precision) || 0},${Number(row.scale) || 0})`;
    return name;
}

function buildSynonyms(rows) {
    const synonyms = {};
    for (const row of rows || []) {
        synonyms[tableKey(row.schema_name, row.synonym_name)] = {
            schema: row.schema_name,
            name: row.synonym_name,
            baseObject: String(row.base_object_name || '')
        };
    }
    return Object.fromEntries(Object.entries(synonyms).sort(([a], [b]) => a.localeCompare(b)));
}

function buildSequences(rows) {
    const sequences = {};
    for (const row of rows || []) {
        sequences[tableKey(row.schema_name, row.sequence_name)] = {
            schema: row.schema_name,
            name: row.sequence_name,
            type: formatSequenceType(row),
            start: row.start_value == null ? null : String(row.start_value),
            increment: row.increment_value == null ? null : String(row.increment_value),
            min: row.min_value == null ? null : String(row.min_value),
            max: row.max_value == null ? null : String(row.max_value),
            cycling: flag(row.is_cycling),
            cached: flag(row.is_cached),
            cacheSize: row.cache_size == null ? null : String(row.cache_size)
        };
    }
    return Object.fromEntries(Object.entries(sequences).sort(([a], [b]) => a.localeCompare(b)));
}

function buildUserTypes(rows, tableColumns, tableParts) {
    const types = {};
    for (const row of rows || []) {
        const key = tableKey(row.schema_name, row.type_name);
        if (flag(row.is_table_type)) {
            types[key] = { schema: row.schema_name, name: row.type_name, kind: 'table', columns: [] };
        } else {
            types[key] = {
                schema: row.schema_name,
                name: row.type_name,
                kind: 'alias',
                type: formatColumnType({
                    type_name: row.base_type,
                    is_user_defined: 0,
                    max_length: row.max_length,
                    precision: row.precision,
                    scale: row.scale
                }),
                nullable: flag(row.is_nullable)
            };
        }
    }
    for (const row of tableColumns || []) {
        const key = tableKey(row.schema_name, row.table_type_name);
        if (!types[key]) {
            types[key] = { schema: row.schema_name, name: row.table_type_name, kind: 'table', columns: [] };
        }
        const column = {
            name: row.column_name,
            type: formatColumnType({
                type_name: row.column_type,
                is_user_defined: row.is_user_defined,
                type_schema: row.type_schema,
                max_length: row.max_length,
                precision: row.precision,
                scale: row.scale
            }),
            nullable: flag(row.is_nullable)
        };
        if (row.computed_definition) column.computed = { definition: row.computed_definition, persisted: flag(row.is_persisted) };
        if (flag(row.is_identity)) column.identity = { seed: String(row.seed), increment: String(row.increment) };
        if (row.default_definition) column.default = row.default_definition;
        types[key].columns.push(column);
    }
    for (const group of groupBy(tableParts || [], r => `${tableKey(r.schema_name, r.table_type_name)}\u0000${r.part_id}`).values()) {
        const row = group[0];
        const type = types[tableKey(row.schema_name, row.table_type_name)];
        if (!type) continue;
        if (row.check_definition) { (type.checks = type.checks || []).push(row.check_definition); continue; }
        const key = {
            name: row.index_name, clustered: row.type_desc === 'CLUSTERED', columns: group.map(r => ({ name: r.column_name, desc: flag(r.is_descending_key) })),
            ...(flag(row.ignore_dup_key) ? { ignoreDupKey: true } : {})
        };
        if (flag(row.is_primary_key)) type.primaryKey = key;
        else if (flag(row.is_unique_constraint)) (type.uniques = type.uniques || []).push(key);
        else (type.indexes = type.indexes || []).push({ ...key, unique: flag(row.is_unique) });
    }
    return Object.fromEntries(Object.entries(types).sort(([a], [b]) => a.localeCompare(b)));
}

function buildNotCompared(rows) {
    const counts = {};
    for (const row of rows || []) if (Number(row.n) > 0) counts[row.kind] = Number(row.n);
    return counts;
}

// The model, from the answers of the queries above (in that order); special
// are the tables left out (see versionedSpecialTables), as { kind, schema_name, table_name }.
function buildModel(database, info, schemas, columns, indexes, foreignKeys, checks, modules, notCompared, special = [], synonyms = [], sequences = [], userTypes = [], tableTypeColumns = [], tableTypeParts = []) {
    if (special.length > 0) {
        const left = new Set(special.map(r => tableKey(r.schema_name, r.table_name)));
        const own = row => left.has(tableKey(row.schema_name, row.table_name));
        columns = columns.filter(r => !own(r));
        indexes = indexes.filter(r => !own(r));
        foreignKeys = foreignKeys.filter(r => !own(r));
        checks = checks.filter(r => !own(r));
        modules = modules.filter(r => !(r.parent_name && left.has(tableKey(r.parent_schema, r.parent_name))));
        const counts = {};
        for (const row of special) counts[row.kind] = (counts[row.kind] || 0) + 1;
        notCompared = notCompared.concat(Object.entries(counts).map(([kind, n]) => ({ kind, n })));
    }
    const model = {
        formatVersion: FORMAT_VERSION,
        database,
        serverVersion: info.version,
        collation: info.collation,
        schemas: schemas.map(r => r.name).sort((a, b) => a.localeCompare(b)),
        tables: buildTables(columns, indexes, foreignKeys, checks, info.collation),
        modules: buildModules(modules, indexes),
        synonyms: buildSynonyms(synonyms),
        sequences: buildSequences(sequences),
        userTypes: buildUserTypes(userTypes, tableTypeColumns, tableTypeParts),
        notCompared: buildNotCompared(notCompared)
    };
    // For the comparison of the rows, which names them; a snapshot keeps the counts only.
    Object.defineProperty(model, 'specialTables', { value: special.map(r => ({ kind: r.kind, schema: r.schema_name, name: r.table_name })) });
    return model;
}

function majorVersion(version) {
    const major = parseInt(String(version || '').split('.')[0], 10);
    return Number.isFinite(major) ? major : 0;
}

// Reads the schema of one database. A connection of its own is taken for the
// reading and put back in master, so that the pooled connection does not stay
// in the database (a snapshot cannot be dropped while a session is in it).
async function readSchemaModel(connectionManager, database) {
    const conn = await connectionManager.acquireConnection();
    try {
        const run = async text => (await conn.createRequest().batch(text)).recordsets;
        const sets = await run(`USE ${bracketIdentifier(database)};\n${[
            INFO_QUERY, SCHEMAS_QUERY, COLUMNS_QUERY, INDEXES_QUERY, FOREIGN_KEYS_QUERY, CHECKS_QUERY, MODULES_QUERY,
            SYNONYMS_QUERY, USER_TYPES_QUERY, TABLE_TYPE_COLUMNS_QUERY, TABLE_TYPE_PARTS_QUERY, NOT_COMPARED_QUERY
        ].join(';\n')}`);
        const [info, schemas, columns, indexes, foreignKeys, checks, modules, synonyms, userTypes, tableTypeColumns, tableTypeParts, notCompared = []] = sets;

        const major = majorVersion(info[0].version);
        const wanted = [versionedSequences(major), versionedSpecialTables(major), versionedCounts(major)];
        const answers = wanted.some(Boolean) ? await run(wanted.filter(Boolean).join(';\n')) : [];
        const sequences = wanted[0] ? answers.shift() : [];
        const special = wanted[1] ? answers.shift() : [];
        const counted = (wanted[2] && answers.shift()) || [];
        return buildModel(database, info[0], schemas, columns, indexes, foreignKeys, checks, modules, notCompared.concat(counted), special, synonyms, sequences, userTypes, tableTypeColumns, tableTypeParts);
    } finally {
        try { await conn.createRequest().batch('USE [master]'); } catch { /* the connection is gone, or USE is not allowed there */ }
        conn.release();
    }
}

// === One table alone ===
// The same model for one table, whatever its kind, with what a CREATE TABLE written from it
// would not have (extra). null when the table is not there, or not shown to this account.

const TABLE_EXTRA_QUERY = `
SELECT 'index' AS kind, i.name, CAST(NULL AS nvarchar(300)) AS object FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id WHERE @only AND i.type NOT IN (0, 1, 2)
UNION ALL SELECT 'trigger', tr.name, NULL FROM sys.triggers tr JOIN sys.tables t ON t.object_id = tr.parent_id WHERE @only
UNION ALL SELECT 'partitioned', NULL, NULL FROM sys.tables t WHERE @only AND EXISTS (SELECT 1 FROM sys.partitions p WHERE p.object_id = t.object_id AND p.index_id IN (0, 1) AND p.partition_number > 1)
UNION ALL SELECT 'description', NULL, NULL FROM sys.extended_properties ep JOIN sys.tables t ON t.object_id = ep.major_id WHERE @only AND ep.class = 1 AND ep.name = 'MS_Description'
UNION ALL SELECT 'default', c.name, QUOTENAME(s.name) + '.' + QUOTENAME(d.name) FROM sys.columns c JOIN sys.tables t ON t.object_id = c.object_id
    JOIN sys.objects d ON d.object_id = c.default_object_id AND d.parent_object_id = 0 JOIN sys.schemas s ON s.schema_id = d.schema_id WHERE @only
UNION ALL SELECT 'rule', c.name, QUOTENAME(s.name) + '.' + QUOTENAME(r.name) FROM sys.columns c JOIN sys.tables t ON t.object_id = c.object_id
    JOIN sys.objects r ON r.object_id = c.rule_object_id JOIN sys.schemas s ON s.schema_id = r.schema_id WHERE @only`;

async function readTableModel(connectionManager, database, schema, name) {
    const only = "t.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@name))";
    const ask = async text => (await connectionManager.executeQueryInDatabase(database, text, { schema, name })).recordsets;
    const [info, columns, indexes, foreignKeys, checks, extra] = await ask([
        INFO_QUERY, ...[COLUMNS_QUERY, INDEXES_QUERY, FOREIGN_KEYS_QUERY, CHECKS_QUERY].map(text => text.replace('t.is_ms_shipped = 0', only)),
        TABLE_EXTRA_QUERY.replace(/@only/g, only)
    ].join(';\n'));
    const table = Object.values(buildTables(columns, indexes, foreignKeys, checks, info[0].collation))[0];
    if (!table) return null;

    const major = majorVersion(info[0].version);
    const special = versionedSpecialTables(major);
    const masked = major >= 13 ? `SELECT 'masked' AS kind, s.name AS schema_name, c.name AS table_name FROM sys.masked_columns c JOIN sys.tables t ON t.object_id = c.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE c.is_masked = 1 AND ${only}` : '';
    const rows = special ? (await ask([special.replace(/ WHERE /g, ` WHERE ${only} AND `), masked].filter(Boolean).join('\nUNION ALL ')))[0] : [];
    const names = kind => extra.filter(r => r.kind === kind).map(r => r.name);
    table.extra = {
        special: rows.filter(r => r.kind !== 'masked').map(r => r.kind),
        masked: rows.filter(r => r.kind === 'masked').map(r => r.table_name),
        otherIndexes: names('index'),
        triggers: names('trigger'),
        partitioned: names('partitioned').length > 0,
        descriptions: names('description').length,
        bound: extra.filter(r => r.kind === 'default' || r.kind === 'rule').map(r => ({ kind: r.kind, column: r.name, object: r.object }))
    };
    return table;
}

module.exports = { FORMAT_VERSION, readSchemaModel, readTableModel, buildModel, formatColumnType, majorVersion, versionedSequences, versionedSpecialTables };
