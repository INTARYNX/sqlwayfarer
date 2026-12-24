/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const { PlanEvidence } = require('./planEvidence');
const { splitBatches } = require('./sqlBatches');
const { bracketIdentifier } = require('./sqlIdentifier');

// === Running a procedure to see what it really does ===
//
// The call is run on a connection of its own, in a transaction that is rolled back, with the
// actual plans on (see planEvidence.js). It is a real execution: what a transaction does not
// hold stays (identity values, a job, another server), and code that ends the transaction
// itself can keep some of its changes. `cautions` looks for that in the code before the run,
// and a marker row tells after it whether our transaction was still ours.

const TIMEOUT_MS = 5 * 60 * 1000;
// Each statement of a loop sends its plan.
const MAX_PLANS = 10000;
const PLAN_COLUMN = 'Microsoft SQL Server 2005 XML Showplan';

// The code the call can reach: the module, what it references, the triggers of the tables.
const REACHABLE_SQL = `
    DECLARE @seen TABLE (id int PRIMARY KEY);
    INSERT @seen SELECT OBJECT_ID(@name) WHERE OBJECT_ID(@name) IS NOT NULL;
    DECLARE @added int = 1, @round int = 0;
    WHILE @added > 0 AND @round < 30
    BEGIN
        INSERT @seen
        SELECT DISTINCT d.referenced_id FROM sys.sql_expression_dependencies d JOIN @seen s ON s.id = d.referencing_id
        WHERE d.referenced_id IS NOT NULL AND d.referenced_class = 1 AND NOT EXISTS (SELECT 1 FROM @seen x WHERE x.id = d.referenced_id);
        SET @added = @@ROWCOUNT;
        INSERT @seen
        SELECT t.object_id FROM sys.triggers t JOIN @seen s ON s.id = t.parent_id
        WHERE t.is_disabled = 0 AND NOT EXISTS (SELECT 1 FROM @seen x WHERE x.id = t.object_id);
        SET @added += @@ROWCOUNT;
        SET @round += 1;
    END;
    SELECT o.object_id AS id, SCHEMA_NAME(o.schema_id) + '.' + o.name AS name, m.definition
    FROM @seen s JOIN sys.objects o ON o.object_id = s.id JOIN sys.sql_modules m ON m.object_id = s.id;`;

const CAUTIONS = [
    { kind: 'transaction', pattern: /\b(COMMIT|ROLLBACK)\b/i },
    { kind: 'outside', pattern: /\b(xp_cmdshell|sp_OACreate|sp_invoke_external_rest_endpoint|OPENQUERY|OPENROWSET|OPENDATASOURCE)\b|\)\s*AT\s+\[?\w/i },
    { kind: 'job', pattern: /\bsp_start_job\b/i }
];
// The number given to a statement whose text is in several modules.
const SEVERAL_MODULES = -2;

const withoutComments = text => String(text || '').replace(/'(?:[^']|'')*'|--[^\r\n]*|\/\*[\s\S]*?\*\//g, match => (match[0] === "'" ? match : ' '));

class ExecutionProof {
    // `connection` gives the connection the schema is read from (a ConnectionRouter), and
    // `parser` the statements of a definition (BabelfishSqlParser.statements).
    constructor(connection, parser) {
        this._connection = connection;
        this._parser = parser;
    }

    async _reachable(database, objectName) {
        return (await this._connection.executeQueryInDatabase(database, REACHABLE_SQL, { name: objectName })).recordset;
    }

