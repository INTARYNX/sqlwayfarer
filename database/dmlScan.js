'use strict';

// === The UPDATE and DELETE statements of a script ===========================
// Asked before every execution, so it has to answer at once: the full grammar takes seconds on a
// procedure of 30 KB, and minutes on a script of a megabyte. This reads the words once, and gave the
// answer of the grammar on the thousand modules it was compared with (test/dmlScan.test.js).

const WORDS = /(?<=\n|^)[ \t]*GO[ \t]*(?:\d+[ \t]*)?(?=\r?\n|$)|[\p{L}\p{N}_@#$]+|\[(?:[^\]]|\]\])*\]|"(?:[^"]|"")*"|[();,.]/giu;
// The words that begin another statement: a script without semicolons has nothing else.
const STARTS = new Set(('select insert update delete merge declare if else while begin end exec execute print return raiserror throw truncate drop create alter '
    + 'waitfor fetch open close deallocate commit rollback save break continue goto use grant revoke deny').split(' '));
// What stands before a verb that is not a statement: t.Update, FOR UPDATE, GRANT DELETE, THEN DELETE...
const NOT_AFTER = new Set(['.', 'for', 'after', 'of', 'grant', 'revoke', 'deny', 'then', 'instead']);

function isStatement(words, at) {
    const verb = words[at].text;
    if (verb !== 'update' && verb !== 'delete') return false;
    const before = at > 0 ? words[at - 1].text : '';
    const after = at + 1 < words.length ? words[at + 1].text : '';
    if (NOT_AFTER.has(before)) return false;
    // AFTER INSERT, DELETE AS ... and GRANT SELECT, DELETE ON ...
    if (['as', 'not', 'with', 'on', 'for'].includes(after)) return false;
    // ON DELETE CASCADE is a clause; SET NOCOUNT ON DELETE dbo.T is two statements.
    if (before === 'on' && ['cascade', 'no', 'set'].includes(after)) return false;
    return !['(', ')', ',', '.', ''].includes(after) && !(verb === 'update' && after === 'statistics');
}

// The table a target stands for: UPDATE t ... FROM dbo.Task AS t writes dbo.Task.
function behindAlias(name, body) {
    if (!name || /[.#@]/.test(name)) return name;
    const wanted = name.replace(/[[\]"]/g, '').toLowerCase();
    const part = '(?:\\[(?:[^\\]]|\\]\\])*\\]|"[^"]*"|[\\p{L}_@#][\\p{L}\\p{N}_@#$]*)';
    const source = new RegExp(`(?:\\bfrom|\\bjoin|\\bapply|,)\\s*(${part}(?:\\s*\\.\\s*(?:${part})?)*)\\s*(?:\\([^()]*\\)\\s*)?(?<=[\\s\\])"])(?:as\\s+)?(${part})`, 'giu');
    for (const match of body.matchAll(source)) {
        if (match[2].replace(/[[\]"]/g, '').toLowerCase() === wanted) return match[1].replace(/\s*\.\s*/g, '.');
    }
    return name;
}

/**
 * @param {string} code a script whose comments and strings were blanked
 * @returns {{verb: string, body: string, where: boolean, table: string|null}[]} body: what follows the verb
 */
function dmlStatements(code) {
    const words = [...code.matchAll(WORDS)].map(match => ({ text: match[0].trim().toLowerCase(), start: match.index, end: match.index + match[0].length, line: /^\s*go\b[^.]*$/i.test(match[0]) }));
    const found = [];
    for (let at = 0; at < words.length; at++) {
        if (!isStatement(words, at)) continue;
        let depth = 0;
        let cases = 0;
        let where = false;
        let end = code.length;
        for (let i = at + 1; i < words.length; i++) {
            const word = words[i].text;
            if (word === '(') { depth++; continue; }
            if (word === ')' && depth > 0) { depth--; continue; }
            if (word === ')' || word === ';' || (words[i].line && depth === 0)) { if (word !== ';' || depth === 0) { end = words[i].start; break; } continue; }
            if (depth > 0 || words[i - 1].text === '.') continue;
            if (word === 'case') cases++;
            else if (word === 'end' && cases > 0) cases--;
            else if (word === 'where') where = true;
            else if (cases === 0 && STARTS.has(word) && !(word === 'merge' && words[i + 1] && words[i + 1].text === 'join')) { end = words[i].start; break; }
        }
        const body = code.slice(words[at].end, end);
        const target = /^\s*(?:top\s*(?:\([^()]*\)|\d+)\s*(?:percent\s+)?)?(?:from\s+)?((?:\[(?:[^\]]|\]\])*\]|"[^"]*"|[^\s(;["]+)+)/i.exec(body);
        found.push({ verb: words[at].text.toUpperCase(), body, where, table: target ? behindAlias(target[1], body) : null });
    }
    return found;
}

module.exports = { dmlStatements };
