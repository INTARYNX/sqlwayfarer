'use strict';

const { literal } = require('./managementScripts');
const { bracketIdentifier } = require('./sqlIdentifier');

// === Script builders of the Agent tab =======================================
// Every function returns the T-SQL text that is put in a new query tab: nothing
// here is ever executed. Procedure calls name their parameters, in the order of
// the msdb procedure; every value is an escaped literal or a checked integer.

// === Value checks and procedure calls =======================================

function text(value) {
    return String(value == null ? '' : value).trim();
}

function required(value, label) {
    const result = text(value);
    if (!result) throw new Error(label + ' is required.');
    return result;
}

function integer(value, label, min, max) {
    const raw = text(value);
    if (!/^-?\d+$/.test(raw)) throw new Error(label + ' must be a whole number.');
    const number = Number(raw);
    if (!Number.isFinite(number) || number < min || number > max) {
        throw new Error(label + ' must be between ' + min + ' and ' + max + '.');
    }
    return number;
}

function optionalInteger(value, label, min, max) {
    if (text(value) === '') return null;
    return integer(value, label, min, max);
}

function choice(value, label, allowed, fallback) {
    const raw = text(value).toUpperCase() || fallback;
    if (!allowed.includes(raw)) throw new Error(label + ' must be one of: ' + allowed.join(', ') + '.');
    return raw;
}

// A closed list whose values keep their case (a role name, a subsystem name).
function pick(value, label, allowed, fallback) {
    const raw = text(value) || (fallback == null ? '' : String(fallback));
    if (!allowed.includes(raw)) throw new Error(label + ' must be one of: ' + allowed.join(', ') + '.');
    return raw;
}

function boolInt(value, label, fallback) {
    const raw = text(value) || (fallback === undefined ? '' : String(fallback));
    if (raw !== '1' && raw !== '0') throw new Error(label + ' must be 1 (yes) or 0 (no).');
    return Number(raw);
}

function optionalBoolInt(value, label) {
    const raw = text(value);
    if (!raw) return null;
    return boolInt(raw, label);
}

function arg(name, formatted) {
    return formatted === null || formatted === undefined ? null : '@' + name + ' = ' + formatted;
}

function optionalLiteral(value) {
    const raw = text(value);
    return raw ? literal(raw) : null;
}

function procCall(name, args) {
    const kept = (args || []).filter(item => item);
    if (!kept.length) return 'EXEC ' + name + ';';
    return 'EXEC ' + name + '\n    ' + kept.join(',\n    ') + ';';
}

// A job without a target server never runs, and nothing says so: sp_add_job leaves it that way.
function localTarget(jobName) {
    return '-- The job runs on this server: without a target server it never starts.\n'
        + procCall('msdb.dbo.sp_add_jobserver', [arg('job_name', literal(jobName)), arg('server_name', literal('(local)'))]);
}

function commented(block) {
    return String(block).split('\n').map(line => (line ? '-- ' + line : '--')).join('\n');
}

function header(action) {
    return '-- SQL Wayfarer - SQL Server Agent script (' + action + ')\n'
        + '-- Review this script before running it: the extension writes it, it never runs it.\n\n';
}

// === Dates and schedule frequencies =========================================

// The webview sends a date and time as yyyy-mm-ddThh:mm:ss (or with a space);
// msdb stores dates and times as the integers yyyymmdd and hhmmss.
function parseAgentDatetime(value, label) {
    const raw = text(value);
    const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(raw);
    if (!match) throw new Error(label + ' must be a date and time: yyyy-mm-dd hh:mm:ss.');
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    const valid = year >= 1753 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1
        && date.getUTCDate() === day && hour < 24 && minute < 60 && second < 60;
    if (!valid) throw new Error(label + ' is not a valid date and time.');
    return {
        iso: raw.replace(' ', 'T'),
        date: Number(String(year) + String(month).padStart(2, '0') + String(day).padStart(2, '0')),
        time: Number(String(hour).padStart(2, '0') + String(minute).padStart(2, '0') + String(second).padStart(2, '0'))
    };
}

// The frequency integers of sp_add_schedule / sp_update_schedule:
// 1 once, 4 daily, 8 weekly (bitmask), 16 monthly, 32 monthly relative,
// 64 when the Agent starts, 128 when the computer starts idle.
function scheduleWindow(p) {
    const freqType = choice(p.freqType, 'Frequency type', ['1', '4', '8', '16', '32', '64', '128'], '4');
    const subdayType = choice(p.freqSubdayType, 'Sub-day type', ['1', '2', '4', '8'], '1');
    const recurrenceValue = text(p.freqRecurrenceFactor) === '' ? '1' : p.freqRecurrenceFactor;
    let interval = 0;
    let relative = 0;
    let recurrence = 0;
    if (freqType === '4') {
        interval = integer(p.freqInterval, 'Interval (days)', 1, 365);
    } else if (freqType === '8') {
        interval = integer(p.freqInterval, 'Days', 1, 127);
        recurrence = integer(recurrenceValue, 'Recurrence (weeks)', 1, 999);
    } else if (freqType === '16') {
        interval = integer(p.freqInterval, 'Interval (day of month)', 1, 31);
        recurrence = integer(recurrenceValue, 'Recurrence (months)', 1, 999);
    } else if (freqType === '32') {
        interval = integer(p.freqInterval, 'Interval (relative day)', 1, 10);
        relative = Number(choice(p.freqRelativeInterval, 'Relative interval', ['1', '2', '4', '8', '16'], '1'));
        recurrence = integer(recurrenceValue, 'Recurrence (months)', 1, 999);
    }
    let subdayInterval = 0;
    if (subdayType !== '1') {
        subdayInterval = integer(p.freqSubdayInterval, 'Sub-day interval', 1, 999);
    }
    return {
        freqType: Number(freqType),
        interval,
        subdayType: Number(subdayType),
        subdayInterval,
        relative,
        recurrence
    };
}

