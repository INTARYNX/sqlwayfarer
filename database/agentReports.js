'use strict';

const { literal } = require('./managementScripts');
const { cleanValue, rowsFromResult, rowsetsFromResult, section, columnsOf, intParam, choiceParam } = require('./reportHelpers');

// SERVERPROPERTY('EngineEdition') of Azure SQL Database and of Azure SQL Managed Instance.
const AZURE_SQL_DATABASE = 5;
const AZURE_SQL_MANAGED_INSTANCE = 8;

// === Formatting helpers =====================================================
// msdb stores dates and times as the integers yyyymmdd and hhmmss, durations as
// hhmmss, and results as the codes 0..4. These turn them into readable cells.

function text(value) {
    return String(value == null ? '' : value).trim();
}

function textParam(value, label) {
    const result = text(value);
    if (!result) throw new Error(label + ' is required.');
    return result;
}

function compactDate(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return null;
    const digits = String(Math.trunc(number)).padStart(8, '0');
    return digits.slice(0, 4) + '-' + digits.slice(4, 6) + '-' + digits.slice(6, 8);
}

function compactTime(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return null;
    const digits = String(Math.trunc(number)).padStart(6, '0');
    return digits.slice(0, 2) + ':' + digits.slice(2, 4) + ':' + digits.slice(4, 6);
}

function compactDateTime(date, time) {
    const day = compactDate(date);
    if (!day) return null;
    return day + ' ' + (compactTime(time) || '00:00:00');
}

function compactDuration(value) {
    // A job that never ran has no duration, not a duration of zero.
    if (value === null || value === undefined) return null;
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return null;
    const digits = String(Math.trunc(number)).padStart(6, '0');
    return digits.slice(0, 2) + ':' + digits.slice(2, 4) + ':' + digits.slice(4, 6);
}

function compactMs(date, time) {
    const dateText = String(Number(date) || 0).padStart(8, '0');
    if (dateText === '00000000') return null;
    const timeText = String(Number(time) || 0).padStart(6, '0');
    const year = Number(dateText.slice(0, 4));
    const month = Number(dateText.slice(4, 6));
    const day = Number(dateText.slice(6, 8));
    const hour = Number(timeText.slice(0, 2));
    const minute = Number(timeText.slice(2, 4));
    const second = Number(timeText.slice(4, 6));
    return Date.UTC(year, month - 1, day, hour, minute, second);
}

function parseServerNow(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(value || ''));
    if (!match) return null;
    return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]));
}

const OUTCOMES = ['Failed', 'Succeeded', 'Retry', 'Canceled', 'In progress'];

function outcomeLabel(value) {
    if (value === null || value === undefined || value === '') return null;
    return OUTCOMES[Number(value)] || String(value);
}

function notifyLevelLabel(value) {
    return ['Never', 'On success', 'On failure', 'On completion'][Number(value)] || String(value);
}

function deleteLevelLabel(value) {
    return ['Never', 'On success', 'On failure', 'Always'][Number(value)] || String(value);
}

function yesNo(value) {
    if (value === null || value === undefined || value === '') return null;
    return Number(value) === 1 ? 'Yes' : 'No';
}

function methodLabel(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    if (number === 0) return 'None';
    if (number === 7) return 'All';
    const parts = [];
    if (number & 1) parts.push('E-mail');
    if (number & 2) parts.push('Pager');
    if (number & 4) parts.push('Net send');
    return parts.length ? parts.join(', ') : String(number);
}

