'use strict';

// === What the server does by itself when a table is written =================
// No code says it: a foreign key deletes or changes the rows of another table, SYSTEM_VERSIONING
// keeps the old rows in the history, and the functions of a CHECK, of a default, of a computed
// column or of a security policy read their own tables.

const CASCADES_SQL = `
    SELECT fk.name AS cascade_name, SCHEMA_NAME(p.schema_id) + '.' + p.name AS parent_table, SCHEMA_NAME(c.schema_id) + '.' + c.name AS child_table,
           fk.delete_referential_action_desc AS on_delete, fk.update_referential_action_desc AS on_update,
           (SELECT rc.name AS [column] FROM sys.foreign_key_columns fkc JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
            WHERE fkc.constraint_object_id = fk.object_id FOR JSON PATH) AS columns_json
    FROM sys.foreign_keys fk
    JOIN sys.tables p ON p.object_id = fk.referenced_object_id
    JOIN sys.tables c ON c.object_id = fk.parent_object_id
    WHERE fk.is_disabled = 0 AND (fk.delete_referential_action <> 0 OR fk.update_referential_action <> 0)
`;

const HISTORY_SQL = `
    SELECT SCHEMA_NAME(t.schema_id) + '.' + t.name AS current_table, SCHEMA_NAME(h.schema_id) + '.' + h.name AS history_table
    FROM sys.tables t JOIN sys.tables h ON h.object_id = t.history_table_id
    WHERE t.temporal_type = 2
`;

const FUNCTIONS_SQL = `
    SELECT SCHEMA_NAME(t.schema_id) + '.' + t.name AS written_table, SCHEMA_NAME(f.schema_id) + '.' + f.name AS function_name,
           CASE WHEN o.type = 'U' THEN 'computed column' ELSE o.name END AS holder, 0 AS on_read
    FROM sys.sql_expression_dependencies d
    JOIN sys.objects o ON o.object_id = d.referencing_id AND o.type IN ('C', 'D', 'U')
    JOIN sys.tables t ON t.object_id = CASE WHEN o.type = 'U' THEN o.object_id ELSE o.parent_object_id END
    JOIN sys.objects f ON f.object_id = d.referenced_id AND f.type IN ('FN', 'IF', 'TF')
    UNION
    SELECT SCHEMA_NAME(t.schema_id) + '.' + t.name, SCHEMA_NAME(f.schema_id) + '.' + f.name, sp.name, CASE WHEN p.predicate_type_desc = 'FILTER' THEN 1 ELSE 0 END
    FROM sys.security_predicates p
    JOIN sys.security_policies sp ON sp.object_id = p.object_id AND sp.is_enabled = 1
    JOIN sys.tables t ON t.object_id = p.target_object_id
    JOIN sys.sql_expression_dependencies d ON d.referencing_id = p.object_id
    JOIN sys.objects f ON f.object_id = d.referenced_id AND f.type IN ('IF', 'TF') AND CHARINDEX(QUOTENAME(f.name), p.predicate_definition) > 0
`;

const group = (rows, key) => {
    const out = {};
    for (const row of rows) (out[String(row[key]).toLowerCase()] = out[String(row[key]).toLowerCase()] || []).push(row);
    return out;
};

// { cascades, history, functions }, each one by table in lower case. What cannot be read is left out.
async function readTableEffects(connectionManager, database) {
    const read = async (sql, key) => {
        try {
            return group(((await connectionManager.executeQueryInDatabase(database, sql)).recordset || []).filter(row => row[key]), key);
        } catch (error) {
            console.warn(`[tableEffects] ${database}: ${error.message}`);
            return {};
        }
    };
    const cascades = await read(CASCADES_SQL, 'parent_table');
    for (const row of Object.values(cascades).flat()) {
        try { row.columns = JSON.parse(row.columns_json || '[]').map(item => item.column.toLowerCase()); } catch { row.columns = []; }
    }
    return { cascades, history: await read(HISTORY_SQL, 'current_table'), functions: await read(FUNCTIONS_SQL, 'written_table') };
}

// What a cascade does to the rows of the child, for these kinds of write: [{ op, maybe }].
function cascadeOps(cascade, ops, columns) {
    const out = [];
    const does = action => (action === 'CASCADE' ? 'delete' : 'update');
    const deletes = ops.length === 0 || ops.includes('delete');
    if (deletes && cascade.on_delete !== 'NO_ACTION') out.push({ op: does(cascade.on_delete), maybe: ops.length === 0 });
    // An update matters when it changes the key the children point to.
    const updates = (ops.length === 0 || ops.includes('update')) && cascade.on_update !== 'NO_ACTION';
    if (updates && (!columns || columns.some(column => cascade.columns.includes(column.toLowerCase())))) out.push({ op: 'update', maybe: !columns });
    return out;
}

module.exports = { readTableEffects, cascadeOps };
