'use strict';

// === The current settings of the Agent ======================================
// What the Agent holds now for the job, the operator, the alert... chosen in a form: the form
// starts from it. The fields each reader depends on are in webview/agentCatalog.js
// (AGENT_CURRENT). Read-only; see database/management/current.js.

const text = value => String(value == null ? '' : value).trim();
const flag = value => (value === null || value === undefined ? undefined : String(Number(value)));
const first = async (reader, sql, params) => (await reader.rows(null, sql, params))[0] || null;

// 20260131 and 180000 are 2026-01-31 18:00:00; an end without a limit is an empty field.
function dateTime(date, time) {
    const day = String(date || 0);
    if (day.length !== 8 || day === '99991231') return null;
    const hour = String(time || 0).padStart(6, '0');
    return `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)} ${hour.slice(0, 2)}:${hour.slice(2, 4)}:${hour.slice(4)}`;
}

// The fields of a schedule form, from its row in msdb.
function scheduleValues(row) {
    return {
        enabled: flag(row.enabled), freqType: flag(row.freq_type), freqInterval: row.freq_interval, freqSubdayType: flag(row.freq_subday_type) === '0' ? '1' : flag(row.freq_subday_type), freqSubdayInterval: row.freq_subday_interval,
        freqRelativeInterval: Number(row.freq_relative_interval) ? flag(row.freq_relative_interval) : undefined, freqRecurrenceFactor: Number(row.freq_recurrence_factor) || undefined,
        activeStart: dateTime(row.active_start_date, row.active_start_time), activeEnd: dateTime(row.active_end_date, row.active_end_time), ownerLoginName: row.owner || row.owner_login_name,
        // A schedule that repeats and has no last day still stops at a time, each day.
        dayEnd: Number(row.freq_subday_type) > 1 && Number(row.active_end_time) !== 235959 ? dateTime(20000101, row.active_end_time).slice(11) : undefined
    };
}

const enabled = (table, field, column = 'name') => async (reader, _database, p) => {
    const row = await first(reader, `SELECT enabled FROM msdb.dbo.${table} WHERE ${column} = @name`, { name: text(p[field]) });
    return row ? { enabled: flag(row.enabled) } : {};
};

