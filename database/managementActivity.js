'use strict';

const { BENIGN_WAITS } = require('./managementDiagnostics');
const { literal } = require('./managementScripts');

// === Activity monitor sampler ===============================================
// The live Activity monitor of the Management tab asks for a sample every few
// seconds. Most of what it shows is a rate (CPU, batches per second, disk MB per
// second, file latency), which the server only gives as counters that grow since
// the start: the sampler keeps the previous counters and answers the difference
// over the time between the two reads. Everything it runs is a read-only DMV query.

const MAX_PROCESSES = 60;
const MAX_FILES = 10;
const MAX_WAIT_TYPES = 8;
const QUERY_TEXT_LIMIT = 4000;

const COUNTERS_SQL = `SELECT (SELECT ms_ticks FROM sys.dm_os_sys_info) AS ms_ticks,
       SUM(CASE WHEN counter_name = 'Batch Requests/sec' THEN cntr_value END) AS batch_requests,
       SUM(CASE WHEN counter_name = 'User Connections' THEN cntr_value END) AS user_connections,
       (SELECT SUM(total_cpu_usage_ms) FROM sys.dm_os_schedulers WHERE status = 'VISIBLE ONLINE') AS cpu_ms,
       (SELECT COUNT(*) FROM sys.dm_os_schedulers WHERE status = 'VISIBLE ONLINE') AS schedulers
FROM sys.dm_os_performance_counters
WHERE counter_name IN ('Batch Requests/sec', 'User Connections')`;

const FILES_SQL = `SELECT vfs.database_id, vfs.file_id, DB_NAME(vfs.database_id) AS database_name, mf.name AS logical_name, mf.type_desc,
       vfs.num_of_reads, vfs.num_of_writes, vfs.num_of_bytes_read, vfs.num_of_bytes_written,
       vfs.io_stall_read_ms, vfs.io_stall_write_ms
FROM sys.dm_io_virtual_file_stats(NULL, NULL) vfs
JOIN sys.master_files mf ON mf.database_id = vfs.database_id AND mf.file_id = vfs.file_id`;

const WAITING_SQL = `SELECT wt.wait_type, COUNT(*) AS tasks, MAX(wt.wait_duration_ms) AS longest_ms
FROM sys.dm_os_waiting_tasks wt
JOIN sys.dm_exec_sessions s ON s.session_id = wt.session_id
WHERE s.is_user_process = 1 AND wt.wait_type IS NOT NULL
  AND wt.wait_type NOT IN (${BENIGN_WAITS.map(literal).join(', ')})
GROUP BY wt.wait_type
ORDER BY COUNT(*) DESC, MAX(wt.wait_duration_ms) DESC`;

// The sessions that do something now, hold a transaction open or block another one.
const PROCESSES_SQL = `SELECT TOP (${MAX_PROCESSES}) s.session_id, s.login_name, s.host_name, s.program_name,
       DB_NAME(COALESCE(r.database_id, s.database_id)) AS database_name,
       s.status, r.command, r.wait_type, r.wait_time AS wait_ms,
       NULLIF(r.blocking_session_id, 0) AS blocked_by,
       (SELECT COUNT(*) FROM sys.dm_exec_requests x WHERE x.blocking_session_id = s.session_id) AS blocking_count,
       s.cpu_time AS cpu_ms, s.logical_reads AS reads, s.open_transaction_count AS open_tran,
       r.total_elapsed_time AS elapsed_ms,
       LEFT(t.text, ${QUERY_TEXT_LIMIT}) AS query_text
FROM sys.dm_exec_sessions s
LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id
OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.most_recent_sql_handle)) t
WHERE s.is_user_process = 1 AND s.session_id <> @@SPID
  AND (r.session_id IS NOT NULL OR s.open_transaction_count > 0
       OR EXISTS (SELECT 1 FROM sys.dm_exec_requests x WHERE x.blocking_session_id = s.session_id))
ORDER BY CASE WHEN r.blocking_session_id <> 0 THEN 1 WHEN EXISTS (SELECT 1 FROM sys.dm_exec_requests x WHERE x.blocking_session_id = s.session_id) THEN 0 ELSE 2 END,
         r.total_elapsed_time DESC, s.session_id`;

