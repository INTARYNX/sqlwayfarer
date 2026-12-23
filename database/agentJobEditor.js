'use strict';

const { arg, procCall, literal, header, localTarget, scheduleArgs, text, required, choice, boolInt, integer } = require('./agentScripts');
const { scheduleValues, dateTime } = require('./agentCurrent');

// === The job editor =========================================================
// One form for a whole job: its properties, its steps in their order and its schedules. What is
// changed on screen is compared with what the server holds, and only the differences are
// written: a script, never run from here.

const JOB_FIELDS = {
    description: 'description', enabled: 'enabled', categoryName: 'category_name', ownerLoginName: 'owner_login_name',
    notifyLevelEventlog: 'notify_level_eventlog', notifyLevelEmail: 'notify_level_email', notifyLevelPage: 'notify_level_page', notifyLevelNetsend: 'notify_level_netsend',
    notifyEmailOperatorName: 'notify_email_operator_name', notifyPageOperatorName: 'notify_page_operator_name', notifyNetsendOperatorName: 'notify_netsend_operator_name',
    deleteLevel: 'delete_level'
};
const NUMBERS = new Set(['enabled', 'notify_level_eventlog', 'notify_level_email', 'notify_level_page', 'notify_level_netsend', 'delete_level']);
const plain = value => (value === null || value === undefined ? '' : String(typeof value === 'boolean' ? Number(value) : value));

// What the page starts from, out of the rows of msdb (see JOB_STEPS_SQL... in AgentHandlers).
function jobDefinition({ job, steps, schedules }) {
    const values = { jobName: job.job_name };
    for (const name of Object.keys(JOB_FIELDS)) values[name] = plain(job[JOB_FIELDS[name]]);
    return {
        job: values,
        startStepId: Number(job.start_step_id) || 1,
        steps: steps.map(row => ({
            originalId: Number(row.step_id), stepName: row.step_name, subsystem: row.subsystem, databaseName: plain(row.database_name), command: plain(row.command),
            onSuccessAction: plain(row.on_success_action), onSuccessStep: Number(row.on_success_step_id) || 0, onFailAction: plain(row.on_fail_action), onFailStep: Number(row.on_fail_step_id) || 0,
            retryAttempts: plain(row.retry_attempts), retryInterval: plain(row.retry_interval), outputFile: plain(row.output_file_name), proxyName: plain(row.proxy_name)
        })),
        schedules: schedules.map(row => ({
            scheduleId: Number(row.schedule_id), jobCount: Number(row.job_count), nextRun: dateTime(row.next_run_date, row.next_run_time),
            values: Object.fromEntries(Object.entries({ scheduleName: row.schedule_name, ...scheduleValues(row) }).map(([name, value]) => [name, plain(value)]))
        }))
    };
}

// --- Steps ------------------------------------------------------------------

// The step as it will be in msdb: the names and the numbers of sp_add_jobstep.
function stepRow(step, position, count) {
    const label = 'Step ' + position;
    const goTo = (action, target, side) => {
        if (action !== '4') return 0;
        const id = integer(target, label + ', the step to go to on ' + side, 1, count);
        if (id === position) throw new Error(label + ' cannot go to itself on ' + side + '.');
        return id;
    };
    const onSuccess = choice(step.onSuccessAction, label + ', on success', ['1', '2', '3', '4'], '1');
    const onFail = choice(step.onFailAction, label + ', on failure', ['1', '2', '3', '4'], '2');
    return {
        step_name: required(step.stepName, label + ': its name'),
        subsystem: required(step.subsystem, label + ': its subsystem'),
        database_name: text(step.databaseName),
        command: requiredCommand(step.command, label),
        on_success_action: Number(onSuccess), on_success_step_id: goTo(onSuccess, step.onSuccessStep, 'success'),
        on_fail_action: Number(onFail), on_fail_step_id: goTo(onFail, step.onFailStep, 'failure'),
        retry_attempts: integer(text(step.retryAttempts) || '0', label + ', retry attempts', 0, 9999),
        retry_interval: integer(text(step.retryInterval) || '0', label + ', retry interval', 0, 9999),
        output_file_name: text(step.outputFile), proxy_name: text(step.proxyName)
    };
}

// The spaces and the lines of a command are its own: it is only checked, not trimmed.
function requiredCommand(value, label) {
    if (!text(value)) throw new Error(label + ': its command is required.');
    return String(value);
}

// The page writes the end of a line its own way: that alone is not a change.
const sameText = (a, b) => plain(a).replace(/\r\n/g, '\n') === plain(b).replace(/\r\n/g, '\n');

const formatted = value => (typeof value === 'number' ? String(value) : literal(value));
// The properties of a step the page does not show go with it when it moves.
const HIDDEN = ['flags', 'cmdexec_success_code', 'os_run_priority', 'database_user_name'];

