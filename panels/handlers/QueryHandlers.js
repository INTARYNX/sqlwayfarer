'use strict';

const vscode = require('vscode');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { bracketIdentifier } = require('../../database/sqlIdentifier');
const { decodePlanBuffer, parsePlanFile, MAX_PLAN_FILE_BYTES } = require('../../database/planFile');
const { describeColumn } = require('../../database/columnTypes');
const { cellValue } = require('../../database/exactValues');
const { uniqueColumnKeys } = require('../../database/resultColumns');
const { endOfComment } = require('../../database/sqlComment');
const { maskStatementSecrets } = require('../../database/secrets');
const { splitBatches } = require('../../database/sqlBatches');
const { prepareSqlcmd } = require('../../database/sqlcmd');
const { QuerySession } = require('../../database/QuerySession');
const { schemaChangeScope } = require('../../database/schemaChange');
const { readMigrating } = require('../../storage/migrateState');
const { buildSessionSetSql } = require('../../database/sessionOptions');

const HISTORY_KEY = 'sqlwayfarer.queryHistory';
const HISTORY_LIMIT = 50;
const HISTORY_DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_MAX_ROWS = 1000;
// "Unlimited" still needs a ceiling - without one, a multi-million-row SELECT
// accumulates entirely in the extension host (and then in one postMessage to
// the webview), risking an OOM that kills every open tab.
const UNLIMITED_SAFETY_CAP = 200000;
// Query tabs that may hold a connection at the same time. The pool is larger
// (POOL_MAX of ConnectionManager), so the Explorer always finds one.
const MAX_TAB_SESSIONS = 24;

// SQL Server's showplan XML starts with <?xml version="1.0" encoding="utf-16"?>
// and can carry a leading BOM. Both are meaningless once the driver has
// already decoded the column into a JS string, but the webview's DOMParser
// chokes on them (silently producing an empty document, no <ShowPlanXML>
// root, which is what html-query-plan needs) - strip them before sending.
function sanitizePlanXml(xmlText) {
    const text = typeof xmlText === 'string' ? xmlText : String(xmlText);
    return text.replace(/^﻿/, '').replace(/^<\?xml[^>]*\?>\s*/i, '');
}

// T-SQL doesn't require a semicolon between statements, so a line starting
// with one of these also ends whatever came before it - not just a ';' does.
const STATEMENT_LEADER_RE = /^(select|with|insert|update|delete|merge|exec|execute)\b/i;

// Best-effort split of a batch into top-level statements: on ';', and on a
// line break into one of the keywords above, both only outside comments,
// string literals, bracketed identifiers and parentheses (so a subquery or a
// CTE's own body never causes a split). Not a real T-SQL parser - just enough
// to label result sets with the statement that produced them when the counts
// line up 1:1. A statement that itself contains nested newline-led keywords
// at depth 0 (e.g. a CTE followed by its final SELECT) can still be split in
// two; that only costs the label for that batch, never a wrong one, since
// labels are applied solely when the split count matches the recordset count.
function splitTopLevelStatements(sql) {
    const statements = [];
    let current = '';
    let depth = 0;
    let i = 0;
    const n = sql.length;

    const flush = () => {
        if (current.trim()) statements.push(current.trim());
        current = '';
    };

    while (i < n) {
        const ch = sql[i];

        if (ch === '-' && sql[i + 1] === '-') {
            const end = sql.indexOf('\n', i);
            const stop = end === -1 ? n : end + 1;
            current += sql.slice(i, stop);
            i = stop;
            continue;
        }
        if (ch === '/' && sql[i + 1] === '*') {
            const stop = endOfComment(sql, i);
            current += sql.slice(i, stop);
            i = stop;
            continue;
        }
        if (ch === "'") {
            let j = i + 1;
            while (j < n) {
                if (sql[j] === "'") {
                    if (sql[j + 1] === "'") { j += 2; continue; }
                    j += 1;
                    break;
                }
                j++;
            }
            current += sql.slice(i, j);
            i = j;
            continue;
        }
        if (ch === '[') {
            const end = sql.indexOf(']', i + 1);
            const stop = end === -1 ? n : end + 1;
            current += sql.slice(i, stop);
            i = stop;
            continue;
        }
        if (ch === '(') {
            depth++;
            current += ch;
            i++;
            continue;
        }
        if (ch === ')') {
            depth = Math.max(0, depth - 1);
            current += ch;
            i++;
            continue;
        }
        if (ch === ';' && depth === 0) {
            flush();
            i++;
            continue;
        }
        if ((ch === '\n' || ch === '\r') && depth === 0 && current.trim()) {
            const afterWs = sql.slice(i + 1).replace(/^[ \t\r\n]*/, '');
            if (STATEMENT_LEADER_RE.test(afterWs)) {
                flush();
                i++;
                continue;
            }
        }
        current += ch;
        i++;
    }
    flush();
    return statements;
}

