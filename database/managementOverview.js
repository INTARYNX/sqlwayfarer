'use strict';

const { section } = require('./reportHelpers');
const { readHealth } = require('./managementDiagnostics');
const { RIGHTS_SQL } = require('./permissionErrors');

// === S0 Overview ============================================================
// What the Management tab opens on: the health findings, the volumes, the
// processor, the blocked sessions, the failed jobs and the availability groups.
// Each part is a section of the report, read on its own: one that this server or
// this login refuses is left out and named, the others stand. Everything is a
// read-only DMV or msdb query.

const VOLUMES_SQL = `SELECT DISTINCT v.volume_mount_point AS volume, v.logical_volume_name AS label,
       CAST(v.total_bytes / 1073741824.0 AS decimal(18, 1)) AS size_gb, CAST(v.available_bytes / 1073741824.0 AS decimal(18, 1)) AS free_gb,
       CAST(100.0 * v.available_bytes / NULLIF(v.total_bytes, 0) AS decimal(5, 1)) AS volume_free_pct
FROM sys.master_files f CROSS APPLY sys.dm_os_volume_stats(f.database_id, f.file_id) v
ORDER BY volume_free_pct`;

// One record a minute, kept for about four hours. The idle time is not known on Linux: only SQL Server is read.
const CPU_SQL = `SELECT minutes_ago, x.record.value('(./Record/SchedulerMonitorEvent/SystemHealth/ProcessUtilization)[1]', 'int') AS cpu_pct
FROM (
    SELECT TOP (240) CAST((i.ms_ticks - r.timestamp) / 60000 AS int) AS minutes_ago, CONVERT(xml, r.record) AS record
    FROM sys.dm_os_ring_buffers r CROSS JOIN sys.dm_os_sys_info i
    WHERE r.ring_buffer_type = N'RING_BUFFER_SCHEDULER_MONITOR' AND r.record LIKE N'%<SystemHealth>%'
    ORDER BY r.timestamp DESC
) x
ORDER BY minutes_ago DESC`;

const BLOCKING_SQL = `SELECT TOP (20) r.session_id, r.blocking_session_id, DB_NAME(r.database_id) AS database_name, s.login_name, r.wait_type,
       CAST(r.wait_time / 1000.0 AS decimal(18, 1)) AS wait_s
FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id
WHERE r.blocking_session_id <> 0
ORDER BY r.wait_time DESC`;

const JOBS_SQL = `SELECT TOP (20) j.name AS job_name, f.failures, CONVERT(varchar(19), f.last_failure, 120) AS last_failure,
       CASE last.run_status WHEN 0 THEN 'Failed' WHEN 1 THEN 'Succeeded' WHEN 2 THEN 'Retry' WHEN 3 THEN 'Canceled' END AS last_outcome,
       step.step_name, LEFT(step.message, 400) AS message
FROM msdb.dbo.sysjobs j
CROSS APPLY (
    SELECT COUNT(*) AS failures, MAX(msdb.dbo.agent_datetime(h.run_date, h.run_time)) AS last_failure
    FROM msdb.dbo.sysjobhistory h
    WHERE h.job_id = j.job_id AND h.step_id = 0 AND h.run_status = 0
      AND h.run_date >= CONVERT(int, CONVERT(char(8), DATEADD(DAY, -1, GETDATE()), 112))
      AND msdb.dbo.agent_datetime(h.run_date, h.run_time) >= DATEADD(HOUR, -24, GETDATE())
) f
OUTER APPLY (SELECT TOP (1) h.run_status FROM msdb.dbo.sysjobhistory h WHERE h.job_id = j.job_id AND h.step_id = 0 ORDER BY h.instance_id DESC) last
OUTER APPLY (SELECT TOP (1) h.step_name, h.message FROM msdb.dbo.sysjobhistory h WHERE h.job_id = j.job_id AND h.step_id > 0 AND h.run_status = 0 ORDER BY h.instance_id DESC) step
WHERE f.failures > 0
ORDER BY CASE WHEN last.run_status = 0 THEN 0 ELSE 1 END, f.last_failure DESC`;

const GROUPS_SQL = `SELECT g.name AS group_name, r.replica_server_name, s.role_desc, s.connected_state_desc, s.synchronization_health_desc
FROM sys.availability_groups g
JOIN sys.availability_replicas r ON r.group_id = g.group_id
JOIN sys.dm_hadr_availability_replica_states s ON s.replica_id = r.replica_id
ORDER BY s.synchronization_health, g.name, r.replica_server_name`;

const PARTS = [
    { title: 'Volumes', columns: ['volume', 'label', 'size_gb', 'free_gb', 'volume_free_pct'], sql: VOLUMES_SQL },
    { title: 'Processor', columns: ['minutes_ago', 'cpu_pct'], sql: CPU_SQL },
    { title: 'Blocked sessions', columns: ['session_id', 'blocking_session_id', 'database_name', 'login_name', 'wait_type', 'wait_s'], sql: BLOCKING_SQL, sessions: true },
    { title: 'Failed jobs', columns: ['job_name', 'failures', 'last_failure', 'last_outcome', 'step_name', 'message'], sql: JOBS_SQL },
    { title: 'Availability groups', columns: ['group_name', 'replica_server_name', 'role_desc', 'connected_state_desc', 'synchronization_health_desc'], sql: GROUPS_SQL, quiet: true }
];

async function run(reports) {
    const refused = [];
    const attempt = async (title, read) => {
        try {
            return await read();
        } catch (error) {
            refused.push({ part: title, reason: String(error.message || error).split(/\r?\n/)[0] });
            return null;
        }
    };
    // Without the permission, the server answers with this session alone, not with an error:
    // "nothing is blocked" would be said of what was never seen.
    const rights = reports.rows(null, RIGHTS_SQL, { database: 'master' }).then(rows => rows[0], () => null);
    const readPart = async part => {
        if (part.sessions && ((await rights) || {}).sessions === 0) throw new Error('This account does not have the VIEW SERVER STATE permission on the server. An administrator can grant it.');
        return reports.rows(null, part.sql);
    };
    const [health, ...parts] = await Promise.all([
        attempt('Findings', () => readHealth(reports, { logs: false })),
        ...PARTS.map(part => attempt(part.title, () => readPart(part)))
    ]);
    const sections = [];
    if (health) {
        sections.push(section('Findings', ['severity', 'database_name', 'finding'], health.findings));
        sections.push(section('Databases', ['database_name', 'state_desc', 'recovery_model_desc', 'last_full_backup', 'last_log_backup', 'last_good_checkdb'], health.databases));
    }
    PARTS.forEach((part, index) => {
        // A server without availability groups has nothing to say about them.
        if (parts[index] && !(part.quiet && parts[index].length === 0)) sections.push(section(part.title, part.columns, parts[index]));
    });
    const missing = refused.filter(item => !(PARTS.find(part => part.title === item.part) || {}).quiet);
    // The same reason is said once.
    const reasons = new Map();
    for (const item of missing) reasons.set(item.reason, [...(reasons.get(item.reason) || []), item.part.toLowerCase()]);
    return {
        layout: 'overview',
        sections,
        sql: [...(health ? [health.sql] : []), ...PARTS.map(part => part.sql + ';')].join('\n\n'),
        note: missing.length ? `Not available here: ${[...reasons].map(([reason, names]) => `${names.join(', ')} (${reason})`).join('; ')}` : ''
    };
}

module.exports = { run };