function addStep(jobName, row, position, original) {
    const args = [arg('job_name', jobName), arg('step_id', String(position))];
    for (const name of Object.keys(row)) {
        const link = name.endsWith('_step_id');
        if (row[name] !== '' && !(link && row[name] === 0)) args.push(arg(name, formatted(row[name])));
    }
    for (const name of original ? HIDDEN : []) {
        const value = original[name];
        if (value !== null && value !== undefined && value !== '' && Number(value) !== 0) args.push(arg(name, formatted(typeof value === 'number' ? value : String(value))));
    }
    return procCall('msdb.dbo.sp_add_jobstep', args);
}

// The steps that stay where they are when the others are taken out: the longest run of them that is still in order.
function stepsThatStay(ids) {
    const best = ids.map((id, index) => (id === null ? [] : [index]));
    ids.forEach((id, index) => {
        if (id === null) return;
        for (let before = 0; before < index; before++) {
            if (ids[before] !== null && ids[before] < id && best[before].length + 1 > best[index].length) best[index] = [...best[before], index];
        }
    });
    return new Set(best.reduce((a, b) => (b.length > a.length ? b : a), []));
}

// The calls that turn the steps of the server into those of the page. A step is changed in place;
// one that is new or that moved is added at its place, once the ones that left are deleted.
function stepCalls(jobName, wanted, existing) {
    const rows = wanted.map((step, index) => stepRow(step, index + 1, wanted.length));
    const originals = wanted.map(step => existing.find(row => Number(row.step_id) === Number(step.originalId)) || null);
    rows.forEach((row, index) => { if (originals[index] && sameText(originals[index].command, row.command)) row.command = plain(originals[index].command); });
    const stay = stepsThatStay(originals.map(row => (row ? Number(row.step_id) : null)));
    const kept = new Set([...stay].map(index => Number(originals[index].step_id)));
    const deleted = existing.filter(row => !kept.has(Number(row.step_id))).map(row => Number(row.step_id)).sort((a, b) => b - a);
    const calls = deleted.map(id => procCall('msdb.dbo.sp_delete_jobstep', [arg('job_name', jobName), arg('step_id', String(id))]));
    // The Agent numbers the steps again when one is added or deleted, and moves the "go to step" of
    // the others: they are written again at the end, when every step has its number.
    let renumbered = deleted.length > 0;
    rows.forEach((row, index) => {
        if (stay.has(index)) return;
        calls.push(addStep(jobName, row, index + 1, originals[index]));
        if ([...stay].some(other => other > index)) renumbered = true;
    });
    rows.forEach((row, index) => {
        const before = originals[index];
        const changes = stay.has(index)
            ? Object.keys(row).filter(name => plain(name === 'command' ? before[name] : text(before[name])) !== plain(row[name]) && !(name.endsWith('_step_id') && row[name] === 0))
            : [];
        if (renumbered) {
            for (const side of ['on_success', 'on_fail']) {
                if (row[side + '_action'] === 4) for (const name of [side + '_action', side + '_step_id']) if (!changes.includes(name)) changes.push(name);
            }
        }
        // The Agent checks an action with its step.
        for (const side of ['on_success', 'on_fail']) if (changes.includes(side + '_step_id') && !changes.includes(side + '_action')) changes.push(side + '_action');
        if (changes.length) calls.push(procCall('msdb.dbo.sp_update_jobstep', [arg('job_name', jobName), arg('step_id', String(index + 1)), ...changes.map(name => arg(name, formatted(row[name])))]));
    });
    return { calls, moved: deleted.length > 0 || stay.size < rows.length };
}

// --- Properties ---------------------------------------------------------------

function jobRow(job) {
    const row = {};
    for (const name of Object.keys(JOB_FIELDS)) {
        const column = JOB_FIELDS[name];
        if (column === 'enabled') row[column] = boolInt(job[name], 'Enabled', '1');
        else if (NUMBERS.has(column)) row[column] = Number(choice(job[name], column.replace(/_/g, ' '), ['0', '1', '2', '3'], '0'));
        else row[column] = column === 'description' ? plain(job[name]) : text(job[name]);
    }
    for (const [level, operator, label] of [['notify_level_email', 'notify_email_operator_name', 'e-mail'], ['notify_level_page', 'notify_page_operator_name', 'pager'], ['notify_level_netsend', 'notify_netsend_operator_name', 'net send']]) {
        if (row[level] !== 0 && !row[operator]) throw new Error('The ' + label + ' operator is required when its level is not Never.');
    }
    return row;
}

// --- Schedules ----------------------------------------------------------------

