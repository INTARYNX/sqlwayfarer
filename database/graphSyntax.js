'use strict';

// === The syntax of the graph tables, for a grammar that does not know it ====
// MATCH(a-(e)->b), $node_id, FOR PATH and GRAPH PATH are replaced with something of the same
// length that the parser reads: the tables around them, which are what matters, keep their place.

const { stripCommentsAndStrings } = require('./QueryRiskAnalyzer');

const GRAPH = /\bMATCH\s*\(|\$(?:node|edge|from|to)_id\b|\bFOR\s+PATH\b|\bGRAPH\s+PATH\b/i;
const pad = (text, replacement) => replacement + text.slice(replacement.length).replace(/[^\r\n]/g, ' ');

function readableGraph(sql) {
    const text = String(sql || '');
    if (!GRAPH.test(text)) return text;
    // Neither a comment nor what is between quotes is code. Same places, same length.
    const code = stripCommentsAndStrings(text);
    if (code.length !== text.length) return text;
    const edits = [];
    for (const match of code.matchAll(/\bMATCH\s*\(/gi)) {
        let depth = 0;
        let end = match.index;
        for (; end < code.length; end++) {
            if (code[end] === '(') depth++;
            else if (code[end] === ')' && --depth === 0) break;
        }
        edits.push([match.index, end + 1, '1=1']);
    }
    for (const match of code.matchAll(/\$(?=(?:node|edge|from|to)_id\b)/gi)) edits.push([match.index, match.index + 1, '_']);
    // FOR XML PATH is something else: here the two words follow each other.
    for (const match of code.matchAll(/\bFOR\s+PATH\b/gi)) edits.push([match.index, match.index + match[0].length, '']);
    for (const match of code.matchAll(/\bGRAPH\s+PATH\b/gi)) edits.push([match.index, match.index + match[0].length, 'ORDER BY 1']);
    let out = text;
    for (const [start, end, replacement] of edits) out = out.slice(0, start) + pad(out.slice(start, end), replacement) + out.slice(end);
    return out;
}

module.exports = { readableGraph };
