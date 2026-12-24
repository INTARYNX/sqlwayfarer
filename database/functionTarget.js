'use strict';

// === UPDATE, DELETE, INSERT and MERGE on an inline function =================
// UPDATE dbo.fn_Orders(@p) SET ... writes the tables behind the function. The grammar does not
// know the arguments there, and loses the rest of the code: they are replaced with spaces, so that
// the target reads as the one of a view and every position stays the same.

const { stripCommentsAndStrings } = require('./QueryRiskAnalyzer');

const PART = '(?:\\[(?:[^\\]]|\\]\\])*\\]|"[^"]*"|[\\p{L}_#][\\p{L}\\p{N}_@#$]*)';
const TARGET = `\\b(UPDATE|DELETE(?:\\s+FROM)?|INSERT(?:\\s+INTO)?|MERGE(?:\\s+INTO)?)\\s+(?:TOP\\s*\\([^()]*\\)\\s*(?:PERCENT\\s+)?(?:FROM\\s+|INTO\\s+)?)?(${PART}(?:\\s*\\.\\s*(?:${PART})?)*)\\s*\\(`;
// What follows these verbs and opens a parenthesis without being a name.
const NOT_A_NAME = /^(?:TOP|EXEC|EXECUTE|VALUES|JOIN|OPENQUERY|OPENROWSET|OPENDATASOURCE|OPENJSON|OPENXML|AS|IN|OUTPUT|SELECT|DEFAULT|FROM|INTO|SET|WHERE|WITH|IF|WHILE|ON|AND|OR|NOT)$/i;
// (a, [b], "c"): the columns of an INSERT.
const COLUMNS = new RegExp(`^\\s*${PART}(?:\\s*,\\s*${PART})*\\s*$`, 'u');

function closing(code, open) {
    let depth = 0;
    for (let i = open; i < code.length; i++) {
        if (code[i] === '(') depth++;
        else if (code[i] === ')' && --depth === 0) return i;
    }
    return -1;
}

function readableTargets(sql) {
    const text = String(sql || '');
    if (!/\b(?:UPDATE|DELETE|INSERT|MERGE)\b/i.test(text)) return text;
    // Neither a comment nor what is between quotes is code. Same places, same length.
    const code = stripCommentsAndStrings(text);
    if (code.length !== text.length) return text;
    let out = text;
    for (const match of code.matchAll(new RegExp(TARGET, 'giu'))) {
        if (NOT_A_NAME.test(match[2].trim())) continue;
        const open = match.index + match[0].length - 1;
        const end = closing(code, open);
        if (end < 0) continue;
        if (/^INSERT/i.test(match[1])) {
            const list = text.slice(open + 1, end);
            // fn(1) (a, b): two lists. Or one, that is not made of columns.
            if (COLUMNS.test(list) && !/^\s*\(\s*(?!SELECT\b)/i.test(code.slice(end + 1))) continue;
        }
        out = out.slice(0, open) + out.slice(open, end + 1).replace(/[^\r\n]/g, ' ') + out.slice(end + 1);
    }
    return out;
}

module.exports = { readableTargets };
