'use strict';

const { bracketIdentifier } = require('./sqlIdentifier');
const { literal } = require('./managementScripts');
const { section, intParam, choiceParam, tableFilter, sqlWithParams } = require('./reportHelpers');

// === Diagnostic reports of the Management tab ===============================
// Health, error log, waits, file I/O, memory, tempdb, deadlocks, Query Store and
// index advice. Like every report they are read-only SELECT / DMV queries run on
// the tab's connection (sp_readerrorlog only reads the log). `reports` is the
// ManagementReports instance: it runs the queries.

const DIAGNOSTIC_REPORTS = new Set(['S10', 'S12', 'S13', 'S14', 'S15', 'S16', 'S17', 'B22', 'I8', 'I9', 'I10', 'M11']);
// The ones that read the instance catalog, msdb, tempdb or the system_health session.
const INSTANCE_DIAGNOSTICS = new Set(['S10', 'S12', 'S15', 'S17']);

const DAY_MS = 24 * 3600 * 1000;
// A full backup older than this, or a log backup older than the second one, is a finding.
const FULL_BACKUP_DAYS = 7;
const LOG_BACKUP_HOURS = 24;
const CHECKDB_DAYS = 30;
const MANY_VLF = 1000;

function utcTime(text) {
    if (!text) return null;
    const time = Date.parse(String(text).replace(' ', 'T') + 'Z');
    return Number.isFinite(time) ? time : null;
}

