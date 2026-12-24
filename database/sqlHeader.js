'use strict';

// === The header of a module's definition ===
//
// sys.sql_modules keeps the text exactly as it was last submitted, so the same
// procedure reads "CREATE PROCEDURE ..." in one database and "ALTER PROCEDURE
// ..." in another. Telling them apart from the text that matters needs the first
// word of the definition, found the way T-SQL reads it: after whitespace and
// comments (block comments nest), never inside one.

// The index of the first character that is not whitespace or a comment.
function skipTrivia(text, from = 0) {
    let i = from;
    const n = text.length;
    while (i < n) {
        const ch = text[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === '-' && text[i + 1] === '-') {
            const end = text.indexOf('\n', i);
            i = end === -1 ? n : end + 1;
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            let depth = 1;
            i += 2;
            while (i < n && depth > 0) {
                if (text[i] === '/' && text[i + 1] === '*') { depth++; i += 2; }
                else if (text[i] === '*' && text[i + 1] === '/') { depth--; i += 2; }
                else i++;
            }
            continue;
        }
        break;
    }
    return i;
}

function wordAt(text, i) {
    const match = /^[A-Za-z_]+/.exec(text.slice(i, i + 16));
    return match ? match[0] : '';
}

// { start, end, keyword } of the CREATE, ALTER or CREATE OR ALTER that opens
// the definition (start and end delimit it in the text), or null.
function parseHeader(text) {
    if (typeof text !== 'string') return null;
    const start = skipTrivia(text);
    const first = wordAt(text, start).toUpperCase();
    if (first === 'ALTER') return { start, end: start + 5, keyword: 'ALTER' };
    if (first !== 'CREATE') return null;

    let end = start + 6;
    const orAt = skipTrivia(text, end);
    if (wordAt(text, orAt).toUpperCase() === 'OR') {
        const alterAt = skipTrivia(text, orAt + 2);
        if (wordAt(text, alterAt).toUpperCase() === 'ALTER') {
            end = alterAt + 5;
            return { start, end, keyword: 'CREATE OR ALTER' };
        }
    }
    return { start, end, keyword: 'CREATE' };
}

// The text of a definition as it is compared: one kind of line ending, no
// trailing blanks, and CREATE / ALTER / CREATE OR ALTER read as the same word
// (the server keeps the blanks of "CREATE OR ALTER": "CREATE   PROCEDURE").
function normalizeDefinition(text) {
    if (typeof text !== 'string') return null;
    let out = text.replace(/\r\n?/g, '\n');
    const header = parseHeader(out);
    if (header) out = `${out.slice(0, header.start)}CREATE${out.slice(header.end).replace(/^[ \t]+/, ' ')}`;
    return out.replace(/[ \t]+$/gm, '').trim();
}

// === The name in the header ===
//
// sp_rename changes the name of an object, never the text of its code: the definition
// still creates the old one. Run as it is, it overwrites whatever has that name now.

const quoteName = name => `[${String(name).replace(/]/g, ']]')}]`;

// One identifier at i: bare, [bracketed] or "quoted". { name, end } or null.
function identifierAt(text, i) {
    const open = text[i];
    if (open === '[' || open === '"') {
        const close = open === '[' ? ']' : '"';
        let name = '';
        for (let at = i + 1; at < text.length; at++) {
            if (text[at] !== close) { name += text[at]; continue; }
            if (text[at + 1] !== close) return { name, end: at + 1 };
            name += close;
            at++;
        }
        return null;
    }
    const match = /^[\p{L}_@#][\p{L}\p{N}_@#$]*/u.exec(text.slice(i, i + 260));
    return match ? { name: match[0], end: i + match[0].length } : null;
}

// A name in one to three parts at i, blanks and comments allowed between them: { parts, start, end }.
function multipartNameAt(text, i) {
    const start = skipTrivia(text, i);
    const parts = [];
    let end = start;
    for (let at = start; ;) {
        const part = identifierAt(text, at);
        if (!part) return parts.length > 0 ? { parts, start, end } : null;
        parts.push(part.name);
        end = part.end;
        const dot = skipTrivia(text, end);
        if (text[dot] !== '.') return { parts, start, end };
        at = skipTrivia(text, dot + 1);
    }
}

// Where the definition names its object, and for a trigger the table it is on:
// { name: { parts, start, end }, on } or null when it cannot be read.
function parseModuleName(text) {
    const header = parseHeader(text);
    if (!header) return null;
    const kindAt = skipTrivia(text, header.end);
    const kind = wordAt(text, kindAt).toUpperCase();
    if (!['PROC', 'PROCEDURE', 'VIEW', 'FUNCTION', 'TRIGGER'].includes(kind)) return null;
    const name = multipartNameAt(text, kindAt + kind.length);
    if (!name) return null;
    let on = null;
    if (kind === 'TRIGGER') {
        const onAt = skipTrivia(text, name.end);
        if (wordAt(text, onAt).toUpperCase() === 'ON') on = multipartNameAt(text, onAt + 2);
    }
    return { name, on };
}

// The definition with the name the object has now, and its table for a trigger. The text is given back
// untouched when it already says it, whatever the way it is written (a name without its schema
// is the default schema of who ran it: it is only left when that is dbo).
function withCurrentName(definition, { schema, name, parentSchema = null, parentName = null }) {
    const found = parseModuleName(definition);
    if (!found) return definition;
    const says = (parts, wantedSchema, wantedName) => {
        const own = parts[parts.length - 1];
        const ownSchema = parts.length > 1 ? parts[parts.length - 2] || 'dbo' : 'dbo';
        // Case only: the name is the same object everywhere but on a case-sensitive database.
        return own === wantedName && ownSchema.toLowerCase() === String(wantedSchema).toLowerCase();
    };
    let out = definition;
    if (found.on && parentName && !says(found.on.parts, parentSchema, parentName)) {
        out = `${out.slice(0, found.on.start)}${quoteName(parentSchema)}.${quoteName(parentName)}${out.slice(found.on.end)}`;
    }
    if (!says(found.name.parts, schema, name)) {
        out = `${out.slice(0, found.name.start)}${quoteName(schema)}.${quoteName(name)}${out.slice(found.name.end)}`;
    }
    return out;
}

module.exports = { skipTrivia, parseHeader, normalizeDefinition, parseModuleName, withCurrentName };