function scheduleArgs(p, nameArg) {
    const window = scheduleWindow(p);
    const start = parseAgentDatetime(required(p.activeStart, 'Active start'), 'Active start');
    const endRaw = text(p.activeEnd);
    const end = endRaw ? parseAgentDatetime(endRaw, 'Active end') : { date: 99991231, time: 235959 };
    const dayEnd = text(p.dayEnd);
    if (dayEnd) end.time = parseAgentDatetime('2000-01-01 ' + (/^\d:/.test(dayEnd) ? '0' : '') + dayEnd + (/^\d{1,2}:\d{2}$/.test(dayEnd) ? ':00' : ''), 'Until, each day').time;
    return [
        nameArg,
        arg('enabled', String(boolInt(p.enabled, 'Enabled', '1'))),
        arg('freq_type', String(window.freqType)),
        arg('freq_interval', String(window.interval)),
        arg('freq_subday_type', String(window.subdayType)),
        arg('freq_subday_interval', String(window.subdayInterval)),
        arg('freq_relative_interval', String(window.relative)),
        arg('freq_recurrence_factor', String(window.recurrence)),
        arg('active_start_date', String(start.date)),
        arg('active_end_date', String(end.date)),
        arg('active_start_time', String(start.time)),
        arg('active_end_time', String(end.time)),
        arg('owner_login_name', optionalLiteral(p.ownerLoginName))
    ];
}

// === Job step arguments =====================================================

function stepArgs(p, isUpdate) {
    const args = [];
    const stepName = text(p.stepName);
    if (!isUpdate) {
        args.push(arg('step_name', literal(required(stepName, 'Step name'))));
    } else if (stepName) {
        args.push(arg('step_name', literal(stepName)));
    }
    args.push(arg('subsystem', literal(required(p.subsystem, 'Subsystem'))));
    const db = optionalLiteral(p.databaseName);
    if (db) args.push(arg('database_name', db));
    args.push(arg('command', literal(required(p.command, 'Command'))));
    const onSuccess = choice(p.onSuccessAction, 'On success action', ['1', '2', '3', '4'], '1');
    args.push(arg('on_success_action', onSuccess));
    if (onSuccess === '4') {
        args.push(arg('on_success_step_id', String(integer(p.onSuccessStepId, 'On success step', 1, 999))));
    }
    const onFail = choice(p.onFailAction, 'On failure action', ['1', '2', '3', '4'], '2');
    args.push(arg('on_fail_action', onFail));
    if (onFail === '4') {
        args.push(arg('on_fail_step_id', String(integer(p.onFailStepId, 'On failure step', 1, 999))));
    }
    const attempts = optionalInteger(p.retryAttempts, 'Retry attempts', 0, 100);
    const interval = optionalInteger(p.retryInterval, 'Retry interval', 0, 9999);
    args.push(arg('retry_attempts', String(attempts === null ? 0 : attempts)));
    args.push(arg('retry_interval', String(interval === null ? 1 : interval)));
    const output = optionalLiteral(p.outputFile);
    if (output) args.push(arg('output_file_name', output));
    const proxy = optionalLiteral(p.proxyName);
    if (proxy) args.push(arg('proxy_name', proxy));
    return args;
}

// The step of a source job cloned by JOB6: the new job numbers its steps 1..n,
// so the step ids the step points to (go to step) are mapped to the new ones.
function clonedStepArgs(step, idMap) {
    const mapped = value => {
        const old = Number(value);
        return String(idMap.get(old) || old);
    };
    const args = [
        arg('step_name', literal(required(step.step_name, 'Step name'))),
        arg('subsystem', literal(required(step.subsystem, 'Subsystem')))
    ];
    if (text(step.database_name)) args.push(arg('database_name', literal(text(step.database_name))));
    args.push(arg('command', literal(required(step.command, 'Command'))));
    const onSuccess = String(Number(step.on_success_action) || 1);
    args.push(arg('on_success_action', onSuccess));
    if (onSuccess === '4') args.push(arg('on_success_step_id', mapped(step.on_success_step_id)));
    const onFail = String(Number(step.on_fail_action) || 2);
    args.push(arg('on_fail_action', onFail));
    if (onFail === '4') args.push(arg('on_fail_step_id', mapped(step.on_fail_step_id)));
    args.push(arg('retry_attempts', String(Number(step.retry_attempts) || 0)));
    args.push(arg('retry_interval', String(step.retry_interval == null ? 1 : Number(step.retry_interval))));
    if (text(step.output_file_name)) args.push(arg('output_file_name', literal(text(step.output_file_name))));
    const flags = Number(step.flags) || 0;
    if (flags !== 0) args.push(arg('flags', String(flags)));
    if (text(step.proxy_name)) args.push(arg('proxy_name', literal(text(step.proxy_name))));
    return args;
}

function clonedScheduleName(scheduleName, newJobName) {
    let name = String(scheduleName) + ' (' + String(newJobName) + ')';
    if (name.length > 128) name = name.slice(0, 128);
    return name;
}

// === Certificate-independent helpers ========================================

function changeCheck(changes) {
    if (!changes.some(Boolean)) throw new Error('Fill in at least one property to change.');
}

function alertFields(p, isUpdate) {
    const alertType = choice(p.alertType, 'Alert type', ['SQL', 'PERFORMANCE', 'WMI'], 'SQL');
    const args = [];
    if (alertType === 'SQL') {
        const severity = optionalInteger(p.severity, 'Severity', 1, 25);
        const messageId = optionalInteger(p.messageId, 'Message id', 0, 2147483647);
        if (severity !== null && messageId !== null && messageId > 0) {
            throw new Error('Specify a severity or a message id, not both.');
        }
        if (!isUpdate && severity === null && (messageId === null || messageId === 0)) {
            throw new Error('A SQL Server alert needs a severity (1-25) or a message id.');
        }
        if (severity !== null) args.push(arg('severity', String(severity)));
        if (messageId !== null && messageId > 0) args.push(arg('message_id', String(messageId)));
        const db = optionalLiteral(p.databaseName);
        if (db) args.push(arg('database_name', db));
        const keyword = optionalLiteral(p.eventDescriptionKeyword);
        if (keyword) args.push(arg('event_description_keyword', keyword));
    } else if (alertType === 'PERFORMANCE') {
        const condition = text(p.performanceCondition);
        if (!isUpdate && !condition) throw new Error('Performance condition is required.');
        if (condition) args.push(arg('performance_condition', literal(condition)));
    } else {
        const namespace = text(p.wmiNamespace);
        const query = text(p.wmiQuery);
        if (isUpdate) {
            if (!!namespace !== !!query) throw new Error('WMI namespace and WMI query go together.');
        } else {
            if (!namespace) throw new Error('WMI namespace is required.');
            if (!query) throw new Error('WMI query is required.');
        }
        if (namespace) args.push(arg('wmi_namespace', literal(namespace)));
        if (query) args.push(arg('wmi_query', literal(query)));
    }
    return args;
}

