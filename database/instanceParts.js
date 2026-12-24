'use strict';

const DataDictionaryService = require('./DataDictionaryService');

// What the instance tree shows under an object, in the folders and with the
// wording people know from the Object Explorer of SSMS: the columns, keys,
// constraints, triggers, indexes and statistics of a table, the parameters of a procedure.

const PARTS_SQL = `
DECLARE @id int = OBJECT_ID(QUOTENAME(@schema) + N'.' + QUOTENAME(@name));

SELECT c.column_id, c.name, c.is_nullable, c.is_computed, c.is_identity, c.is_masked, c.max_length, c.precision, c.scale,
       t.name AS type_name,
       CAST(CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
            WHERE i.object_id = c.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id) THEN 1 ELSE 0 END AS bit) AS in_primary_key,
       CAST(CASE WHEN EXISTS (SELECT 1 FROM sys.foreign_key_columns fc
            WHERE fc.parent_object_id = c.object_id AND fc.parent_column_id = c.column_id) THEN 1 ELSE 0 END AS bit) AS in_foreign_key
FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
WHERE c.object_id = @id ORDER BY c.column_id;

SELECT i.name, i.type_desc, i.is_primary_key, i.is_unique, i.is_unique_constraint, i.is_disabled, i.has_filter
FROM sys.indexes i WHERE i.object_id = @id AND i.index_id > 0 AND i.is_hypothetical = 0
ORDER BY i.is_primary_key DESC, i.name;

SELECT f.name, f.is_disabled, f.is_not_trusted, OBJECT_SCHEMA_NAME(f.referenced_object_id) + N'.' + OBJECT_NAME(f.referenced_object_id) AS referenced
FROM sys.foreign_keys f WHERE f.parent_object_id = @id ORDER BY f.name;

SELECT name, N'CHECK' AS kind, definition, is_disabled, is_not_trusted FROM sys.check_constraints WHERE parent_object_id = @id
UNION ALL
SELECT name, N'DEFAULT', definition, CAST(0 AS bit), CAST(0 AS bit) FROM sys.default_constraints WHERE parent_object_id = @id
ORDER BY name;

SELECT name, OBJECT_SCHEMA_NAME(object_id) + N'.' + name AS qualified, is_disabled, is_instead_of_trigger FROM sys.triggers WHERE parent_id = @id ORDER BY name;

SELECT p.parameter_id, p.name, p.is_output, p.max_length, p.precision, p.scale, TYPE_NAME(p.user_type_id) AS type_name
FROM sys.parameters p WHERE p.object_id = @id ORDER BY p.parameter_id;

SELECT s.name, s.auto_created, s.no_recompute, s.has_filter, CONVERT(varchar(16), STATS_DATE(s.object_id, s.stats_id), 120) AS updated,
       CAST(CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = s.object_id AND i.index_id = s.stats_id) THEN 1 ELSE 0 END AS bit) AS of_index,
       CAST(CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = s.object_id AND i.index_id = s.stats_id AND i.type IN (5, 6)) THEN 1 ELSE 0 END AS bit) AS of_columnstore
FROM sys.stats s WHERE s.object_id = @id ORDER BY s.name;`;

const typeOf = row => DataDictionaryService.formatDataType(row.type_name, row.max_length, row.precision, row.scale);
// What the menu of an item depends on: only what is true is sent.
const marked = (item, marks) => {
    for (const name of Object.keys(marks)) if (marks[name]) item[name] = marks[name];
    return item;
};
const kindOf = row => String(row.type_desc || '').toLowerCase().replace(/_/g, ' ');
const details = (...parts) => parts.filter(Boolean).join(', ');

const uncheckedWord = row => (row.is_disabled ? 'disabled' : row.is_not_trusted ? 'not trusted' : '');

function columnItem(row) {
    return marked({
        name: row.name,
        icon: row.in_primary_key ? 'primaryKey' : row.in_foreign_key ? 'foreignKey' : 'column',
        detail: details(row.in_primary_key && 'PK', row.in_foreign_key && 'FK', row.is_computed && 'computed', typeOf(row),
            row.is_identity && 'identity', row.is_nullable ? 'null' : 'not null')
    }, { computed: row.is_computed, identity: row.is_identity, masked: row.is_masked });
}

