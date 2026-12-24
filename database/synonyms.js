'use strict';

// === The synonyms of a database =============================================
// A module that goes through a synonym names the synonym, never the object behind it: whoever
// asks "what uses this table" has to be told of the synonym as well.

// The parts of a name as it is written: [db].[schema].[a.b] -> ['db', 'schema', 'a.b'].
function nameParts(name) {
    const parts = [];
    for (const match of String(name || '').matchAll(/\[((?:[^\]]|\]\])*)\]|([^.[\]]+)/g)) parts.push(match[1] !== undefined ? match[1].replace(/\]\]/g, ']') : match[2].trim());
    return parts.filter(Boolean);
}

// What a synonym stands for, named the way the index names it: without brackets, and without the
// database when it is this one.
function baseName(base, database) {
    const parts = nameParts(base);
    if (parts.length === 3 && parts[0].toLowerCase() === String(database || '').toLowerCase()) parts.shift();
    // [db]..[table] has no schema: dbo, like everywhere else.
    if (parts.length === 2 && /^\s*(?:\[[^\]]*\]|[^.]+)\s*\.\s*\.\s*/.test(base)) parts.splice(1, 0, 'dbo');
    return parts.length === 3 && parts[0].toLowerCase() === String(database || '').toLowerCase() ? parts.slice(1).join('.') : parts.join('.');
}

// lower('schema.synonym') -> the name of the object behind it.
async function readSynonyms(connectionManager, database) {
    const result = await connectionManager.executeQueryInDatabase(database, `
        SELECT SCHEMA_NAME(schema_id) + '.' + name AS synonym_name, base_object_name FROM sys.synonyms
    `);
    return new Map((result.recordset || []).filter(row => row.synonym_name && row.base_object_name)
        .map(row => [String(row.synonym_name).replace(/[[\]]/g, '').toLowerCase(), baseName(row.base_object_name, database)]));
}

// The same, for a list that is worth having without them.
async function synonymsOrNone(connectionManager, database) {
    try {
        return await readSynonyms(connectionManager, database);
    } catch {
        return new Map();
    }
}

module.exports = { readSynonyms, synonymsOrNone, baseName, nameParts };