// What a database or the instance needs a look at, from the rows of the health report.
// `now` is the time of the server ('yyyy-mm-dd hh:mm:ss').
function healthFindings(databases, configuration, now) {
    const findings = [];
    // `check` names the check: the page knows the fix of each one (webview/managementLinks.js).
    const add = (severity, database, finding, check) => findings.push({ severity, database_name: database, finding, check });
    const current = utcTime(now);
    const age = text => {
        const time = utcTime(text);
        return time === null || current === null ? null : current - time;
    };
    for (const row of databases) {
        const name = row.database_name;
        if (name === 'tempdb') continue;
        if (row.state_desc !== 'ONLINE') {
            add('High', name, `The database is ${row.state_desc}.`, { OFFLINE: 'offline', RESTORING: 'restoring', SUSPECT: 'damaged', EMERGENCY: 'damaged' }[row.state_desc]);
            continue;
        }
        const fullAge = age(row.last_full_backup);
        if (row.last_full_backup === null || row.last_full_backup === undefined) {
            add('High', name, 'No full backup in the msdb history.', 'fullBackup');
        } else if (fullAge !== null && fullAge > FULL_BACKUP_DAYS * DAY_MS) {
            add('High', name, `The last full backup is ${Math.floor(fullAge / DAY_MS)} days old.`, 'fullBackup');
        }
        if (row.recovery_model_desc === 'FULL' && name !== 'model') {
            const logAge = age(row.last_log_backup);
            if (row.last_log_backup === null || row.last_log_backup === undefined) {
                add('High', name, 'The recovery model is FULL and no log backup was ever taken: the log is never truncated.', 'logBackup');
            } else if (logAge !== null && logAge > LOG_BACKUP_HOURS * 3600 * 1000) {
                add('Medium', name, `The recovery model is FULL and the last log backup is ${Math.floor(logAge / 3600000)} hours old.`, 'logBackup');
            }
        }
        const checkAge = age(row.last_good_checkdb);
        if (name !== 'model' && name !== 'msdb' && name !== 'master') {
            if (row.last_good_checkdb === null || row.last_good_checkdb === undefined || String(row.last_good_checkdb).startsWith('1900')) {
                add('Medium', name, 'DBCC CHECKDB never completed without errors (or the date is unknown).', 'checkdb');
            } else if (checkAge !== null && checkAge > CHECKDB_DAYS * DAY_MS) {
                add('Medium', name, `The last good DBCC CHECKDB is ${Math.floor(checkAge / DAY_MS)} days old.`, 'checkdb');
            }
        }
        if (Number(row.is_auto_close_on) === 1) add('Medium', name, 'AUTO_CLOSE is ON.', 'autoClose');
        if (Number(row.is_auto_shrink_on) === 1) add('Medium', name, 'AUTO_SHRINK is ON: it fragments the indexes and loops with the growth.', 'autoShrink');
        if (row.page_verify_option_desc && row.page_verify_option_desc !== 'CHECKSUM') {
            add('Medium', name, `PAGE_VERIFY is ${row.page_verify_option_desc}, not CHECKSUM.`, 'pageVerify');
        }
        if (Number(row.vlf_count) > MANY_VLF) {
            add('Low', name, `${row.vlf_count} virtual log files: a slow recovery and slow log backups. Grow the log in larger steps.`, 'logParts');
        }
    }
    for (const row of configuration) {
        if (row.name === 'max server memory (MB)' && Number(row.value_in_use) === 2147483647) {
            add('Medium', '(instance)', 'max server memory is still the default (unlimited): leave memory to the operating system.', 'memory');
        }
        if (row.name === 'cost threshold for parallelism' && Number(row.value_in_use) === 5) {
            add('Low', '(instance)', 'cost threshold for parallelism is still 5, a value from the 90s.', 'parallelism');
        }
    }
    const rank = { High: 0, Medium: 1, Low: 2 };
    return findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

// The waits of the server that only say "nothing to do": a sleeping thread is not a bottleneck.
const BENIGN_WAITS = [
    'BROKER_EVENTHANDLER', 'BROKER_RECEIVE_WAITFOR', 'BROKER_TASK_STOP', 'BROKER_TO_FLUSH', 'BROKER_TRANSMITTER',
    'CHECKPOINT_QUEUE', 'CHKPT', 'CLR_AUTO_EVENT', 'CLR_MANUAL_EVENT', 'CLR_SEMAPHORE', 'DIRTY_PAGE_POLL',
    'DISPATCHER_QUEUE_SEMAPHORE', 'EXECSYNC', 'FSAGENT', 'FT_IFTS_SCHEDULER_IDLE_WAIT', 'FT_IFTSHC_MUTEX',
    'HADR_CLUSAPI_CALL', 'HADR_FILESTREAM_IOMGR_IOCOMPLETION', 'HADR_LOGCAPTURE_WAIT', 'HADR_NOTIFICATION_DEQUEUE',
    'HADR_TIMER_TASK', 'HADR_WORK_QUEUE', 'KSOURCE_WAKEUP', 'LAZYWRITER_SLEEP', 'LOGMGR_QUEUE', 'MEMORY_ALLOCATION_EXT',
    'ONDEMAND_TASK_QUEUE', 'PARALLEL_REDO_DRAIN_WORKER', 'PARALLEL_REDO_LOG_CACHE', 'PARALLEL_REDO_TRAN_LIST',
    'PARALLEL_REDO_WORKER_SYNC', 'PARALLEL_REDO_WORKER_WAIT_WORK', 'PREEMPTIVE_XE_GETTARGETSTATE',
    'PWAIT_ALL_COMPONENTS_INITIALIZED', 'PWAIT_DIRECTLOGCONSUMER_GETNEXT', 'QDS_PERSIST_TASK_MAIN_LOOP_SLEEP',
    'QDS_ASYNC_QUEUE', 'QDS_CLEANUP_STALE_QUERIES_TASK_MAIN_LOOP_SLEEP', 'QDS_SHUTDOWN_QUEUE', 'REDO_THREAD_PENDING_WORK',
    'REQUEST_FOR_DEADLOCK_SEARCH', 'RESOURCE_QUEUE', 'SERVER_IDLE_CHECK', 'SLEEP_BPOOL_FLUSH', 'SLEEP_DBSTARTUP',
    'SLEEP_DCOMSTARTUP', 'SLEEP_MASTERDBREADY', 'SLEEP_MASTERMDREADY', 'SLEEP_MASTERUPGRADED', 'SLEEP_MSDBSTARTUP',
    'SLEEP_SYSTEMTASK', 'SLEEP_TASK', 'SLEEP_TEMPDBSTARTUP', 'SNI_HTTP_ACCEPT', 'SOS_WORK_DISPATCHER',
    'SP_SERVER_DIAGNOSTICS_SLEEP', 'SQLTRACE_BUFFER_FLUSH', 'SQLTRACE_INCREMENTAL_FLUSH_SLEEP', 'SQLTRACE_WAIT_ENTRIES',
    'VDI_CLIENT_OTHER', 'WAIT_FOR_RESULTS', 'WAITFOR', 'WAITFOR_TASKTHREAD', 'WAIT_XTP_RECOVERY', 'WAIT_XTP_HOST_WAIT',
    'WAIT_XTP_OFFLINE_CKPT_NEW_LOG', 'WAIT_XTP_CKPT_CLOSE', 'XE_DISPATCHER_JOIN', 'XE_DISPATCHER_WAIT',
    'XE_LIVE_TARGET_TVF', 'XE_TIMER_EVENT',
    // Background threads of 2019 and later, mirroring, and what only waits for the operating system to be asked.
    'PVS_PREALLOCATE', 'AZURE_IMDS_VERSIONS', 'DBMIRROR_DBM_EVENT', 'DBMIRROR_EVENTS_QUEUE', 'DBMIRROR_WORKER_QUEUE', 'DBMIRRORING_CMD',
    'HADR_FABRIC_CALLBACK', 'POPULATE_LOCK_ORDINALS', 'PREEMPTIVE_HADR_LEASE_MECHANISM', 'PREEMPTIVE_OS_FLUSHFILEBUFFERS', 'PREEMPTIVE_SP_SERVER_DIAGNOSTICS',
    'PWAIT_EXTENSIBILITY_CLEANUP_TASK', 'UCS_SESSION_REGISTRATION', 'XTP_PREEMPTIVE_TASK'
];

// A short reading of the waits that come up most often.
const WAIT_MEANING = `CASE
           WHEN wait_type IN ('CXPACKET', 'CXCONSUMER') THEN 'Parallelism: threads of a parallel query wait for each other'
           WHEN wait_type = 'SOS_SCHEDULER_YIELD' THEN 'CPU pressure: a task gave up the processor'
           WHEN wait_type LIKE 'PAGEIOLATCH%' THEN 'Reading data pages from disk'
           WHEN wait_type LIKE 'PAGELATCH%' THEN 'Contention on a page in memory (tempdb, last page of an index)'
           WHEN wait_type = 'WRITELOG' THEN 'Flushing the transaction log to disk'
           WHEN wait_type LIKE 'LCK[_]M[_]%' THEN 'Waiting for a lock held by another session (blocking)'
           WHEN wait_type = 'ASYNC_NETWORK_IO' THEN 'The client reads the results slowly'
           WHEN wait_type = 'RESOURCE_SEMAPHORE' THEN 'Waiting for a memory grant'
           WHEN wait_type = 'THREADPOOL' THEN 'No worker thread available'
           WHEN wait_type = 'IO_COMPLETION' THEN 'Non-data I/O (sorts, spills, backups)'
           WHEN wait_type LIKE 'HADR[_]SYNC[_]COMMIT' THEN 'Availability group: waiting for the synchronous replica'
           WHEN wait_type = 'WRITE_COMPLETION' THEN 'Writing to a file (backup, checkpoint)'
           WHEN wait_type = 'PRINT_ROLLBACK_PROGRESS' THEN 'ALTER DATABASE waits for the sessions it rolls back'
           WHEN wait_type = 'MSQL_XP' THEN 'An extended procedure is running'
           WHEN wait_type = 'CXSYNC_PORT' THEN 'Parallelism: threads of a parallel query open and close together'
           WHEN wait_type IN ('ASYNC_IO_COMPLETION', 'BACKUPTHREAD') THEN 'Long I/O: a backup, a restore, a file that is created'
           WHEN wait_type LIKE 'PREEMPTIVE[_]OS[_]%' THEN 'Waiting for a call to the operating system'
           WHEN wait_type = 'BACKUPIO' OR wait_type = 'BACKUPBUFFER' THEN 'A backup is running'
       END`;

// The tail of a Query Store error on a server without Query Store.
function queryStoreMissing(error) {
    return /Invalid object name 'sys\.(database_query_store_options|query_store_)/i.test(String(error && error.message));
}

function firstLine(message) {
    return String(message || '').split(/\r?\n/)[0];
}

async function run(reports, action, database, p) {
    if (INSTANCE_DIAGNOSTICS.has(action)) await reports.requireInstance(`Report ${action}`);
    switch (action) {
        case 'S12': return health(reports);
        case 'S13': return errorLog(reports, p);
        case 'S14': return waits(reports, p);
        case 'S15': return fileIo(reports);
        case 'S16': return memory(reports);
        case 'S17': return tempdb(reports);
        case 'S10': return deadlocks(reports, p);
        case 'B22': return queryStore(reports, reports.requireDatabase(database), p);
        case 'I8': return unusedIndexes(reports, reports.requireDatabase(database));
        case 'I9': return duplicateIndexes(reports, reports.requireDatabase(database));
        case 'I10': return foreignKeysWithoutIndex(reports, reports.requireDatabase(database));
        case 'M11': return maintenanceByThreshold(reports, reports.requireDatabase(database), p);
        default: throw new Error(`Unknown diagnostic report '${action}'.`);
    }
}

// === S12 Health check =======================================================

// The rows and the findings of the health report. `logs`: count the virtual log files too, which
// reads the log of every database.
async function readHealth(reports, { logs }) {
    const databasesSql = `SELECT d.name AS database_name, d.state_desc, d.recovery_model_desc,
       CONVERT(varchar(19), NULLIF(CAST(DATABASEPROPERTYEX(d.name, 'LastGoodCheckDbTime') AS datetime), '19000101'), 120) AS last_good_checkdb,
       CONVERT(varchar(19), b.last_full, 120) AS last_full_backup,
       CONVERT(varchar(19), b.last_diff, 120) AS last_diff_backup,
       CONVERT(varchar(19), b.last_log, 120) AS last_log_backup,
       d.is_auto_close_on, d.is_auto_shrink_on, d.page_verify_option_desc, d.compatibility_level, d.is_read_only
FROM sys.databases d
OUTER APPLY (
    SELECT MAX(CASE WHEN bs.type = 'D' AND bs.is_copy_only = 0 THEN bs.backup_finish_date END) AS last_full,
           MAX(CASE WHEN bs.type = 'I' THEN bs.backup_finish_date END) AS last_diff,
           MAX(CASE WHEN bs.type = 'L' THEN bs.backup_finish_date END) AS last_log
    FROM msdb.dbo.backupset bs WHERE bs.database_name = d.name
) b
WHERE d.source_database_id IS NULL
ORDER BY CASE WHEN d.database_id <= 4 THEN 0 ELSE 1 END, d.name`;
    const logSql = `SELECT d.name AS database_name, COUNT(*) AS vlf_count
FROM sys.databases d
CROSS APPLY sys.dm_db_log_info(d.database_id) li
WHERE d.state = 0
GROUP BY d.name`;
    const configSql = `SELECT name, CAST(value_in_use AS bigint) AS value_in_use FROM sys.configurations
WHERE name IN ('max server memory (MB)', 'cost threshold for parallelism')`;
    const timeSql = 'SELECT CONVERT(varchar(19), SYSDATETIME(), 120) AS server_time';

    const databases = await reports.rows(null, databasesSql);
    const clock = await reports.rows(null, timeSql);
    const configuration = await reports.rows(null, configSql);
    // The virtual log files need SQL Server 2016 SP2; without them the rest of the report stands.
    let logNote = '';
    let vlf = new Map();
    if (logs) try {
        const counted = await reports.rows(null, logSql);
        vlf = new Map(counted.map(row => [row.database_name, Number(row.vlf_count)]));
    } catch {
        logNote = ' The number of virtual log files is not available on this server.';
    }
    const rows = databases.map(row => Object.assign({}, row, { vlf_count: vlf.has(row.database_name) ? vlf.get(row.database_name) : null }));
    const now = clock[0] ? clock[0].server_time : null;
    const findings = healthFindings(rows, configuration, now);
    return { databases: rows, findings, logNote, sql: [databasesSql, ...(logs ? [logSql] : [])].join(';\n') + ';' };
}

async function health(reports) {
    const { databases: rows, findings, logNote, sql } = await readHealth(reports, { logs: true });
    return {
        sections: [
            section('Findings', ['severity', 'database_name', 'finding'], findings),
            section('Databases', ['database_name', 'state_desc', 'recovery_model_desc', 'last_good_checkdb', 'last_full_backup', 'last_diff_backup', 'last_log_backup', 'vlf_count', 'is_auto_close_on', 'is_auto_shrink_on', 'page_verify_option_desc', 'compatibility_level', 'is_read_only'], rows)
        ],
        sql,
        note: `${findings.length === 0 ? 'Nothing to report.' : `${findings.length} finding${findings.length === 1 ? '' : 's'}.`} The backup dates come from the msdb history, the last good CHECKDB from the database itself.${logNote}`
    };
}

// === S13 Error log ==========================================================

async function errorLog(reports, p) {
    const log = intParam(p.log, 'Log number', 0, 99, 0);
    const hours = intParam(p.hours, 'Hours', 0, 8760, 24);
    const search = String(p.search == null ? '' : p.search).trim() || null;
    const clock = await reports.rows(null, 'SELECT SYSDATETIME() AS server_time');
    const rows = await reports.rows(null, 'EXEC master.dbo.sp_readerrorlog @log, 1, @search', { log, search });
    const now = clock[0] && clock[0].server_time instanceof Date ? clock[0].server_time.getTime() : null;
    const kept = rows
        .filter(row => hours === 0 || now === null || !(row.LogDate instanceof Date) || row.LogDate.getTime() >= now - hours * 3600 * 1000)
        .map(row => ({ log_date: row.LogDate, process_info: row.ProcessInfo, text: row.Text }))
        .sort((a, b) => (b.log_date instanceof Date ? b.log_date.getTime() : 0) - (a.log_date instanceof Date ? a.log_date.getTime() : 0));
    const statement = `EXEC master.dbo.sp_readerrorlog ${log}, 1${search ? `, ${literal(search)}` : ''};`;
    return {
        sections: [section('Error log', ['log_date', 'process_info', 'text'], kept)],
        sql: statement,
        note: `${hours ? `The last ${hours} hour${hours === 1 ? '' : 's'} of` : 'All of'} the SQL Server log ${log === 0 ? '(current)' : `number ${log}`}${search ? `, lines with "${search}"` : ''}, newest first.`
    };
}

// === S14 Wait statistics ====================================================

async function waits(reports, p) {
    const top = intParam(p.top, 'Top', 1, 100, 20);
    const sql = `SELECT TOP (${top}) wait_type,
       waiting_tasks_count,
       CAST(wait_time_ms / 1000.0 AS decimal(18,2)) AS wait_time_s,
       CAST((wait_time_ms - signal_wait_time_ms) / 1000.0 AS decimal(18,2)) AS resource_wait_s,
       CAST(signal_wait_time_ms / 1000.0 AS decimal(18,2)) AS signal_wait_s,
       CAST(wait_time_ms * 1.0 / NULLIF(waiting_tasks_count, 0) AS decimal(18,2)) AS avg_wait_ms,
       CAST(100.0 * wait_time_ms / NULLIF(SUM(wait_time_ms) OVER (), 0) AS decimal(5,2)) AS percent_of_waits,
       ${WAIT_MEANING} AS meaning
FROM sys.dm_os_wait_stats
WHERE waiting_tasks_count > 0
  AND wait_type NOT IN (${BENIGN_WAITS.map(literal).join(', ')})
ORDER BY wait_time_ms DESC`;
    const rows = await reports.rows(null, sql);
    const start = await reports.rows(null, 'SELECT CONVERT(varchar(19), sqlserver_start_time, 120) AS started FROM sys.dm_os_sys_info').catch(() => []);
    return {
        sections: [section('Waits', ['wait_type', 'waiting_tasks_count', 'wait_time_s', 'resource_wait_s', 'signal_wait_s', 'avg_wait_ms', 'percent_of_waits', 'meaning'], rows)],
        sql,
        note: `Waits since ${start[0] ? start[0].started : 'the last restart'} (or the last time they were cleared); the idle waits of sleeping threads are left out. A high signal wait means CPU pressure.`
    };
}

// === S15 File I/O latency ===================================================

async function fileIo(reports) {
    const sql = `SELECT DB_NAME(vfs.database_id) AS database_name, mf.type_desc, mf.physical_name,
       vfs.num_of_reads, vfs.num_of_writes,
       CAST(vfs.num_of_bytes_read / 1048576.0 AS decimal(18,2)) AS read_mb,
       CAST(vfs.num_of_bytes_written / 1048576.0 AS decimal(18,2)) AS written_mb,
       CAST(vfs.io_stall_read_ms * 1.0 / NULLIF(vfs.num_of_reads, 0) AS decimal(18,1)) AS avg_read_ms,
       CAST(vfs.io_stall_write_ms * 1.0 / NULLIF(vfs.num_of_writes, 0) AS decimal(18,1)) AS avg_write_ms,
       vfs.io_stall AS io_stall_ms
FROM sys.dm_io_virtual_file_stats(NULL, NULL) vfs
JOIN sys.master_files mf ON mf.database_id = vfs.database_id AND mf.file_id = vfs.file_id
ORDER BY vfs.io_stall DESC`;
    const rows = await reports.rows(null, sql);
    return {
        sections: [section('File I/O', ['database_name', 'type_desc', 'physical_name', 'num_of_reads', 'num_of_writes', 'read_mb', 'written_mb', 'avg_read_ms', 'avg_write_ms', 'io_stall_ms'], rows)],
        sql,
        note: 'Since the last restart. As a rule of thumb, data files above 20 ms and log files above 5 ms of average latency deserve a look.'
    };
}

// === S16 Memory =============================================================

async function memory(reports) {
    const systemSql = `SELECT CAST(total_physical_memory_kb / 1024.0 AS decimal(18,1)) AS total_physical_mb,
       CAST(available_physical_memory_kb / 1024.0 AS decimal(18,1)) AS available_physical_mb,
       CAST(total_page_file_kb / 1024.0 AS decimal(18,1)) AS total_page_file_mb,
       CAST(available_page_file_kb / 1024.0 AS decimal(18,1)) AS available_page_file_mb,
       system_memory_state_desc
FROM sys.dm_os_sys_memory`;
    const processSql = `SELECT CAST(physical_memory_in_use_kb / 1024.0 AS decimal(18,1)) AS sql_server_memory_mb,
       CAST(locked_page_allocations_kb / 1024.0 AS decimal(18,1)) AS locked_pages_mb,
       CAST(large_page_allocations_kb / 1024.0 AS decimal(18,1)) AS large_pages_mb,
       memory_utilization_percentage, process_physical_memory_low, process_virtual_memory_low
FROM sys.dm_os_process_memory`;
    const counterSql = `SELECT RTRIM(object_name) AS object_name, RTRIM(counter_name) AS counter_name, cntr_value
FROM sys.dm_os_performance_counters
WHERE (object_name LIKE '%:Buffer Manager%' AND counter_name IN ('Page life expectancy', 'Lazy writes/sec'))
   OR (object_name LIKE '%:Memory Manager%' AND counter_name IN ('Total Server Memory (KB)', 'Target Server Memory (KB)', 'Memory Grants Pending', 'Memory Grants Outstanding'))
ORDER BY object_name, counter_name`;
    const clerkSql = `SELECT TOP (10) type AS clerk_type,
       CAST(SUM(pages_kb) / 1024.0 AS decimal(18,1)) AS memory_mb
FROM sys.dm_os_memory_clerks
GROUP BY type
ORDER BY SUM(pages_kb) DESC`;
    const system = await reports.rows(null, systemSql);
    const processRows = await reports.rows(null, processSql);
    const counters = await reports.rows(null, counterSql);
    const clerks = await reports.rows(null, clerkSql);
    return {
        sections: [
            section('System', ['total_physical_mb', 'available_physical_mb', 'total_page_file_mb', 'available_page_file_mb', 'system_memory_state_desc'], system),
            section('SQL Server process', ['sql_server_memory_mb', 'locked_pages_mb', 'large_pages_mb', 'memory_utilization_percentage', 'process_physical_memory_low', 'process_virtual_memory_low'], processRows),
            section('Counters', ['object_name', 'counter_name', 'cntr_value'], counters),
            section('Largest memory clerks', ['clerk_type', 'memory_mb'], clerks)
        ],
        sql: [systemSql, processSql, counterSql, clerkSql].join(';\n') + ';',
        note: 'Page life expectancy is in seconds; a value that keeps falling under a few hundred seconds means the buffer pool is too small for the workload. Memory grants pending above zero means queries wait for memory.'
    };
}

// === S17 tempdb =============================================================

async function tempdb(reports) {
    const spaceSql = `SELECT CAST(SUM(total_page_count) * 8 / 1024.0 AS decimal(18,1)) AS total_mb,
       CAST(SUM(unallocated_extent_page_count) * 8 / 1024.0 AS decimal(18,1)) AS free_mb,
       CAST(SUM(user_object_reserved_page_count) * 8 / 1024.0 AS decimal(18,1)) AS user_objects_mb,
       CAST(SUM(internal_object_reserved_page_count) * 8 / 1024.0 AS decimal(18,1)) AS internal_objects_mb,
       CAST(SUM(version_store_reserved_page_count) * 8 / 1024.0 AS decimal(18,1)) AS version_store_mb
FROM sys.dm_db_file_space_usage`;
    const filesSql = `SELECT name AS logical_name, type_desc, physical_name,
       CAST(size * 8 / 1024.0 AS decimal(18,1)) AS size_mb,
       CASE WHEN max_size = -1 THEN 'UNLIMITED' ELSE CAST(CAST(max_size * 8 / 1024.0 AS decimal(18,1)) AS varchar(32)) END AS max_size_mb,
       CASE WHEN is_percent_growth = 1 THEN CAST(growth AS varchar(10)) + '%'
            ELSE CAST(CAST(growth * 8 / 1024.0 AS decimal(18,1)) AS varchar(32)) + ' MB' END AS growth
FROM sys.database_files ORDER BY file_id`;
    const sessionSql = `SELECT TOP (20) s.session_id, s.login_name, s.host_name, s.program_name,
       CAST((u.user_objects_alloc_page_count - u.user_objects_dealloc_page_count) * 8 / 1024.0 AS decimal(18,1)) AS user_objects_mb,
       CAST((u.internal_objects_alloc_page_count - u.internal_objects_dealloc_page_count) * 8 / 1024.0 AS decimal(18,1)) AS internal_objects_mb
FROM sys.dm_db_session_space_usage u
JOIN sys.dm_exec_sessions s ON s.session_id = u.session_id
WHERE s.is_user_process = 1
  AND (u.user_objects_alloc_page_count - u.user_objects_dealloc_page_count) + (u.internal_objects_alloc_page_count - u.internal_objects_dealloc_page_count) > 0
ORDER BY (u.user_objects_alloc_page_count - u.user_objects_dealloc_page_count) + (u.internal_objects_alloc_page_count - u.internal_objects_dealloc_page_count) DESC`;
    const space = await reports.rows('tempdb', spaceSql);
    const files = await reports.rows('tempdb', filesSql);
    const sessions = await reports.rows('tempdb', sessionSql);
    return {
        sections: [
            section('Space', ['total_mb', 'free_mb', 'user_objects_mb', 'internal_objects_mb', 'version_store_mb'], space),
            section('Files', ['logical_name', 'type_desc', 'physical_name', 'size_mb', 'max_size_mb', 'growth'], files),
            section('Sessions using tempdb', ['session_id', 'login_name', 'host_name', 'program_name', 'user_objects_mb', 'internal_objects_mb'], sessions)
        ],
        sql: 'USE [tempdb];\nGO\n' + [spaceSql, filesSql, sessionSql].join(';\n') + ';',
        note: 'User objects are temporary tables, internal objects sorts, hashes and spools, the version store the row versions of snapshot isolation. The sessions listed hold allocations of the session; the running request is in the Sessions report.'
    };
}

// === S10 Deadlocks ==========================================================

async function deadlocks(reports, p) {
    const top = intParam(p.top, 'Rows', 1, 1000, 200);
    const sql = `;WITH d AS (
    SELECT CAST(event_data AS xml) AS event_xml
    FROM sys.fn_xe_file_target_read_file(N'system_health*.xel', NULL, NULL, NULL)
    WHERE object_name = N'xml_deadlock_report'
)
SELECT TOP (${top}) CONVERT(varchar(19), d.event_xml.value('(event/@timestamp)[1]', 'datetime2'), 120) AS event_time_utc,
       CASE WHEN d.event_xml.exist('event/data/value/deadlock/victim-list/victimProcess[@id = sql:column("pid.id")]') = 1 THEN 'VICTIM' ELSE 'survivor' END AS role,
       p.n.value('@spid', 'int') AS spid,
       p.n.value('@loginname', 'nvarchar(128)') AS login_name,
       p.n.value('@hostname', 'nvarchar(128)') AS host_name,
       p.n.value('@currentdbname', 'nvarchar(128)') AS database_name,
       p.n.value('@waitresource', 'nvarchar(256)') AS wait_resource,
       p.n.value('@waittime', 'int') AS wait_time_ms,
       p.n.value('@isolationlevel', 'nvarchar(64)') AS isolation_level,
       LEFT(p.n.value('(inputbuf)[1]', 'nvarchar(max)'), 500) AS input_buffer
FROM d
CROSS APPLY d.event_xml.nodes('event/data/value/deadlock/process-list/process') p(n)
CROSS APPLY (SELECT p.n.value('@id', 'nvarchar(100)') AS id) pid
ORDER BY d.event_xml.value('(event/@timestamp)[1]', 'datetime2') DESC`;
    let rows;
    try {
        rows = await reports.rows(null, sql);
    } catch (error) {
        throw new Error(`The deadlocks of the system_health session cannot be read: ${firstLine(error.message)}`);
    }
    return {
        sections: [section('Deadlocks', ['event_time_utc', 'role', 'spid', 'login_name', 'host_name', 'database_name', 'wait_resource', 'wait_time_ms', 'isolation_level', 'input_buffer'], rows)],
        sql,
        note: 'The xml_deadlock_report events of the system_health session, newest first, one row per session of a deadlock; times are UTC. The session keeps a few files only (an old deadlock is gone), and a fresh deadlock can take a minute or two to reach them.'
    };
}

// === B22 Query Store ========================================================

async function queryStore(reports, db, p) {
    const top = intParam(p.top, 'Top', 1, 100, 20);
    const hours = intParam(p.hours, 'Hours', 1, 8760, 24);
    const sort = choiceParam(p.sort, 'Sort', ['DURATION', 'CPU', 'READS', 'EXECUTIONS'], 'DURATION');
    const order = { DURATION: 'total_duration_ms', CPU: 'total_cpu_ms', READS: 'total_logical_reads', EXECUTIONS: 'executions' }[sort];
    const optionsSql = `SELECT actual_state_desc, desired_state_desc, readonly_reason, query_capture_mode_desc,
       current_storage_size_mb, max_storage_size_mb, stale_query_threshold_days, interval_length_minutes, size_based_cleanup_mode_desc
FROM sys.database_query_store_options`;
    const topSql = `SELECT TOP (${top}) q.query_id,
       OBJECT_SCHEMA_NAME(q.object_id) + '.' + OBJECT_NAME(q.object_id) AS object_name,
       COUNT(DISTINCT p.plan_id) AS plans,
       SUM(rs.count_executions) AS executions,
       CAST(SUM(rs.avg_duration * rs.count_executions) / 1000.0 AS decimal(18,2)) AS total_duration_ms,
       CAST(SUM(rs.avg_duration * rs.count_executions) / NULLIF(SUM(rs.count_executions), 0) / 1000.0 AS decimal(18,2)) AS avg_duration_ms,
       CAST(SUM(rs.avg_cpu_time * rs.count_executions) / 1000.0 AS decimal(18,2)) AS total_cpu_ms,
       CAST(SUM(rs.avg_logical_io_reads * rs.count_executions) AS decimal(38,0)) AS total_logical_reads,
       LEFT(qt.query_sql_text, 2000) AS query_text
FROM sys.query_store_query q
JOIN sys.query_store_query_text qt ON qt.query_text_id = q.query_text_id
JOIN sys.query_store_plan p ON p.query_id = q.query_id
JOIN sys.query_store_runtime_stats rs ON rs.plan_id = p.plan_id
JOIN sys.query_store_runtime_stats_interval rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id
WHERE rsi.start_time >= DATEADD(HOUR, -${hours}, SYSUTCDATETIME())
GROUP BY q.query_id, q.object_id, LEFT(qt.query_sql_text, 2000)
ORDER BY ${order} DESC`;
    let options;
    try {
        options = await reports.rows(db, optionsSql);
    } catch (error) {
        if (queryStoreMissing(error)) throw new Error('Query Store needs SQL Server 2016 or later (or Azure SQL).');
        throw error;
    }
    const state = options[0] ? options[0].actual_state_desc : null;
    if (!options[0] || state === 'OFF') {
        return {
            sections: [section('Query Store', Object.keys(options[0] || { actual_state_desc: '' }), options)],
            sql: optionsSql,
            note: 'Query Store is OFF in this database: "Query Store: enable, disable, clear" writes the script that turns it on.'
        };
    }
    const queries = await reports.rows(db, topSql);
    const ids = queries.map(row => Number(row.query_id)).filter(Number.isInteger);
    let plans = [];
    let plansSql = '';
    if (ids.length) {
        plansSql = `SELECT p.query_id, p.plan_id, p.is_forced_plan,
       SUM(rs.count_executions) AS executions,
       CAST(SUM(rs.avg_duration * rs.count_executions) / NULLIF(SUM(rs.count_executions), 0) / 1000.0 AS decimal(18,2)) AS avg_duration_ms,
       CAST(SUM(rs.avg_cpu_time * rs.count_executions) / NULLIF(SUM(rs.count_executions), 0) / 1000.0 AS decimal(18,2)) AS avg_cpu_ms,
       CONVERT(varchar(19), MAX(rs.last_execution_time), 120) AS last_execution_utc
FROM sys.query_store_plan p
JOIN sys.query_store_runtime_stats rs ON rs.plan_id = p.plan_id
JOIN sys.query_store_runtime_stats_interval rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id
WHERE rsi.start_time >= DATEADD(HOUR, -${hours}, SYSUTCDATETIME())
  AND p.query_id IN (${ids.join(', ')})
  AND p.query_id IN (SELECT query_id FROM sys.query_store_plan GROUP BY query_id HAVING COUNT(*) > 1)
GROUP BY p.query_id, p.plan_id, p.is_forced_plan
ORDER BY p.query_id, avg_duration_ms`;
        plans = await reports.rows(db, plansSql);
    }
    return {
        sections: [
            section('Query Store', ['actual_state_desc', 'desired_state_desc', 'readonly_reason', 'query_capture_mode_desc', 'current_storage_size_mb', 'max_storage_size_mb', 'stale_query_threshold_days', 'interval_length_minutes', 'size_based_cleanup_mode_desc'], options),
            section(`Top queries (last ${hours} hour${hours === 1 ? '' : 's'}, by ${sort.toLowerCase()})`, ['query_id', 'object_name', 'plans', 'executions', 'total_duration_ms', 'avg_duration_ms', 'total_cpu_ms', 'total_logical_reads', 'query_text'], queries),
            section('Plans of the queries that have several', ['query_id', 'plan_id', 'is_forced_plan', 'executions', 'avg_duration_ms', 'avg_cpu_ms', 'last_execution_utc'], plans)
        ],
        sql: [optionsSql, topSql, plansSql].filter(Boolean).join(';\n') + ';',
        note: 'A query with several plans whose average duration differs a lot is a regression candidate: "Query Store: force or unforce a plan" writes the script that pins the better plan.'
    };
}

// === I8 Unused indexes ======================================================

async function unusedIndexes(reports, db) {
    const sql = `SELECT s.name AS schema_name, t.name AS table_name, i.name AS index_name, i.type_desc,
       CAST(SUM(ps.used_page_count) * 8 / 1024.0 AS decimal(18,2)) AS size_mb,
       SUM(ps.row_count) AS row_count,
       ISNULL(u.user_updates, 0) AS user_updates,
       CONVERT(varchar(19), u.last_user_update, 120) AS last_user_update
FROM sys.indexes i
JOIN sys.tables t ON t.object_id = i.object_id
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.dm_db_partition_stats ps ON ps.object_id = i.object_id AND ps.index_id = i.index_id
LEFT JOIN sys.dm_db_index_usage_stats u ON u.database_id = DB_ID() AND u.object_id = i.object_id AND u.index_id = i.index_id
WHERE t.is_ms_shipped = 0 AND i.type = 2 AND i.name IS NOT NULL AND i.is_disabled = 0
  AND i.is_unique = 0 AND i.is_primary_key = 0 AND i.is_unique_constraint = 0
  AND ISNULL(u.user_seeks, 0) + ISNULL(u.user_scans, 0) + ISNULL(u.user_lookups, 0) = 0
GROUP BY s.name, t.name, i.name, i.type_desc, u.user_updates, u.last_user_update
ORDER BY SUM(ps.used_page_count) DESC, s.name, t.name, i.name`;
    const rows = await reports.rows(db, sql);
    const start = await reports.rows(null, 'SELECT CONVERT(varchar(19), sqlserver_start_time, 120) AS started FROM sys.dm_os_sys_info').catch(() => []);
    return {
        sections: [section('Indexes never read', ['schema_name', 'table_name', 'index_name', 'type_desc', 'size_mb', 'row_count', 'user_updates', 'last_user_update'], rows)],
        sql,
        note: `Nonclustered indexes that no query has read since ${start[0] ? start[0].started : 'the last restart'} (the usage counters start again with the instance), and that every write still has to maintain. Unique indexes and constraints are left out. Check a month-end or a yearly job before dropping one: "Script DROP INDEX" writes the statement.`
    };
}

// === I9 Duplicate and overlapping indexes ===================================

async function duplicateIndexes(reports, db) {
    const sql = `;WITH k AS (
    SELECT i.object_id, i.index_id, i.name, i.type, i.is_unique, i.is_primary_key, i.is_unique_constraint,
           ISNULL(i.filter_definition, N'') AS filter_definition,
           STUFF((SELECT ',' + CAST(ic.column_id AS varchar(10)) + CASE WHEN ic.is_descending_key = 1 THEN 'D' ELSE 'A' END
                  FROM sys.index_columns ic WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
                  ORDER BY ic.key_ordinal FOR XML PATH('')), 1, 1, '') AS keys,
           STUFF((SELECT ', ' + c.name FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                  WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
                  ORDER BY ic.key_ordinal FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, '') AS key_columns
    FROM sys.indexes i
    JOIN sys.tables t ON t.object_id = i.object_id
    WHERE t.is_ms_shipped = 0 AND i.type IN (1, 2) AND i.name IS NOT NULL AND i.is_disabled = 0
), pairs AS (
    -- a: the index that may go; b: the one that would do its work. What b does not have of a is lost.
    SELECT a.object_id, a.name AS index_name, b.name AS made_redundant_by, a.key_columns, b.key_columns AS other_key_columns,
           a.index_id, b.index_id AS other_id, CASE WHEN a.keys = b.keys THEN 1 ELSE 0 END AS same_keys,
           CASE WHEN b.type = 1 THEN NULL ELSE STUFF((SELECT ', ' + c.name FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                  WHERE ic.object_id = a.object_id AND ic.index_id = a.index_id AND ic.is_included_column = 1
                    AND NOT EXISTS (SELECT 1 FROM sys.index_columns o WHERE o.object_id = b.object_id AND o.index_id = b.index_id AND o.column_id = ic.column_id)
                  ORDER BY ic.index_column_id FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, '') END AS lost_includes,
           CASE WHEN EXISTS (SELECT column_id FROM sys.index_columns o WHERE o.object_id = b.object_id AND o.index_id = b.index_id AND o.is_included_column = 1
                             EXCEPT SELECT column_id FROM sys.index_columns ic WHERE ic.object_id = a.object_id AND ic.index_id = a.index_id) THEN 1 ELSE 0 END AS other_has_more,
           CASE WHEN b.type = 1 OR b.is_unique = 1 OR b.is_primary_key = 1 OR b.is_unique_constraint = 1 THEN 1 ELSE 0 END AS other_stays
    FROM k a
    JOIN k b ON b.object_id = a.object_id AND b.index_id <> a.index_id AND b.filter_definition = a.filter_definition
            AND (b.keys = a.keys OR b.keys LIKE a.keys + ',%')
    WHERE a.type = 2 AND a.is_unique = 0 AND a.is_primary_key = 0 AND a.is_unique_constraint = 0
)
SELECT OBJECT_SCHEMA_NAME(object_id) AS schema_name, OBJECT_NAME(object_id) AS table_name, index_name, made_redundant_by,
       CASE WHEN same_keys = 1 AND lost_includes IS NULL AND other_has_more = 0 THEN 'Same keys and includes'
            WHEN same_keys = 1 AND lost_includes IS NULL THEN 'Same keys, the other one includes more'
            WHEN same_keys = 1 THEN 'Same keys, other includes: one index with the includes of both would do'
            WHEN lost_includes IS NULL THEN 'Its keys start the keys of the other'
            ELSE 'Its keys start the keys of the other, which lacks some of its includes' END AS relation,
       key_columns, other_key_columns, ISNULL(lost_includes, '') AS lost_includes
FROM pairs
-- With the same keys, one of the two is listed: the one the other covers, and the last created when both would do.
WHERE same_keys = 0 OR other_stays = 1 OR (lost_includes IS NULL AND other_has_more = 1)
   OR (index_id > other_id AND (lost_includes IS NULL OR other_has_more = 1))
ORDER BY schema_name, table_name, index_name`;
    const rows = await reports.rows(db, sql);
    return {
        sections: [section('Redundant indexes', ['schema_name', 'table_name', 'index_name', 'made_redundant_by', 'relation', 'key_columns', 'other_key_columns', 'lost_includes'], rows)],
        sql,
        note: 'A nonclustered index whose keys are the same as, or the start of, the keys of another index on the same table: the other one can serve the same seeks. "lost_includes" are the columns the other one does not have: the queries that read them would go to the table, so add them to the other index before dropping this one.'
    };
}

// === I10 Foreign keys without an index ======================================

function foreignKeyIndexName(table, columns) {
    const parts = columns.replace(/[\[\]]/g, '').split(',').map(part => part.trim()).filter(Boolean);
    return `IX_${table}_${parts.join('_')}`.slice(0, 128);
}

async function foreignKeysWithoutIndex(reports, db) {
    const sql = `SELECT OBJECT_SCHEMA_NAME(fk.parent_object_id) AS schema_name, OBJECT_NAME(fk.parent_object_id) AS table_name,
       fk.name AS foreign_key,
       OBJECT_SCHEMA_NAME(fk.referenced_object_id) + '.' + OBJECT_NAME(fk.referenced_object_id) AS referenced_table,
       STUFF((SELECT ',' + QUOTENAME(c.name) FROM sys.foreign_key_columns fkc
              JOIN sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id
              WHERE fkc.constraint_object_id = fk.object_id ORDER BY fkc.constraint_column_id
              FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 1, '') AS fk_columns
FROM sys.foreign_keys fk
WHERE NOT EXISTS (
    SELECT 1 FROM sys.indexes i
    WHERE i.object_id = fk.parent_object_id AND i.index_id > 0 AND i.is_disabled = 0 AND i.type IN (1, 2)
      -- A filtered index does not have every row, unless it only leaves out the NULLs of the column.
      AND (i.has_filter = 0 OR i.filter_definition = (SELECT '(' + QUOTENAME(MAX(c.name)) + ' IS NOT NULL)' FROM sys.foreign_key_columns fkc
              JOIN sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id
              WHERE fkc.constraint_object_id = fk.object_id HAVING COUNT(*) = 1))
      -- The first columns of the index are those of the key, in whatever order.
      AND (SELECT COUNT(*) FROM sys.foreign_key_columns fkc WHERE fkc.constraint_object_id = fk.object_id)
        = (SELECT COUNT(*) FROM sys.foreign_key_columns fkc JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.column_id = fkc.parent_column_id
           WHERE fkc.constraint_object_id = fk.object_id
             AND ic.key_ordinal BETWEEN 1 AND (SELECT COUNT(*) FROM sys.foreign_key_columns n WHERE n.constraint_object_id = fk.object_id))
)
ORDER BY schema_name, table_name, fk.name`;
    const found = await reports.rows(db, sql);
    const rows = found.map(row => Object.assign({}, row, {
        suggested_index: `CREATE NONCLUSTERED INDEX ${bracketIdentifier(foreignKeyIndexName(row.table_name, row.fk_columns))} ON ${bracketIdentifier(row.schema_name)}.${bracketIdentifier(row.table_name)} (${row.fk_columns});`
    }));
    const statements = rows.map(row => row.suggested_index);
    return {
        sections: [section('Foreign keys without an index', ['schema_name', 'table_name', 'foreign_key', 'referenced_table', 'fk_columns', 'suggested_index'], rows)],
        sql: statements.length
            ? `-- Foreign keys with no index that starts with their columns: deleting or updating a row of the referenced table scans the child table.\n${statements.join('\n')}`
            : sql,
        note: 'Without an index on its columns, every delete or key update on the referenced table scans the child table, and the joins on the key scan it too. "Open in query" writes the CREATE INDEX statements; read them first, an index has a cost on writes.'
    };
}

// === M11 Maintenance by threshold ===========================================

async function maintenanceByThreshold(reports, db, p) {
    const reorganize = intParam(p.reorganizeAbove, 'Reorganize above (%)', 1, 100, 5);
    const rebuild = intParam(p.rebuildAbove, 'Rebuild above (%)', 1, 100, 30);
    const minPages = intParam(p.minPages, 'Minimum pages', 1, 2147483647, 1000);
    const online = choiceParam(p.online, 'Online', ['NO', 'YES'], 'NO') === 'YES';
    if (rebuild < reorganize) throw new Error('Rebuild above must not be lower than Reorganize above.');
    const filter = tableFilter(p);
    const sql = `SELECT s.name AS schema_name, t.name AS table_name, i.name AS index_name, i.type_desc,
       ips.partition_number,
       (SELECT COUNT(*) FROM sys.partitions pt WHERE pt.object_id = i.object_id AND pt.index_id = i.index_id) AS partition_count,
       CAST(ips.avg_fragmentation_in_percent AS decimal(5,2)) AS avg_fragmentation_in_percent,
       ips.page_count
FROM sys.tables t
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.indexes i ON i.object_id = t.object_id AND i.type IN (1, 2) AND i.name IS NOT NULL AND i.is_disabled = 0
CROSS APPLY sys.dm_db_index_physical_stats(DB_ID(), t.object_id, i.index_id, NULL, 'LIMITED') ips
WHERE t.is_ms_shipped = 0 AND ips.index_level = 0
  AND ips.avg_fragmentation_in_percent >= ${reorganize} AND ips.page_count >= ${minPages}
  AND ${filter.clause}
ORDER BY ips.avg_fragmentation_in_percent DESC, s.name, t.name, i.name`;
    const found = await reports.rows(db, sql, filter.params);
    const rows = found.map(row => {
        const action = Number(row.avg_fragmentation_in_percent) >= rebuild ? 'REBUILD' : 'REORGANIZE';
        const partition = Number(row.partition_count) > 1 ? ` PARTITION = ${Number(row.partition_number)}` : '';
        const withOnline = action === 'REBUILD' && online ? ' WITH (ONLINE = ON)' : '';
        const statement = `ALTER INDEX ${bracketIdentifier(row.index_name)} ON ${bracketIdentifier(row.schema_name)}.${bracketIdentifier(row.table_name)} ${action}${partition}${withOnline};`;
        return Object.assign({}, row, { action, statement });
    });
    const header = `-- Indexes of ${bracketIdentifier(db)} with at least ${minPages} pages: reorganize from ${reorganize}% of fragmentation, rebuild from ${rebuild}%.${online ? '' : '\n-- ONLINE = OFF: a rebuild locks its table; add WITH (ONLINE = ON) on Enterprise or Azure SQL.'}\n`;
    return {
        sections: [section('Indexes to maintain', ['action', 'avg_fragmentation_in_percent', 'page_count', 'schema_name', 'table_name', 'index_name', 'type_desc', 'partition_number', 'statement'], rows)],
        sql: rows.length ? header + rows.map(row => `${row.statement} -- ${row.avg_fragmentation_in_percent}%, ${row.page_count} pages`).join('\n') : sqlWithParams(sql, filter.params),
        note: `${rows.length} index${rows.length === 1 ? '' : 'es'} above the thresholds. The scan is LIMITED but still reads the upper levels of every index: run it outside peak hours on a big database. Nothing is run: "Open in query" writes the ALTER INDEX statements.`
    };
}

module.exports = { DIAGNOSTIC_REPORTS, run, readHealth, healthFindings, foreignKeyIndexName, BENIGN_WAITS };