class QueryHandlers {
    constructor(postMessage, connectionManager, state, riskAnalyzer = null, getConnectionIdentity = () => null, isProduction = () => false, legacyState = null, getSessionOptions = () => ({})) {
        this._getSessionOptions = getSessionOptions;
        this._post = postMessage;
        this._connectionManager = connectionManager;
        this._state = state;
        // Where the history used to be kept (per folder): read once, then moved.
        this._legacyState = legacyState;
        this._riskAnalyzer = riskAnalyzer;
        // True while the connection of this tab is marked as production.
        this._isProduction = isProduction;
        this._getConnectionIdentity = getConnectionIdentity;
        // One entry per query tab, see _tab().
        this._tabs = new Map();
    }

    // The session and the run state of one query tab, created on first use. Each
    // tab has its own connection, as a query window of SSMS does: a run does
    // not block the other tabs, and a transaction stays on the tab that opened
    // it until it is committed or rolled back (see QuerySession). A caller that
    // names no tab gets tab 0 (the ids of the page start at 1).
    _tab(tabId) {
        const key = tabId ?? 0;
        let tab = this._tabs.get(key);
        if (!tab) {
            tab = {
                id: tabId ?? undefined,
                session: new QuerySession(this._connectionManager),
                request: null,
                cancelReason: null,
                // Set synchronously before the (async) connection acquire, so a
                // second run of the tab arriving during that await is still
                // rejected - `request` alone can't guard that gap.
                executing: false,
                closed: false
            };
            this._tabs.set(key, tab);
        }
        return tab;
    }

    // A message about one tab carries its id, so that the page shows it there.
    _reply(tab, message) {
        this._post(tab.id === undefined ? message : { ...message, tabId: tab.id });
    }

    // The connection of a tab, within the limit of MAX_TAB_SESSIONS.
    async _connectionOf(tab) {
        if (!tab.session.isOpen()
            && [...this._tabs.values()].filter(t => t.session.isOpen()).length >= MAX_TAB_SESSIONS) {
            throw new Error(`${MAX_TAB_SESSIONS} query tabs already hold a connection. Close one of them to run a query here.`);
        }
        const conn = await tab.session.get();
        // The session's SET options follow the sqlwayfarer.query.* settings. They are sent
        // once per physical connection (a reconnected session gets them again), before
        // anything runs on it.
        if (tab.sessionConnection !== conn) {
            tab.sessionConnection = conn;
            const sql = buildSessionSetSql(this._getSessionOptions());
            if (sql) {
                try { await conn.createRequest().batch(sql); } catch { /* the query itself reports the connection error */ }
            }
        }
        return conn;
    }

    // Modal confirmation for destructive statements; overridable in tests.
    async _confirmRisks(risks, production = false) {
        const selection = await vscode.window.showWarningMessage(
            production
                ? 'This is a PRODUCTION connection, and the query contains statements that change it. Execute anyway?'
                : 'This query contains potentially destructive statements. Execute anyway?',
            { modal: true, detail: risks.join('\n') },
            'Execute'
        );
        return selection === 'Execute';
    }