function scheduleCalls(jobName, wanted, existing) {
    const calls = [];
    let declared = false;
    const kept = new Set(wanted.map(item => Number(item.scheduleId)).filter(Boolean));
    for (const row of existing) {
        if (!kept.has(Number(row.schedule_id))) calls.push('-- ' + oneLine(row.schedule_name) + ': detached, not deleted.\n' + procCall('msdb.dbo.sp_detach_schedule', [arg('job_name', jobName), arg('schedule_id', String(Number(row.schedule_id)))]));
    }
    for (const item of wanted) {
        const values = item.values || {};
        const name = required(values.scheduleName, 'The name of the schedule');
        const before = existing.find(row => Number(row.schedule_id) === Number(item.scheduleId));
        if (before) {
            const args = scheduleArgs(values, null).filter(Boolean);
            const beforeValues = jobDefinition({ job: {}, steps: [], schedules: [before] }).schedules[0].values;
            if (Object.keys({ ...beforeValues, ...values }).every(field => plain(beforeValues[field]) === plain(values[field]))) continue;
            const same = scheduleArgs(beforeValues, null).filter(Boolean);
            const changes = args.filter(item2 => !same.includes(item2));
            if (name !== before.schedule_name) changes.unshift(arg('new_name', literal(name)));
            if (!changes.length) continue;
            const others = Number(before.job_count) - 1;
            calls.push((others > 0 ? '-- ' + others + ' other job' + (others === 1 ? ' uses' : 's use') + ' this schedule and will follow it.\n' : '')
                + procCall('msdb.dbo.sp_update_schedule', [arg('schedule_id', String(Number(before.schedule_id))), ...changes]));
        } else if (item.attach) {
            calls.push(procCall('msdb.dbo.sp_attach_schedule', [arg('job_name', jobName), arg('schedule_name', literal(name))]));
        } else {
            // By its number: the name of a schedule is not unique.
            calls.push((declared ? '' : 'DECLARE @schedule_id int;\n')
                + procCall('msdb.dbo.sp_add_schedule', [...scheduleArgs(values, arg('schedule_name', literal(name))), '@schedule_id = @schedule_id OUTPUT']) + '\n'
                + procCall('msdb.dbo.sp_attach_schedule', [arg('job_name', jobName), '@schedule_id = @schedule_id']));
            declared = true;
        }
    }
    return calls;
}

const oneLine = value => String(value).replace(/\s+/g, ' ');

// --- The script -----------------------------------------------------------------

// All or nothing: a job is not left with half of its steps.
function transaction(calls) {
    const body = calls.join('\n\n').split('\n');
    // A line inside a literal must stay as it is: the calls are not indented.
    return 'BEGIN TRY\nBEGIN TRANSACTION;\n\n' + body.join('\n') + '\n\nCOMMIT TRANSACTION;\nEND TRY\nBEGIN CATCH\n    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;\n    THROW;\nEND CATCH;\n';
}

// `design` is what the page holds ({ job, startStep, steps, schedules }), `context` what the server
// holds, null for a new job.
function buildJobScript(design, context) {
    const job = design.job || {};
    const steps = design.steps || [];
    const newName = required(job.jobName, 'Job name');
    if (newName.length > 128) throw new Error('Job name must be at most 128 characters.');
    const row = jobRow(job);
    const start = steps.length ? integer(design.startStep || 1, 'The step the job starts at', 1, steps.length) : 1;
    if (!context) {
        const name = literal(newName);
        const args = [arg('job_name', name)];
        for (const column of Object.keys(row)) if (row[column] !== '' && row[column] !== 0 || column === 'enabled') args.push(arg(column, formatted(row[column])));
        // The first step to run can only be one that exists.
        const first = start === 1 ? [] : [procCall('msdb.dbo.sp_update_job', [arg('job_name', name), arg('start_step_id', String(start))])];
        const calls = [procCall('msdb.dbo.sp_add_job', args), ...stepCalls(name, steps, []).calls, ...first, ...scheduleCalls(name, design.schedules || [], []), localTarget(newName)];
        return header('JOB22') + (steps.length ? '' : '-- This job has no step: it does nothing.\n') + transaction(calls);
    }
    const name = literal(context.job.job_name);
    const changed = stepCalls(name, steps, context.steps);
    const calls = [...changed.calls, ...scheduleCalls(name, design.schedules || [], context.schedules)];
    const args = Object.keys(row).filter(column => !sameText(column === 'description' ? context.job[column] : text(plain(context.job[column])), row[column])).map(column => arg(column, formatted(row[column])));
    const startBefore = Number(context.job.start_step_id) || 1;
    if (steps.length && (start !== startBefore || changed.moved && start !== 1)) args.push(arg('start_step_id', String(start)));
    // The name changes last: the calls above use the one of the server.
    if (newName !== context.job.job_name) args.unshift(arg('new_name', literal(newName)));
    if (args.length) calls.push(procCall('msdb.dbo.sp_update_job', [arg('job_name', name), ...args]));
    if (!calls.length) throw new Error('Nothing was changed in this job.');
    return header('JOB22') + transaction(calls);
}

module.exports = { jobDefinition, buildJobScript, stepsThatStay };