const readers = {
    async SVC2(reader) {
        const row = await first(reader, 'EXEC msdb.dbo.sp_get_sqlagent_properties');
        return !row ? {} : {
            autoStart: flag(row.auto_start), sqlserverRestart: flag(row.sqlserver_restart), jobhistoryMaxRows: Number(row.jobhistory_max_rows) > 0 ? row.jobhistory_max_rows : null,
            jobhistoryMaxRowsPerJob: Number(row.jobhistory_max_rows_per_job) > 0 ? row.jobhistory_max_rows_per_job : null,
            errorloggingLevel: Number(row.errorlogging_level) >= 1 && Number(row.errorlogging_level) <= 4 ? row.errorlogging_level : null, errorlogFile: row.errorlog_file,
            monitorAutostart: flag(row.monitor_autostart), jobShutdownTimeout: row.job_shutdown_timeout, useDatabasemail: flag(row.use_databasemail),
            databasemailProfile: row.databasemail_profile, emailProfile: row.email_profile, sysadminOnly: flag(row.sysadmin_only)
        };
    },
    async JOB8(reader, _database, p) {
        const row = await first(reader, `SELECT j.enabled, j.description, SUSER_SNAME(j.owner_sid) AS owner, c.name AS category
FROM msdb.dbo.sysjobs_view j LEFT JOIN msdb.dbo.syscategories c ON c.category_id = j.category_id WHERE j.name = @name`, { name: text(p.jobName) });
        return !row ? {} : { description: row.description, categoryName: row.category, ownerLoginName: row.owner, enabled: flag(row.enabled) };
    },
    JOB9: enabled('sysjobs_view', 'jobName'),
    async JOB14(reader, _database, p) {
        const row = await first(reader, `SELECT s.*, p.name AS proxy_name FROM msdb.dbo.sysjobsteps s JOIN msdb.dbo.sysjobs_view j ON j.job_id = s.job_id
LEFT JOIN msdb.dbo.sysproxies p ON p.proxy_id = s.proxy_id WHERE j.name = @name AND s.step_id = @step`, { name: text(p.jobName), step: Number(p.stepId) });
        return !row ? {} : {
            subsystem: row.subsystem, databaseName: row.database_name, command: row.command, onSuccessAction: flag(row.on_success_action), onSuccessStepId: row.on_success_step_id || null,
            onFailAction: flag(row.on_fail_action), onFailStepId: row.on_fail_step_id || null, retryAttempts: row.retry_attempts, retryInterval: row.retry_interval,
            outputFile: row.output_file_name, proxyName: row.proxy_name
        };
    },
    async JOB16(reader, _database, p) {
        const row = await first(reader, `SELECT j.notify_level_eventlog, j.notify_level_email, j.notify_level_page, j.notify_level_netsend, j.delete_level, e.name AS email, g.name AS page, n.name AS netsend
FROM msdb.dbo.sysjobs_view j LEFT JOIN msdb.dbo.sysoperators e ON e.id = j.notify_email_operator_id
LEFT JOIN msdb.dbo.sysoperators g ON g.id = j.notify_page_operator_id LEFT JOIN msdb.dbo.sysoperators n ON n.id = j.notify_netsend_operator_id WHERE j.name = @name`, { name: text(p.jobName) });
        return !row ? {} : {
            notifyLevelEventlog: flag(row.notify_level_eventlog), notifyLevelEmail: flag(row.notify_level_email), notifyLevelPage: flag(row.notify_level_page), notifyLevelNetsend: flag(row.notify_level_netsend),
            deleteLevel: flag(row.delete_level), notifyEmailOperatorName: row.email, notifyPageOperatorName: row.page, notifyNetsendOperatorName: row.netsend
        };
    },
    async OP4(reader, _database, p) {
        const row = await first(reader, `SELECT o.enabled, o.email_address, o.pager_address, o.netsend_address, o.pager_days, c.name AS category
FROM msdb.dbo.sysoperators o LEFT JOIN msdb.dbo.syscategories c ON c.category_id = o.category_id WHERE o.name = @name`, { name: text(p.operatorName) });
        return !row ? {} : { enabled: flag(row.enabled), emailAddress: row.email_address, pagerAddress: row.pager_address, netsendAddress: row.netsend_address, pagerDays: flag(row.pager_days), categoryName: row.category };
    },
    AL4: enabled('sysalerts', 'alertName'),
    async AL5(reader, _database, p) {
        const row = await first(reader, `SELECT a.*, c.name AS category, j.name AS job_name FROM msdb.dbo.sysalerts a LEFT JOIN msdb.dbo.syscategories c ON c.category_id = a.category_id
LEFT JOIN msdb.dbo.sysjobs_view j ON j.job_id = a.job_id WHERE a.name = @name`, { name: text(p.alertName) });
        if (!row) return {};
        // The event 8 is a WMI alert: its namespace and its query are in these two columns.
        const type = Number(row.event_id) === 8 ? 'WMI' : (row.performance_condition ? 'PERFORMANCE' : 'SQL');
        return {
            alertType: type, severity: type === 'SQL' && Number(row.severity) > 0 ? row.severity : null, messageId: type === 'SQL' && Number(row.message_id) > 0 ? row.message_id : null,
            performanceCondition: type === 'PERFORMANCE' ? row.performance_condition : null, wmiNamespace: type === 'WMI' ? row.database_name : null, wmiQuery: type === 'WMI' ? row.performance_condition : null,
            enabled: flag(row.enabled), delayBetweenResponses: row.delay_between_responses, includeEventDescriptionIn: flag(row.include_event_description), notificationMessage: row.notification_message,
            databaseName: type === 'SQL' ? row.database_name : null, eventDescriptionKeyword: row.event_description_keyword, jobName: row.job_name, raiseSnmpTrap: Number(row.flags) & 1 ? '1' : '0', categoryName: row.category
        };
    },
    async PRX4(reader, _database, p) {
        const row = await first(reader, 'SELECT p.enabled, p.description, c.name AS credential FROM msdb.dbo.sysproxies p LEFT JOIN sys.credentials c ON c.credential_id = p.credential_id WHERE p.name = @name', { name: text(p.proxyName) });
        return !row ? {} : { enabled: flag(row.enabled), description: row.description, credentialName: row.credential };
    },
    async CRD2(reader, _database, p) {
        const row = await first(reader, 'SELECT credential_identity FROM sys.credentials WHERE name = @name', { name: text(p.credentialName) });
        return row ? { credentialIdentity: row.credential_identity } : {};
    },
    SCH3: enabled('sysschedules_localserver_view', 'scheduleName'),
    async SCH4(reader, _database, p) {
        const row = await first(reader, 'SELECT s.*, SUSER_SNAME(s.owner_sid) AS owner FROM msdb.dbo.sysschedules_localserver_view s WHERE s.name = @name', { name: text(p.scheduleName) });
        return row ? scheduleValues(row) : {};
    }
};

module.exports = { readers, scheduleValues, dateTime };
