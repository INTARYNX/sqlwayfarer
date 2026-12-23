'use strict';

const { nextRuns, scheduleDay, scheduleTime, scheduleText } = require('../webview/agentSchedule');
const { section } = require('./reportHelpers');

// === The timeline of the jobs ===============================================
// What ran, what runs and what runs next, on one time axis: the runs of the history of msdb, the
// jobs that run now, and the dates of their schedules. Read-only. A time is a number of
// milliseconds of the clock of the server (see webview/agentSchedule.js).

const MAX_RUNS = 5000;
const MAX_PLANNED = 300;
const OUTCOMES = { 0: 'Failed', 1: 'Succeeded', 2: 'Retry', 3: 'Canceled', 4: 'In progress' };
const HOUR_MS = 3600 * 1000;
// A run that started before the window may end in it.
const LONGEST_RUN_DAYS = 3;

const NOW_SQL = 'SELECT CONVERT(varchar(19), GETDATE(), 126) AS now';

const RUNS_SQL = [
    'SELECT TOP (' + (MAX_RUNS + 1) + ') j.name AS job_name, h.run_date, h.run_time, h.run_duration, h.run_status, LEFT(h.message, 400) AS message',
    'FROM msdb.dbo.sysjobhistory h',
    'JOIN msdb.dbo.sysjobs_view j ON j.job_id = h.job_id',
    'WHERE h.step_id = 0 AND h.run_date >= CONVERT(int, CONVERT(varchar(8), DATEADD(HOUR, -@hours, DATEADD(DAY, -' + LONGEST_RUN_DAYS + ', GETDATE())), 112))',
    'ORDER BY h.instance_id DESC'
].join('\n');

const RUNNING_SQL = [
    'SELECT j.name AS job_name, CONVERT(varchar(19), a.start_execution_date, 126) AS started',
    'FROM msdb.dbo.sysjobactivity a',
    'JOIN msdb.dbo.sysjobs_view j ON j.job_id = a.job_id',
    'WHERE a.session_id = (SELECT MAX(session_id) FROM msdb.dbo.syssessions)',
    '  AND a.start_execution_date IS NOT NULL AND a.stop_execution_date IS NULL'
].join('\n');

const PLANNED_SQL = [
    'SELECT j.name AS job_name, s.name AS schedule_name, js.next_run_date, js.next_run_time,',
    '       s.freq_type, s.freq_interval, s.freq_subday_type, s.freq_subday_interval, s.freq_relative_interval, s.freq_recurrence_factor,',
    '       s.active_start_date, s.active_end_date, s.active_start_time, s.active_end_time',
    'FROM msdb.dbo.sysjobschedules js',
    'JOIN msdb.dbo.sysschedules_localserver_view s ON s.schedule_id = js.schedule_id',
    'JOIN msdb.dbo.sysjobs_view j ON j.job_id = js.job_id',
    'WHERE j.enabled = 1 AND s.enabled = 1'
].join('\n');

// hhmmss, where the hours of a long run go past 99.
const durationMs = value => scheduleTime(value);
const durationText = ms => {
    const seconds = Math.round(ms / 1000);
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
};

// The lanes and the rows of the report, from what the three queries read. Pure.
function buildTimeline({ now, hours, runs, running, planned }) {
    const from = now - hours * HOUR_MS;
    // A look ahead of a third of what is behind: the runs are what one reads first.
    const to = now + Math.max(2, Math.round(hours / 3)) * HOUR_MS;
    const lanes = new Map();
    const lane = name => {
        if (!lanes.has(name)) lanes.set(name, { job: name, runs: [], planned: [] });
        return lanes.get(name);
    };
    const kept = runs.slice(0, MAX_RUNS);
    for (const row of kept) {
        const start = scheduleDay(row.run_date) + scheduleTime(row.run_time);
        const end = start + durationMs(row.run_duration);
        if (end < from || start > to) continue;
        lane(row.job_name).runs.push({ start, end, status: OUTCOMES[Number(row.run_status)] || String(row.run_status), message: row.message || '' });
    }
    for (const row of running) {
        const start = Date.parse(row.started + 'Z');
        lane(row.job_name).runs.push({ start, end: Math.max(now, start), status: 'In progress', message: '' });
    }
    for (const row of planned) {
        const next = Number(row.next_run_date) > 0 ? scheduleDay(row.next_run_date) + scheduleTime(row.next_run_time) : undefined;
        const dates = nextRuns(row, now, MAX_PLANNED, to, next);
        if (dates.length) lane(row.job_name).planned.push(...dates.map(time => ({ time, schedule: row.schedule_name })));
    }
    for (const item of lanes.values()) {
        item.runs.sort((a, b) => a.start - b.start);
        item.planned.sort((a, b) => a.time - b.time);
    }
    // What failed first, then what runs, then the busiest, then what is only planned.
    const weight = item => (item.runs.some(run => run.status === 'Failed') ? 0 : item.runs.some(run => run.status === 'In progress') ? 1 : item.runs.length ? 2 : 3);
    const ordered = [...lanes.values()].sort((a, b) => weight(a) - weight(b) || a.job.localeCompare(b.job));
    const rows = ordered.flatMap(item => item.runs.map(run => ({
        job_name: item.job, status: run.status, started: scheduleText(run.start), finished: run.status === 'In progress' ? null : scheduleText(run.end),
        duration: durationText(run.end - run.start), message: run.message
    }))).sort((a, b) => (a.started < b.started ? 1 : -1));
    return { timeline: { now, from, to, lanes: ordered }, rows, truncated: runs.length > MAX_RUNS };
}

async function timelineReport(read, hours) {
    const now = Date.parse((await read(NOW_SQL))[0].now + 'Z');
    const runs = await read(RUNS_SQL, { hours });
    const running = await read(RUNNING_SQL);
    const planned = await read(PLANNED_SQL);
    const built = buildTimeline({ now, hours, runs, running, planned });
    const failed = built.rows.filter(row => row.status === 'Failed').length;
    const lanes = built.timeline.lanes.length;
    return {
        layout: 'timeline',
        timeline: built.timeline,
        sections: [section('Runs', ['job_name', 'status', 'started', 'finished', 'duration', 'message'], built.rows)],
        rowLink: { kind: 'job', column: 'job_name' },
        sql: 'DECLARE @hours int = ' + hours + ';\n\n' + RUNS_SQL + ';\n\n' + RUNNING_SQL + ';\n\n' + PLANNED_SQL + ';',
        note: lanes + ' job' + (lanes === 1 ? '' : 's') + ', ' + built.rows.length + ' run' + (built.rows.length === 1 ? '' : 's') + ', ' + failed + ' failed. '
            + (built.truncated ? 'Only the last ' + MAX_RUNS + ' runs are shown.' : 'The Agent only keeps the last runs of each job (see SVC1).')
    };
}

module.exports = { buildTimeline, timelineReport };