// === Agent scripts ==========================================================
function buildAgentScript(action, database, params, context) {
    const p = params || {};
    const ctx = context || {};
    switch (action) {
        // === Service ========================================================
        case 'SVC2': {
            const args = [];
            const addBool = (param, name, label) => {
                const value = optionalBoolInt(p[param], label);
                if (value !== null) args.push(arg(name, String(value)));
            };
            addBool('autoStart', 'auto_start', 'Start Agent automatically');
            addBool('sqlserverRestart', 'sqlserver_restart', 'Restart Agent when SQL Server restarts');
            const history = optionalInteger(p.jobhistoryMaxRows, 'Job history rows', 1, 2147483647);
            if (history !== null) args.push(arg('jobhistory_max_rows', String(history)));
            const historyJob = optionalInteger(p.jobhistoryMaxRowsPerJob, 'Job history rows per job', 1, 2147483647);
            if (historyJob !== null) args.push(arg('jobhistory_max_rows_per_job', String(historyJob)));
            const level = optionalInteger(p.errorloggingLevel, 'Error logging level', 1, 4);
            if (level !== null) args.push(arg('errorlogging_level', String(level)));
            if (text(p.errorlogFile)) args.push(arg('errorlog_file', literal(text(p.errorlogFile))));
            addBool('monitorAutostart', 'monitor_autostart', 'Start the monitor automatically');
            const timeout = optionalInteger(p.jobShutdownTimeout, 'Job shutdown timeout', 0, 86400);
            if (timeout !== null) args.push(arg('job_shutdown_timeout', String(timeout)));
            addBool('useDatabasemail', 'use_databasemail', 'Use Database Mail');
            if (text(p.databasemailProfile)) args.push(arg('databasemail_profile', literal(text(p.databasemailProfile))));
            if (text(p.emailProfile)) args.push(arg('email_profile', literal(text(p.emailProfile))));
            addBool('sysadminOnly', 'sysadmin_only', 'Limit the Agent to sysadmin');
            if (!args.length) throw new Error('Fill in at least one Agent property to change.');
            return header(action) + '-- Properties the Agent caches apply after the service restarts.\n'
                + procCall('msdb.dbo.sp_set_sqlagent_properties', args) + '\n';
        }
        case 'SVC3': {
            const enabled = boolInt(p.enabled, 'Agent XPs enabled', '1');
            return header(action)
                + '-- Agent XPs normally follows the state of the SQL Server Agent service (started = 1).\n'
                + 'EXEC master.sys.sp_configure N\'show advanced options\', 1;\nRECONFIGURE;\n'
                + 'EXEC master.sys.sp_configure N\'Agent XPs\', ' + enabled + ';\n'
                + 'RECONFIGURE;\n';
        }
        case 'SVC4': {
            const actionWord = choice(p.action, 'Action', ['START', 'STOP', 'RESTART'], 'START');
            const service = required(p.serviceName, 'Service name');
            const lines = ['-- xp_servicecontrol is undocumented: check the service name (SQLAGENT$INSTANCE for a named instance).'];
            if (actionWord === 'RESTART') {
                lines.push('-- Restart: stop, then start.');
                lines.push(procCall('master.dbo.xp_servicecontrol', [literal('STOP'), literal(service)]));
                lines.push('');
                lines.push(procCall('master.dbo.xp_servicecontrol', [literal('START'), literal(service)]));
            } else {
                lines.push(procCall('master.dbo.xp_servicecontrol', [literal(actionWord), literal(service)]));
            }
            return header(action) + lines.join('\n') + '\n';
        }

        // === Jobs ===========================================================
        case 'JOB6': {
            const sourceName = required(p.jobName, 'Source job');
            const newName = required(p.newJobName, 'New job name');
            const job = ctx.job;
            if (!job) throw new Error('The job ' + sourceName + ' was not found.');
            const steps = ctx.steps || [];
            const schedules = ctx.schedules || [];
            const lines = [];
            lines.push('-- Copy of job ' + (job.job_name || sourceName) + ' (job_id ' + (job.job_id || '?') + ') under the name ' + newName + '.');
            lines.push('-- Steps are added in their order and the new job numbers them 1..n; a schedule another job shares is attached, a private one is cloned.');
            lines.push('');
            const idMap = new Map();
            steps.forEach((step, index) => idMap.set(Number(step.step_id), index + 1));
            const jobArgs = [arg('job_name', literal(newName))];
            jobArgs.push(arg('enabled', String(Number(job.enabled) === 1 ? 1 : 0)));
            if (text(job.description)) jobArgs.push(arg('description', literal(text(job.description))));
            if (text(job.category_name)) jobArgs.push(arg('category_name', literal(text(job.category_name))));
            if (text(job.owner_login_name)) jobArgs.push(arg('owner_login_name', literal(text(job.owner_login_name))));
            const levels = ['notify_level_eventlog', 'notify_level_email', 'notify_level_netsend', 'notify_level_page'];
            for (const field of levels) {
                if (job[field] !== undefined && job[field] !== null) jobArgs.push(arg(field, String(Number(job[field]))));
            }
            const operators = ['notify_email_operator_name', 'notify_netsend_operator_name', 'notify_page_operator_name'];
            for (const field of operators) {
                if (text(job[field])) jobArgs.push(arg(field, literal(text(job[field]))));
            }
            if (job.delete_level !== undefined && job.delete_level !== null) jobArgs.push(arg('delete_level', String(Number(job.delete_level))));
            lines.push(procCall('msdb.dbo.sp_add_job', jobArgs));
            lines.push('');
            if (steps.length === 0) {
                lines.push('-- This job has no step.');
            }
            for (let index = 0; index < steps.length; index += 1) {
                const step = steps[index];
                lines.push('-- Step ' + (index + 1) + ': ' + step.step_name);
                const args = [arg('job_name', literal(newName))].concat(clonedStepArgs(step, idMap));
                lines.push(procCall('msdb.dbo.sp_add_jobstep', args));
                lines.push('');
            }
            // The step it starts at can only be one that exists: sp_add_job refuses any other than 1.
            const startStep = idMap.get(Number(job.start_step_id)) || 1;
            if (startStep !== 1) {
                lines.push(procCall('msdb.dbo.sp_update_job', [arg('job_name', literal(newName)), arg('start_step_id', String(startStep))]));
                lines.push('');
            }
            if (schedules.length === 0) {
                lines.push('-- This job has no schedule. Create one with SCH2, then attach it with JOB18.');
            }
            for (const schedule of schedules) {
                const scheduleName = required(schedule.schedule_name, 'Schedule name');
                if (Number(schedule.job_count) > 1) {
                    lines.push('-- Shared schedule (used by ' + Number(schedule.job_count) + ' jobs): attached as is.');
                    lines.push(procCall('msdb.dbo.sp_attach_schedule', [
                        arg('job_name', literal(newName)),
                        arg('schedule_name', literal(scheduleName))
                    ]));
                    lines.push('');
                    continue;
                }
                const clone = clonedScheduleName(scheduleName, newName);
                lines.push('-- Private schedule: cloned as ' + clone + ' and attached.');
                lines.push(procCall('msdb.dbo.sp_add_schedule', [
                    arg('schedule_name', literal(clone)),
                    arg('enabled', String(Number(schedule.enabled) === 1 ? 1 : 0)),
                    arg('freq_type', String(Number(schedule.freq_type) || 0)),
                    arg('freq_interval', String(Number(schedule.freq_interval) || 0)),
                    arg('freq_subday_type', String(Number(schedule.freq_subday_type) || 0)),
                    arg('freq_subday_interval', String(Number(schedule.freq_subday_interval) || 0)),
                    arg('freq_relative_interval', String(Number(schedule.freq_relative_interval) || 0)),
                    arg('freq_recurrence_factor', String(Number(schedule.freq_recurrence_factor) || 0)),
                    arg('active_start_date', String(Number(schedule.active_start_date) || 0)),
                    arg('active_end_date', String(Number(schedule.active_end_date) || 0)),
                    arg('active_start_time', String(Number(schedule.active_start_time) || 0)),
                    arg('active_end_time', String(Number(schedule.active_end_time) || 0)),
                    arg('owner_login_name', optionalLiteral(schedule.owner_login_name))
                ]));
                lines.push(procCall('msdb.dbo.sp_attach_schedule', [
                    arg('job_name', literal(newName)),
                    arg('schedule_name', literal(clone))
                ]));
                lines.push('');
            }
            if (schedules.length === 0) lines.push('');
            lines.push(localTarget(newName));
            return header(action) + lines.join('\n').replace(/\n+$/, '') + '\n';
        }
        case 'JOB7': {
            const jobName = required(p.newJobName, 'Job name');
            const jobArgs = [
                arg('job_name', literal(jobName)),
                arg('enabled', String(boolInt(p.enabled, 'Enabled', '1')))
            ];
            const description = optionalLiteral(p.description);
            if (description) jobArgs.push(arg('description', description));
            const category = optionalLiteral(p.categoryName);
            if (category) jobArgs.push(arg('category_name', category));
            const owner = optionalLiteral(p.ownerLoginName);
            if (owner) jobArgs.push(arg('owner_login_name', owner));
            const step = [arg('job_name', literal(jobName))].concat(stepArgs(p, false));
            return header(action)
                + procCall('msdb.dbo.sp_add_job', jobArgs) + '\n\n'
                + procCall('msdb.dbo.sp_add_jobstep', step) + '\n\n'
                + localTarget(jobName) + '\n\n'
                + '-- Schedule: create it with SCH2 (sp_add_schedule), then attach it:\n'
                + commented(procCall('msdb.dbo.sp_attach_schedule', [
                    arg('job_name', literal(jobName)),
                    arg('schedule_name', literal('<schedule name>'))
                ])) + '\n';
        }
        case 'JOB8': {
            const jobName = literal(required(p.jobName, 'Job'));
            const args = [arg('job_name', jobName)];
            const newName = text(p.newName);
            const description = text(p.description);
            const category = text(p.categoryName);
            const owner = text(p.ownerLoginName);
            const enabled = optionalBoolInt(p.enabled, 'Enabled');
            changeCheck([newName, description, category, owner, enabled !== null]);
            if (newName) args.push(arg('new_name', literal(newName)));
            if (description) args.push(arg('description', literal(description)));
            if (category) args.push(arg('category_name', literal(category)));
            if (owner) args.push(arg('owner_login_name', literal(owner)));
            if (enabled !== null) args.push(arg('enabled', String(enabled)));
            return header(action) + procCall('msdb.dbo.sp_update_job', args) + '\n';
        }
        case 'JOB9': {
            const args = [
                arg('job_name', literal(required(p.jobName, 'Job'))),
                arg('enabled', String(boolInt(p.enabled, 'Enabled', '1')))
            ];
            return header(action) + procCall('msdb.dbo.sp_update_job', args) + '\n';
        }
        case 'JOB10': {
            const args = [arg('job_name', literal(required(p.jobName, 'Job')))];
            const step = optionalLiteral(p.stepName);
            if (step) args.push(arg('step_name', step));
            return header(action) + procCall('msdb.dbo.sp_start_job', args) + '\n';
        }
        case 'JOB11': {
            return header(action) + procCall('msdb.dbo.sp_stop_job', [arg('job_name', literal(required(p.jobName, 'Job')))]) + '\n';
        }
        case 'JOB12': {
            const deleteHistory = boolInt(p.deleteHistory, 'Delete its history', '1');
            const args = [
                arg('job_name', literal(required(p.jobName, 'Job'))),
                arg('delete_history', String(deleteHistory)),
                arg('delete_unused_schedule', String(boolInt(p.deleteUnusedSchedule, 'Delete unused schedules', '1')))
            ];
            const notes = [];
            if (deleteHistory === 1) notes.push('-- The job history is deleted with the job.');
            return header(action) + (notes.length ? notes.join('\n') + '\n' : '') + procCall('msdb.dbo.sp_delete_job', args) + '\n';
        }
        case 'JOB13': {
            const args = [arg('job_name', literal(required(p.jobName, 'Job')))].concat(stepArgs(p, false));
            return header(action) + procCall('msdb.dbo.sp_add_jobstep', args) + '\n';
        }
        case 'JOB14': {
            const stepId = integer(p.stepId, 'Step', 1, 999);
            const args = [
                arg('job_name', literal(required(p.jobName, 'Job'))),
                arg('step_id', String(stepId))
            ].concat(stepArgs(p, true));
            return header(action) + procCall('msdb.dbo.sp_update_jobstep', args) + '\n';
        }
        case 'JOB15': {
            const args = [
                arg('job_name', literal(required(p.jobName, 'Job'))),
                arg('step_id', String(integer(p.stepId, 'Step', 1, 999)))
            ];
            return header(action) + procCall('msdb.dbo.sp_delete_jobstep', args) + '\n';
        }
        case 'JOB16': {
            const args = [arg('job_name', literal(required(p.jobName, 'Job')))];
            const level = (param, name, label) => {
                const raw = choice(p[param], label, ['0', '1', '2', '3'], '0');
                args.push(arg(name, raw));
                return raw;
            };
            level('notifyLevelEventlog', 'notify_level_eventlog', 'Event log level');
            const email = level('notifyLevelEmail', 'notify_level_email', 'E-mail level');
            const emailOperator = text(p.notifyEmailOperatorName);
            if (email !== '0' && !emailOperator) throw new Error('The e-mail operator is required when the e-mail level is not Never.');
            if (emailOperator) args.push(arg('notify_email_operator_name', literal(emailOperator)));
            const page = level('notifyLevelPage', 'notify_level_page', 'Pager level');
            const pageOperator = text(p.notifyPageOperatorName);
            if (page !== '0' && !pageOperator) throw new Error('The pager operator is required when the pager level is not Never.');
            if (pageOperator) args.push(arg('notify_page_operator_name', literal(pageOperator)));
            const netsend = level('notifyLevelNetsend', 'notify_level_netsend', 'Net send level');
            const netsendOperator = text(p.notifyNetsendOperatorName);
            if (netsend !== '0' && !netsendOperator) throw new Error('The net send operator is required when the net send level is not Never.');
            if (netsendOperator) args.push(arg('notify_netsend_operator_name', literal(netsendOperator)));
            args.push(arg('delete_level', choice(p.deleteLevel, 'Delete level', ['0', '1', '2', '3'], '0')));
            return header(action) + procCall('msdb.dbo.sp_update_job', args) + '\n';
        }
        case 'JOB18': {
            const args = [
                arg('job_name', literal(required(p.jobName, 'Job'))),
                arg('schedule_name', literal(required(p.scheduleName, 'Schedule')))
            ];
            return header(action) + procCall('msdb.dbo.sp_attach_schedule', args) + '\n';
        }
        case 'JOB19': {
            const args = [
                arg('job_name', literal(required(p.jobName, 'Job'))),
                arg('schedule_name', literal(required(p.scheduleName, 'Schedule')))
            ];
            return header(action) + procCall('msdb.dbo.sp_detach_schedule', args) + '\n';
        }
        case 'JOB20': {
            const args = [arg('job_name', literal(required(p.jobName, 'Job')))];
            const oldest = text(p.oldestDate);
            let declaration = '';
            if (oldest) {
                const parsed = parseAgentDatetime(oldest, 'From');
                // EXEC takes only a constant or a variable as a parameter value:
                // the date goes through a variable declared in the same batch.
                declaration = 'DECLARE @oldest_date datetime;\n'
                    + 'SET @oldest_date = CONVERT(datetime, ' + literal(parsed.iso) + ', 126);\n';
                args.push(arg('oldest_date', '@oldest_date'));
            }
            return header(action) + (oldest ? '' : '-- No date: the whole history of this job is purged.\n')
                + declaration + procCall('msdb.dbo.sp_purge_jobhistory', args) + '\n';
        }
        case 'JOB21': {
            const operation = choice(p.operation, 'Operation', ['ADD', 'DELETE', 'APPLY', 'REMOVE'], 'ADD');
            const jobName = literal(required(p.jobName, 'Job'));
            if (operation === 'ADD' || operation === 'DELETE') {
                const server = text(p.serverName) || '(local)';
                const proc = operation === 'ADD' ? 'msdb.dbo.sp_add_jobserver' : 'msdb.dbo.sp_delete_jobserver';
                return header(action) + procCall(proc, [
                    arg('job_name', jobName),
                    arg('server_name', literal(server))
                ]) + '\n';
            }
            const group = optionalLiteral(p.targetGroup);
            const servers = optionalLiteral(p.targetServers);
            if (!group && !servers) throw new Error('Choose a target group or list at least one target server.');
            if (operation === 'APPLY') {
                return header(action) + procCall('msdb.dbo.sp_apply_job_to_targets', [
                    arg('job_name', jobName),
                    arg('target_server_groups', group),
                    arg('target_servers', servers),
                    arg('operation', literal('APPLY'))
                ]) + '\n';
            }
            return header(action) + procCall('msdb.dbo.sp_remove_job_from_targets', [
                arg('job_name', jobName),
                arg('target_server_groups', group),
                arg('target_servers', servers)
            ]) + '\n';
        }

        // === Operators ======================================================
        case 'OP3': {
            const args = [
                arg('name', literal(required(p.operatorName, 'Operator name'))),
                arg('enabled', String(boolInt(p.enabled, 'Enabled', '1')))
            ];
            const email = optionalLiteral(p.emailAddress);
            if (email) args.push(arg('email_address', email));
            const pager = optionalLiteral(p.pagerAddress);
            if (pager) args.push(arg('pager_address', pager));
            appendPagerArgs(args, p);
            const netsend = optionalLiteral(p.netsendAddress);
            if (netsend) args.push(arg('netsend_address', netsend));
            const category = optionalLiteral(p.categoryName);
            if (category) args.push(arg('category_name', category));
            return header(action) + procCall('msdb.dbo.sp_add_operator', args) + '\n';
        }
        case 'OP4': {
            const args = [arg('name', literal(required(p.operatorName, 'Operator')))];
            const newName = text(p.newName);
            const enabled = optionalBoolInt(p.enabled, 'Enabled');
            const email = text(p.emailAddress);
            const pager = text(p.pagerAddress);
            const pagerDays = text(p.pagerDays);
            const pagerStart = text(p.pagerStart);
            const pagerEnd = text(p.pagerEnd);
            const netsend = text(p.netsendAddress);
            const category = text(p.categoryName);
            changeCheck([newName, enabled !== null, email, pager, pagerDays, pagerStart, pagerEnd, netsend, category]);
            if (newName) args.push(arg('new_name', literal(newName)));
            if (enabled !== null) args.push(arg('enabled', String(enabled)));
            if (email) args.push(arg('email_address', literal(email)));
            if (pager) args.push(arg('pager_address', literal(pager)));
            appendPagerArgs(args, p);
            if (netsend) args.push(arg('netsend_address', literal(netsend)));
            if (category) args.push(arg('category_name', literal(category)));
            return header(action) + procCall('msdb.dbo.sp_update_operator', args) + '\n';
        }
        case 'OP5': {
            const args = [arg('name', literal(required(p.operatorName, 'Operator')))];
            const reassign = optionalLiteral(p.reassignTo);
            if (reassign) args.push(arg('reassign_to_operator', reassign));
            return header(action) + procCall('msdb.dbo.sp_delete_operator', args) + '\n';
        }
        case 'OP6': {
            const args = [
                arg('name', literal(required(p.operatorName, 'Operator'))),
                arg('subject', literal(required(p.subject, 'Subject'))),
                arg('body', literal(required(p.body, 'Body')))
            ];
            const profile = optionalLiteral(p.profileName);
            if (profile) args.push(arg('profile_name', profile));
            const files = optionalLiteral(p.fileAttachments);
            if (files) args.push(arg('file_attachments', files));
            return header(action)
                + '-- Needs Database Mail configured and Database Mail XPs = 1.\n'
                + procCall('msdb.dbo.sp_notify_operator', args) + '\n';
        }

        // === Alerts =========================================================
        case 'AL3': {
            const args = [arg('name', literal(required(p.alertName, 'Alert name')))];
            args.push.apply(args, alertFields(p, false));
            args.push(arg('enabled', String(boolInt(p.enabled, 'Enabled', '1'))));
            const delay = optionalInteger(p.delayBetweenResponses, 'Delay between responses', 0, 2147483647);
            if (delay !== null) args.push(arg('delay_between_responses', String(delay)));
            const include = choice(p.includeEventDescriptionIn || '7', 'Include event description in', ['0', '1', '2', '4', '7'], '7');
            args.push(arg('include_event_description_in', include));
            const message = optionalLiteral(p.notificationMessage);
            if (message) args.push(arg('notification_message', message));
            const job = optionalLiteral(p.jobName);
            if (job) args.push(arg('job_name', job));
            args.push(arg('raise_snmp_trap', String(boolInt(p.raiseSnmpTrap, 'Raise SNMP trap', '0'))));
            const category = optionalLiteral(p.categoryName);
            if (category) args.push(arg('category_name', category));
            let script = procCall('msdb.dbo.sp_add_alert', args);
            const operator = text(p.operatorName);
            if (operator) {
                const method = choice(p.notificationMethod || '1', 'Notification method', ['1', '2', '4', '7'], '1');
                script += '\n\n' + procCall('msdb.dbo.sp_add_notification', [
                    arg('alert_name', literal(text(p.alertName))),
                    arg('operator_name', literal(operator)),
                    arg('notification_method', method)
                ]);
            }
            return header(action) + script + '\n';
        }
        case 'AL4': {
            const args = [
                arg('name', literal(required(p.alertName, 'Alert'))),
                arg('enabled', String(boolInt(p.enabled, 'Enabled', '1')))
            ];
            return header(action) + procCall('msdb.dbo.sp_update_alert', args) + '\n';
        }
        case 'AL5': {
            const args = [arg('name', literal(required(p.alertName, 'Alert')))];
            const newName = text(p.newName);
            const enabled = optionalBoolInt(p.enabled, 'Enabled');
            const delay = optionalInteger(p.delayBetweenResponses, 'Delay between responses', 0, 2147483647);
            const includeRaw = text(p.includeEventDescriptionIn);
            const include = includeRaw ? choice(includeRaw, 'Include event description in', ['0', '1', '2', '4', '7'], null) : null;
            const message = optionalLiteral(p.notificationMessage);
            const job = optionalLiteral(p.jobName);
            const snmp = optionalBoolInt(p.raiseSnmpTrap, 'Raise SNMP trap');
            const category = optionalLiteral(p.categoryName);
            const conditionArgs = alertFields(p, true);
            changeCheck([
                newName, enabled !== null, delay !== null, include !== null, message, job,
                snmp !== null, category, conditionArgs.length > 0
            ]);
            if (newName) args.push(arg('new_name', literal(newName)));
            if (enabled !== null) args.push(arg('enabled', String(enabled)));
            args.push.apply(args, conditionArgs);
            if (delay !== null) args.push(arg('delay_between_responses', String(delay)));
            if (include !== null) args.push(arg('include_event_description_in', include));
            if (message) args.push(arg('notification_message', message));
            if (job) args.push(arg('job_name', job));
            if (snmp !== null) args.push(arg('raise_snmp_trap', String(snmp)));
            if (category) args.push(arg('category_name', category));
            return header(action) + procCall('msdb.dbo.sp_update_alert', args) + '\n';
        }
        case 'AL6': {
            return header(action) + procCall('msdb.dbo.sp_delete_alert', [arg('name', literal(required(p.alertName, 'Alert')))]) + '\n';
        }
        case 'AL7': {
            const args = [
                arg('alert_name', literal(required(p.alertName, 'Alert'))),
                arg('operator_name', literal(required(p.operatorName, 'Operator'))),
                arg('notification_method', choice(p.method, 'Notification method', ['1', '2', '4', '7'], '1'))
            ];
            return header(action) + procCall('msdb.dbo.sp_add_notification', args) + '\n';
        }
        case 'AL8': {
            const args = [
                arg('alert_name', literal(required(p.alertName, 'Alert'))),
                arg('operator_name', literal(required(p.operatorName, 'Operator')))
            ];
            return header(action) + procCall('msdb.dbo.sp_delete_notification', args) + '\n';
        }

        // === Proxies and credentials ========================================
        case 'PRX3': {
            const proxyName = required(p.proxyName, 'Proxy name');
            const args = [
                arg('proxy_name', literal(proxyName)),
                arg('enabled', String(boolInt(p.enabled, 'Enabled', '1')))
            ];
            const description = optionalLiteral(p.description);
            if (description) args.push(arg('description', description));
            const credential = optionalLiteral(p.credentialName);
            if (credential) args.push(arg('credential_name', credential));
            return header(action) + procCall('msdb.dbo.sp_add_proxy', args) + '\n\n'
                + '-- Authorize a principal (PRX6) and a subsystem (PRX7):\n'
                + commented(procCall('msdb.dbo.sp_grant_login_to_proxy', [
                    arg('proxy_name', literal(proxyName)),
                    arg('login_name', literal('<login>'))
                ])) + '\n'
                + commented(procCall('msdb.dbo.sp_grant_proxy_to_subsystem', [
                    arg('proxy_name', literal(proxyName)),
                    arg('subsystem_name', literal('PowerShell'))
                ])) + '\n';
        }
        case 'PRX4': {
            const args = [arg('proxy_name', literal(required(p.proxyName, 'Proxy')))];
            const newName = text(p.newName);
            const enabled = optionalBoolInt(p.enabled, 'Enabled');
            const description = text(p.description);
            const credential = text(p.credentialName);
            changeCheck([newName, enabled !== null, description, credential]);
            if (newName) args.push(arg('new_name', literal(newName)));
            if (enabled !== null) args.push(arg('enabled', String(enabled)));
            if (description) args.push(arg('description', literal(description)));
            if (credential) args.push(arg('credential_name', literal(credential)));
            return header(action) + procCall('msdb.dbo.sp_update_proxy', args) + '\n';
        }
        case 'PRX5': {
            return header(action) + procCall('msdb.dbo.sp_delete_proxy', [arg('proxy_name', literal(required(p.proxyName, 'Proxy')))]) + '\n';
        }
        case 'PRX6': {
            const proxyName = literal(required(p.proxyName, 'Proxy'));
            const actionWord = choice(p.action, 'Action', ['GRANT', 'REVOKE'], 'GRANT');
            const type = choice(p.principalType, 'Principal type', ['LOGIN', 'FIXED_SERVER_ROLE', 'MSDB_ROLE'], 'LOGIN');
            let name;
            let grantParam;
            if (type === 'LOGIN') {
                name = required(p.loginName, 'Login');
                grantParam = 'login_name';
            } else if (type === 'FIXED_SERVER_ROLE') {
                name = pick(p.fixedServerRole, 'Fixed server role', ['sysadmin', 'serveradmin', 'securityadmin', 'processadmin', 'setupadmin', 'bulkadmin', 'diskadmin', 'dbcreator']);
                grantParam = 'fixed_server_role';
            } else {
                name = pick(p.msdbRole, 'msdb role', ['SQLAgentUserRole', 'SQLAgentReaderRole', 'SQLAgentOperatorRole']);
                grantParam = 'msdb_role';
            }
            if (actionWord === 'GRANT') {
                return header(action) + procCall('msdb.dbo.sp_grant_login_to_proxy', [
                    arg('proxy_name', proxyName),
                    arg(grantParam, literal(name))
                ]) + '\n';
            }
            return header(action) + procCall('msdb.dbo.sp_revoke_login_from_proxy', [
                arg('proxy_name', proxyName),
                arg('name', literal(name))
            ]) + '\n';
        }
        case 'PRX7': {
            const proxyName = literal(required(p.proxyName, 'Proxy'));
            const actionWord = choice(p.action, 'Action', ['GRANT', 'REVOKE'], 'GRANT');
            const subsystem = literal(required(p.subsystem, 'Subsystem'));
            const proc = actionWord === 'GRANT' ? 'msdb.dbo.sp_grant_proxy_to_subsystem' : 'msdb.dbo.sp_revoke_proxy_from_subsystem';
            return header(action) + procCall(proc, [
                arg('proxy_name', proxyName),
                arg('subsystem_name', subsystem)
            ]) + '\n';
        }
        case 'CRD1': {
            const name = bracketIdentifier(required(p.credentialName, 'Credential name'));
            const identity = literal(required(p.credentialIdentity, 'Identity'));
            return header(action)
                + '-- Replace <REPLACE_WITH_SECRET> with the secret before running: the extension never asks for or stores it.\n'
                + 'CREATE CREDENTIAL ' + name + '\n'
                + 'WITH IDENTITY = ' + identity + ', SECRET = N\'<REPLACE_WITH_SECRET>\';\n';
        }
        case 'CRD2': {
            const name = bracketIdentifier(required(p.credentialName, 'Credential'));
            const identity = literal(required(p.credentialIdentity, 'Identity'));
            return header(action)
                + '-- Replace <REPLACE_WITH_SECRET> with the secret before running: the extension never asks for or stores it.\n'
                + 'ALTER CREDENTIAL ' + name + '\n'
                + 'WITH IDENTITY = ' + identity + ', SECRET = N\'<REPLACE_WITH_SECRET>\';\n';
        }
        case 'CRD3': {
            const credential = required(p.credentialName, 'Credential');
            const name = bracketIdentifier(credential);
            const usedBy = ctx.usedByProxies || [];
            const lines = ['-- DROP CREDENTIAL fails while a proxy still uses this credential.'];
            if (usedBy.length) lines.push('-- Used by proxy: ' + usedBy.join(', ') + '.');
            lines.push('DROP CREDENTIAL ' + name + ';');
            return header(action) + lines.join('\n') + '\n';
        }

        // === Error log ======================================================
        case 'LOG3': {
            return header(action) + procCall('msdb.dbo.sp_cycle_agent_errorlog', []) + '\n';
        }

        // === Categories =====================================================
        case 'CAT2': {
            const actionWord = choice(p.action, 'Action', ['ADD', 'RENAME', 'DELETE'], 'ADD');
            const categoryClass = choice(p.categoryClass, 'Class', ['JOB', 'ALERT', 'OPERATOR'], 'JOB');
            if (actionWord === 'ADD') {
                const typeRaw = text(p.categoryType) || (categoryClass === 'JOB' ? 'LOCAL' : 'NONE');
                let categoryType;
                if (categoryClass === 'JOB') {
                    categoryType = choice(typeRaw, 'Category type', ['LOCAL', 'MULTI-SERVER'], 'LOCAL');
                } else {
                    if (typeRaw.toUpperCase() !== 'NONE') throw new Error('The type of an alert or operator category must be NONE.');
                    categoryType = 'NONE';
                }
                const args = [
                    arg('class', literal(categoryClass)),
                    arg('type', literal(categoryType)),
                    arg('name', literal(required(p.newName, 'New category name')))
                ];
                return header(action) + procCall('msdb.dbo.sp_add_category', args) + '\n';
            }
            const name = required(p.categoryName, 'Category');
            if (actionWord === 'RENAME') {
                const args = [
                    arg('class', literal(categoryClass)),
                    arg('name', literal(name)),
                    arg('new_name', literal(required(p.newName, 'New name')))
                ];
                return header(action) + procCall('msdb.dbo.sp_update_category', args) + '\n';
            }
            const args = [
                arg('class', literal(categoryClass)),
                arg('name', literal(name))
            ];
            return header(action) + procCall('msdb.dbo.sp_delete_category', args) + '\n';
        }

        // === Shared schedules ===============================================
        case 'SCH2': {
            const scheduleName = required(p.scheduleName, 'Schedule name');
            const args = scheduleArgs(p, arg('schedule_name', literal(scheduleName)));
            let script = procCall('msdb.dbo.sp_add_schedule', args);
            const job = optionalLiteral(p.jobName);
            if (job) {
                script += '\n\n' + procCall('msdb.dbo.sp_attach_schedule', [
                    arg('job_name', job),
                    arg('schedule_name', literal(scheduleName))
                ]);
            }
            return header(action) + script + '\n';
        }
        case 'SCH3': {
            const args = [
                arg('name', literal(required(p.scheduleName, 'Schedule'))),
                arg('enabled', String(boolInt(p.enabled, 'Enabled', '1')))
            ];
            return header(action) + procCall('msdb.dbo.sp_update_schedule', args) + '\n';
        }
        case 'SCH4': {
            const args = scheduleArgs(p, arg('name', literal(required(p.scheduleName, 'Schedule'))));
            const newName = optionalLiteral(p.newName);
            if (newName) args.splice(1, 0, arg('new_name', newName));
            return header(action) + procCall('msdb.dbo.sp_update_schedule', args) + '\n';
        }
        case 'SCH5': {
            const force = boolInt(p.forceDelete, 'Detach from jobs', '1');
            const args = [
                arg('schedule_name', literal(required(p.scheduleName, 'Schedule'))),
                arg('force_delete', String(force))
            ];
            return header(action)
                + (force === 1 ? '-- @force_delete = 1 detaches this schedule from every job that uses it, then deletes it.\n' : '')
                + procCall('msdb.dbo.sp_delete_schedule', args) + '\n';
        }

        // === Multi server administration ====================================
        case 'MSX2': {
            const args = [arg('msx_server_name', literal(required(p.msxServerName, 'Master server')))];
            const location = optionalLiteral(p.location);
            if (location) args.push(arg('location', location));
            return header(action)
                + '-- The Agent service account of this server must be authorized on the master server.\n'
                + procCall('msdb.dbo.sp_msx_enlist', args) + '\n';
        }
        case 'MSX3': {
            return header(action) + procCall('msdb.dbo.sp_msx_defect', [
                arg('forced_defection', String(boolInt(p.forcedDefection, 'Forced defection', '0')))
            ]) + '\n';
        }
        case 'MSX4': {
            return header(action) + procCall('msdb.dbo.sp_msx_set_account', [
                arg('credential_name', literal(required(p.credentialName, 'Credential')))
            ]) + '\n';
        }
        case 'MSX5': {
            const actionWord = choice(p.action, 'Action', ['ADD', 'RENAME', 'DELETE'], 'ADD');
            if (actionWord === 'ADD') {
                return header(action) + procCall('msdb.dbo.sp_add_targetservergroup', [
                    arg('name', literal(required(p.groupName, 'Group name')))
                ]) + '\n';
            }
            const group = literal(required(p.targetGroup, 'Group'));
            if (actionWord === 'RENAME') {
                return header(action) + procCall('msdb.dbo.sp_update_targetservergroup', [
                    arg('name', group),
                    arg('new_name', literal(required(p.newName, 'New name')))
                ]) + '\n';
            }
            return header(action) + procCall('msdb.dbo.sp_delete_targetservergroup', [arg('name', group)]) + '\n';
        }
        case 'MSX6': {
            const actionWord = choice(p.action, 'Action', ['ADD', 'REMOVE'], 'ADD');
            const args = [
                arg('group_name', literal(required(p.groupName, 'Group'))),
                arg('server_name', literal(required(p.targetServer, 'Target server')))
            ];
            const proc = actionWord === 'ADD' ? 'msdb.dbo.sp_add_targetsvrgrp_member' : 'msdb.dbo.sp_delete_targetsvrgrp_member';
            return header(action) + procCall(proc, args) + '\n';
        }
        case 'MSX7': {
            const operation = choice(p.operation, 'Operation', ['APPLY', 'REMOVE'], 'APPLY');
            const group = optionalLiteral(p.targetGroup);
            const servers = optionalLiteral(p.targetServers);
            if (!group && !servers) throw new Error('Choose a target group or list at least one target server.');
            if (operation === 'APPLY') {
                return header(action) + procCall('msdb.dbo.sp_apply_job_to_targets', [
                    arg('job_name', literal(required(p.jobName, 'Job'))),
                    arg('target_server_groups', group),
                    arg('target_servers', servers),
                    arg('operation', literal('APPLY'))
                ]) + '\n';
            }
            return header(action) + procCall('msdb.dbo.sp_remove_job_from_targets', [
                arg('job_name', literal(required(p.jobName, 'Job'))),
                arg('target_server_groups', group),
                arg('target_servers', servers)
            ]) + '\n';
        }
        case 'MSX8': {
            return header(action) + procCall('msdb.dbo.sp_resync_targetserver', [
                arg('server_name', literal(required(p.targetServer, 'Target server')))
            ]) + '\n';
        }
        case 'MSX9': {
            const args = [
                arg('server_name', literal(required(p.targetServer, 'Target server'))),
                arg('clear_downloadlist', String(boolInt(p.clearDownloadlist, 'Clear the download list', '1'))),
                arg('post_defection', String(boolInt(p.postDefection, 'Post the defection', '1')))
            ];
            return header(action) + procCall('msdb.dbo.sp_delete_targetserver', args) + '\n';
        }
        default:
            throw new Error('No script generator for action \'' + action + '\'.');
    }
}

