'use strict';

// === The passwords written in SQL ===========================================
// A best effort on the text: what a value is given to says it is a secret. Used on what leaves the
// computer (the code Claude reads) and on what stays on it (the history of the queries).

const WORD = '(?:password|passwd|pwd|passphrase|passwort|kennwort|mdp|mot[_ -]?de[_ -]?passe|contrase(?:n|ñ)a|senha|secret|api_?key|access_?key|account_?key|token)';
const LITERAL = "N?'(?:[^']|'')+'";

const IN_STATEMENTS = [
    // CREATE LOGIN x WITH PASSWORD = 'x', OLD_PASSWORD = 'y', SECRET = 'z'
    [new RegExp(`((?<![@\\w])(?:old_)?(?:password|secret)\\s*=\\s*)${LITERAL}`, 'gi'), "$1'***'"],
    // Password=x; in a connection string
    [new RegExp(`(${WORD}\\s*=\\s*)(?!N?')[^\\s;'",)@]+(?=\\s*[;'"])`, 'gi'), '$1***'],
    [new RegExp(`((?:EN|DE)CRYPTBYPASSPHRASE\\s*\\(\\s*|PWDENCRYPT\\s*\\(\\s*|PWDCOMPARE\\s*\\(\\s*)${LITERAL}`, 'gi'), "$1'***'"],
    // sp_addlogin 'name', 'password'; sp_password 'old', 'new'; the last one of sp_addlinkedsrvlogin
    [new RegExp(`(\\bsp_(?:addlogin|setapprole|addapprole)\\s+${LITERAL}\\s*,\\s*)${LITERAL}`, 'gi'), "$1'***'"],
    [new RegExp(`(\\bsp_password\\s+)(?:${LITERAL}|NULL)\\s*,\\s*${LITERAL}`, 'gi'), "$1'***', '***'"],
    [new RegExp(`(\\bsp_addlinkedsrvlogin\\s+(?:(?:${LITERAL}|\\w+)\\s*,\\s*){4})${LITERAL}`, 'gi'), "$1'***'"],
    // OPENROWSET('SQLNCLI', 'server'; 'sa'; 'password', ...)
    [/('(?:[^']|'')*'\s*;\s*'(?:[^']|'')*'\s*;\s*)'(?:[^']|'')+'/g, "$1'***'"]
];
const ANYWHERE = [
    // @password = N'x', DECLARE @pwd varchar(20) = 'x', WHERE UTI_MDP <> 'x', LIKE 'x'
    [new RegExp(`(${WORD}\\w*\\]?(?:\\s+\\w+(?:\\s*\\([^)]*\\))?)?\\s*(?:=|<>|!=|\\bLIKE\\b)\\s*)${LITERAL}`, 'gi'), "$1'***'"],
    // -- password: x      "password": "x"
    [new RegExp(`(${WORD}\\w*"\\s*:\\s*)"[^"]*"`, 'gi'), '$1"***"'],
    [new RegExp(`(${WORD}\\s*:\\s*)[^\\s'",;]+`, 'gi'), '$1***']
];

const apply = (rules, text) => rules.reduce((result, [pattern, by]) => result.replace(pattern, by), String(text));

// The parts of a list in parentheses, at its own level: [start, end] of each one.
function listParts(text, open) {
    const parts = [];
    let depth = 0;
    let start = open + 1;
    for (let i = open; i < text.length; i++) {
        const char = text[i];
        if (char === "'") { i = text.indexOf("'", i + 1); if (i < 0) return null; continue; }
        if (char === '(') depth++;
        else if (char === ')' && --depth === 0) return { parts: [...parts, [start, i]], end: i + 1 };
        else if (char === ',' && depth === 1) { parts.push([start, i]); start = i + 1; }
    }
    return null;
}

// INSERT T (Login, Pwd) VALUES ('x', 'secret'), ('y', 'other')
function maskInserts(text) {
    const secret = new RegExp(WORD, 'i');
    const cuts = [];
    for (const match of text.matchAll(/\bINSERT\s+(?:INTO\s+)?[^\s(]+\s*\(/gi)) {
        const columns = listParts(text, match.index + match[0].length - 1);
        if (!columns) continue;
        const places = columns.parts.map(([from, to], index) => (secret.test(text.slice(from, to)) ? index : -1)).filter(index => index >= 0);
        if (!places.length) continue;
        const values = /^\s*VALUES\s*/i.exec(text.slice(columns.end));
        let at = values ? columns.end + values[0].length : -1;
        while (at >= 0 && text[at] === '(') {
            const row = listParts(text, at);
            if (!row) break;
            for (const place of places) {
                const [from, to] = row.parts[place] || [0, 0];
                if (/^\s*N?'[\s\S]+'\s*$/i.test(text.slice(from, to))) cuts.push([from, to]);
            }
            const next = /^\s*,\s*/.exec(text.slice(row.end));
            at = next ? row.end + next[0].length : -1;
        }
    }
    return cuts.reduceRight((result, [from, to]) => `${result.slice(0, from)}${/^\s*/.exec(result.slice(from, to))[0]}'***'${result.slice(to)}`, text);
}

// Everything that looks like a password.
const maskSecrets = text => maskInserts(apply(ANYWHERE, apply(IN_STATEMENTS, text)));

// Only what the statement itself calls a password (CREATE LOGIN, a connection string...): the rest of
// a query of the history has to run again as it was.
const maskStatementSecrets = text => apply(IN_STATEMENTS, text);

module.exports = { maskSecrets, maskStatementSecrets };
