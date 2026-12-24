'use strict';

const { skipTrivia, parseModuleName } = require('./sqlHeader');

// === The default values of the parameters of a procedure or a function ===
// The server only keeps them for CLR code (sys.parameters.has_default_value is 0 for
// every Transact-SQL one), so they are read in the text.

const WORD = /[\p{L}\p{N}_@#$]/u;

// The token at i, as written, and where it ends: a word, a literal, a quoted name or one sign.
function tokenAt(text, i) {
    const open = (text[i] === 'N' || text[i] === 'n') && text[i + 1] === "'" ? i + 1 : i;
    const close = { "'": "'", '"': '"', '[': ']' }[text[open]];
    let end = open + 1;
    if (close) {
        while (end < text.length) {
            if (text[end] !== close) { end++; continue; }
            if (text[end + 1] !== close) break;
            end += 2;
        }
        end++;
    } else if (WORD.test(text[open]) || (text[open] === '.' && /\d/.test(text[open + 1] || ''))) {
        // The dot of a number is part of it; the one of a name is not needed here.
        const number = /[\d.]/.test(text[open]);
        while (end < text.length && (WORD.test(text[end]) || (number && (text[end] === '.' || (/[+-]/.test(text[end]) && /^\d[\d.]*e$/i.test(text.slice(open, end))))))) end++;
    }
    return { text: text.slice(i, end), end };
}

// { '@name in lower case': 'the default as it is written' }; empty when the text cannot be read.
function parameterDefaults(definition) {
    const defaults = {};
    const found = typeof definition === 'string' ? parseModuleName(definition) : null;
    if (!found) return defaults;
    let depth = 0;
    let name = null;
    let value = null;
    const done = () => {
        if (name && value) defaults[name.toLowerCase()] = value;
        name = null;
        value = null;
    };
    for (let i = skipTrivia(definition, found.name.end); i < definition.length;) {
        const token = tokenAt(definition, i);
        const word = token.text.toUpperCase();
        i = skipTrivia(definition, token.end);
        // The list of a function is in parentheses, and the one of a procedure can be.
        if (word === '(') { depth++; continue; }
        if (word === ')') {
            depth--;
            if (depth === 0 && !(name && value === null)) { done(); break; }
            continue;
        }
        if (word === ',' && depth <= 1 && (!name || value !== null || definition[i] === '@')) { done(); continue; }
        if (!name) {
            if (token.text.startsWith('@')) { name = token.text; continue; }
            if (['AS', 'WITH', 'FOR', 'RETURNS', 'BEGIN'].includes(word)) break;
            continue;
        }
        if (value === null) {
            if (word === '=') value = '';
            // "@a AS int" is allowed, an AS that a parameter follows no type of is the start of the code.
            else if (['WITH', 'FOR', 'RETURNS', 'BEGIN'].includes(word)) break;
            else if (word === 'AS' && definition.slice(0, i).match(/@[\p{L}\p{N}_@#$]+\s+AS\s*$/iu) === null) break;
            continue;
        }
        if (value !== '' && value !== '-' && value !== '+') {
            if (['OUT', 'OUTPUT', 'READONLY'].includes(word)) continue;
            break;
        }
        value += token.text;
    }
    done();
    return defaults;
}

module.exports = { parameterDefaults };
