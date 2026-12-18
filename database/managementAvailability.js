'use strict';

const { section } = require('./reportHelpers');

// === High availability reports of the Management tab ========================
// Always On availability groups and log shipping. Read-only queries on the
// instance catalog and the DMVs (HA1) or msdb (HA2). `reports` is the
// ManagementReports instance: it runs the queries.

const AVAILABILITY_REPORTS = new Set(['HA1', 'HA2']);
const INSTANCE_AVAILABILITY = new Set(['HA1', 'HA2']);

async function run(reports, action) {
    if (INSTANCE_AVAILABILITY.has(action)) await reports.requireInstance(`Report ${action}`);
    switch (action) {
        case 'HA1': return availabilityGroups(reports);
        case 'HA2': return logShipping(reports);
        default: throw new Error(`Unknown availability report '${action}'.`);
    }
}

// === HA1 Always On availability groups ======================================

async function availabilityGroups(reports) {
    const groupsSql = `SELECT ag.name AS group_name, ag.automated_backup_preference_desc,
       ag.failure_condition_level, ag.health_check_timeout, ag.cluster_type_desc,
       ag.basic_features, ag.dtc_support,
       ags.primary_replica, ags.synchronization_health_desc, ags.primary_recovery_health_desc
FROM sys.availability_groups ag
LEFT JOIN sys.dm_hadr_availability_group_states ags ON ags.group_id = ag.group_id
ORDER BY ag.name`;
    const replicasSql = `SELECT ag.name AS group_name, ar.replica_server_name, ar.availability_mode_desc,
       ar.failover_mode_desc, ar.session_timeout, ar.backup_priority, ar.seeding_mode_desc,
       ISNULL(ars.role_desc, '') AS role_desc,
       ISNULL(ars.operational_state_desc, '') AS operational_state_desc,
       ISNULL(ars.connected_state_desc, '') AS connected_state_desc,
       ISNULL(ars.synchronization_health_desc, '') AS synchronization_health_desc,
       ISNULL(ars.last_connect_error_description, '') AS last_connect_error
FROM sys.availability_replicas ar
JOIN sys.availability_groups ag ON ag.group_id = ar.group_id
LEFT JOIN sys.dm_hadr_availability_replica_states ars ON ars.replica_id = ar.replica_id
ORDER BY ag.name, ar.replica_server_name`;
    const databasesSql = `SELECT ag.name AS group_name, adc.database_name, ar.replica_server_name,
       drs.is_local, drs.is_primary_replica, drs.database_state_desc,
       drs.synchronization_state_desc, drs.synchronization_health_desc,
       drs.is_suspended, drs.suspend_reason_desc, drs.log_send_queue_size, drs.log_send_rate,
       drs.redo_queue_size, drs.redo_rate, drs.secondary_lag_seconds
FROM sys.availability_databases_cluster adc
JOIN sys.availability_groups ag ON ag.group_id = adc.group_id
JOIN sys.dm_hadr_database_replica_states drs ON drs.group_database_id = adc.group_database_id
JOIN sys.availability_replicas ar ON ar.replica_id = drs.replica_id
ORDER BY ag.name, adc.database_name, ar.replica_server_name`;
    const listenersSql = `SELECT ag.name AS group_name, agl.dns_name, agl.port, agl.is_conformant,
       agl.ip_configuration_string_from_cluster
FROM sys.availability_group_listeners agl
JOIN sys.availability_groups ag ON ag.group_id = agl.group_id
ORDER BY ag.name, agl.dns_name`;
    const groups = await reports.rows(null, groupsSql);
    const replicas = await reports.rows(null, replicasSql);
    const databases = await reports.rows(null, databasesSql);
    const listeners = await reports.rows(null, listenersSql);
    const unhealthy = groups.filter(row => row.synchronization_health_desc && String(row.synchronization_health_desc).toUpperCase() !== 'HEALTHY');
    return {
        sections: [
            section('Availability groups', ['group_name', 'automated_backup_preference_desc', 'failure_condition_level', 'health_check_timeout', 'cluster_type_desc', 'basic_features', 'dtc_support', 'primary_replica', 'synchronization_health_desc', 'primary_recovery_health_desc'], groups),
            section('Replicas', ['group_name', 'replica_server_name', 'availability_mode_desc', 'failover_mode_desc', 'session_timeout', 'backup_priority', 'seeding_mode_desc', 'role_desc', 'operational_state_desc', 'connected_state_desc', 'synchronization_health_desc', 'last_connect_error'], replicas),
            section('Databases', ['group_name', 'database_name', 'replica_server_name', 'is_local', 'is_primary_replica', 'database_state_desc', 'synchronization_state_desc', 'synchronization_health_desc', 'is_suspended', 'suspend_reason_desc', 'log_send_queue_size', 'log_send_rate', 'redo_queue_size', 'redo_rate', 'secondary_lag_seconds'], databases),
            section('Listeners', ['group_name', 'dns_name', 'port', 'is_conformant', 'ip_configuration_string_from_cluster'], listeners)
        ],
        sql: [groupsSql, replicasSql, databasesSql, listenersSql].join(';\n') + ';',
        note: groups.length
            ? `${groups.length} availability group${groups.length === 1 ? '' : 's'}, ${replicas.length} replica${replicas.length === 1 ? '' : 's'}, ${databases.length} database replica${databases.length === 1 ? '' : 's'}.`
                + (unhealthy.length ? ` Not healthy: ${unhealthy.map(row => row.group_name).join(', ')}.` : '')
            : 'No Always On availability group is configured on this instance.'
    };
}