    // actualPlan wraps the batch in SET STATISTICS XML ON/OFF: the query still
    // really executes (destructive statements included - same risk check
    // applies), but each statement gets an extra recordset appended right
    // after its own results, containing that statement's XML showplan with
    // real row counts. Detected by shape (a lone Xml-typed column) rather
    // than trusting column names, which SQL Server doesn't guarantee.
    //
    // A script containing GO batches runs each one as its own separate
    // request, sequentially, on one pinned connection shared across all of
    // them (see acquireConnection()) - so a `USE`, SET option or #temp table
    // from an earlier batch is still visible to a later one, same as SSMS.
    // Results feed into the same shared resultSets/timeline/rowsAffected so
    // the UI sees one continuous result - exactly as if GO were invisible to
    // it. A batch that errors does NOT stop the rest of the script (SSMS
    // itself doesn't either); only a user cancel or a timeout does.
    async handleExecuteQuery(database, query, maxRows, actualPlan = false, tabId, options = {}) {
        const tab = this._tab(tabId);
        if (!database) {
            this._reply(tab, { command: 'queryError', message: 'No database selected.' });
            return;
        }
        if (!query || !query.trim()) {
            this._reply(tab, { command: 'queryError', message: 'Query is empty.' });
            return;
        }
        if (tab.executing) {
            this._reply(tab, { command: 'queryError', message: 'A query is already running. Cancel it first.' });
            return;
        }
        tab.executing = true;

        // SQLCMD mode is opt-in (the toolbar toggle is off by default). When
        // it is on, directives and variables are resolved before the risk
        // check and the batches are split, so what is confirmed and run is the
        // expanded script, not the raw one.
        let sqlToRun = query;
        let sqlcmdPrepared = null;
        if (options.sqlcmdMode) {
            sqlcmdPrepared = await this._prepareSqlcmd(query, options.filePath);
            if (!sqlcmdPrepared.ok) {
                tab.executing = false;
                this._reply(tab, { command: 'queryError', message: this._formatSqlcmdError(sqlcmdPrepared.error) });
                return;
            }
            sqlToRun = sqlcmdPrepared.text;
        }

        if (this._riskAnalyzer) {
            const production = this._isProduction();
            const risks = this._riskAnalyzer.analyze(sqlToRun, { production });
            if (risks.length > 0 && !(await this._confirmRisks(risks, production))) {
                tab.executing = false;
                this._reply(tab, {
                    command: 'queryError',
                    message: `Execution cancelled — potentially destructive statements:\n${risks.join('\n')}`,
                    cancelled: true
                });
                return;
            }
        }

        const batches = sqlcmdPrepared ? sqlcmdPrepared.batches : splitBatches(sqlToRun);
        const origins = sqlcmdPrepared ? sqlcmdPrepared.origins : null;
        if (batches.length === 0) {
            // The whole script was just GO line(s) with no actual SQL around them.
            tab.executing = false;
            this._reply(tab, { command: 'queryError', message: 'Query is empty.' });
            return;
        }

        // 0 is the explicit "Unlimited" choice in the Max rows selector - keep
        // every row up to a safety cap instead of either falling back to the
        // default cap or accumulating truly unbounded memory.
        const rowCap = Number(maxRows) === 0 ? UNLIMITED_SAFETY_CAP
            : Number(maxRows) > 0 ? Number(maxRows) : DEFAULT_MAX_ROWS;
        const startedAt = Date.now();
        const schemaScope = schemaChangeScope(sqlToRun);
        const schemaMessage = { command: 'instanceChanged', database, elsewhere: schemaScope === 'instance' };
        tab.cancelReason = null;

        const resultSets = [];
        // Chronological record of everything the whole script produced - a grid
        // starting or a PRINT/RAISERROR message - in the exact order SQL
        // Server emitted them, across every batch, so the UI can show the real
        // interleaving instead of guessing which message belongs to which grid.
        const timeline = [];
        const rowsAffected = [];
        const planXmls = [];
        const formattedErrors = [];

        // The tab may have been closed while the confirmation was on screen.
        if (tab.closed) return;
        let conn;
        try {
            conn = await this._connectionOf(tab);
        } catch (error) {
            tab.executing = false;
            this._reply(tab, { command: 'queryError', message: error.message });
            return;
        }

        let planOn = false;
        let movedTo = null;
        try {
            // SET STATISTICS XML is a session setting: it is turned on once
            // for the whole script and turned back off when it ends. Turning
            // it on and off around every batch - or every repetition of a
            // "GO N" batch - costs two extra round-trips to the server each
            // time, for nothing.
            if (actualPlan) {
                planOn = true;
                await conn.createRequest().batch('SET STATISTICS XML ON');
            }
            // All GO-separated batches (and GO-N repetitions) share this one
            // pinned connection, exactly like SSMS does for a multi-batch
            // script - otherwise a `USE`, SET option or #temp table from an
            // earlier batch would silently vanish the moment a later batch
            // landed on a different pooled connection.
            let isFirstBatch = true;
            batchLoop:
            for (const batch of batches) {
                // A cancel can arrive while still acquiring the connection,
                // before any batch - or any request - exists yet;
                // catch that here so the script never starts at all instead
                // of silently ignoring it (see handleCancelQuery).
                if (tab.cancelReason) break batchLoop;
                for (let rep = 0; rep < batch.repeat; rep++) {
                    // The USE only needs to run once, to establish the
                    // database selected in the dropdown as the starting
                    // context - after that, the connection's own context
                    // (whatever the script itself has done since) carries
                    // forward untouched, same as SSMS.
                    const errors = await this._executeOneBatch(
                        tab, conn, database, batch.sql, isFirstBatch, actualPlan, rowCap,
                        resultSets, timeline, rowsAffected, planXmls
                    );
                    isFirstBatch = false;
                    if (tab.cancelReason) break batchLoop;
                    for (const err of errors) {
                        const text = this._formatSqlError(err, batch.startLine, origins);
                        formattedErrors.push(text);
                        // In its place among the messages; the one that only came at the end of the batch is the last.
                        const entry = timeline.find(item => item.error === err);
                        if (entry) { entry.text = text; delete entry.error; }
                        else if (!timeline.some(item => item.type === 'error' && item.text === text)) timeline.push({ type: 'error', text });
                    }
                    // SSMS doesn't stop a script after one batch fails - the next
                    // GO-separated batch (or repetition) still runs. Only an
                    // explicit `:on error exit` in SQLCMD mode stops the script.
                    if (batch.onError === 'exit' && errors.length > 0) break batchLoop;
                }
            }
            movedTo = await this._databaseAfter(conn, sqlToRun, database);
        } finally {
            if (planOn) {
                // Back off even after a failure or a cancel: the connection goes back to the session.
                try { await conn.createRequest().batch('SET STATISTICS XML OFF'); } catch { /* the connection is gone */ }
            }
            tab.request = null;
            tab.executing = false;
        }
        await this._postTransactionState(tab);

        const durationMs = Date.now() - startedAt;
        // A cancel leaves its own error, which is said once, in words.
        timeline.forEach((item, i) => { if (item.error) timeline[i] = null; });
        const said = timeline.filter(Boolean);

        if (tab.cancelReason || formattedErrors.length > 0) {
            let message;
            if (tab.cancelReason === 'timeout') {
                message = `The query was stopped after ${this._timeoutSeconds()} seconds, the limit of the setting sqlwayfarer.query.timeout.`;
            } else if (tab.cancelReason === 'cancelled') {
                message = 'Query cancelled.';
            } else {
                // Same error can arrive as both an event and a rejection - dedupe on text.
                message = [...new Set(formattedErrors)].join('\n');
            }
            await this._recordHistory(database, query, false, durationMs);
            this._reply(tab, {
                command: 'queryError', message, durationMs, cancelled: tab.cancelReason === 'cancelled', movedTo: movedTo || undefined,
                // Whatever the script produced before stopping/failing - lets the
                // UI show the partial results instead of just the error.
                resultSets: resultSets.length > 0 ? resultSets : undefined,
                rowsAffected: rowsAffected.length > 0 ? rowsAffected : undefined,
                timeline: said.length > 0 ? said : undefined
            });
            if (schemaScope) this._post(schemaMessage);
            return;
        }

        // Label each result set with the statement that produced it - only when
        // the split lines up 1:1 with the recordsets, so a mismatch (e.g. a proc
        // call yielding several sets from one EXEC, or a multi-batch GO script)
        // never shows a wrong guess.
        const statements = splitTopLevelStatements(sqlToRun);
        if (statements.length === resultSets.length) {
            resultSets.forEach((set, i) => { set.sourceStatement = statements[i]; });
        }

        await this._recordHistory(database, query, true, durationMs);
        this._reply(tab, {
            command: 'queryResult',
            resultSets, rowsAffected, timeline, durationMs, maxRows: rowCap,
            planXmls: actualPlan ? planXmls : undefined,
            movedTo: movedTo || undefined
        });
        if (schemaScope) this._post(schemaMessage);
    }