// The pager schedule of sp_add_operator / sp_update_operator: one window may be
// given for the weekdays, Saturday and Sunday alike; a window needs both ends.
function appendPagerArgs(args, p) {
    const days = text(p.pagerDays);
    if (days) {
        if (!['127', '62', '65', '0'].includes(days)) throw new Error('Pager days must be one of: 127, 62, 65, 0.');
        args.push(arg('pager_days', days));
    }
    const start = text(p.pagerStart);
    const end = text(p.pagerEnd);
    if (!!start !== !!end) throw new Error('The pager start and end times go together.');
    if (!start) return;
    const startTime = parseAgentDatetime(start, 'Pager start time').time;
    const endTime = parseAgentDatetime(end, 'Pager end time').time;
    args.push(arg('weekday_pager_start_time', String(startTime)));
    args.push(arg('weekday_pager_end_time', String(endTime)));
    args.push(arg('saturday_pager_start_time', String(startTime)));
    args.push(arg('saturday_pager_end_time', String(endTime)));
    args.push(arg('sunday_pager_start_time', String(startTime)));
    args.push(arg('sunday_pager_end_time', String(endTime)));
}

module.exports = {
    arg,
    procCall,
    literal,
    header,
    localTarget,
    scheduleArgs,
    text,
    required,
    choice,
    boolInt,
    integer,
    buildAgentScript,
    parseAgentDatetime,
    scheduleWindow
};