function indexItem(row) {
    return marked({ name: row.name, icon: 'index', detail: details(row.is_unique && 'unique', kindOf(row), row.has_filter && 'filtered', row.is_disabled && 'disabled') },
        { kind: kindOf(row), disabled: row.is_disabled });
}

// [{ id, label, items }] - every folder is there even when it is empty, so its
// absence never reads as "not supported".
function buildParts(objectType, [columns = [], indexes = [], foreignKeys = [], constraints = [], triggers = [], parameters = [], statistics = []]) {
    const folder = (id, label, items) => ({ id, label, items });
    const columnFolder = () => folder('columns', 'Columns', columns.map(columnItem));
    const triggerFolder = () => folder('triggers', 'Triggers', triggers.map(row => marked({
        name: row.name, icon: 'trigger', detail: details(row.is_instead_of_trigger ? 'instead of' : 'after', row.is_disabled && 'disabled')
    }, { qualified: row.qualified, disabled: row.is_disabled })));
    const indexFolder = () => folder('indexes', 'Indexes', indexes.map(indexItem));
    const statisticFolder = () => folder('statistics', 'Statistics', statistics.map(row => marked({
        name: row.name, icon: 'statistic', detail: details(row.auto_created && 'automatic', row.has_filter && 'filtered', row.no_recompute && 'not updated', row.updated || 'never updated')
    }, { ofIndex: row.of_index, ofColumnstore: row.of_columnstore, noRecompute: row.no_recompute })));
    const parameterFolder = () => folder('parameters', 'Parameters', parameters.map(row => ({
        name: row.parameter_id === 0 ? 'Returns' : row.name, icon: 'parameter', detail: details(typeOf(row), row.is_output && row.parameter_id !== 0 && 'output')
    })));

    if (objectType === 'Table') {
        return [
            columnFolder(),
            folder('keys', 'Keys', [
                ...indexes.filter(row => row.is_primary_key).map(row => marked({ name: row.name, icon: 'primaryKey', detail: 'primary key' }, { kind: kindOf(row) })),
                ...indexes.filter(row => row.is_unique_constraint).map(row => marked({ name: row.name, icon: 'key', detail: 'unique' }, { kind: kindOf(row) })),
                ...foreignKeys.map(row => marked({ name: row.name, icon: 'foreignKey', detail: details(`→ ${row.referenced}`, uncheckedWord(row)) }, { unchecked: !!uncheckedWord(row) }))
            ]),
            folder('constraints', 'Constraints', constraints.map(row => marked({
                name: row.name, icon: 'constraint', detail: details(row.kind.toLowerCase(), uncheckedWord(row)), title: row.definition
            }, { unchecked: !!uncheckedWord(row) }))),
            triggerFolder(),
            indexFolder(),
            statisticFolder()
        ];
    }
    if (objectType === 'View') return [columnFolder(), triggerFolder(), indexFolder(), statisticFolder()];
    if (objectType === 'Procedure') return [parameterFolder()];
    if (objectType === 'Function') return columns.length ? [parameterFolder(), columnFolder()] : [parameterFolder()];
    return [];
}

async function readParts(connectionManager, database, schema, name, objectType) {
    const result = await connectionManager.executeQueryInDatabase(database, PARTS_SQL, { schema, name });
    return buildParts(objectType, result.recordsets);
}

// === The root of the tree ===

const SERVER_SQL = `SELECT CAST(@@SERVERNAME AS nvarchar(256)) AS name, CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS version,
       CAST(SERVERPROPERTY('EngineEdition') AS int) AS engine_edition, SUSER_SNAME() AS login;
SELECT name, state_desc FROM sys.databases WHERE state <> 0;`;

// { name, version, login, engineEdition, states: { database: 'restoring' } }:
// `states` only holds the databases that cannot be opened now.
async function readServer(connectionManager) {
    const result = await connectionManager.executeQuery(SERVER_SQL);
    const row = result.recordsets[0][0] || {};
    const states = {};
    for (const database of result.recordsets[1] || []) states[database.name] = String(database.state_desc || '').toLowerCase().replace(/_/g, ' ');
    return { name: row.name || '', version: row.version || '', login: row.login || '', engineEdition: row.engine_edition || null, states };
}

module.exports = { buildParts, readParts, readServer };