    // Runs one GO-separated batch (or one repetition of a "GO N" batch)
    // against the server, with the same streaming event wiring
    // handleExecuteQuery has always used, feeding results into the shared
    // accumulators so multiple batches read as one continuous result in the
    // UI. Returns the batch's raw (unformatted) errors, if any - formatting
    // needs batch.startLine, which only the caller knows.
    async _executeOneBatch(tab, conn, database, batchSql, applyUsePrefix, actualPlan, rowCap, resultSets, timeline, rowsAffected, planXmls) {
        // The USE goes as a batch of its own: a batch that starts with
        // CREATE/ALTER PROCEDURE, VIEW, FUNCTION or TRIGGER must be the
        // first statement of its batch. The plan setting is the caller's:
        // it is a session setting, on for the whole script.
        const errors = [];
        try {
            if (applyUsePrefix) await this._useDatabase(conn, database);
            // A cancel that came in meanwhile: the script never starts.
            if (!tab.cancelReason) errors.push(...await this._streamBatch(tab, conn, batchSql, actualPlan, rowCap, resultSets, timeline, rowsAffected, planXmls));
        } catch (error) {
            errors.push(error);
        }
        return errors;
    }

    // Seconds a batch may run, 0 for as long as it takes (like SSMS).
    _timeoutSeconds() {
        return Math.max(0, Number(this._getSessionOptions().timeout) || 0);
    }

    // The database the session is in after a script that says USE, when it is not the one it was
    // run on: the tab follows, like in SSMS. Null when nothing moved or nobody can say.
    async _databaseAfter(conn, script, database) {
        if (!/\buse\b/i.test(script)) return null;
        try {
            const { recordset } = await conn.createRequest().batch('SELECT DB_NAME() AS name');
            const name = recordset[0].name;
            return name && name.toLowerCase() !== String(database).toLowerCase() ? name : null;
        } catch {
            return null;
        }
    }

