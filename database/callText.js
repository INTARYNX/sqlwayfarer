/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === What an application sent, in words a developer can use ===
//
// A driver hides a query in "exec sp_executesql N'...', N'@p0 int', @p0 = 5", or in
// "exec sp_execute 12, 5" once it is prepared. `readCall` finds the procedure or the query
// again, the text that runs it as is, and the key its other calls share.

const MAX_FINGERPRINT = 20000;
const MAX_LABEL = 300;
const MAX_HANDLES = 5000;

const NAME_PART = '(?:\\[(?:[^\\]]|\\]\\])+\\]|"[^"]+"|[A-Za-z_#][\\w@$#]*)';
const EXEC = new RegExp(`^\\s*exec(?:ute)?\\s+(?:@\\w+\\s*=\\s*)?((?:${NAME_PART}?\\.){0,3}${NAME_PART})(?=[\\s;]|$)`, 'i');
const LITERAL = /^(?:N?'(?:[^']|'')*'|[-+]?[\d.]+(?:e[-+]?\d+)?|0x[0-9a-f]*|\$[\d.]+|null|default|@[\w@$#]+)$/i;
// Calls of the drivers themselves, that say nothing of the application.
const DRIVER_CALLS = /^(sp_reset_connection|sp_unprepare|sp_prepare|sp_cursorclose|sp_cursorunprepare|sp_cursoroption)$/i;

// Splits on the commas that are not in a string, a name or parentheses.
function splitArguments(text) {
    const parts = [];
    let depth = 0, from = 0;
    for (const m of String(text).matchAll(/N?'(?:[^']|'')*'|\[[^\]]*\]|"[^"]*"|[(),]/g)) {
        if (m[0] === '(') depth++;
        else if (m[0] === ')') depth--;
        else if (m[0] === ',' && depth === 0) { parts.push(text.slice(from, m.index)); from = m.index + 1; }
    }
    parts.push(text.slice(from));
    return parts.map(part => part.trim()).filter(Boolean);
}

const unquote = value => { const m = /^N?'([\s\S]*)'$/i.exec(value || ''); return m ? m[1].replace(/''/g, "'") : null; };

