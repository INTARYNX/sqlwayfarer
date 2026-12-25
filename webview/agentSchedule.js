/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The schedules of the Agent =============================================
// A schedule is the row of msdb.dbo.sysschedules (freq_type, freq_interval...).
// From it: the sentence that describes it and the dates it runs at next. Pure,
// shared by the page and the extension. A time is a number of milliseconds of
// the clock of the server, written as if it were UTC: no time zone is involved.

const SCHEDULE_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SCHEDULE_RELATIVE = { 1: 'first', 2: 'second', 4: 'third', 8: 'fourth', 16: 'last' };
const SCHEDULE_DAY_MS = 24 * 3600 * 1000;
// A schedule every 100 months is looked for that far, not for ever.
const SCHEDULE_MAX_DAYS = 366 * 12;

// 20260131 and 180000, the integers of msdb, as milliseconds.
function scheduleDay(date) {
    const value = Number(date) || 0;
    return Date.UTC(Math.floor(value / 10000), Math.floor(value / 100) % 100 - 1, value % 100);
}

function scheduleTime(time) {
    const value = Number(time) || 0;
    return (Math.floor(value / 10000) * 3600 + Math.floor(value / 100) % 100 * 60 + value % 100) * 1000;
}

const scheduleText = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

// Whether a schedule runs on a day, whatever the weeks or the months it skips.
function runsOnDay(row, day, first) {
    const interval = Number(row.freq_interval) || 0;
    const date = new Date(day);
    switch (Number(row.freq_type)) {
        case 1: return day === first;
        case 4: return interval > 0 && Math.round((day - first) / SCHEDULE_DAY_MS) % interval === 0;
        case 8: return (interval & (1 << date.getUTCDay())) !== 0;
        case 16: return date.getUTCDate() === interval;
        case 32: return date.getUTCDate() === relativeDay(date, interval, Number(row.freq_relative_interval));
        default: return false;
    }
}

// The weeks or the months between two days, for a schedule that skips some.
function periodsBetween(row, from, to) {
    if (Number(row.freq_type) === 8) {
        const weekOf = value => Math.floor((value / SCHEDULE_DAY_MS + 4) / 7);
        return weekOf(to) - weekOf(from);
    }
    const [a, b] = [new Date(from), new Date(to)];
    return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth();
}

// The day of the month a "second Tuesday" or a "last weekday" is.
function relativeDay(date, interval, relative) {
    const length = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    const firstWeekday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).getUTCDay();
    const matches = [];
    for (let number = 1; number <= length; number++) {
        const weekday = (firstWeekday + number - 1) % 7;
        const weekend = weekday === 0 || weekday === 6;
        if (interval === 8 || (interval === 9 && !weekend) || (interval === 10 && weekend) || interval === weekday + 1) matches.push(number);
    }
    return relative === 16 ? matches[matches.length - 1] : matches[{ 1: 0, 2: 1, 4: 2, 8: 3 }[relative]];
}

// The next `count` dates of a schedule after `from`, before `until` when it is given. The Agent counts
// "every 2 weeks" from the run it did last, and from the next one for a new schedule - not from
// the start date: `planned`, the next run the Agent has written down, settles it when it is known.
function nextRuns(row, from, count, until, planned) {
    const runs = [];
    if (!(Number(row.active_start_date) > 0)) return runs;
    const first = scheduleDay(row.active_start_date);
    const last = Number(row.active_end_date) > 0 ? scheduleDay(row.active_end_date) : Infinity;
    const start = scheduleTime(row.active_start_time);
    const end = scheduleTime(row.active_end_time);
    const unit = { 2: 1000, 4: 60 * 1000, 8: 3600 * 1000 }[Number(row.freq_subday_type)];
    const step = unit && Number(row.freq_type) !== 1 ? unit * (Number(row.freq_subday_interval) || 0) : 0;
    // A window that ends before it starts goes past midnight.
    const length = step > 0 ? (end >= start ? end - start : end + SCHEDULE_DAY_MS - start) : 0;
    // From the first run of the window to its last. The Agent does not run at the very end of it:
    // every 45 minutes from 08:00:00 to 09:30:00 is 08:00 and 08:45, not 09:30.
    const lastRun = step > 0 ? Math.max(0, Math.ceil(length / step) - 1) * step : 0;
    const byPeriod = [8, 16, 32].includes(Number(row.freq_type));
    const factor = byPeriod ? Math.max(1, Number(row.freq_recurrence_factor) || 1) : 1;
    let counted = planned > from ? Math.floor((planned - start) / SCHEDULE_DAY_MS) * SCHEDULE_DAY_MS : null;
    const today = Math.floor(from / SCHEDULE_DAY_MS) * SCHEDULE_DAY_MS;
    for (let day = Math.max(first, today - SCHEDULE_DAY_MS), turn = 0; day <= last && turn < SCHEDULE_MAX_DAYS; day += SCHEDULE_DAY_MS, turn++) {
        if (until !== undefined && day > until) break;
        if (!runsOnDay(row, day, first)) continue;
        // Past midnight, the Agent goes on with the window of the day before for a daily schedule. For the
        // weeks and the months it goes to the next day of the schedule, unless it has written down a run there.
        if (day < today && byPeriod && !(planned > from && planned <= day + start + lastRun)) continue;
        if (factor > 1) {
            if (day + start + length <= from) continue;
            if (counted === null) counted = day;
            if (day < counted || periodsBetween(row, counted, day) % factor !== 0) continue;
        }
        // Straight to the first time after `from`: a schedule may run every second.
        let time = day + start;
        if (step > 0 && time <= from) time += Math.ceil((from - time + 1) / step) * step;
        for (; time <= day + start + lastRun; time += step) {
            if (until !== undefined && time > until) return runs;
            if (time > from) runs.push(time);
            if (runs.length >= count) return runs;
            if (step === 0) break;
        }
    }
    return runs;
}