    // Streams one batch into the accumulators; returns its raw errors.
    async _streamBatch(tab, conn, batchSql, actualPlan, rowCap, resultSets, timeline, rowsAffected, planXmls) {
        // The driver has no limit of its own here: the one of the user is the timer below.
        const request = conn.createRequest({ requestTimeout: 0 });
        tab.request = request;
        // Streaming keeps memory bounded: rows beyond the cap are counted but
        // discarded instead of accumulating in the extension host.
        request.stream = true;
        // Rows by position: by name, the driver folds the columns of one name
        // into one, and has no key at all for a column with no name.
        request.arrayRowMode = true;

        const errors = [];
        let currentSet = null;
        let currentIsPlan = false;
        let keys = [];

        request.on('recordset', columns => {
            keys = uniqueColumnKeys(columns);
            // SQL Server names this recordset's single column "Microsoft SQL
            // Server 2005 XML Showplan" (a fixed legacy name, unrelated to
            // the actual server version) and reports it as NVarChar, not Xml.
            currentIsPlan = actualPlan && keys.length === 1 && keys[0] === 'Microsoft SQL Server 2005 XML Showplan';
            if (currentIsPlan) {
                currentSet = null;
                return;
            }
            currentSet = { columns: keys, types: columns.map(describeColumn), rows: [], totalRows: 0 };
            timeline.push({ type: 'resultSet', index: resultSets.length });
            resultSets.push(currentSet);
        });
        request.on('row', row => {
            if (currentIsPlan) {
                if (row[0]) planXmls.push(sanitizePlanXml(row[0]));
                return;
            }
            if (!currentSet) return;
            currentSet.totalRows++;
            if (currentSet.rows.length < rowCap) {
                const byKey = Object.create(null); // a column may be called __proto__
                keys.forEach((key, i) => { byKey[key] = cellValue(row[i], currentSet.types[i].sql); });
                currentSet.rows.push(byKey);
            }
        });
        request.on('info', info => {
            if (info && info.message) timeline.push({ type: 'message', text: info.message });
        });
        request.on('rowsaffected', count => rowsAffected.push(count));
        request.on('error', err => {
            errors.push(err);
            timeline.push({ type: 'error', error: err });
        });

        const limit = this._timeoutSeconds() * 1000;
        const timeout = limit > 0 && setTimeout(() => {
            tab.cancelReason = 'timeout';
            try { request.cancel(); } catch { /* request already finished */ }
        }, limit);

        try {
            // In stream mode data arrives through events; the promise only signals
            // completion. Errors may surface here, as 'error' events, or both.
            await request.batch(batchSql);
        } catch (error) {
            errors.push(error);
        } finally {
            clearTimeout(timeout);
        }

        return errors;
    }

    handleGetActualPlan(database, query, maxRows, tabId, options = {}) {
        return this.handleExecuteQuery(database, query, maxRows, true, tabId, options);
    }

    // SET SHOWPLAN_XML must be the only statement in its batch, and the batch
    // it governs is never executed - just planned - so none of the normal
    // execution machinery (streaming, risk confirmation, history) applies
    // here. The 2 statements (ON / USE+query) have to land on the exact same
    // physical connection, or ON lands on one pooled connection while the
    // query runs for real on another - acquireConnection() pins one, same as
    // handleExecuteQuery (verified against a real server; see the .batch()
    // note below for the other, equally load-bearing half of this fix).
    //
    // A GO-separated script is planned one batch at a time on that same
    // pinned connection (ON/plan/OFF per batch), same as SSMS's own "Display
    // Estimated Execution Plan" on a multi-batch script - one plan per batch.
    // Only the first batch gets the USE prefix - same reasoning as
    // handleExecuteQuery: the user's own USE (if any) must carry forward.
    async handleGetEstimatedPlan(database, query, tabId, options = {}) {
        const tab = this._tab(tabId);
        if (!database) {
            this._reply(tab, { command: 'queryError', message: 'No database selected.' });
            return;
        }
        if (!query || !query.trim()) {
            this._reply(tab, { command: 'queryError', message: 'Query is empty.' });
            return;
        }

        let sqlToRun = query;
        let sqlcmdPrepared = null;
        if (options.sqlcmdMode) {
            sqlcmdPrepared = await this._prepareSqlcmd(query, options.filePath);
            if (!sqlcmdPrepared.ok) {
                this._reply(tab, { command: 'queryError', message: this._formatSqlcmdError(sqlcmdPrepared.error) });
                return;
            }
            sqlToRun = sqlcmdPrepared.text;
        }
        const batches = sqlcmdPrepared ? sqlcmdPrepared.batches : splitBatches(sqlToRun);
        const origins = sqlcmdPrepared ? sqlcmdPrepared.origins : null;
        if (batches.length === 0) {
            this._reply(tab, { command: 'queryError', message: 'Query is empty.' });
            return;
        }

        if (tab.executing) {
            this._reply(tab, { command: 'queryError', message: 'A query is already running. Cancel it first.' });
            return;
        }
        tab.executing = true;
        let conn;
        try {
            conn = await this._connectionOf(tab);
        } catch (error) {
            tab.executing = false;
            this._reply(tab, { command: 'queryError', message: error.message });
            return;
        }

        try {
            const planXmls = [];
            const planErrors = [];
            let isFirstBatch = true;

            // Set when the connection could not be put back in its normal mode:
            // it is dropped, and the rest of the script is not planned on it.
            let connectionDropped = false;
            let stopScript = false;

            for (const batch of batches) {
                if (connectionDropped || stopScript) break;
                for (let rep = 0; rep < batch.repeat; rep++) {
                    if (connectionDropped || stopScript) break;
                    // Before SHOWPLAN goes on: with it on, a USE is planned, not run.
                    if (isFirstBatch) await this._useDatabase(conn, database);
                    isFirstBatch = false;
                    // The error of the batch, kept apart from the failure of the
                    // OFF below: the error of the query is the one the user needs,
                    // and the OFF must not overwrite it.
                    let batchError = null;
                    try {
                        // .batch() is required here, not .query(): mssql's .query() sends
                        // the SQL via tedious's execSql (an RPC call wrapping it, in
                        // effect, in a system stored procedure), and SET SHOWPLAN_XML is
                        // explicitly documented as not working inside a stored procedure
                        // - the query just ran for real instead of being planned. .batch()
                        // sends it as a plain SQL batch, which showplan mode does respect.
                        // The ON is inside the try, so the OFF always follows it: a
                        // connection that did go to plan-only mode is turned back.
                        await conn.createRequest().batch('SET SHOWPLAN_XML ON');
                        const result = await conn.createRequest().batch(batch.sql);
                        const row = result.recordset && result.recordset[0];
                        const xml = row && Object.values(row)[0];
                        if (xml) planXmls.push(sanitizePlanXml(xml));
                        else planErrors.push(`${this._lineLabel(batch.startLine, origins)}: no execution plan was returned for this batch.`);
                    } catch (error) {
                        batchError = this._formatSqlError(error, batch.startLine, origins);
                        planErrors.push(batchError);
                        if (batch.onError === 'exit') stopScript = true;
                    } finally {
                        // Always turn it back off, even on failure, so this connection
                        // isn't left stuck in plan-only mode once it's released to the pool.
                        try {
                            await conn.createRequest().batch('SET SHOWPLAN_XML OFF');
                        } catch (error) {
                            // The connection may still be in plan-only mode, and the
                            // session keeps it for the life of the tab: it cannot be
                            // trusted any more, so it is dropped (the next query opens
                            // a fresh one) and the rest of the script is not planned on
                            // it. The error of the batch itself is kept as it is.
                            await tab.session.drop();
                            connectionDropped = true;
                            if (!batchError) planErrors.push(this._formatSqlError(error, batch.startLine, origins));
                        }
                    }
                }
            }

            if (planXmls.length === 0) {
                this._reply(tab, { command: 'queryError', message: planErrors.length ? planErrors.join('\n') : 'No execution plan was returned.' });
                return;
            }
            this._reply(tab, { command: 'planResult', planXmls, planErrors: planErrors.length > 0 ? planErrors : undefined });
        } catch (error) {
            this._reply(tab, { command: 'queryError', message: `Failed to get estimated plan: ${this._formatSqlError(error)}` });
        } finally {
            tab.executing = false;
        }
    }