function num(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function round(value, digits) {
    if (value === null) return null;
    const factor = Math.pow(10, digits);
    return Math.round(value * factor) / factor;
}

// Per second between two counter reads; null when there is nothing to compare or the counter was reset.
function ratePerSecond(now, before, seconds) {
    if (now === null || before === null || !(seconds > 0)) return null;
    const delta = now - before;
    return delta < 0 ? null : delta / seconds;
}

class ActivitySampler {
    // `reports` is the ManagementReports instance: it runs the queries.
    constructor(reports) {
        this._reports = reports;
        this._previous = null;
    }

    reset() {
        this._previous = null;
    }

    async sample() {
        await this._reports.requireInstance('The activity monitor');
        const counters = (await this._reports.rows(null, COUNTERS_SQL))[0] || {};
        const files = await this._reports.rows(null, FILES_SQL);
        const waiting = await this._reports.rows(null, WAITING_SQL);
        const processes = await this._reports.rows(null, PROCESSES_SQL);

        const current = {
            ticks: num(counters.ms_ticks),
            batches: num(counters.batch_requests),
            cpuMs: num(counters.cpu_ms),
            schedulers: num(counters.schedulers),
            files: new Map(files.map(row => [`${row.database_id}:${row.file_id}`, row]))
        };
        const before = this._previous;
        this._previous = current;
        const seconds = before && current.ticks !== null && before.ticks !== null ? (current.ticks - before.ticks) / 1000 : null;

        let cpu = null;
        // The CPU time the schedulers of SQL Server used, over the time they could have used.
        if (before && seconds > 0 && current.cpuMs !== null && before.cpuMs !== null && current.schedulers > 0 && current.cpuMs >= before.cpuMs) {
            cpu = (current.cpuMs - before.cpuMs) / (seconds * 1000 * current.schedulers) * 100;
            cpu = Math.min(100, Math.max(0, cpu));
        }

        // The disk: what each file did since the last read, busiest first.
        const fileRows = [];
        let bytes = 0;
        let known = false;
        if (before && seconds > 0) {
            for (const [key, row] of current.files) {
                const old = before.files.get(key);
                if (!old) continue;
                known = true;
                const reads = num(row.num_of_reads) - num(old.num_of_reads);
                const writes = num(row.num_of_writes) - num(old.num_of_writes);
                const readBytes = num(row.num_of_bytes_read) - num(old.num_of_bytes_read);
                const writeBytes = num(row.num_of_bytes_written) - num(old.num_of_bytes_written);
                if (reads < 0 || writes < 0 || readBytes < 0 || writeBytes < 0) continue;
                bytes += readBytes + writeBytes;
                if (reads + writes === 0) continue;
                const readStall = num(row.io_stall_read_ms) - num(old.io_stall_read_ms);
                const writeStall = num(row.io_stall_write_ms) - num(old.io_stall_write_ms);
                fileRows.push({
                    database_name: row.database_name,
                    logical_name: row.logical_name,
                    type_desc: row.type_desc,
                    read_mb_s: round(readBytes / 1048576 / seconds, 2),
                    write_mb_s: round(writeBytes / 1048576 / seconds, 2),
                    reads: reads,
                    writes: writes,
                    avg_read_ms: reads > 0 ? round(readStall / reads, 1) : null,
                    avg_write_ms: writes > 0 ? round(writeStall / writes, 1) : null,
                    _bytes: readBytes + writeBytes
                });
            }
        }
        fileRows.sort((a, b) => b._bytes - a._bytes);

        const waitTypes = waiting.slice(0, MAX_WAIT_TYPES).map(row => ({ wait_type: row.wait_type, tasks: num(row.tasks), longest_ms: num(row.longest_ms) }));
        return {
            at: new Date().toISOString(),
            seconds: seconds === null ? null : round(seconds, 2),
            cpu: round(cpu, 1),
            batchesPerSecond: round(before ? ratePerSecond(current.batches, before.batches, seconds) : null, 1),
            diskMbPerSecond: known ? round(bytes / 1048576 / seconds, 2) : null,
            waitingTasks: waiting.reduce((sum, row) => sum + (num(row.tasks) || 0), 0),
            connections: num(counters.user_connections),
            waitTypes,
            files: fileRows.slice(0, MAX_FILES).map(row => {
                const shown = Object.assign({}, row);
                delete shown._bytes;
                return shown;
            }),
            processes: processes.map(row => Object.assign({}, row))
        };
    }
}

module.exports = { ActivitySampler, ratePerSecond, MAX_PROCESSES };
