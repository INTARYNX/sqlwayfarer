'use strict';

// === Schema changes in a script ============================================
// Best-effort detection of the statements that create, alter or drop an
// object or a database, so the panels that list objects (instance tree,
// Explorer, autocompletion) can be told the schema may have changed after a
// query ran. Comments and string literals are ignored; DDL written as the
// literal of EXEC(...) / sp_executesql N'...' is found too. Not a parser.

const { stripCommentsAndStrings } = require('./QueryRiskAnalyzer');

const SCHEMA_OBJECTS = [
    'table', 'view', 'procedure', 'proc', 'function', 'trigger', 'index', 'schema', 'database', 'type',
    'sequence', 'synonym', 'user', 'login', 'role', 'assembly', 'statistics', 'partition', 'server',
    'message', 'endpoint', 'queue', 'route', 'application', 'credential', 'certificate', 'contract',
    'event', 'master', 'remote', 'resource', 'rule', 'service', 'symmetric', 'asymmetric', 'workload', 'audit'
].join('|');

// CREATE OR ALTER ..., CREATE UNIQUE INDEX ..., ALTER TABLE ..., DROP VIEW ...
const KEYWORD_DDL = new RegExp(
    '\\b(?:create(?:\\s+or\\s+alter)?|alter|drop)\\s+(?:\\w+\\s+){0,3}(?:' + SCHEMA_OBJECTS + ')\\b',
    'i'
);

// A temporary object: #t, ##t or tempdb..#t.
const TEMP = '(?:tempdb\\s*\\.\\s*\\w*\\s*\\.\\s*)?#[\\w#$@]*(?![\\w#$@])';
// Statements on temporary objects only: nothing that is listed changes.
const TEMP_DDL = [
    // CREATE TABLE #t, DROP TABLE IF EXISTS #a, #b
    new RegExp(`\\b(?:create(?:\\s+or\\s+alter)?|alter|drop)\\s+(?:table|procedure|proc)\\s+(?:if\\s+exists\\s+)?(?:${TEMP}\\s*,\\s*)*${TEMP}(?!\\s*,)`, 'gi'),
    // CREATE INDEX ix ON #t, DROP STATISTICS ... ON #t
    new RegExp(`\\b(?:create|alter|drop)\\s+(?:(?:unique|clustered|nonclustered|columnstore|primary|xml|spatial)\\s+){0,3}(?:index|statistics)\\s+(?:if\\s+exists\\s+)?(?:\\w+\\s+)?on\\s+${TEMP}`, 'gi')
];

// SELECT ... INTO a real table. The INTO is the SELECT's own: no other
// statement, nor an OUTPUT clause, starts in between.
const SELECT_INTO = new RegExp(
    '\\bselect\\b(?:(?!\\b(?:insert|update|delete|merge|fetch|output|values|set|declare|exec|execute|print|return|while|waitfor|raiserror|throw|truncate|create|alter|drop)\\b)[^;])*?' +
    `\\binto\\s+(?!${TEMP})(?=[\\w])`,
    'i'
);
const RENAME_CALL = /\b(?:sp_rename|sp_renameobject)\b/i;
const DYNAMIC_LITERAL = /\b(?:exec(?:ute)?\s*\(\s*|sp_executesql\s+)N?'((?:[^']|'')*)'/gi;
const MAX_DYNAMIC_DEPTH = 2;

// What tells that the change may be in another database than the one the query
// runs on: database statements, USE, and three-part object names.
const DATABASE_DDL = /\b(?:create|alter|drop)\s+database\b|\bsp_renamedb\b/i;
const USE_STATEMENT = /\buse\s+(?!hint\b|plan\b)[\w#]/i;
const THREE_PART = /\b(?:table|view|procedure|proc|function|trigger|synonym|into|on)\s+\w+\s*\.\s*\w*\s*\.\s*\w/i;

// Delimited identifiers as a plain word (a temporary name keeps its #), so a
// name cannot read as a keyword.
function plainNames(text) {
    return text.replace(/\[[^\]]*\]|"[^"]*"/g, name => (name[1] === '#' ? ' #x ' : ' x '));
}

function scan(sql, depth) {
    const named = plainNames(stripCommentsAndStrings(sql));
    const text = TEMP_DDL.reduce((rest, statement) => rest.replace(statement, ' '), named);
    const found = {
        changed: KEYWORD_DDL.test(text) || RENAME_CALL.test(text) || SELECT_INTO.test(text),
        elsewhere: DATABASE_DDL.test(text) || USE_STATEMENT.test(text) || THREE_PART.test(text)
    };
    if (depth >= MAX_DYNAMIC_DEPTH) return found;
    const withLiterals = stripCommentsAndStrings(sql, true);
    for (const match of withLiterals.matchAll(DYNAMIC_LITERAL)) {
        const inner = scan(match[1].replace(/''/g, "'"), depth + 1);
        found.changed = found.changed || inner.changed;
        found.elsewhere = found.elsewhere || inner.elsewhere;
    }
    return found;
}

// What running the script may change: null (no object), 'database' (objects of
// the database it runs on) or 'instance' (databases, or objects of another one).
function schemaChangeScope(sql) {
    const found = scan(String(sql == null ? '' : sql), 0);
    if (!found.changed) return null;
    return found.elsewhere ? 'instance' : 'database';
}

module.exports = { schemaChangeScope };
