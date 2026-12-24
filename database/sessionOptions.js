/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === Session SET options chosen in the settings ============================
//
// The extension's sqlwayfarer.query.* settings become SET statements sent on
// a new query tab session, before the first query runs on it. Like SSMS's
// Query Options, they stay for the life of the session (transactions, temp
// tables and further SET statements of the script land on the same connection).

const ISOLATION_LEVELS = {
    readUncommitted: 'READ UNCOMMITTED',
    readCommitted: 'READ COMMITTED',
    repeatableRead: 'REPEATABLE READ',
    serializable: 'SERIALIZABLE',
    snapshot: 'SNAPSHOT'
};

function buildSessionSetSql(options = {}) {
    const lines = [];
    const isolation = String(options.isolationLevel || 'serverDefault');
    if (isolation !== 'serverDefault' && ISOLATION_LEVELS[isolation]) {
        lines.push('SET TRANSACTION ISOLATION LEVEL ' + ISOLATION_LEVELS[isolation] + ';');
    }
    if (options.statisticsIo === true) lines.push('SET STATISTICS IO ON;');
    if (options.statisticsTime === true) lines.push('SET STATISTICS TIME ON;');
    return lines.join('\n');
}

function readSessionOptions(config) {
    const get = (key, fallback) => (config && typeof config.get === 'function' ? config.get(key, fallback) : fallback);
    return {
        isolationLevel: get('isolationLevel', 'serverDefault'),
        statisticsIo: get('statisticsIo', false) === true,
        statisticsTime: get('statisticsTime', false) === true,
        timeout: get('timeout', 0)
    };
}

module.exports = { buildSessionSetSql, readSessionOptions, ISOLATION_LEVELS };
