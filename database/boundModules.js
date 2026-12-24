'use strict';

// === The views and functions bound to a table (WITH SCHEMABINDING) ==========
// The server refuses to change a column while one of them reads it, and it refuses to change
// that one while another is bound to it. The table designer takes the binding away with an ALTER,
// not a DROP: the permissions, the descriptions and the triggers stay. Only the indexes and the
// statistics of a view go with the binding, and they are made again.

// What is bound to the table, directly or through another object. A row by object and by column of
// the table it reads (`table_column`) or by object it is bound to (`bound_to`).
const TABLE_DESIGN_BOUND_SQL = `
    SET NOCOUNT ON;
    DECLARE @bound TABLE (id int PRIMARY KEY);
    INSERT @bound SELECT DISTINCT d.referencing_id FROM sys.sql_expression_dependencies d JOIN sys.objects o ON o.object_id = d.referencing_id
    WHERE d.referencing_class = 1 AND d.referenced_class = 1 AND d.is_schema_bound_reference = 1 AND d.referenced_id = @objectId
      AND d.referencing_id <> @objectId AND o.parent_object_id <> @objectId;
    WHILE @@ROWCOUNT > 0
        INSERT @bound SELECT DISTINCT d.referencing_id FROM sys.sql_expression_dependencies d JOIN @bound b ON b.id = d.referenced_id
        WHERE d.referencing_class = 1 AND d.referenced_class = 1 AND d.is_schema_bound_reference = 1 AND d.referencing_id <> @objectId
          AND NOT EXISTS (SELECT 1 FROM @bound x WHERE x.id = d.referencing_id);
    SELECT b.id, s.name AS schema_name, o.name AS object_name, RTRIM(o.type) AS object_type, m.definition, m.uses_quoted_identifier, m.uses_ansi_nulls,
           CASE WHEN EXISTS (SELECT 1 FROM sys.fulltext_indexes f WHERE f.object_id = b.id) THEN 1 ELSE 0 END AS has_fulltext,
           CASE WHEN EXISTS (SELECT 1 FROM sys.sql_expression_dependencies t WHERE t.referenced_id = b.id AND t.referencing_id = @objectId AND t.is_schema_bound_reference = 1) THEN 1 ELSE 0 END AS used_by_table,
           CASE WHEN d.referenced_id <> @objectId THEN d.referenced_id END AS bound_to, c.name AS table_column
    FROM @bound b
    JOIN sys.objects o ON o.object_id = b.id
    JOIN sys.schemas s ON s.schema_id = o.schema_id
    LEFT JOIN sys.sql_modules m ON m.object_id = b.id
    JOIN sys.sql_expression_dependencies d ON d.referencing_id = b.id AND d.referencing_class = 1 AND d.referenced_class = 1 AND d.is_schema_bound_reference = 1
         AND (d.referenced_id = @objectId OR d.referenced_id IN (SELECT id FROM @bound))
    LEFT JOIN sys.columns c ON d.referenced_id = @objectId AND c.object_id = d.referenced_id AND c.column_id = d.referenced_minor_id
    ORDER BY s.name, o.name
`;

// The predicates of the security policies on the table: they stand in the way like a binding.
const TABLE_DESIGN_POLICIES_SQL = `
    SELECT s.name AS policy_schema, sp.name AS policy_name, p.predicate_type_desc AS kind, p.predicate_definition AS predicate, p.operation_desc AS operation
    FROM sys.security_predicates p
    JOIN sys.security_policies sp ON sp.object_id = p.object_id
    JOIN sys.schemas s ON s.schema_id = sp.schema_id
    WHERE p.target_object_id = @objectId
    ORDER BY sp.name, p.security_predicate_id
`;

const KINDS = { V: 'view', FN: 'function', IF: 'function', TF: 'function' };

function readBoundModules(rows) {
    const found = new Map();
    for (const row of rows || []) {
        // A security policy is read by its predicates.
        if (row.object_type === 'SP') continue;
        if (!found.has(row.id)) {
            found.set(row.id, {
                id: row.id, schema: row.schema_name, name: row.object_name, type: row.object_type, definition: row.definition || null,
                quotedIdentifier: row.uses_quoted_identifier !== false, ansiNulls: row.uses_ansi_nulls !== false,
                fullText: !!row.has_fulltext, usedByTable: !!row.used_by_table, columns: [], boundTo: [], indexes: [], statistics: []
            });
        }
        const entry = found.get(row.id);
        if (row.table_column && !entry.columns.includes(row.table_column)) entry.columns.push(row.table_column);
        if (row.bound_to && row.bound_to !== row.id && !entry.boundTo.includes(row.bound_to)) entry.boundTo.push(row.bound_to);
    }
    return [...found.values()];
}

