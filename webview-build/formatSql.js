/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const { format } = require('sql-formatter');
const { endOfComment } = require('../database/sqlComment');

// === Formatting a T-SQL script ===
//
// sql-formatter knows T-SQL but not SSMS's GO separator (not real T-SQL): the
// script is cut on the lone GO lines, each batch is formatted on its own, and
// the GO lines are put back untouched.

const GO_LINE_RE = /^[ \t]*go[ \t]*(\d+)?[ \t]*(--.*)?\r?$/i;

// The comments of several lines: where they are, and the column they start at.
function blockComments(sql, tabWidth) {
    const found = [];
    const width = text => [...text].reduce((sum, ch) => (ch === '\t' ? sum - (sum % tabWidth) + tabWidth : sum + 1), 0);
    for (let i = 0; i < sql.length; i++) {
        const ch = sql[i];
        if (ch === '-' && sql[i + 1] === '-') {
            const end = sql.indexOf('\n', i);
            if (end === -1) break;
            i = end;
        } else if (ch === "'" || ch === '"' || ch === '[') {
            const close = ch === '[' ? ']' : ch;
            for (i++; i < sql.length; i++) {
                if (sql[i] !== close) continue;
                if (sql[i + 1] !== close) break;
                i++;
            }
        } else if (ch === '/' && sql[i + 1] === '*') {
            const end = endOfComment(sql, i);
            const text = sql.slice(i, end);
            if (text.includes('\n')) found.push({ start: i, end, text, column: width(sql.slice(sql.lastIndexOf('\n', i) + 1, i)) });
            i = end - 1;
        }
    }
    return found;
}

// sql-formatter puts every line of a comment at the same column: a list, a drawing or commented out
// code loses its shape. The comment is put back as it was written, moved as a whole.
function keepComments(source, formatted, tabWidth, useTabs) {
    const before = blockComments(source, tabWidth);
    const after = blockComments(formatted, tabWidth);
    const words = text => text.replace(/\s+/g, ' ');
    if (before.length !== after.length || before.some((comment, i) => words(comment.text) !== words(after[i].text))) return formatted;
    let out = '';
    let at = 0;
    after.forEach((comment, i) => {
        const shift = comment.column - before[i].column;
        const lines = before[i].text.replace(/\r/g, '').split('\n').map((line, n) => {
            if (n === 0 || shift === 0 || line.trim() === '') return line;
            const blank = /^[ \t]*/.exec(line)[0];
            const column = Math.max(0, [...blank].reduce((sum, ch) => (ch === '\t' ? sum - (sum % tabWidth) + tabWidth : sum + 1), 0) + shift);
            return (useTabs ? '\t'.repeat(Math.floor(column / tabWidth)) + ' '.repeat(column % tabWidth) : ' '.repeat(column)) + line.slice(blank.length);
        });
        out += formatted.slice(at, comment.start) + lines.join('\n');
        at = comment.end;
    });
    return out + formatted.slice(at);
}

// Returns the formatted text, or null when a batch cannot be parsed (the
// caller leaves the text as it is).
function formatSqlScript(text, options = {}) {
    const lines = String(text).split('\n');
    const out = [];
    let batch = [];
    const flush = () => {
        const source = batch.join('\n');
        batch = [];
        if (source.trim() === '') { out.push(source); return true; }
        const tabWidth = Number.isInteger(options.tabWidth) && options.tabWidth > 0 ? options.tabWidth : 4;
        try {
            out.push(keepComments(source, format(source, {
                language: 'tsql',
                tabWidth,
                keywordCase: options.keywordCase === 'lower' ? 'lower' : 'upper',
                useTabs: options.useTabs === true,
                linesBetweenQueries: Number.isInteger(options.linesBetweenQueries) && options.linesBetweenQueries >= 0 ? options.linesBetweenQueries : 1
            }), tabWidth, options.useTabs === true));
            return true;
        } catch {
            return false;
        }
    };
    // A GO inside a comment does not end a batch.
    const inComment = new Set();
    for (const comment of blockComments(String(text), 4)) {
        const first = String(text).slice(0, comment.start).split('\n').length;
        for (let n = first; n < first + comment.text.split('\n').length - 1; n++) inComment.add(n);
    }
    for (const [number, line] of lines.entries()) {
        if (!inComment.has(number) && GO_LINE_RE.test(line)) {
            if (!flush()) return null;
            out.push(line.replace(/\r$/, ''));
        } else {
            batch.push(line);
        }
    }
    if (!flush()) return null;
    return out.join('\n');
}

module.exports = { formatSqlScript };