// The frequency of a schedule: 1 once, 4 daily, 8 weekly (1 Sunday ... 64 Saturday), 16 monthly on
// a day, 32 monthly relative, 64 Agent start, 128 computer idle.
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
            base = interval === 1 ? 'Every day' : 'Every ' + interval + ' days';
            break;
        case 8: {
            const days = SCHEDULE_DAYS.filter((_day, index) => interval & (1 << index));
            base = 'Weekly on ' + (days.length ? days.join(', ') : '(no day)')
                + (recurrence > 1 ? ' every ' + recurrence + ' weeks' : ' every week');
            break;
        }
        case 16:
            base = 'Monthly on day ' + interval + (recurrence > 1 ? ' every ' + recurrence + ' months' : ' every month');
            break;
        case 32: {
            const dayDesc = interval >= 1 && interval <= 7 ? SCHEDULE_DAYS[interval - 1]
                : interval === 8 ? 'day' : interval === 9 ? 'weekday' : interval === 10 ? 'weekend day' : 'day ' + interval;
            base = 'Monthly on the ' + (SCHEDULE_RELATIVE[relative] || relative) + ' ' + dayDesc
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
        if (unit) sub = ', every ' + (subdayInterval === 1 ? unit : subdayInterval + ' ' + unit + 's');
    }
    if (type === 64 || type === 128 || row.active_start_time === undefined || row.active_start_time === null) return base + sub;
    const clock = value => String(Number(value) || 0).padStart(6, '0').replace(/(..)(..)(..)/, '$1:$2:$3');
    return base + sub + (sub ? ' from ' + clock(row.active_start_time) + ' to ' + clock(row.active_end_time) : ' at ' + clock(row.active_start_time));
}

// What a form holds (freqType, freqInterval, activeStart 'yyyy-mm-dd hh:mm:ss'...) as such a row, or
// null while its start is not a date.
function scheduleFromForm(values) {
    const digits = value => String(value || '').replace(/\D/g, '');
    const start = digits(values.activeStart);
    const end = digits(values.activeEnd);
    if (start.length !== 14 || (end.length !== 0 && end.length !== 14)) return null;
    // The time a schedule that repeats stops at each day: 18:00 or 18:00:00.
    const dayEnd = digits(values.dayEnd) === '' ? '' : digits(values.dayEnd).padStart(4, '0').padEnd(6, '0');
    const type = Number(values.freqType) || 4;
    return {
        freq_type: type, freq_interval: Number(values.freqInterval) || 0,
        freq_subday_type: Number(values.freqSubdayType) || 1, freq_subday_interval: Number(values.freqSubdayInterval) || 0,
        freq_relative_interval: Number(values.freqRelativeInterval) || 1, freq_recurrence_factor: Number(values.freqRecurrenceFactor) || 1,
        active_start_date: Number(start.slice(0, 8)), active_start_time: Number(start.slice(8)),
        active_end_date: end ? Number(end.slice(0, 8)) : 99991231, active_end_time: dayEnd !== '' ? Number(dayEnd) : (end ? Number(end.slice(8)) : 235959)
    };
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SCHEDULE_DAYS, nextRuns, describeFrequency, scheduleFromForm, scheduleText, scheduleDay, scheduleTime };
}