// === HA2 Log shipping =======================================================

async function logShipping(reports) {
    const primariesSql = `SELECT primary_server, primary_database, backup_threshold, threshold_alert, threshold_alert_enabled,
       last_backup_file, CONVERT(varchar(19), last_backup_date, 120) AS last_backup_date,
       history_retention_period
FROM msdb.dbo.log_shipping_monitor_primary
ORDER BY primary_server, primary_database`;
    const secondariesSql = `SELECT primary_server, primary_database, secondary_server, secondary_database,
       restore_threshold, threshold_alert, threshold_alert_enabled,
       last_copied_file, CONVERT(varchar(19), last_copied_date, 120) AS last_copied_date,
       last_restored_file, CONVERT(varchar(19), last_restored_date, 120) AS last_restored_date,
       last_restored_latency, history_retention_period
FROM msdb.dbo.log_shipping_monitor_secondary
ORDER BY primary_server, primary_database, secondary_server, secondary_database`;
    const errorsSql = `SELECT TOP (20) CONVERT(varchar(19), log_time, 120) AS log_time, database_name,
       agent_type, session_id, sequence_number, message, source
FROM msdb.dbo.log_shipping_monitor_error_detail
ORDER BY log_time DESC, sequence_number DESC`;
    const primaries = await reports.rows(null, primariesSql);
    const secondaries = await reports.rows(null, secondariesSql);
    const errors = await reports.rows(null, errorsSql);
    return {
        sections: [
            section('Primary databases', ['primary_server', 'primary_database', 'backup_threshold', 'threshold_alert', 'threshold_alert_enabled', 'last_backup_file', 'last_backup_date', 'history_retention_period'], primaries),
            section('Secondary databases', ['primary_server', 'primary_database', 'secondary_server', 'secondary_database', 'restore_threshold', 'threshold_alert', 'threshold_alert_enabled', 'last_copied_file', 'last_copied_date', 'last_restored_file', 'last_restored_date', 'last_restored_latency', 'history_retention_period'], secondaries),
            section('Recent errors', ['log_time', 'database_name', 'agent_type', 'session_id', 'sequence_number', 'message', 'source'], errors)
        ],
        sql: [primariesSql, secondariesSql, errorsSql].join(';\n') + ';',
        note: primaries.length || secondaries.length
            ? `${primaries.length} primary database${primaries.length === 1 ? '' : 's'} and ${secondaries.length} secondary database${secondaries.length === 1 ? '' : 's'} in the log shipping monitor`
                + (errors.length ? `; ${errors.length} recent error${errors.length === 1 ? '' : 's'} in the monitor log.` : '; no error in the monitor log.')
            : 'No log shipping configuration is reported on this instance.'
    };
}

module.exports = { AVAILABILITY_REPORTS, run };