    // Opens a saved .sqlplan file into the tab's Execution Plan pane, or hands
    // it to the Compare view when purpose is 'compare'. The file is read and
    // checked here (it may be UTF-16, as SSMS writes), then the plans go
    // through the same answer message as a plan from a query.
    async handleOpenPlanFile(tabId, purpose) {
        const tab = this._tab(tabId);
        const comparing = purpose === 'compare';
        const answer = { command: 'planFileOpened', purpose: comparing ? 'compare' : 'open' };
        try {
            const workspaceFolder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
            const defaultDir = workspaceFolder ? workspaceFolder.uri.fsPath : os.homedir();
            const picked = await vscode.window.showOpenDialog({
                defaultUri: vscode.Uri.file(defaultDir),
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                filters: { 'SQL Server execution plan': ['sqlplan'], 'All files': ['*'] },
                openLabel: comparing ? 'Compare' : 'Open',
                title: comparing ? 'Compare with another execution plan' : 'Open an execution plan'
            });
            if (!picked || picked.length === 0) {
                this._reply(tab, { ...answer, success: false, cancelled: true });
                return;
            }
            // The size is checked before the file is read: reading a file of
            // several gigabytes would kill the extension host.
            const stat = await fs.stat(picked[0].fsPath);
            if (stat.size > MAX_PLAN_FILE_BYTES) {
                throw new Error(`The plan file is too large: ${Math.round(stat.size / 1048576)} MB, the limit is ${MAX_PLAN_FILE_BYTES / 1048576} MB.`);
            }
            const bytes = await fs.readFile(picked[0].fsPath);
            const planXmls = parsePlanFile(decodePlanBuffer(bytes));
            this._reply(tab, { ...answer, success: true, planXmls, path: picked[0].fsPath });
        } catch (error) {
            this._reply(tab, { ...answer, success: false, message: error.message });
        }
    }

    // One statement the user has confirmed (Rename, Delete of the instance
    // tree), on a connection of its own, in the database it concerns: never
    // inside a transaction that a query tab has open.
    async runStatement(database, sqlText) {
        const conn = await this._connectionManager.acquireConnection();
        try {
            await conn.createRequest().batch(`USE ${bracketIdentifier(database)};\n${sqlText}`);
        } finally {
            conn.release();
        }
    }

    // The transactions a tab's session has open, shown by the editor so that
    // one left open by a script is never forgotten.
    async _postTransactionState(tab, error) {
        const count = await tab.session.transactionCount();
        const lost = tab.session.takeLost() || undefined;
        this._reply(tab, { command: 'transactionState', count, error, lost });
        return count;
    }