function stepActionText(action, stepId) {
    const number = Number(action);
    if (number === 1) return 'Quit with success';
    if (number === 2) return 'Quit with failure';
    if (number === 3) return 'Go to next step';
    if (number === 4) return 'Go to step ' + (stepId == null ? '' : stepId);
    return action == null ? null : String(action);
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const RELATIVE_NAMES = { 1: 'First', 2: 'Second', 4: 'Third', 8: 'Fourth', 16: 'Last' };

function describePagerDays(value) {
    const number = Number(value) || 0;
    if (number === 0) return 'None';
    if (number === 127) return 'Every day';
    const days = [];
    for (let index = 0; index < 7; index += 1) {
        if (number & (1 << index)) days.push(DAY_NAMES[index]);
    }
    return days.length ? days.join(', ') : 'None';
}

function formatPagerWindow(row) {
    const weekdayStart = compactTime(row.weekday_pager_start_time);
    const weekdayEnd = compactTime(row.weekday_pager_end_time);
    const saturdayStart = compactTime(row.saturday_pager_start_time);
    const saturdayEnd = compactTime(row.saturday_pager_end_time);
    const sundayStart = compactTime(row.sunday_pager_start_time);
    const sundayEnd = compactTime(row.sunday_pager_end_time);
    if (!weekdayStart || !weekdayEnd) return null;
    return 'Weekdays ' + weekdayStart + '-' + weekdayEnd
        + '; Saturday ' + (saturdayStart || '') + '-' + (saturdayEnd || '')
        + '; Sunday ' + (sundayStart || '') + '-' + (sundayEnd || '');
}

// The frequency of a schedule, from the integers sp_add_schedule stores:
// 1 once, 4 daily, 8 weekly bitmask (1 Sunday ... 64 Saturday), 16 monthly on
// a day, 32 monthly relative, 64 Agent start, 128 computer idle. Sub-day type
// 1 is a single time, 2 seconds, 4 minutes, 8 hours.
function describeFrequency(row) {
    const type = Number(row.freq_type);
    const interval = Number(row.freq_interval) || 0;
    const subdayType = Number(row.freq_subday_type) || 0;
    const subdayInterval = Number(row.freq_subday_interval) || 0;
    const relative = Number(row.freq_relative_interval) || 0;
    const recurrence = Number(row.freq_recurrence_factor) || 0;
    let base;
    switch (type) {
        case 1:
            base = 'One time';
            break;
        case 4:
            base = 'Daily every ' + interval + ' day' + (interval === 1 ? '' : 's');
            break;
        case 8: {
            const days = [];
            for (let index = 0; index < 7; index += 1) {
                if (interval & (1 << index)) days.push(DAY_NAMES[index]);
            }
            base = 'Weekly on ' + (days.length ? days.join(', ') : '(no day)')
                + (recurrence > 1 ? ' every ' + recurrence + ' weeks' : ' every week');
            break;
        }
        case 16:
            base = 'Monthly on day ' + interval + (recurrence > 1 ? ' every ' + recurrence + ' months' : ' every month');
            break;
        case 32: {
            const dayDesc = interval >= 1 && interval <= 7 ? DAY_NAMES[interval - 1]
                : interval === 8 ? 'day' : interval === 9 ? 'weekday' : interval === 10 ? 'weekend day' : 'day ' + interval;
            base = 'Monthly on the ' + (RELATIVE_NAMES[relative] || relative) + ' ' + dayDesc
                + (recurrence > 1 ? ' every ' + recurrence + ' months' : ' every month');
            break;
        }
        case 64:
            base = 'When SQL Server Agent starts';
            break;
        case 128:
            base = 'When the computer starts idle';
            break;
        default:
            base = 'Type ' + type;
    }
    let sub = '';
    if (type !== 1 && type !== 64 && type !== 128 && subdayType > 1 && subdayInterval > 0) {
        const unit = subdayType === 2 ? 'second' : subdayType === 4 ? 'minute' : subdayType === 8 ? 'hour' : null;
        if (unit) sub = ', every ' + subdayInterval + ' ' + unit + (subdayInterval === 1 ? '' : 's');
    }
    return base + sub;
}

function splitLogPath(raw) {
    const value = text(raw);
    if (!value) return null;
    const cut = Math.max(value.lastIndexOf('\\'), value.lastIndexOf('/'));
    const base = cut < 0 ? value : value.slice(cut + 1);
    const folder = cut < 0 ? '.' : value.slice(0, cut);
    const dot = base.indexOf('.');
    const root = dot > 0 ? base.slice(0, dot) : base;
    return { folder, base, root };
}

function activeWindow(row, startDate, startTime, endDate, endTime) {
    const from = compactDate(row[startDate]) + ' ' + compactTime(row[startTime]);
    const to = compactDate(row[endDate]) + ' ' + compactTime(row[endTime]);
    return from + ' to ' + to;
}

// === Agent reports ==========================================================
// Every report is a read-only SELECT / procedure on msdb (or the server) run on
// the tab's own connection. A report answers { sections, sql, note }: sections
// are rendered in the Agent tab, sql opens in a query tab. Nothing writes.

class AgentReports {
    constructor({ connectionManager, databaseService }) {
        this._connectionManager = connectionManager;
        this._databaseService = databaseService;
    }

    async rows(database, sql, params) {
        const result = database
            ? await this._connectionManager.executeQueryInDatabase(database, sql, params || null)
            : await this._connectionManager.executeQuery(sql, params || null);
        return rowsFromResult(result);
    }

    async rowsets(database, sql, params) {
        const result = database
            ? await this._connectionManager.executeQueryInDatabase(database, sql, params || null)
            : await this._connectionManager.executeQuery(sql, params || null);
        return rowsetsFromResult(result);
    }

    async engineEdition() {
        try {
            const rows = await this.rows(null, "SELECT CAST(SERVERPROPERTY('EngineEdition') AS int) AS engine_edition");
            return rows[0] ? Number(rows[0].engine_edition) : null;
        } catch {
            return null;
        }
    }

    // SQL Server Agent is absent on Azure SQL Database (5); multi-server
    // administration (MSX) is not supported on Azure SQL Managed Instance (8).
    async checkPlatform(action) {
        const engine = await this.engineEdition();
        if (engine === AZURE_SQL_DATABASE) {
            throw new Error('SQL Server Agent is not available on Azure SQL Database.');
        }
        if (engine === AZURE_SQL_MANAGED_INSTANCE && String(action).startsWith('MSX')) {
            throw new Error('Multi-server administration (MSX) is not supported on Azure SQL Managed Instance.');
        }
        return engine;
    }

    async requireJob(jobName) {
        const sql = [
            'SELECT j.job_id, j.name AS job_name, j.enabled, j.description, j.start_step_id, j.owner_sid,',
            '       SUSER_SNAME(j.owner_sid) AS owner_login_name,',
            '       CONVERT(varchar(19), j.date_created, 120) AS date_created,',
            '       CONVERT(varchar(19), j.date_modified, 120) AS date_modified,',
            '       j.notify_level_eventlog, j.notify_level_email, j.notify_level_netsend, j.notify_level_page,',
            '       j.delete_level, c.name AS category_name',
            'FROM msdb.dbo.sysjobs_view j',
            'LEFT JOIN msdb.dbo.syscategories c ON c.category_id = j.category_id',
            'WHERE j.name = @jobName'
        ].join('\n');
        const rows = await this.rows(null, sql, { jobName });
        if (!rows.length) throw new Error('Job ' + jobName + ' was not found in msdb.');
        return rows[0];
    }

    async requireOperator(name) {
        const sql = [
            'SELECT o.id, o.name, o.enabled, o.email_address, o.pager_address, o.netsend_address,',
            '       o.weekday_pager_start_time, o.weekday_pager_end_time,',
            '       o.saturday_pager_start_time, o.saturday_pager_end_time,',
            '       o.sunday_pager_start_time, o.sunday_pager_end_time, o.pager_days,',
            '       c.name AS category_name',
            'FROM msdb.dbo.sysoperators o',
            'LEFT JOIN msdb.dbo.syscategories c ON c.category_id = o.category_id',
            'WHERE o.name = @name'
        ].join('\n');
        const rows = await this.rows(null, sql, { name });
        if (!rows.length) throw new Error('Operator ' + name + ' was not found in msdb.');
        return rows[0];
    }

    async requireAlert(name) {
        const sql = [
            'SELECT a.id, a.name, a.event_id, a.message_id, a.severity, a.enabled,',
            '       a.delay_between_responses, a.notification_message, a.include_event_description,',
            '       a.database_name, a.event_description_keyword, a.performance_condition,',
            '       a.job_id, a.has_notification, a.occurrence_count,',
            '       a.last_occurrence_date, a.last_occurrence_time, a.last_response_date, a.last_response_time,',
            '       c.name AS category_name, j.name AS response_job',
            'FROM msdb.dbo.sysalerts a',
            'LEFT JOIN msdb.dbo.syscategories c ON c.category_id = a.category_id',
            'LEFT JOIN msdb.dbo.sysjobs_view j ON j.job_id = a.job_id',
            'WHERE a.name = @name'
        ].join('\n');
        const rows = await this.rows(null, sql, { name });
        if (!rows.length) throw new Error('Alert ' + name + ' was not found in msdb.');
        return rows[0];
    }

    async run(action, database, params) {
        const p = params || {};
        await this.checkPlatform(action);
        switch (action) {
            // === Service ====================================================
            case 'SVC1': {
                const servicesSql = [
                    'SELECT servicename, service_account, status_desc, startup_type_desc,',
                    '       CONVERT(varchar(19), last_startup_time, 120) AS last_startup_time',
                    'FROM sys.dm_server_services',
                    "WHERE servicename LIKE N'SQL Server Agent%' OR servicename LIKE N'SQLAgent%'",
                    'ORDER BY servicename'
                ].join('\n');
                const optionsSql = [
                    'SELECT name, CAST(value AS int) AS value, CAST(value_in_use AS int) AS value_in_use',
                    'FROM sys.configurations',
                    "WHERE name IN (N'Agent XPs', N'Database Mail XPs')",
                    'ORDER BY name'
                ].join('\n');
                const services = await this.rows(null, servicesSql);
                const options = await this.rows(null, optionsSql);
                let properties = [];
                let note = '';
                try {
                    const props = await this.rows(null, 'EXEC msdb.dbo.sp_get_sqlagent_properties');
                    const row = props[0] || {};
                    properties = Object.keys(row)
                        .filter(key => !/password/i.test(key))
                        .map(key => ({ property: key, value: cleanValue(row[key]) }));
                } catch (error) {
                    note = 'The Agent properties could not be read (the service may be stopped or Agent XPs off): ' + error.message;
                }
                const state = services[0] ? (services[0].status_desc || 'unknown') : 'not found';
                return {
                    sections: [
                        section('Agent service', columnsOf(services, ['servicename', 'service_account', 'status_desc', 'startup_type_desc', 'last_startup_time']), services),
                        section('Options', ['name', 'value', 'value_in_use'], options),
                        section('Agent properties', ['property', 'value'], properties)
                    ],
                    sql: servicesSql + ';\n\n' + optionsSql + ';\n\nEXEC msdb.dbo.sp_get_sqlagent_properties;',
                    note: ('Agent service state: ' + state + '. ' + note).trim()
                };
            }

            // === Jobs =======================================================
            case 'JOB1': {
                // The overview: what needs a look comes first (a failed last run, a failure in the
                // last 24 hours), then the jobs running now, then the rest by name.
                const top = intParam(p.top, 'Rows', 1, 500, 100);
                const sql = [
                    'SELECT TOP (' + top + ') j.name AS job_name, j.enabled, c.name AS category_name,',
                    '       SUSER_SNAME(j.owner_sid) AS owner_login, j.description,',
                    '       CONVERT(varchar(19), j.date_created, 120) AS date_created,',
                    '       CONVERT(varchar(19), j.date_modified, 120) AS date_modified,',
                    '       (SELECT COUNT(*) FROM msdb.dbo.sysjobsteps s WHERE s.job_id = j.job_id) AS step_count,',
                    '       (SELECT COUNT(*) FROM msdb.dbo.sysjobschedules js WHERE js.job_id = j.job_id) AS schedule_count,',
                    '       act.running, act.current_step,',
                    '       last.run_date AS last_run_date, last.run_time AS last_run_time, last.run_duration AS last_run_duration,',
                    '       last.run_status AS last_run_outcome, last.message AS last_outcome_message,',
                    '       nxt.next_run_date, nxt.next_run_time,',
                    '       failed.failures AS failures_24h',
                    'FROM msdb.dbo.sysjobs_view j',
                    'LEFT JOIN msdb.dbo.syscategories c ON c.category_id = j.category_id',
                    'OUTER APPLY (',
                    '    SELECT TOP (1) h.run_date, h.run_time, h.run_duration, h.run_status, h.message',
                    '    FROM msdb.dbo.sysjobhistory h',
                    '    WHERE h.job_id = j.job_id AND h.step_id = 0',
                    '    ORDER BY h.run_date DESC, h.run_time DESC, h.instance_id DESC',
                    ') last',
                    'OUTER APPLY (',
                    '    SELECT TOP (1) 1 AS running, ja.last_executed_step_id AS current_step',
                    '    FROM msdb.dbo.sysjobactivity ja',
                    '    WHERE ja.job_id = j.job_id',
                    '      AND ja.session_id = (SELECT MAX(session_id) FROM msdb.dbo.syssessions)',
                    '      AND ja.start_execution_date IS NOT NULL AND ja.stop_execution_date IS NULL',
                    ') act',
                    'OUTER APPLY (',
                    '    SELECT TOP (1) js.next_run_date, js.next_run_time',
                    '    FROM msdb.dbo.sysjobschedules js',
                    '    WHERE js.job_id = j.job_id AND js.next_run_date > 0',
                    '    ORDER BY js.next_run_date, js.next_run_time',
                    ') nxt',
                    'OUTER APPLY (',
                    '    SELECT COUNT(*) AS failures',
                    '    FROM msdb.dbo.sysjobhistory h',
                    '    WHERE h.job_id = j.job_id AND h.step_id = 0 AND h.run_status = 0',
                    '      AND h.run_date >= CONVERT(int, CONVERT(char(8), DATEADD(DAY, -1, GETDATE()), 112))',
                    '      AND msdb.dbo.agent_datetime(h.run_date, h.run_time) >= DATEADD(HOUR, -24, GETDATE())',
                    ') failed',
                    'ORDER BY CASE WHEN last.run_status = 0 OR failed.failures > 0 THEN 0 WHEN act.running = 1 THEN 1 ELSE 2 END, j.name'
                ].join('\n');
                const raw = await this.rows(null, sql);
                const jobs = raw.map(row => ({
                    job_name: row.job_name,
                    enabled: yesNo(row.enabled),
                    state: Number(row.running) === 1 ? 'Running' : 'Idle',
                    last_outcome: row.last_run_date ? outcomeLabel(row.last_run_outcome) : 'Never run',
                    last_run: compactDateTime(row.last_run_date, row.last_run_time),
                    last_duration: row.last_run_date ? compactDuration(row.last_run_duration) : null,
                    next_run: compactDateTime(row.next_run_date, row.next_run_time),
                    failures_24h: Number(row.failures_24h) || 0,
                    category_name: row.category_name,
                    owner_login: row.owner_login,
                    step_count: row.step_count,
                    schedule_count: row.schedule_count,
                    date_created: row.date_created,
                    date_modified: row.date_modified,
                    description: row.description
                }));
                const failing = jobs.filter(job => job.last_outcome === 'Failed' || job.failures_24h > 0).length;
                const running = jobs.filter(job => job.state === 'Running').length;
                return {
                    sections: [section('Jobs', ['job_name', 'enabled', 'state', 'last_outcome', 'last_run', 'last_duration', 'next_run', 'failures_24h', 'category_name', 'owner_login', 'step_count', 'schedule_count', 'date_created', 'date_modified', 'description'], jobs)],
                    sql: sql + ';',
                    rowLink: { kind: 'job', column: 'job_name' },
                    note: jobs.length + ' job' + (jobs.length === 1 ? '' : 's') + ' (top ' + top + '): '
                        + failing + ' to look at, ' + running + ' running. Click a job for its history.'
                };
            }
            case 'JOB2': {
                const jobName = textParam(p.jobName, 'Job');
                const job = await this.requireJob(jobName);
                const jobIdLiteral = literal(String(job.job_id));
                const targetsSql = [
                    "SELECT COALESCE(s.srvname, CASE WHEN jo.server_id = 0 THEN N'(local)' ELSE CAST(jo.server_id AS nvarchar(20)) END) AS server_name,",
                    "       CASE WHEN jo.server_id = 0 THEN N'Yes' ELSE N'No' END AS local_server,",
                    '       jo.last_run_date, jo.last_run_time, jo.last_run_outcome, jo.last_run_duration,',
                    '       jo.last_outcome_message',
                    'FROM msdb.dbo.sysjobservers jo',
                    'LEFT JOIN msdb.dbo.sysservers s ON s.srvid = jo.server_id',
                    'WHERE jo.job_id = CONVERT(uniqueidentifier, ' + jobIdLiteral + ')',
                    'ORDER BY server_name'
                ].join('\n');
                const alertsSql = [
                    'SELECT a.name AS alert_name, a.enabled, a.severity, a.message_id,',
                    "       STUFF((SELECT N', ' + o.name",
                    '              FROM msdb.dbo.sysnotifications n',
                    '              JOIN msdb.dbo.sysoperators o ON o.id = n.operator_id',
                    '              WHERE n.alert_id = a.id ORDER BY o.name',
                    "              FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, N'') AS notified_operators",
                    'FROM msdb.dbo.sysalerts a',
                    'WHERE a.job_id = CONVERT(uniqueidentifier, ' + jobIdLiteral + ')',
                    'ORDER BY a.name'
                ].join('\n');
                const rawTargets = await this.rows(null, targetsSql);
                const rawAlerts = await this.rows(null, alertsSql);
                const properties = [
                    ['Name', job.job_name],
                    ['Job id', job.job_id],
                    ['Enabled', yesNo(job.enabled)],
                    ['Category', job.category_name],
                    ['Owner', job.owner_login_name],
                    ['Description', job.description],
                    ['Start step', job.start_step_id],
                    ['Event log level', notifyLevelLabel(job.notify_level_eventlog)],
                    ['E-mail level', notifyLevelLabel(job.notify_level_email)],
                    ['Net send level', notifyLevelLabel(job.notify_level_netsend)],
                    ['Pager level', notifyLevelLabel(job.notify_level_page)],
                    ['Delete level', deleteLevelLabel(job.delete_level)],
                    ['Created', job.date_created],
                    ['Modified', job.date_modified]
                ].map(pair => ({ property: pair[0], value: cleanValue(pair[1]) }));
                const targets = rawTargets.map(row => ({
                    server_name: row.server_name,
                    local_server: row.local_server,
                    last_run: compactDateTime(row.last_run_date, row.last_run_time),
                    last_outcome: outcomeLabel(row.last_run_outcome),
                    last_duration: row.last_run_date ? compactDuration(row.last_run_duration) : null,
                    last_outcome_message: row.last_outcome_message
                }));
                const alerts = rawAlerts.map(row => ({
                    alert_name: row.alert_name,
                    enabled: yesNo(row.enabled),
                    severity: row.severity,
                    message_id: row.message_id,
                    notified_operators: row.notified_operators || null
                }));
                return {
                    sections: [
                        section('Job', ['property', 'value'], properties),
                        section('Targets', ['server_name', 'local_server', 'last_run', 'last_outcome', 'last_duration', 'last_outcome_message'], targets),
                        section('Alerts', ['alert_name', 'enabled', 'severity', 'message_id', 'notified_operators'], alerts)
                    ],
                    sql: targetsSql + ';\n\n' + alertsSql + ';',
                    note: 'Job ' + job.job_name + ': ' + targets.length + ' target' + (targets.length === 1 ? '' : 's') + ', ' + alerts.length + ' alert' + (alerts.length === 1 ? '' : 's') + '.'
                };
            }
            case 'JOB3': {
                const jobName = textParam(p.jobName, 'Job');
                await this.requireJob(jobName);
                const sql = [
                    'SELECT s.step_id, s.step_name, s.subsystem, s.database_name, s.database_user_name,',
                    '       s.command, s.on_success_action, s.on_success_step_id, s.on_fail_action, s.on_fail_step_id,',
                    '       s.retry_attempts, s.retry_interval, s.output_file_name, p.name AS proxy_name,',
                    "       s.flags, CASE WHEN (s.flags & 4) = 4 THEN N'Yes' ELSE N'No' END AS logs_to_table",
                    'FROM msdb.dbo.sysjobsteps s',
                    'JOIN msdb.dbo.sysjobs_view j ON j.job_id = s.job_id',
                    'LEFT JOIN msdb.dbo.sysproxies p ON p.proxy_id = s.proxy_id',
                    'WHERE j.name = @jobName',
                    'ORDER BY s.step_id'
                ].join('\n');
                const raw = await this.rows(null, sql, { jobName });
                const steps = raw.map(row => ({
                    step_id: row.step_id,
                    step_name: row.step_name,
                    subsystem: row.subsystem,
                    database_name: row.database_name,
                    command: row.command,
                    on_success: stepActionText(row.on_success_action, row.on_success_step_id),
                    on_fail: stepActionText(row.on_fail_action, row.on_fail_step_id),
                    retry_attempts: row.retry_attempts,
                    retry_interval: row.retry_interval,
                    output_file_name: row.output_file_name,
                    proxy_name: row.proxy_name,
                    flags: row.flags,
                    logs_to_table: row.logs_to_table
                }));
                const openedSql = sql.replace('@jobName', literal(jobName));
                return {
                    sections: [section('Steps', ['step_id', 'step_name', 'subsystem', 'database_name', 'command', 'on_success', 'on_fail', 'retry_attempts', 'retry_interval', 'output_file_name', 'proxy_name', 'flags', 'logs_to_table'], steps)],
                    sql: openedSql + ';',
                    note: steps.length + ' step' + (steps.length === 1 ? '' : 's') + ' in job ' + jobName + '.'
                };
            }
            case 'JOB4': {
                const jobName = textParam(p.jobName, 'Job');
                const status = choiceParam(p.status, 'Status', ['ALL', 'SUCCEEDED', 'FAILED', 'IN_PROGRESS'], 'ALL');
                const top = intParam(p.top, 'Rows', 1, 2000, 100);
                const hours = intParam(p.hours, 'Hours', 0, 8760, 0);
                await this.requireJob(jobName);
                const clock = await this.rows(null, "SELECT CONVERT(varchar(19), SYSDATETIME(), 120) AS server_now");
                const nowMs = parseServerNow(clock[0] && clock[0].server_now);
                const raw = await this.rows(null, "EXEC msdb.dbo.sp_help_jobhistory @job_name = @jobName, @mode = 'FULL'", { jobName });
                const statusCode = { ALL: null, SUCCEEDED: 1, FAILED: 0, IN_PROGRESS: 4 }[status];
                const kept = raw
                    .filter(row => statusCode === null || Number(row.run_status) === statusCode)
                    .filter(row => {
                        if (hours === 0 || nowMs === null) return true;
                        const rowMs = compactMs(row.run_date, row.run_time);
                        return rowMs === null || rowMs >= nowMs - hours * 3600 * 1000;
                    })
                    .sort((a, b) => Number(b.instance_id) - Number(a.instance_id))
                    .slice(0, top)
                    .map(row => ({
                        instance_id: row.instance_id,
                        step_id: row.step_id,
                        step_name: row.step_name,
                        run_date: compactDate(row.run_date),
                        run_time: compactTime(row.run_time),
                        duration: compactDuration(row.run_duration),
                        status: outcomeLabel(row.run_status),
                        message: row.message,
                        operator_emailed: row.operator_emailed,
                        operator_netsent: row.operator_netsent,
                        operator_paged: row.operator_paged,
                        retries_attempted: row.retries_attempted,
                        server: row.server
                    }));
                const openedSql = "EXEC msdb.dbo.sp_help_jobhistory @job_name = " + literal(jobName) + ", @mode = 'FULL';";
                return {
                    sections: [section('History', ['instance_id', 'step_id', 'step_name', 'run_date', 'run_time', 'duration', 'status', 'message', 'operator_emailed', 'operator_netsent', 'operator_paged', 'retries_attempted', 'server'], kept)],
                    sql: openedSql,
                    note: kept.length + ' of ' + raw.length + ' history rows (status ' + status.toLowerCase() + ', '
                        + (hours ? 'last ' + hours + ' hour' + (hours === 1 ? '' : 's') : 'all time') + ', first ' + top + ').'
                };
            }
            case 'JOB5': {
                const jobName = textParam(p.jobName, 'Job');
                await this.requireJob(jobName);
                const raw = await this.rows(null, 'EXEC msdb.dbo.sp_help_jobschedule @job_name = @jobName', { jobName });
                const schedules = raw.map(row => ({
                    schedule_id: row.schedule_id,
                    schedule_name: row.schedule_name,
                    enabled: yesNo(row.enabled),
                    frequency: describeFrequency(row),
                    active_window: activeWindow(row, 'active_start_date', 'active_start_time', 'active_end_date', 'active_end_time'),
                    next_run: compactDateTime(row.next_run_date, row.next_run_time),
                    job_count: row.job_count
                }));
                const openedSql = 'EXEC msdb.dbo.sp_help_jobschedule @job_name = ' + literal(jobName) + ';';
                return {
                    sections: [section('Schedules', ['schedule_id', 'schedule_name', 'enabled', 'frequency', 'active_window', 'next_run', 'job_count'], schedules)],
                    sql: openedSql,
                    note: schedules.length + ' schedule' + (schedules.length === 1 ? '' : 's') + ' attached to job ' + jobName + '.'
                };
            }
            case 'JOB17': {
                const jobName = textParam(p.jobName, 'Job');
                const stepId = p.stepId == null || text(p.stepId) === '' ? null : intParam(p.stepId, 'Step', 1, 999, null);
                await this.requireJob(jobName);
                const sql = [
                    'SELECT l.log_id, s.step_id, s.step_name,',
                    '       CONVERT(varchar(19), l.date_created, 120) AS date_created,',
                    '       CONVERT(varchar(19), l.date_modified, 120) AS date_modified,',
                    '       l.log_size, LEFT(l.log, 4000) AS log_text',
                    'FROM msdb.dbo.sysjobstepslogs l',
                    'JOIN msdb.dbo.sysjobsteps s ON s.step_uid = l.step_uid',
                    'JOIN msdb.dbo.sysjobs_view j ON j.job_id = s.job_id',
                    'WHERE j.name = @jobName AND (@stepId IS NULL OR s.step_id = @stepId)',
                    'ORDER BY l.date_modified DESC, l.log_id DESC'
                ].join('\n');
                const rows = await this.rows(null, sql, { jobName, stepId });
                const entries = rows.map(row => ({
                    log_id: row.log_id,
                    step_id: row.step_id,
                    step_name: row.step_name,
                    date_created: row.date_created,
                    date_modified: row.date_modified,
                    log_size: row.log_size,
                    log_text: row.log_text
                }));
                const stepFilter = stepId === null ? '' : ' AND s.step_id = ' + stepId;
                const openedSql = [
                    'SELECT l.log_id, s.step_id, s.step_name,',
                    '       CONVERT(varchar(19), l.date_created, 120) AS date_created,',
                    '       CONVERT(varchar(19), l.date_modified, 120) AS date_modified,',
                    '       l.log_size, LEFT(l.log, 4000) AS log_text',
                    'FROM msdb.dbo.sysjobstepslogs l',
                    'JOIN msdb.dbo.sysjobsteps s ON s.step_uid = l.step_uid',
                    'JOIN msdb.dbo.sysjobs_view j ON j.job_id = s.job_id',
                    'WHERE j.name = ' + literal(jobName) + stepFilter,
                    'ORDER BY l.date_modified DESC, l.log_id DESC;'
                ].join('\n');
                return {
                    sections: [section('Step logs', ['log_id', 'step_id', 'step_name', 'date_created', 'date_modified', 'log_size', 'log_text'], entries)],
                    sql: openedSql,
                    note: entries.length + ' step log row' + (entries.length === 1 ? '' : 's') + ' for job ' + jobName
                        + (stepId === null ? '' : ' (step ' + stepId + ')') + '; the text is cut at 4000 characters.'
                };
            }

            // === Job Activity Monitor =======================================
            case 'JAM1': {
                const jobsSql = [
                    'SELECT j.name AS job_name, j.enabled, c.name AS category_name,',
                    '       CASE WHEN a.start_execution_date IS NOT NULL AND a.stop_execution_date IS NULL',
                    '             AND a.session_id = (SELECT MAX(session_id) FROM msdb.dbo.syssessions) THEN 1 ELSE 0 END AS running,',
                    '       a.last_executed_step_id AS current_step,',
                    '       CONVERT(varchar(19), a.start_execution_date, 120) AS started,',
                    '       CONVERT(varchar(19), a.stop_execution_date, 120) AS stopped,',
                    '       last.last_run_date, last.last_run_time, last.last_run_outcome, last.last_run_duration,',
                    '       next_run.next_run_date, next_run.next_run_time',
                    'FROM msdb.dbo.sysjobs_view j',
                    'LEFT JOIN msdb.dbo.syscategories c ON c.category_id = j.category_id',
                    'OUTER APPLY (',
                    '    SELECT TOP (1) ja.session_id, ja.last_executed_step_id, ja.start_execution_date, ja.stop_execution_date',
                    '    FROM msdb.dbo.sysjobactivity ja',
                    '    WHERE ja.job_id = j.job_id',
                    '    ORDER BY ja.session_id DESC, ja.start_execution_date DESC',
                    ') a',
                    'OUTER APPLY (',
                    '    SELECT TOP (1) jo.last_run_date, jo.last_run_time, jo.last_run_outcome, jo.last_run_duration',
                    '    FROM msdb.dbo.sysjobservers jo',
                    '    WHERE jo.job_id = j.job_id',
                    '    ORDER BY CASE WHEN jo.server_id = 0 THEN 0 ELSE 1 END',
                    ') last',
                    'OUTER APPLY (',
                    '    SELECT TOP (1) js.next_run_date, js.next_run_time',
                    '    FROM msdb.dbo.sysjobschedules js',
                    '    WHERE js.job_id = j.job_id',
                    '    ORDER BY js.next_run_date, js.next_run_time',
                    ') next_run',
                    'ORDER BY j.name'
                ].join('\n');
                const rawJobs = await this.rows(null, jobsSql);
                const jobs = rawJobs.map(row => ({
                    job_name: row.job_name,
                    enabled: yesNo(row.enabled),
                    state: Number(row.running) === 1 ? 'Running' : 'Idle',
                    category_name: row.category_name,
                    current_step: row.current_step,
                    started: row.started,
                    stopped: row.stopped,
                    last_run: compactDateTime(row.last_run_date, row.last_run_time),
                    last_outcome: row.last_run_date ? outcomeLabel(row.last_run_outcome) : null,
                    last_duration: row.last_run_date ? compactDuration(row.last_run_duration) : null,
                    next_run: compactDateTime(row.next_run_date, row.next_run_time)
                }));
                const rawActivity = await this.rows(null, 'EXEC msdb.dbo.sp_help_jobactivity');
                const activity = rawActivity.map(row => ({
                    session_id: row.session_id,
                    job_name: row.job_name,
                    // A job that runs has no outcome yet.
                    status: outcomeLabel(row.run_status) || (row.start_execution_date && !row.stop_execution_date ? outcomeLabel(4) : null),
                    last_step: row.last_executed_step_id,
                    requested: cleanValue(row.run_requested_date),
                    started: cleanValue(row.start_execution_date),
                    stopped: cleanValue(row.stop_execution_date),
                    next_run: cleanValue(row.next_scheduled_run_date),
                    message: row.message
                }));
                return {
                    sections: [
                        section('Jobs', ['job_name', 'enabled', 'state', 'category_name', 'current_step', 'started', 'stopped', 'last_run', 'last_outcome', 'last_duration', 'next_run'], jobs),
                        section('Current activity', ['session_id', 'job_name', 'status', 'last_step', 'requested', 'started', 'stopped', 'next_run', 'message'], activity)
                    ],
                    sql: jobsSql + ';\n\nEXEC msdb.dbo.sp_help_jobactivity;',
                    rowLink: { kind: 'job', column: 'job_name' },
                    note: jobs.length + ' job' + (jobs.length === 1 ? '' : 's') + ', ' + activity.length + ' activity row' + (activity.length === 1 ? '' : 's')
                        + '. Read-only snapshot; Refresh and Auto refresh read it again.'
                };
            }
            case 'JAM2': {
                const sessionsSql = [
                    'SELECT s.session_id, CONVERT(varchar(19), s.agent_start_date, 120) AS agent_start_date,',
                    '       (SELECT COUNT(*) FROM msdb.dbo.sysjobactivity a WHERE a.session_id = s.session_id) AS activities,',
                    '       (SELECT COUNT(*) FROM msdb.dbo.sysjobactivity a WHERE a.session_id = s.session_id AND a.start_execution_date IS NOT NULL AND a.stop_execution_date IS NULL) AS active_jobs,',
                    '       (SELECT COUNT(*) FROM msdb.dbo.sysjobactivity a WHERE a.session_id = s.session_id AND a.start_execution_date IS NULL) AS queued_jobs',
                    'FROM msdb.dbo.syssessions s',
                    'ORDER BY s.session_id DESC'
                ].join('\n');
                const activitySql = [
                    'SELECT TOP (500) a.session_id, j.name AS job_name,',
                    "       CASE WHEN a.start_execution_date IS NULL THEN N'Queued'",
                    "            WHEN a.stop_execution_date IS NULL AND a.session_id = (SELECT MAX(session_id) FROM msdb.dbo.syssessions) THEN N'Running'",
                    "            WHEN a.stop_execution_date IS NULL THEN N'No stop recorded'",
                    "            ELSE N'Finished' END AS state,",
                    '       a.last_executed_step_id,',
                    '       CONVERT(varchar(19), a.run_requested_date, 120) AS run_requested_date,',
                    '       CONVERT(varchar(19), a.queued_date, 120) AS queued_date,',
                    '       CONVERT(varchar(19), a.start_execution_date, 120) AS start_execution_date,',
                    '       CONVERT(varchar(19), a.stop_execution_date, 120) AS stop_execution_date,',
                    '       CONVERT(varchar(19), a.next_scheduled_run_date, 120) AS next_scheduled_run_date,',
                    '       a.job_history_id',
                    'FROM msdb.dbo.sysjobactivity a',
                    'LEFT JOIN msdb.dbo.sysjobs_view j ON j.job_id = a.job_id',
                    'ORDER BY a.session_id DESC, a.start_execution_date DESC'
                ].join('\n');
                const sessions = await this.rows(null, sessionsSql);
                const activity = await this.rows(null, activitySql);
                return {
                    sections: [
                        section('Agent sessions', ['session_id', 'agent_start_date', 'activities', 'active_jobs', 'queued_jobs'], sessions),
                        section('Activity by session', ['session_id', 'job_name', 'state', 'last_executed_step_id', 'run_requested_date', 'queued_date', 'start_execution_date', 'stop_execution_date', 'next_scheduled_run_date', 'job_history_id'], activity)
                    ],
                    sql: sessionsSql + ';\n\n' + activitySql + ';',
                    rowLink: { kind: 'job', column: 'job_name' },
                    note: sessions.length + ' Agent session' + (sessions.length === 1 ? '' : 's') + ', ' + activity.length + ' activity row' + (activity.length === 1 ? '' : 's')
                        + ' (latest first; a job with no stop date in an old session is a leftover of a previous Agent session).'
                };
            }

            // === Operators ==================================================
            case 'OP1': {
                const sql = [
                    'SELECT o.name AS operator_name, o.enabled, o.email_address, o.pager_address,',
                    '       o.weekday_pager_start_time, o.weekday_pager_end_time,',
                    '       o.saturday_pager_start_time, o.saturday_pager_end_time,',
                    '       o.sunday_pager_start_time, o.sunday_pager_end_time, o.pager_days,',
                    '       o.netsend_address, c.name AS category_name,',
                    '       (SELECT COUNT(*) FROM msdb.dbo.sysnotifications n WHERE n.operator_id = o.id) AS alert_count',
                    'FROM msdb.dbo.sysoperators o',
                    'LEFT JOIN msdb.dbo.syscategories c ON c.category_id = o.category_id',
                    'ORDER BY o.name'
                ].join('\n');
                const raw = await this.rows(null, sql);
                const operators = raw.map(row => ({
                    operator_name: row.operator_name,
                    enabled: yesNo(row.enabled),
                    email_address: row.email_address,
                    pager_address: row.pager_address,
                    pager_days: describePagerDays(row.pager_days),
                    pager_window: formatPagerWindow(row),
                    netsend_address: row.netsend_address,
                    category_name: row.category_name,
                    alert_count: row.alert_count
                }));
                return {
                    sections: [section('Operators', ['operator_name', 'enabled', 'email_address', 'pager_address', 'pager_days', 'pager_window', 'netsend_address', 'category_name', 'alert_count'], operators)],
                    sql: sql + ';',
                    note: operators.length + ' operator' + (operators.length === 1 ? '' : 's') + '.'
                };
            }
            case 'OP2': {
                const operatorName = textParam(p.operatorName, 'Operator');
                const operator = await this.requireOperator(operatorName);
                const sql = [
                    'SELECT a.name AS alert_name, a.enabled AS alert_enabled, n.notification_method',
                    'FROM msdb.dbo.sysnotifications n',
                    'JOIN msdb.dbo.sysoperators o ON o.id = n.operator_id',
                    'JOIN msdb.dbo.sysalerts a ON a.id = n.alert_id',
                    'WHERE o.name = @operatorName',
                    'ORDER BY a.name'
                ].join('\n');
                const raw = await this.rows(null, sql, { operatorName });
                const notifications = raw.map(row => ({
                    alert_name: row.alert_name,
                    alert_enabled: yesNo(row.alert_enabled),
                    method: methodLabel(row.notification_method)
                }));
                const properties = [
                    ['Name', operator.name],
                    ['Enabled', yesNo(operator.enabled)],
                    ['E-mail', operator.email_address],
                    ['Pager', operator.pager_address],
                    ['Pager days', describePagerDays(operator.pager_days)],
                    ['Net send', operator.netsend_address],
                    ['Category', operator.category_name]
                ].map(pair => ({ property: pair[0], value: cleanValue(pair[1]) }));
                const openedSql = sql.replace('@operatorName', literal(operatorName));
                return {
                    sections: [
                        section('Operator', ['property', 'value'], properties),
                        section('Notifications', ['alert_name', 'alert_enabled', 'method'], notifications)
                    ],
                    sql: openedSql + ';',
                    note: notifications.length + ' alert' + (notifications.length === 1 ? '' : 's') + ' notify ' + operatorName + '.'
                };
            }

            // === Alerts =====================================================
            case 'AL1': {
                const sql = [
                    'SELECT a.name AS alert_name,',
                    "       CASE WHEN a.event_id = 8 THEN N'WMI'",
                    "            WHEN a.performance_condition IS NOT NULL AND LTRIM(RTRIM(a.performance_condition)) <> N'' THEN N'PERFORMANCE'",
                    "            ELSE N'SQL' END AS alert_type,",
                    '       a.severity, a.message_id,',
                    "       CASE WHEN a.event_id = 8 THEN a.database_name",
                    "            WHEN a.performance_condition IS NOT NULL AND LTRIM(RTRIM(a.performance_condition)) <> N'' THEN a.performance_condition",
                    '            ELSE NULL END AS condition,',
                    '       CASE WHEN a.event_id = 8 THEN a.performance_condition ELSE NULL END AS wmi_query,',
                    '       a.enabled, c.name AS category_name, j.name AS response_job,',
                    '       a.last_occurrence_date, a.last_occurrence_time,',
                    '       a.last_response_date, a.last_response_time, a.occurrence_count,',
                    "       STUFF((SELECT N', ' + o.name",
                    '              FROM msdb.dbo.sysnotifications n',
                    '              JOIN msdb.dbo.sysoperators o ON o.id = n.operator_id',
                    '              WHERE n.alert_id = a.id ORDER BY o.name',
                    "              FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, N'') AS notified_operators",
                    'FROM msdb.dbo.sysalerts a',
                    'LEFT JOIN msdb.dbo.syscategories c ON c.category_id = a.category_id',
                    'LEFT JOIN msdb.dbo.sysjobs_view j ON j.job_id = a.job_id',
                    'ORDER BY a.name'
                ].join('\n');
                const raw = await this.rows(null, sql);
                const alerts = raw.map(row => ({
                    alert_name: row.alert_name,
                    alert_type: row.alert_type,
                    severity: row.severity,
                    message_id: row.message_id,
                    condition: row.condition,
                    wmi_query: row.wmi_query,
                    enabled: yesNo(row.enabled),
                    category_name: row.category_name,
                    response_job: row.response_job,
                    last_occurrence: compactDateTime(row.last_occurrence_date, row.last_occurrence_time),
                    last_response: compactDateTime(row.last_response_date, row.last_response_time),
                    occurrence_count: row.occurrence_count,
                    notified_operators: row.notified_operators || null
                }));
                return {
                    sections: [section('Alerts', ['alert_name', 'alert_type', 'severity', 'message_id', 'condition', 'wmi_query', 'enabled', 'category_name', 'response_job', 'last_occurrence', 'last_response', 'occurrence_count', 'notified_operators'], alerts)],
                    sql: sql + ';',
                    note: alerts.length + ' alert' + (alerts.length === 1 ? '' : 's') + '.'
                };
            }
            case 'AL2': {
                const alertName = textParam(p.alertName, 'Alert');
                const alert = await this.requireAlert(alertName);
                const alertType = Number(alert.event_id) === 8 ? 'WMI'
                    : (text(alert.performance_condition) ? 'PERFORMANCE' : 'SQL');
                const properties = [
                    ['Name', alert.name],
                    ['Type', alertType],
                    ['Enabled', yesNo(alert.enabled)],
                    ['Severity', alert.severity],
                    ['Message id', alert.message_id],
                    ['Delay between responses (s)', alert.delay_between_responses],
                    ['Include event description', methodLabel(alert.include_event_description)],
                    ['Notification message', alert.notification_message],
                    ['Response job', alert.response_job],
                    ['Category', alert.category_name],
                    ['Occurrence count', alert.occurrence_count],
                    ['Last occurrence', compactDateTime(alert.last_occurrence_date, alert.last_occurrence_time)],
                    ['Last response', compactDateTime(alert.last_response_date, alert.last_response_time)],
                    ['Notifications enabled', yesNo(alert.has_notification)]
                ];
                if (alertType === 'WMI') {
                    properties.push(['WMI namespace', alert.database_name]);
                    properties.push(['WMI query', alert.performance_condition]);
                } else if (alertType === 'PERFORMANCE') {
                    properties.push(['Performance condition', alert.performance_condition]);
                } else {
                    properties.push(['Database', alert.database_name]);
                    properties.push(['Event description keyword', alert.event_description_keyword]);
                }
                const propertyList = properties.map(pair => ({ property: pair[0], value: cleanValue(pair[1]) }));
                const notificationsSql = [
                    'SELECT o.name AS operator_name, n.notification_method',
                    'FROM msdb.dbo.sysnotifications n',
                    'JOIN msdb.dbo.sysoperators o ON o.id = n.operator_id',
                    'WHERE n.alert_id = (SELECT id FROM msdb.dbo.sysalerts WHERE name = ' + literal(alertName) + ')',
                    'ORDER BY o.name'
                ].join('\n');
                const raw = await this.rows(null, notificationsSql);
                const notifications = raw.map(row => ({
                    operator_name: row.operator_name,
                    method: methodLabel(row.notification_method)
                }));
                return {
                    sections: [
                        section('Alert', ['property', 'value'], propertyList),
                        section('Notifications', ['operator_name', 'method'], notifications)
                    ],
                    sql: notificationsSql + ';',
                    note: alert.name + ' (' + alertType + '): ' + notifications.length + ' notification' + (notifications.length === 1 ? '' : 's') + '.'
                };
            }

            // === Proxies and credentials ====================================
            case 'PRX1': {
                const proxiesSql = [
                    'SELECT p.proxy_id, p.name AS proxy_name, p.enabled, c.name AS credential_name, p.description',
                    'FROM msdb.dbo.sysproxies p',
                    'LEFT JOIN master.sys.credentials c ON c.credential_id = p.credential_id',
                    'ORDER BY p.name'
                ].join('\n');
                const principalsSql = [
                    'SELECT p.name AS proxy_name,',
                    '       COALESCE(sp.name, dp.name, CONVERT(nvarchar(85), pl.sid, 1)) AS principal_name,',
                    "       CASE WHEN sp.type = 'R' THEN N'FIXED SERVER ROLE'",
                    "            WHEN sp.name IS NOT NULL THEN N'LOGIN'",
                    "            WHEN dp.name IS NOT NULL THEN N'MSDB ROLE'",
                    "            ELSE N'PRINCIPAL' END AS principal_type",
                    'FROM msdb.dbo.sysproxylogin pl',
                    'JOIN msdb.dbo.sysproxies p ON p.proxy_id = pl.proxy_id',
                    'LEFT JOIN sys.server_principals sp ON sp.sid = pl.sid',
                    "LEFT JOIN msdb.sys.database_principals dp ON dp.sid = pl.sid AND dp.type = 'R'",
                    'ORDER BY p.name, principal_name'
                ].join('\n');
                const subsystemsSql = [
                    'SELECT p.name AS proxy_name, s.subsystem',
                    'FROM msdb.dbo.sysproxysubsystem ps',
                    'JOIN msdb.dbo.sysproxies p ON p.proxy_id = ps.proxy_id',
                    'JOIN msdb.dbo.syssubsystems s ON s.subsystem_id = ps.subsystem_id',
                    'ORDER BY p.name, s.subsystem'
                ].join('\n');
                const rawProxies = await this.rows(null, proxiesSql);
                const principals = await this.rows(null, principalsSql);
                const subsystems = await this.rows(null, subsystemsSql);
                const proxies = rawProxies.map(row => ({
                    proxy_id: row.proxy_id,
                    proxy_name: row.proxy_name,
                    enabled: yesNo(row.enabled),
                    credential_name: row.credential_name,
                    description: row.description
                }));
                return {
                    sections: [
                        section('Proxies', ['proxy_id', 'proxy_name', 'enabled', 'credential_name', 'description'], proxies),
                        section('Principals', ['proxy_name', 'principal_name', 'principal_type'], principals),
                        section('Subsystems', ['proxy_name', 'subsystem'], subsystems)
                    ],
                    sql: proxiesSql + ';\n\n' + principalsSql + ';\n\n' + subsystemsSql + ';',
                    note: proxies.length + ' prox' + (proxies.length === 1 ? 'y' : 'ies') + ', ' + principals.length + ' principal' + (principals.length === 1 ? '' : 's') + ' allowed, ' + subsystems.length + ' subsystem' + (subsystems.length === 1 ? '' : 's') + ' allowed.'
                };
            }
            case 'PRX2': {
                const sql = [
                    'SELECT c.name AS credential_name, c.credential_identity,',
                    '       CONVERT(varchar(19), c.create_date, 120) AS create_date,',
                    '       CONVERT(varchar(19), c.modify_date, 120) AS modify_date,',
                    '       c.target_type, c.target_id',
                    'FROM master.sys.credentials c',
                    "WHERE c.name NOT LIKE N'##%'",
                    'ORDER BY c.name'
                ].join('\n');
                const raw = await this.rows(null, sql);
                const credentials = raw.map(row => ({
                    credential_name: row.credential_name,
                    credential_identity: row.credential_identity,
                    create_date: row.create_date,
                    modify_date: row.modify_date,
                    target_type: row.target_type,
                    target_id: row.target_id
                }));
                return {
                    sections: [section('Credentials', ['credential_name', 'credential_identity', 'create_date', 'modify_date', 'target_type', 'target_id'], credentials)],
                    sql: sql + ';',
                    note: credentials.length + ' credential' + (credentials.length === 1 ? '' : 's') + '; the secret of a credential is never read or shown.'
                };
            }

            // === Error log ==================================================
            case 'LOG1': {
                let props;
                try {
                    props = await this.rows(null, 'EXEC msdb.dbo.sp_get_sqlagent_properties');
                } catch (error) {
                    throw new Error('The Agent error log path could not be read: ' + error.message);
                }
                const logFile = props[0] && text(props[0].errorlog_file);
                if (!logFile) throw new Error('The Agent does not report an error log file (errorlog_file is empty).');
                const path = splitLogPath(logFile);
                const pattern = path.root + '*';
                let files = [];
                let note = 'Log folder: ' + path.folder + '.';
                try {
                    const sql = 'SELECT full_filesystem_path, file_or_directory_name, is_directory, CONVERT(varchar(19), last_write_time, 120) AS last_write_time, size_in_bytes FROM sys.dm_os_enumerate_filesystem(@folder, @pattern)';
                    const raw = await this.rows(null, sql, { folder: path.folder, pattern });
                    const match = name => {
                        const lower = String(name || '').toLowerCase();
                        return lower === path.base.toLowerCase() || lower.startsWith(path.root.toLowerCase() + '.');
                    };
                    files = raw
                        .filter(row => Number(row.is_directory) === 0 && match(row.file_or_directory_name))
                        .map(row => ({
                            file_name: row.file_or_directory_name,
                            full_path: row.full_filesystem_path,
                            size_bytes: row.size_in_bytes,
                            size_mb: row.size_in_bytes == null ? null : Math.round(Number(row.size_in_bytes) / 1048576 * 100) / 100,
                            last_write_time: row.last_write_time
                        }))
                        .sort((a, b) => String(a.file_name).localeCompare(String(b.file_name), undefined, { numeric: true }));
                } catch (error) {
                    const raw = await this.rows(null, 'EXEC master.sys.xp_dirtree @folder, 1, 1', { folder: path.folder });
                    const lowerRoot = path.root.toLowerCase();
                    files = raw
                        .filter(row => Number(row.file) === 1 && String(row.subdirectory || '').toLowerCase().split('.')[0] === lowerRoot)
                        .map(row => ({
                            file_name: row.subdirectory,
                            full_path: path.folder + (path.folder.includes('/') && !path.folder.includes('\\') ? '/' : '\\') + row.subdirectory,
                            size_bytes: null,
                            size_mb: null,
                            last_write_time: null
                        }));
                    note += ' File sizes and dates are not available (xp_dirtree fallback): ' + error.message;
                }
                const openedSql = [
                    '-- Log folder: ' + path.folder,
                    'SELECT full_filesystem_path, file_or_directory_name, is_directory, last_write_time, size_in_bytes',
                    'FROM sys.dm_os_enumerate_filesystem(' + literal(path.folder) + ', ' + literal(pattern) + ');',
                    '-- Fallback when the function is not available:',
                    '-- EXEC master.sys.xp_dirtree ' + literal(path.folder) + ', 1, 1;'
                ].join('\n');
                return {
                    sections: [section('Agent log files', ['file_name', 'full_path', 'size_bytes', 'size_mb', 'last_write_time'], files)],
                    sql: openedSql,
                    note: note + ' ' + files.length + ' file' + (files.length === 1 ? '' : 's') + ' for ' + path.base + '.'
                };
            }
            case 'LOG2': {
                const log = intParam(p.log, 'Log number', 0, 9, 0);
                const hours = intParam(p.hours, 'Hours', 0, 8760, 24);
                const search = text(p.search) || null;
                const clock = await this.rows(null, 'SELECT SYSDATETIME() AS server_time');
                const rows = await this.rows(null, 'EXEC master.dbo.sp_readerrorlog @log, 2, @search', { log, search });
                const now = clock[0] && clock[0].server_time instanceof Date ? clock[0].server_time.getTime() : null;
                const kept = rows
                    .filter(row => hours === 0 || now === null || !(row.LogDate instanceof Date) || row.LogDate.getTime() >= now - hours * 3600 * 1000)
                    .map(row => ({ log_date: row.LogDate, error_level: row.ErrorLevel, text: row.Text }))
                    .sort((a, b) => (b.log_date instanceof Date ? b.log_date.getTime() : 0) - (a.log_date instanceof Date ? a.log_date.getTime() : 0));
                const statement = 'EXEC master.dbo.sp_readerrorlog ' + log + ', 2' + (search ? ', ' + literal(search) : '') + ';';
                return {
                    sections: [section('Agent error log', ['log_date', 'error_level', 'text'], kept)],
                    sql: statement,
                    note: (hours ? 'The last ' + hours + ' hour' + (hours === 1 ? '' : 's') + ' of' : 'All of')
                        + ' the Agent log ' + (log === 0 ? '(current)' : 'number ' + log)
                        + (search ? ', lines with "' + search + '"' : '') + ', newest first.'
                };
            }

            // === Categories =================================================
            case 'CAT1': {
                const sql = [
                    'SELECT c.category_id,',
                    "       CASE c.category_class WHEN 1 THEN N'JOB' WHEN 2 THEN N'ALERT' WHEN 3 THEN N'OPERATOR' ELSE CAST(c.category_class AS nvarchar(10)) END AS category_class,",
                    "       CASE c.category_type WHEN 1 THEN N'LOCAL' WHEN 2 THEN N'MULTI-SERVER' ELSE N'NONE' END AS category_type,",
                    '       c.name AS category_name,',
                    '       (SELECT COUNT(*) FROM msdb.dbo.sysjobs_view j WHERE j.category_id = c.category_id) AS job_count,',
                    '       (SELECT COUNT(*) FROM msdb.dbo.sysalerts a WHERE a.category_id = c.category_id) AS alert_count,',
                    '       (SELECT COUNT(*) FROM msdb.dbo.sysoperators o WHERE o.category_id = c.category_id) AS operator_count',
                    'FROM msdb.dbo.syscategories c',
                    'ORDER BY c.category_class, c.category_type, c.name'
                ].join('\n');
                const raw = await this.rows(null, sql);
                const categories = raw.map(row => ({
                    category_class: row.category_class,
                    category_type: row.category_type,
                    category_name: row.category_name,
                    job_count: row.job_count,
                    alert_count: row.alert_count,
                    operator_count: row.operator_count
                }));
                return {
                    sections: [section('Categories', ['category_class', 'category_type', 'category_name', 'job_count', 'alert_count', 'operator_count'], categories)],
                    sql: sql + ';',
                    note: categories.length + ' categor' + (categories.length === 1 ? 'y' : 'ies') + '.'
                };
            }

            // === Shared schedules ===========================================
            case 'SCH1': {
                const sql = [
                    'SELECT s.schedule_id, s.name AS schedule_name, s.enabled,',
                    '       s.freq_type, s.freq_interval, s.freq_subday_type, s.freq_subday_interval,',
                    '       s.freq_relative_interval, s.freq_recurrence_factor,',
                    '       s.active_start_date, s.active_end_date, s.active_start_time, s.active_end_time,',
                    '       SUSER_SNAME(s.owner_sid) AS owner_login,',
                    '       (SELECT COUNT(*) FROM msdb.dbo.sysjobschedules js WHERE js.schedule_id = s.schedule_id) AS job_count,',
                    "       STUFF((SELECT N', ' + j.name",
                    '              FROM msdb.dbo.sysjobschedules js',
                    '              JOIN msdb.dbo.sysjobs_view j ON j.job_id = js.job_id',
                    '              WHERE js.schedule_id = s.schedule_id ORDER BY j.name',
                    "              FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, N'') AS jobs",
                    'FROM msdb.dbo.sysschedules_localserver_view s',
                    'ORDER BY s.name'
                ].join('\n');
                const raw = await this.rows(null, sql);
                const schedules = raw.map(row => ({
                    schedule_id: row.schedule_id,
                    schedule_name: row.schedule_name,
                    enabled: yesNo(row.enabled),
                    frequency: describeFrequency(row),
                    active_window: activeWindow(row, 'active_start_date', 'active_start_time', 'active_end_date', 'active_end_time'),
                    owner_login: row.owner_login,
                    job_count: row.job_count,
                    jobs: row.jobs || null
                }));
                return {
                    sections: [section('Shared schedules', ['schedule_id', 'schedule_name', 'enabled', 'frequency', 'active_window', 'owner_login', 'job_count', 'jobs'], schedules)],
                    sql: sql + ';',
                    note: schedules.length + ' schedule' + (schedules.length === 1 ? '' : 's') + '.'
                };
            }

            // === Multi server administration ================================
            case 'MSX1': {
                const propsSql = 'EXEC msdb.dbo.sp_get_sqlagent_properties';
                let props = {};
                let note = '';
                try {
                    const rows = await this.rows(null, propsSql);
                    props = rows[0] || {};
                } catch (error) {
                    note = 'The Agent properties could not be read: ' + error.message + ' ';
                }
                const targetServersSql = [
                    'EXEC msdb.dbo.sp_help_targetserver'
                ].join('\n');
                const served = await this.rows(null, targetServersSql);
                const groupsSql = [
                    'SELECT g.servergroup_id, g.name AS group_name,',
                    "       STUFF((SELECT N', ' + COALESCE(s.srvname, CAST(m.server_id AS nvarchar(20)))",
                    '              FROM msdb.dbo.systargetservergroupmembers m',
                    '              LEFT JOIN msdb.dbo.sysservers s ON s.srvid = m.server_id',
                    '              WHERE m.servergroup_id = g.servergroup_id ORDER BY m.server_id',
                    "              FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, N'') AS members,",
                    '       (SELECT COUNT(*) FROM msdb.dbo.systargetservergroupmembers m WHERE m.servergroup_id = g.servergroup_id) AS member_count',
                    'FROM msdb.dbo.systargetservergroups g',
                    'ORDER BY g.name'
                ].join('\n');
                const jobsSql = [
                    'SELECT j.name AS job_name,',
                    "       COALESCE(s.srvname, CASE WHEN jo.server_id = 0 THEN N'(local)' ELSE CAST(jo.server_id AS nvarchar(20)) END) AS target_server,",
                    '       jo.last_run_date, jo.last_run_time, jo.last_run_outcome',
                    'FROM msdb.dbo.sysjobservers jo',
                    'JOIN msdb.dbo.sysjobs_view j ON j.job_id = jo.job_id',
                    'LEFT JOIN msdb.dbo.sysservers s ON s.srvid = jo.server_id',
                    'ORDER BY j.name, target_server'
                ].join('\n');
                const rawGroups = await this.rows(null, groupsSql);
                const rawJobs = await this.rows(null, jobsSql);
                const msxServer = text(props.msx_server_name);
                const role = msxServer
                    ? 'Target server (enlisted to ' + msxServer + ')'
                    : (served.length ? 'Master server (MSX)' : 'Standalone (not part of an MSX topology)');
                const properties = [
                    ['Role', role],
                    ['MSX master server', msxServer || '(none)'],
                    ['Local host server', props.local_host_server],
                    ['Agent service account', props.startup_account],
                    ['Host login', props.host_login_name],
                    ['Auto start', props.auto_start]
                ].map(pair => ({ property: pair[0], value: cleanValue(pair[1]) }));
                const targets = served.map(row => ({
                    server_name: row.server_name,
                    location: row.location,
                    status: row.status,
                    last_poll_date: cleanValue(row.last_poll_date),
                    unread_instructions: row.unread_instructions,
                    enlisted_by_nt_user: row.enlisted_by_nt_user,
                    poll_interval: row.poll_interval
                }));
                const groups = rawGroups.map(row => ({
                    group_name: row.group_name,
                    member_count: row.member_count,
                    members: row.members || null
                }));
                const jobs = rawJobs.map(row => ({
                    job_name: row.job_name,
                    target_server: row.target_server,
                    last_run: compactDateTime(row.last_run_date, row.last_run_time),
                    last_outcome: outcomeLabel(row.last_run_outcome)
                }));
                return {
                    sections: [
                        section('Server', ['property', 'value'], properties),
                        section('Target servers', ['server_name', 'location', 'status', 'last_poll_date', 'unread_instructions', 'enlisted_by_nt_user', 'poll_interval'], targets),
                        section('Target groups', ['group_name', 'member_count', 'members'], groups),
                        section('Job targets', ['job_name', 'target_server', 'last_run', 'last_outcome'], jobs)
                    ],
                    sql: propsSql + ';\n\n' + targetServersSql + ';\n\n' + groupsSql + ';\n\n' + jobsSql + ';',
                    note: (note + 'Role: ' + role + '. ' + served.length + ' target server' + (served.length === 1 ? '' : 's') + ', ' + groups.length + ' group' + (groups.length === 1 ? '' : 's') + ', ' + jobs.length + ' job target' + (jobs.length === 1 ? '' : 's') + '.').trim()
                };
            }
            default:
                throw new Error("Unknown Agent report '" + action + "'.");
        }
    }
}

module.exports = AgentReports;
module.exports.outcomeLabel = outcomeLabel;
module.exports.describeFrequency = describeFrequency;
module.exports.describePagerDays = describePagerDays;
module.exports.compactDateTime = compactDateTime;
module.exports.splitLogPath = splitLogPath;