// "EXEC dbo.P @a = 1, 2" -> { name, args: [{ name, value, output }] }, or null for anything else.
function parseExec(text) {
    const head = EXEC.exec(text);
    if (!head) return null;
    const args = [];
    for (const part of splitArguments(text.slice(head[0].length).replace(/;\s*$/, ''))) {
        const [, name, rest] = /^(?:(@[\w@$#]+)\s*=\s*)?([\s\S]*)$/.exec(part);
        const value = rest.replace(/\s+out(?:put)?$/i, '').trim();
        if (!LITERAL.test(value)) return null;
        args.push({ name: name || null, value, output: value !== rest.trim() });
    }
    return { name: head[1], args };
}

// "[dbo].[Get Customer]" -> "dbo.Get Customer"; "..P" and "P" are left without a schema.
function plainName(name) {
    return [...name.matchAll(new RegExp(NAME_PART, 'g'))].map(([part]) => (/^\[/.test(part) ? part.slice(1, -1).replace(/\]\]/g, ']') : part.replace(/^"|"$/g, ''))).join('.');
}

// The query with its parameters declared, to be read and run in an editor. Null when it cannot
// be written so: a table given as a parameter, a value left to its default.
function withValues(sql, params, values) {
    if (!values.length && !params) return sql;
    const names = splitArguments(params || '').map(part => /^(@[\w@$#]+)\s+(?:as\s+)?([\s\S]+?)(?:\s+out(?:put)?)?$/i.exec(part));
    if (names.some(m => !m) || !names.length) return null;
    const lines = [];
    for (const [index, [, name, type]] of names.entries()) {
        const given = values.find(v => v.name && v.name.toLowerCase() === name.toLowerCase()) || (values[index] && !values[index].name ? values[index] : null);
        if (/^(text|ntext|image)$/i.test(type.trim()) || /\breadonly$/i.test(type) || (given && !given.output && /^(@|default$)/i.test(given.value))) return null;
        lines.push(`${name} ${type.trim()}${given && !/^@/.test(given.value) ? ` = ${given.value}` : ''}`);
    }
    return `DECLARE ${lines.join(',\n        ')};\n\n${sql}`;
}

// The same query with other values gives the same text.
function fingerprint(text) {
    return String(text).slice(0, MAX_FINGERPRINT)
        .replace(/--[^\r\n]*|\/\*[\s\S]*?\*\/|N?'(?:[^']|'')*'|\[[^\]]*\]|"[^"]*"|[@A-Za-z_#][\w@$#]*|0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi, token => (
            /^(--|\/\*)/.test(token) ? ' ' : /^(N?'|\d)/i.test(token) ? '?' : token))
        .replace(/\s+/g, ' ').replace(/\?(?: ?, ?\?)+/g, '?').trim();
}

// Options set by a driver when it connects, and the queries of a connection pool.
function isChatter(text) {
    if (/^\s*select\s+1\s*;?\s*$/i.test(text)) return true;
    const lines = text.split(/[;\r\n]+/).map(line => line.trim()).filter(Boolean);
    return lines.length > 0 && lines.every(line => /^set\s+(?!identity_insert\b)[a-z_]+\s/i.test(line));
}

// The text of one call -> { kind: 'proc' | 'query', name, label, key, text, chatter }.
// `text` runs it again. `handles` is what the session prepared: handle -> { sql, params }.
function readCall(sent, handles = new Map()) {
    const text = String(sent || '');
    // Before the call, a driver declares its output parameters: "declare @p1 int set @p1=1 exec ...".
    const at = /^\s*declare\s+@p\d+\s/i.test(text) ? text.search(/^exec\s/im) : 0;
    const exec = at >= 0 ? parseExec(text.slice(at).replace(/\r?\nselect @p\d+(?:\s*,\s*@p\d+)*\s*$/i, '')) : null;
    if (!exec) return query(text, text);
    const name = plainName(exec.name);
    const bare = name.split('.').pop().toLowerCase();
    const arg = (position, ...names) => {
        const found = exec.args.find(a => a.name && names.includes(a.name.toLowerCase())) || exec.args[position];
        return found ? found.value : '';
    };
    const known = value => { const m = new RegExp(`set\\s+${value}\\s*=\\s*(-?\\d+)`, 'i').exec(text.slice(0, at)); return m ? m[1] : value; };

    if (bare === 'sp_executesql') {
        const sql = unquote(arg(0, '@statement', '@stmt'));
        return sql === null ? procedure(text, name) : query(sql, withValues(sql, unquote(arg(1, '@params')), exec.args.slice(2)) || text);
    }
    if (bare === 'sp_prepare' || bare === 'sp_prepexec') {
        const sql = unquote(arg(2, '@stmt'));
        const params = unquote(arg(1, '@params'));
        if (sql === null) return procedure(text, name);
        if (handles.size >= MAX_HANDLES) handles.delete(handles.keys().next().value);
        handles.set(known(arg(0, '@handle')), { sql, params });
        return { ...query(sql, withValues(sql, params, exec.args.slice(3)) || text), ...(bare === 'sp_prepare' && { chatter: true }) };
    }
    if (bare === 'sp_execute' && handles.has(known(arg(0, '@handle')))) {
        const { sql, params } = handles.get(known(arg(0, '@handle')));
        return query(sql, withValues(sql, params, exec.args.slice(1)) || text);
    }
    return { ...procedure(text, name), chatter: DRIVER_CALLS.test(bare) };
}

function procedure(text, name) {
    return { kind: 'proc', name, label: name, key: `proc ${name.toLowerCase().replace(/^dbo\./, '')}`, text, chatter: false };
}

// A query, which can be nothing more than the call of a procedure.
function query(sql, text) {
    const exec = parseExec(sql);
    if (exec) return procedure(text, plainName(exec.name));
    const print = fingerprint(sql);
    return { kind: 'query', name: null, label: print.slice(0, MAX_LABEL), key: `query ${print.toLowerCase()}`, text, chatter: isChatter(sql) };
}

module.exports = { readCall, parseExec, splitArguments, fingerprint, withValues };