    async handleEndTransaction(action, tabId) {
        if (action !== 'commit' && action !== 'rollback') return;
        const tab = this._tab(tabId);
        if (tab.executing) {
            await this._postTransactionState(tab, 'A query is running. Cancel it first.');
            return;
        }
        let error;
        try {
            await tab.session.end(action);
        } catch (err) {
            error = err.message;
        }
        await this._postTransactionState(tab, error);
    }

    _cancel(tab) {
        // `executing` (not `request`) covers the whole run, including the
        // moment the connection is still being acquired from the pool.
        if (!tab.executing) return;
        tab.cancelReason = 'cancelled';
        if (tab.request) {
            try { tab.request.cancel(); } catch { /* request already finished */ }
        }
    }

    handleCancelQuery(tabId) {
        const tab = this._tabs.get(tabId ?? 0);
        if (tab) this._cancel(tab);
    }

    // A query still running when its tab or the panel closes is cancelled
    // first: a connection answers one request at a time, and asking it about its
    // transaction in the middle of a run would break that run.
    async _settle(tabs = [...this._tabs.values()]) {
        const running = () => tabs.filter(tab => tab.executing);
        running().forEach(tab => this._cancel(tab));
        for (let i = 0; i < 100 && running().length > 0; i++) await new Promise(resolve => setTimeout(resolve, 50));
    }

    // Modal questions of the closing of a tab; overridable in tests.
    async _confirmCloseRunning() {
        const answer = await vscode.window.showWarningMessage(
            'A query is running in this tab.',
            { modal: true, detail: 'Closing the tab cancels it.' },
            'Cancel the query and close'
        );
        return answer !== undefined;
    }

    // 'commit', 'rollback', or undefined to keep the tab open.
    async _askCloseTransaction() {
        const answer = await vscode.window.showWarningMessage(
            'A transaction is still open in this query tab.',
            { modal: true, detail: 'Commit or roll it back to close the tab.' },
            'Commit', 'Roll back'
        );
        if (answer === 'Commit') return 'commit';
        return answer === 'Roll back' ? 'rollback' : undefined;
    }

    // The page asks before it closes a tab that runs a query or holds a
    // transaction. Without an answer back, the tab stays open.
    async handleConfirmCloseTab(tabId) {
        const tab = this._tabs.get(tabId);
        if (tab) {
            if (tab.executing) {
                if (!(await this._confirmCloseRunning())) return;
                await this._settle([tab]);
            }
            if (await tab.session.transactionCount() > 0) {
                const action = await this._askCloseTransaction();
                if (!action) return;
                try {
                    await tab.session.end(action);
                } catch (error) {
                    await this._postTransactionState(tab, error.message);
                    return;
                }
            }
        }
        this._post({ command: 'closeQueryTabConfirmed', tabId });
    }

    // The tab is gone: so is its session (whatever is open is rolled back).
    async handleCloseTab(tabId) {
        const tab = this._tabs.get(tabId);
        if (!tab) return;
        this._tabs.delete(tabId);
        tab.closed = true;
        this._cancel(tab);
        await tab.session.dispose();
    }

    // Number of open transactions of all the tabs, for the confirmation when
    // the panel closes.
    async openTransactions() {
        await this._settle();
        let count = 0;
        for (const tab of this._tabs.values()) count += await tab.session.transactionCount();
        return count;
    }

    // The connection was replaced (reconnect): whatever was open on the old
    // one is gone with it.
    async resetSession() {
        if (this._tabs.size === 0) this._tab();
        for (const tab of this._tabs.values()) {
            tab.session.invalidate();
            await this._postTransactionState(tab);
        }
    }

    // Commits or rolls back what is open in every tab, then closes the sessions.
    async closeSession(action) {
        await this._settle();
        for (const tab of this._tabs.values()) {
            tab.closed = true;
            if (action === 'commit') {
                try { await tab.session.end('commit'); } catch { /* the rollback of dispose() follows */ }
            }
            await tab.session.dispose();
        }
        this._tabs.clear();
    }

    async handleGetQueryHistory() {
        if (!this._historyEnabled()) {
            // Turning the history off clears what was kept before.
            await this._state.update(this._historyKey(), []);
            this._post({ command: 'queryHistoryLoaded', history: [] });
            return;
        }
        this._post({ command: 'queryHistoryLoaded', history: this._pruneHistory(this._getHistory()) });
    }

    async handleClearQueryHistory() {
        await this._state.update(this._historyKey(), []);
        this._post({ command: 'queryHistoryLoaded', history: [] });
    }

    // Makes `database` the context of the session. A batch of its own, and
    // an error without a line number: it belongs to no line of the script.
    async _useDatabase(conn, database) {
        try {
            await conn.createRequest().batch(`USE ${bracketIdentifier(database)};`);
        } catch (error) {
            throw new Error(error.message);
        }
    }

