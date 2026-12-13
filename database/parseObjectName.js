'use strict';

// Splits a potentially qualified SQL name (e.g. [dbo].[MyTable], or a raw
// unbracketed "schema.object") into schema + object parts.
//
// Every caller feeds this a 2-part "schema.object" name (built by
// DatabaseService's own queries as `s.name + '.' + o.name`, or typed by the
// user without a database prefix) - never a genuine 3-part
// database.schema.object reference. So only the FIRST dot outside brackets
// is treated as the schema/object separator: an object name that itself
// contains further dots (e.g. "dbo.my.table", a table literally named
// "my.table") is preserved whole as the object name, not torn in two.
// Brackets are only stripped where they actually delimit a segment -
// a lone ']' with no matching '[' (part of a legitimate object name) is
// left alone instead of being silently deleted; ']]' inside brackets is
// unescaped to a literal ']', per SQL Server's own identifier-quoting rule.
//
// A SCHEMA name may itself contain a dot (CREATE SCHEMA [my.schema]), which
// makes the qualified name ambiguous: 'my.schema.T' is the schema
// 'my.schema' with the object 'T', or the schema 'my' with the object
// 'schema.T'. Nothing in the string alone can tell the two apart - only the
// server can. A caller that knows the schemas of the database says so, and
// the name is then split the way the server reads it: the schemas are
// remembered (rememberSchemas) or passed along
// (parseObjectName(name, { schemas })). Without that knowledge the first
// reading is kept - the object name keeps its dots, as it always did.

// The schemas met so far: a caller that lists the schemas of a database
// (DatabaseService does) remembers them here, and the qualified names built
// from them are then split the way the server reads them.
const knownSchemas = new Set();

function rememberSchemas(names) {
    for (const name of names || []) {
        if (name) knownSchemas.add(String(name).toLowerCase());
    }
}

function parseObjectName(objectName, options) {
    if (!objectName) return { schema: 'dbo', objectName: '' };

    const segments = [];
    let current = '';
    let i = 0;
    const n = objectName.length;

    while (i < n) {
        if (objectName[i] === '[') {
            let j = i + 1;
            let content = '';
            while (j < n) {
                if (objectName[j] === ']') {
                    if (objectName[j + 1] === ']') { content += ']'; j += 2; continue; }
                    j += 1;
                    break;
                }
                content += objectName[j];
                j++;
            }
            current += content;
            i = j;
            continue;
        }
        if (objectName[i] === '.') {
            segments.push(current);
            current = '';
            i++;
            continue;
        }
        current += objectName[i];
        i++;
    }
    segments.push(current);

    if (segments.length === 1) return { schema: 'dbo', objectName: segments[0] };

    // The two readings of a name with more than one dot: the schema is the
    // first part (the object keeps its dots), or the schema is everything
    // but the last part (the schema keeps its dots).
    const first = { schema: segments[0] || 'dbo', objectName: segments.slice(1).join('.') };
    if (segments.length < 3) return first;
    const last = { schema: segments.slice(0, -1).join('.'), objectName: segments[segments.length - 1] };
    return resolveSplit(first, last, options && options.schemas);
}

// The reading whose schema is a schema the database knows about. When both
// or none of them is known, the first reading wins: the object name keeps
// its dots, as it always did.
function resolveSplit(first, last, schemas) {
    const known = schemas ? new Set([...schemas].map(s => String(s).toLowerCase())) : knownSchemas;
    const firstKnown = known.has(first.schema.toLowerCase());
    const lastKnown = known.has(last.schema.toLowerCase());
    return lastKnown && !firstKnown ? last : first;
}

parseObjectName.rememberSchemas = rememberSchemas;
parseObjectName.knownSchemas = knownSchemas;

// The schemas of each database, apart: the names of one database are split
// with its own schemas, never with those of another.
const schemasByDatabase = new Map();

function rememberSchemasOf(database, names) {
    const set = new Set();
    for (const name of names || []) {
        if (name) set.add(String(name).toLowerCase());
    }
    schemasByDatabase.set(String(database || '').toLowerCase(), set);
}

function schemasFor(database) {
    return schemasByDatabase.get(String(database || '').toLowerCase()) || [];
}

parseObjectName.rememberSchemasOf = rememberSchemasOf;
parseObjectName.schemasFor = schemasFor;

module.exports = parseObjectName;