    // Before SQL Server 2022, a plan does not say which module its statement is from: it is the
    // one the text is written in. Not in a string or a comment, where it can be dynamic SQL.
    static locator(modules) {
        const codes = modules.filter(m => m.definition).map(({ id, definition }) => ({
            id, definition, hidden: definition.replace(/'(?:[^']|'')*'|--[^\r\n]*|\/\*[\s\S]*?\*\//g, match => '\0'.repeat(match.length))
        }));
        const known = new Map();
        return text => {
            if (!known.has(text)) {
                const holds = ({ definition, hidden }) => {
                    for (let at = definition.indexOf(text); text && at >= 0; at = definition.indexOf(text, at + 1)) if (hidden[at] !== '\0') return true;
                    return false;
                };
                const found = codes.filter(holds);
                known.set(text, found.length === 1 ? found[0].id : found.length ? SEVERAL_MODULES : 0);
            }
            return known.get(text);
        };
    }

    // What could outlive the rollback, with the modules it was seen in: [{ kind, modules }].
    async cautions(database, objectName) {
        const found = new Map();
        for (const { name, definition } of await this._reachable(database, objectName)) {
            for (const { kind } of ExecutionProof.cautionsOf(definition)) found.set(kind, [...(found.get(kind) || []), name]);
        }
        return [...found].map(([kind, modules]) => ({ kind, modules }));
    }

    // The kinds of caution of a text. A word in a string counts: it can be dynamic SQL.
    static cautionsOf(text) {
        const code = withoutComments(text);
        return CAUTIONS.filter(({ pattern }) => pattern.test(code)).map(({ kind }) => ({ kind }));
    }

    // Runs the call. Resolves with what was seen, even when the call failed part way:
    // { evidence, modules, errors, messages, results, durationMs, stopped, kept }.
    // `objectName` is what the call is about.
    async run(database, call, { objectName = null, signal = null, onProgress = () => {} } = {}) {
        const batches = splitBatches(call);
        if (batches.length !== 1 || batches[0].repeat !== 1) throw new Error(batches.length ? 'Only one batch can be run here: remove GO.' : 'Type the call to run.');
        const reachable = objectName ? await this._reachable(database, objectName) : [];
        const connection = await this._connection.acquireConnection();
        const batch = text => connection.createRequest().batch(text);
        const evidence = new PlanEvidence(ExecutionProof.locator(reachable));
        const outcome = { errors: [], messages: [], results: { sets: 0, rows: 0 }, stopped: null, kept: 'no' };
        const startedAt = Date.now();
        let truncated = [];
        try {
            await batch(`USE ${bracketIdentifier(database)};`);
            // The marker is written in our transaction: it is there at the end if that
            // transaction still is, and after the rollback only if something was committed.
            await batch('CREATE TABLE #sqlwayfarer_marker (n int);');
            await batch('BEGIN TRANSACTION; INSERT #sqlwayfarer_marker VALUES (1);');
            // Code that rolls back goes on in a new transaction, not in none.
            await batch('SET IMPLICIT_TRANSACTIONS ON;');
            await batch('SET STATISTICS XML ON;');
            await this._stream(connection, batches[0].sql, evidence, outcome, signal, onProgress);
            await batch('SET STATISTICS XML OFF;');
            const { recordset: [{ marked }] } = await batch('SELECT COUNT(*) AS marked FROM #sqlwayfarer_marker;');
            truncated = await this._truncated(batch);
            await batch('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION; SET IMPLICIT_TRANSACTIONS OFF;');
            const { recordset: [{ left }] } = await batch('SELECT COUNT(*) AS [left] FROM #sqlwayfarer_marker;');
            outcome.kept = left > 0 ? 'yes' : marked > 0 ? 'no' : 'maybe';
        } finally {
            // Its settings are not those of the others: never given back to the pool. Closing
            // it also rolls back what a failure left open.
            connection.discard();
        }
        const found = evidence.toJSON();
        return { ...outcome, durationMs: Date.now() - startedAt, evidence: found, truncated, modules: await this._modules(database, found) };
    }

    async _stream(connection, sql, evidence, outcome, signal, onProgress) {
        const request = connection.createRequest();
        request.stream = true;
        request.arrayRowMode = true;
        const stop = reason => {
            if (outcome.stopped) return;
            outcome.stopped = reason;
            try { request.cancel(); } catch { /* it is over */ }
        };
        let isPlan = false;
        request.on('recordset', columns => {
            const names = Array.isArray(columns) ? columns.map(c => c.name) : Object.keys(columns);
            isPlan = names.length === 1 && names[0] === PLAN_COLUMN;
            if (!isPlan) outcome.results.sets++;
        });
        request.on('row', row => {
            if (!isPlan) { outcome.results.rows++; return; }
            if (outcome.stopped) return;
            evidence.add(row[0]);
            if (evidence.plans % 100 === 0) onProgress(evidence.plans);
            if (evidence.plans >= MAX_PLANS) stop('plans');
        });
        request.on('info', info => { if (info && info.message && outcome.messages.length < 200) outcome.messages.push(info.message); });
        const failed = error => { if (!outcome.stopped && !outcome.errors.includes(error.message)) outcome.errors.push(error.message); };
        request.on('error', failed);
        const timer = setTimeout(() => stop('timeout'), TIMEOUT_MS);
        const cancel = () => stop('cancelled');
        if (signal) signal.addEventListener('abort', cancel, { once: true });
        try {
            if (signal && signal.aborted) { outcome.stopped = 'cancelled'; return; }
            await request.batch(sql);
        } catch (error) {
            failed(error);
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', cancel);
        }
    }

    // TRUNCATE has no plan, but it keeps the table locked as an ALTER does until the end of
    // the transaction. The view needs VIEW SERVER STATE: null when it cannot be read.
    async _truncated(batch) {
        try {
            const { recordset } = await batch(`SELECT DISTINCT DB_NAME() AS [database], SCHEMA_NAME(o.schema_id) AS [schema], o.name
                FROM sys.dm_tran_locks l JOIN sys.objects o ON o.object_id = l.resource_associated_entity_id
                WHERE l.request_session_id = @@SPID AND l.resource_type = 'OBJECT' AND l.request_mode = 'Sch-M'
                  AND l.resource_database_id = DB_ID() AND o.type = 'U';`);
            return recordset;
        } catch {
            return null;
        }
    }

    // === The code that ran, with what each statement did ===

    async _modules(database, { statements }) {
        const ids = [...new Set(statements.map(s => s.moduleId).filter(id => id > 0))];
        const known = new Map();
        if (ids.length) {
            const { recordset } = await this._connection.executeQueryInDatabase(database, `
                SELECT o.object_id AS id, SCHEMA_NAME(o.schema_id) + '.' + o.name AS name, o.type, m.definition
                FROM sys.objects o LEFT JOIN sys.sql_modules m ON m.object_id = o.object_id WHERE o.object_id IN (${ids.map(Number).join(',')});`);
            for (const row of recordset) known.set(row.id, row);
        }
        const modules = new Map();
        for (const statement of statements) {
            const module = known.get(statement.moduleId);
            // The number of an object of another database can be the one of an object of this one.
            const isIts = module && (!module.definition || module.definition.includes(statement.text));
            const id = isIts ? module.id : statement.moduleId > 0 ? -1 : statement.moduleId;
            if (!modules.has(id)) {
                modules.set(id, {
                    id, name: isIts ? module.name : id === SEVERAL_MODULES ? 'Written in several modules' : id ? 'Another database' : 'Dynamic SQL and the call itself',
                    type: isIts ? module.type.trim() : null, definition: (isIts && module.definition) || null, statements: []
                });
            }
            modules.get(id).statements.push(statement);
        }
        return [...modules.values()].map(module => ({
            ...module, statements: ExecutionProof.place(module.definition, module.statements),
            notRun: ExecutionProof.notRun(module.definition, module.statements, this._parser)
        }));
    }

    // Where each statement is in the definition. One that is written several times is only
    // placed when all of its copies ran, in the order they were compiled.
    static place(definition, statements) {
        if (!definition) return statements.map(s => ({ ...s, start: -1, line: 0, unsure: false }));
        const lineAt = offset => definition.slice(0, offset).split('\n').length;
        const byText = new Map();
        for (const s of statements) byText.set(s.text, [...(byText.get(s.text) || []), s]);
        const placed = [];
        for (const [text, copies] of byText) {
            const offsets = [];
            for (let at = definition.indexOf(text); text && at >= 0; at = definition.indexOf(text, at + text.length)) offsets.push(at);
            copies.sort((a, b) => a.order - b.order).forEach((s, i) => {
                const start = offsets.length ? offsets[Math.min(i, offsets.length - 1)] : -1;
                placed.push({ ...s, start, line: start < 0 ? 0 : lineAt(start), unsure: offsets.length !== copies.length });
            });
        }
        return placed.sort((a, b) => a.start - b.start);
    }

    // The statements that read or write data and gave no plan: [{ start, end, line }]. A text
    // written several times, of which only some ran, is not in it: which one is not known.
    static notRun(definition, statements, parser) {
        if (!definition || !parser) return [];
        const placed = ExecutionProof.place(definition, statements);
        const unsure = new Set(placed.filter(s => s.unsure).map(s => s.text));
        return (parser.statements(definition) || []).filter(({ start, end }) => {
            const text = definition.slice(start, end);
            if ([...unsure].some(u => text.includes(u) || u.includes(text))) return false;
            return !placed.some(s => s.start >= 0 && s.start < end && s.start + s.text.length > start);
        });
    }
}

module.exports = ExecutionProof;
