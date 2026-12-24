'use strict';

// The session of one query tab: a single physical connection kept for the
// life of the tab, the way a query window of SSMS has one. A transaction
// opened by a script (BEGIN TRAN) therefore stays on this connection, can be
// seen, and is ended explicitly - it is never handed back to a pool where the
// Explorer or another script would run inside it, holding its locks.
//
// The connection comes from ConnectionManager.acquireConnection(), which also
// provides transactionCount() and endTransaction(action) on it.
class QuerySession {
    constructor(connectionManager) {
        this._manager = connectionManager;
        this._connection = null;
        this._opening = null;
        // The transactions last seen open, and whether a connection was lost with some.
        this._open = 0;
        this._lost = false;
    }

    // True once the session holds, or is opening, a connection.
    isOpen() {
        return !!(this._connection || this._opening);
    }

    // The pinned connection, opened on first use.
    async get() {
        if (this._connection) return this._connection;
        if (!this._opening) {
            this._opening = this._manager.acquireConnection()
                .then(connection => { this._connection = connection; return connection; })
                .finally(() => { this._opening = null; });
        }
        return this._opening;
    }

    // Number of open transactions (@@TRANCOUNT) of the session; 0 when there
    // is no session or it cannot answer (a lost connection holds nothing).
    async transactionCount() {
        if (!this._connection) return 0;
        try {
            this._open = Number(await this._connection.transactionCount()) || 0;
            return this._open;
        } catch {
            this.invalidate();
            return 0;
        }
    }

    // 'commit' or 'rollback' every open level. Returns the count left (0).
    async end(action) {
        if (!this._connection) return 0;
        await this._connection.endTransaction(action);
        return this.transactionCount();
    }

    _forget() {
        if (this._connection && this._open > 0) this._lost = true;
        this._open = 0;
    }

    // Whether a transaction went with a connection since the last call: the server has rolled it back.
    takeLost() {
        const lost = this._lost;
        this._lost = false;
        return lost;
    }

    // Forgets a connection that is broken, without talking to it.
    invalidate() {
        this._forget();
        const connection = this._connection;
        this._connection = null;
        if (connection) { try { connection.release(); } catch { /* already gone */ } }
    }

    // Forgets a connection whose session state is not known any more (it may
    // still be in plan-only mode): it is put back in a known state before the
    // pool hands it to someone else - a pooled connection left in plan-only
    // mode would answer the next query with a plan instead of rows.
    async drop() {
        this._forget();
        const connection = this._connection;
        this._connection = null;
        if (!connection) return;
        try {
            if (typeof connection.markUntrusted === 'function') connection.markUntrusted();
            if (typeof connection.retire === 'function') await connection.retire();
            else connection.release();
        } catch { /* already gone */ }
    }

    // Closes the session; whatever transaction is still open is rolled back. The
    // connection is closed rather than handed back to the pool: its SET options
    // and temporary tables would follow it to whoever gets it next.
    async dispose() {
        if (this._opening) { try { await this._opening; } catch { /* never opened */ } }
        const connection = this._connection;
        this._connection = null;
        if (!connection) return;
        try { await connection.endTransaction('rollback'); } catch { /* connection already gone */ }
        try {
            if (typeof connection.discard === 'function') await connection.discard();
            else connection.release();
        } catch { /* already gone */ }
    }
}

module.exports = { QuerySession };