    // Options of SQLCMD mode: the file the script belongs to (so :r resolves
    // relative to it) or, for a draft, the first workspace folder.
    async _prepareSqlcmd(query, filePath) {
        let sourcePath = null;
        let baseDir = process.cwd();
        if (typeof filePath === 'string' && filePath) {
            sourcePath = filePath;
            baseDir = path.dirname(filePath);
        } else if (vscode.workspace && Array.isArray(vscode.workspace.workspaceFolders) && vscode.workspace.workspaceFolders.length > 0) {
            baseDir = vscode.workspace.workspaceFolders[0].uri.fsPath;
        }
        const workspaceFolders = vscode.workspace && Array.isArray(vscode.workspace.workspaceFolders)
            ? vscode.workspace.workspaceFolders.map(folder => folder.uri.fsPath)
            : [];
        return prepareSqlcmd(query, { baseDir, sourcePath, workspaceFolders });
    }

    _formatSqlcmdError(error) {
        if (!error) return 'SQLCMD error.';
        const where = error.file ? ` in ${path.basename(error.file)}` : '';
        return error.line > 0 ? `Line ${error.line}${where}: ${error.message}` : error.message;
    }

    // "Line N" of a batch's first line in the source it came from (which may
    // be an included file).
    _lineLabel(batchStartLine = 1, origins = null) {
        const origin = origins && origins[batchStartLine - 1];
        if (origin && origin.file) return `Line ${origin.line} in ${path.basename(origin.file)}`;
        return `Line ${origin ? origin.line : batchStartLine}`;
    }

    // batchStartLine is the 1-indexed line of the batch in the ORIGINAL script
    // (1 when there's no GO at all), translating the server's batch-relative
    // line number back to the line the user actually sees in the editor - the
    // same correction SSMS itself makes for a multi-batch script. With SQLCMD
    // mode, origins maps an expanded line back to the file and line it came
    // from, so an included file reports its own line.
    _formatSqlError(error, batchStartLine = 1, origins = null) {
        const info = (error.originalError && error.originalError.info) || {};
        const line = error.lineNumber || info.lineNumber;
        if (!(line > 0)) return error.message;
        // An error raised inside a procedure, a function or a trigger counts its lines in
        // that object, not in the script: no "Line N" (it would link to the wrong line).
        const procName = error.procName || info.procName;
        if (procName) return `In ${procName}, line ${line}: ${error.message}`;
        const expandedLine = batchStartLine + line - 1;
        const origin = origins && origins[expandedLine - 1];
        if (origin && origin.file) return `Line ${origin.line} in ${path.basename(origin.file)}: ${error.message}`;
        return `Line ${origin ? origin.line : expandedLine}: ${error.message}`;
    }

    // Scoped per connection (server+login) so two tabs on different servers
    // never share, or clobber, each other's history - see connectionIdentity.
    _historyKey() {
        return `${HISTORY_KEY}::${this._getConnectionIdentity() || '(disconnected)'}`;
    }

    _getHistory() {
        // An entry written by an older version may hold a password.
        return readMigrating(this._state, this._legacyState, this._historyKey(), []).map(entry => (entry && typeof entry.query === 'string' ? { ...entry, query: maskStatementSecrets(entry.query) } : entry));
    }

    // sqlwayfarer.queryHistory.enabled: when off, nothing is recorded and the
    // saved history of the connection is cleared.
    _historyEnabled() {
        try { return vscode.workspace.getConfiguration('sqlwayfarer.queryHistory').get('enabled', true) !== false; } catch { return true; }
    }

    // sqlwayfarer.queryHistory.retentionDays: 0 keeps entries until cleared.
    _historyRetentionMs() {
        let days;
        try { days = vscode.workspace.getConfiguration('sqlwayfarer.queryHistory').get('retentionDays', HISTORY_DEFAULT_RETENTION_DAYS); } catch { days = HISTORY_DEFAULT_RETENTION_DAYS; }
        const n = Number(days);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n * 24 * 60 * 60 * 1000;
    }

    _pruneHistory(history) {
        const retention = this._historyRetentionMs();
        if (!retention) return history;
        const cutoff = Date.now() - retention;
        return history.filter(e => !e || typeof e.timestamp !== 'number' || e.timestamp >= cutoff);
    }

    // Prepend the query, dropping any older identical entry so re-runs don't pile up.
    async _recordHistory(database, query, success, durationMs) {
        if (!this._historyEnabled()) {
            await this._state.update(this._historyKey(), []);
            return;
        }
        // The history is kept in clear on the disk: a password does not go there.
        query = maskStatementSecrets(query);
        const history = this._pruneHistory(this._getHistory()).filter(e => !(e.query === query && e.database === database));
        history.unshift({ query, database, success, durationMs, timestamp: Date.now() });
        if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT;
        await this._state.update(this._historyKey(), history);
        this._post({ command: 'queryHistoryLoaded', history });
    }
}

QueryHandlers.splitTopLevelStatements = splitTopLevelStatements;
QueryHandlers.splitBatches = splitBatches;
module.exports = QueryHandlers;