// The modules that stand in the way of these columns, in the order their binding goes away: the
// one that is bound to another goes first. They come back the other way round.
function modulesInTheWay(bound, columns) {
    const wanted = new Set(columns.map(column => String(column).toLowerCase()));
    const seen = new Set();
    const order = [];
    const visit = entry => {
        if (seen.has(entry.id)) return;
        seen.add(entry.id);
        for (const other of bound) if (other.boundTo.includes(entry.id)) visit(other);
        order.push(entry);
    };
    for (const entry of bound) if (entry.columns.some(column => wanted.has(column.toLowerCase()))) visit(entry);
    return order;
}

// The text with its comments and what is between quotes blanked out, at the same places.
function blankOut(text) {
    let out = '';
    let at = 0;
    const blank = end => { out += text.slice(at, end).replace(/[^\r\n]/g, ' '); at = end; };
    while (at < text.length) {
        const two = text.slice(at, at + 2);
        if (two === '--') {
            const end = text.slice(at).search(/[\r\n]/);
            blank(end < 0 ? text.length : at + end);
        } else if (two === '/*') {
            let depth = 1;
            let end = at + 2;
            while (end < text.length && depth > 0) {
                const next = text.slice(end, end + 2);
                if (next === '/*') { depth++; end += 2; } else if (next === '*/') { depth--; end += 2; } else end++;
            }
            blank(end);
        } else if (text[at] === "'") {
            const end = text.indexOf("'", at + 1);
            blank(end < 0 ? text.length : end + 1);
        } else if (text[at] === '[' || text[at] === '"') {
            const close = text[at] === '[' ? ']' : '"';
            let end = text.indexOf(close, at + 1);
            while (end >= 0 && text[end + 1] === close) end = text.indexOf(close, end + 2);
            if (end < 0) end = text.length - 1;
            // Still a name, but none of its characters means anything.
            out += 'x'.repeat(end + 1 - at);
            at = end + 1;
        } else {
            out += text[at++];
        }
    }
    return out;
}

const quoted = name => `[${String(name).replace(/\]/g, ']]')}]`;
const literal = text => String(text).replace(/'/g, "''");

// The ALTER of a module as it is written, or without its SCHEMABINDING. The name is the one the
// object has now: sp_rename leaves the old one in the text.
function alterModuleText(entry, binding) {
    const text = String(entry.definition || '');
    const blanked = blankOut(text);
    const head = /\bCREATE\s+(?:OR\s+ALTER\s+)?(?:VIEW|FUNCTION)\s+((?:[\w@#$\u0080-\uffff]+\s*\.\s*)?[\w@#$\u0080-\uffff]+)/i.exec(blanked);
    if (!head) return null;
    const nameEnd = head.index + head[0].length;
    const nameStart = nameEnd - head[1].length;
    const verb = /(?:VIEW|FUNCTION)/i.exec(blanked.slice(head.index)).index + head.index;
    const edits = [[head.index, verb, 'ALTER '], [nameStart, nameEnd, `${quoted(entry.schema)}.${quoted(entry.name)}`]];
    if (!binding) {
        const found = /\bWITH\s([^;()]*?)\bSCHEMABINDING\b(\s*,)?/i.exec(blanked.slice(nameEnd));
        if (!found) return null;
        const start = nameEnd + found.index;
        const end = start + found[0].length;
        const word = start + found[0].toUpperCase().lastIndexOf('SCHEMABINDING');
        const before = found[1].trim();
        if (found[2]) edits.push([word, end, '']);
        else if (before) edits.push([start + found[0].lastIndexOf(','), start + found[0].lastIndexOf(',') + 1, ''], [word, end, '']);
        else edits.push([start, start + 4, ''], [word, end, '']);
    }
    let out = text;
    for (const [start, end, replacement] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, start) + replacement + out.slice(end);
    return out;
}

// An ALTER VIEW is alone in its batch, and keeps the two settings it was created with.
function alterModuleSql(entry, binding) {
    const text = alterModuleText(entry, binding);
    if (entry.quotedIdentifier && entry.ansiNulls) return `EXEC sys.sp_executesql N'${literal(text)}';`;
    const settings = `${entry.quotedIdentifier ? '' : 'SET QUOTED_IDENTIFIER OFF; '}${entry.ansiNulls ? '' : 'SET ANSI_NULLS OFF; '}`;
    return `EXEC sys.sp_executesql N'${literal(`${settings}EXEC (N'${literal(text)}');`)}';`;
}

// Why the script cannot take a binding away and give it back, or null.
function cannotUnbind(entry) {
    if (!KINDS[entry.type]) return 'is bound to it';
    if (!entry.definition) return 'is bound to it, and its code cannot be read (encrypted, or VIEW DEFINITION is missing)';
    if (entry.usedByTable) return 'is bound to it, and is used by a constraint or a computed column of the table';
    if (entry.fullText) return 'is bound to it, and has a full-text index';
    if (!alterModuleText(entry, false)) return 'is bound to it, and its code could not be read';
    return null;
}

module.exports = { TABLE_DESIGN_BOUND_SQL, TABLE_DESIGN_POLICIES_SQL, readBoundModules, modulesInTheWay, alterModuleText, alterModuleSql, cannotUnbind, moduleKind: entry => KINDS[entry.type] || 'object' };
