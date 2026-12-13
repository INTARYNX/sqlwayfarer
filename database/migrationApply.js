'use strict';

const { splitBatches } = require('./sqlBatches');
const { bracketIdentifier } = require('./sqlIdentifier');

// === Applying the script of a comparison to a database ===
//
// classifyTarget says where a database stands against the changes of a script,
// applyScript runs the script on it the way the editor does (every batch, in
// order, on one connection; the first batch that fails stops it).

const idOf = change => `${change.kind}:${change.name}`;

// For the changes that are picked, where the target is:
//   done      it already is as in the current state
//   pending   it still is as in the reference: the script will change it
//   differs   it is neither (half done, or changed since): the script finishes
//             what is half done, and overwrites what is different
// referenceToTarget and targetToCurrent are diffModels() of the three models.
function classifyTarget(selectedIds, referenceToTarget, targetToCurrent) {
    const needed = new Set(targetToCurrent.changes.map(idOf));
    const departed = new Set(referenceToTarget.changes.map(idOf));
    const result = { done: [], pending: [], differs: [] };
    for (const id of selectedIds) {
        if (!needed.has(id)) result.done.push(id);
        else if (!departed.has(id)) result.pending.push(id);
        else result.differs.push(id);
    }
    return result;
}

// Runs the script on a database. onProgress(done, total) after each batch;
// shouldStop() is asked between batches. Returns the errors, each with the
// number of the batch (from 1) and the line it starts at in the script.
async function applyScript(connectionManager, database, script, { onProgress = () => {}, shouldStop = () => false } = {}) {
    const batches = splitBatches(script);
    const errors = [];
    let ran = 0;
    let stopped = false;
    const startedAt = Date.now();
    const conn = await connectionManager.acquireConnection();
    // The tables whose IDENTITY_INSERT the script turns on: if a batch fails,
    // the OFF of the script never runs, and the connection would keep it on
    // for the next script - and for the queries of the user.
    const identityTables = [...String(script).matchAll(/SET\s+IDENTITY_INSERT\s+([^\s;]+)\s+ON\s*;/gi)].map(m => m[1]);
    try {
        await conn.createRequest().batch(`USE ${bracketIdentifier(database)}`);
        for (const batch of batches) {
            if (shouldStop()) { stopped = true; break; }
            for (let rep = 0; rep < batch.repeat; rep++) {
                try {
                    await conn.createRequest().batch(batch.sql);
                } catch (error) {
                    errors.push({ batch: ran + 1, line: batch.startLine, message: error.message });
                    break;
                }
            }
            ran++;
            onProgress(ran, batches.length);
            if (errors.length > 0) break;
        }
    } finally {
        // A pooled connection keeps the SET options of the last module when it stopped half way.
        try {
            const cleanup = ['SET ANSI_NULLS ON;', 'SET QUOTED_IDENTIFIER ON;'];
            for (const table of identityTables) cleanup.push(`SET IDENTITY_INSERT ${table} OFF;`);
            cleanup.push('USE [master];');
            await conn.createRequest().batch(cleanup.join('\n'));
        } catch { /* the connection is gone */ }
        conn.release();
    }
    return { batches: batches.length, ran, errors, stopped, durationMs: Date.now() - startedAt };
}

module.exports = { classifyTarget, applyScript, idOf };
