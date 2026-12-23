/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The timeline of the Agent tab ==========================================
// Draws the report JAM3 (database/agentTimeline.js): one lane per job, a bar per
// run, a hollow mark per run to come, a line for now. Pure: a report in, HTML out.
// The runs are also in the grid under it.

const TIMELINE_HOUR = 3600 * 1000;
const TIMELINE_STEPS = [1, 2, 3, 6, 12, 24, 48].map(hours => hours * TIMELINE_HOUR);
const TIMELINE_TICKS = 10;
// Bars closer than this part of the width are one bar: a job every minute is one line, not 1440.
const TIMELINE_GAP = 0.0025;
const TIMELINE_TONES = { 'Succeeded': 'good', 'Failed': 'bad', 'Retry': 'warn', 'Canceled': 'warn', 'In progress': 'active' };

const timelineEscape = value => String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const timelineClock = ms => new Date(ms).toISOString().slice(11, 16);
const timelineDay = ms => new Date(ms).toISOString().slice(5, 10);
const timelineDate = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

function timelineDuration(ms) {
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return `${seconds} s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`;
    return `${Math.floor(seconds / 3600)} h ${String(Math.floor(seconds / 60) % 60).padStart(2, '0')} min`;
}

// The hours written on the axis: round ones, not more than a dozen.
function timelineTicks(from, to) {
    const step = TIMELINE_STEPS.find(size => (to - from) / size <= TIMELINE_TICKS) || TIMELINE_STEPS[TIMELINE_STEPS.length - 1];
    const ticks = [];
    for (let time = Math.ceil(from / step) * step; time <= to; time += step) {
        const midnight = time % (24 * TIMELINE_HOUR) === 0;
        ticks.push({ time, label: midnight ? timelineDay(time) : timelineClock(time), midnight });
    }
    return ticks;
}

// The runs of a lane as they can be seen: the ones of the same outcome that would touch are one.
function mergeRuns(runs, gap) {
    const bars = [];
    for (const run of runs) {
        const last = bars[bars.length - 1];
        if (last && last.status === run.status && run.start - last.end <= gap) {
            last.end = Math.max(last.end, run.end);
            last.count += 1;
            last.longest = Math.max(last.longest, run.end - run.start);
        } else bars.push({ ...run, count: 1, longest: run.end - run.start });
    }
    return bars;
}

function runTip(job, bar) {
    if (bar.count > 1) return `${job}\n${bar.count} runs — ${bar.status}\n${timelineDate(bar.start)} to ${timelineDate(bar.end)}\nLongest: ${timelineDuration(bar.longest)}`;
    const times = bar.status === 'In progress' ? `Since ${timelineDate(bar.start)}` : timelineDate(bar.start);
    return `${job}\n${bar.status}, ${timelineDuration(bar.end - bar.start)}\n${times}${bar.message && bar.status !== 'Succeeded' ? `\n${bar.message}` : ''}`;
}

function laneHtml(lane, scale) {
    const at = time => Math.round(Math.max(0, Math.min(1, (time - scale.from) / scale.width)) * 100000) / 1000;
    const gap = scale.width * TIMELINE_GAP;
    const bars = mergeRuns(lane.runs, gap).map(bar => {
        const left = at(bar.start);
        const width = Math.max(0, at(bar.end) - left);
        return `<button type="button" tabindex="-1" class="timeline-run timeline-${TIMELINE_TONES[bar.status] || 'warn'}" style="left:${left}%;width:${width}%" data-job-action="JOB4" data-job="${timelineEscape(lane.job)}" data-tip="${timelineEscape(runTip(lane.job, bar))}" aria-label="${timelineEscape(`${bar.status} ${timelineDate(bar.start)}`)}"></button>`;
    });
    const planned = [];
    for (const item of lane.planned) {
        const last = planned[planned.length - 1];
        if (last && item.time - last.end <= gap * 2) {
            last.end = item.time;
            last.count += 1;
        } else planned.push({ start: item.time, end: item.time, schedule: item.schedule, count: 1 });
    }
    const marks = planned.map(item => {
        const text = item.count > 1 ? `${lane.job}\n${item.count} runs planned\n${timelineDate(item.start)} to ${timelineDate(item.end)}` : `${lane.job}\nPlanned at ${timelineDate(item.start)}\n${item.schedule}`;
        return `<span class="timeline-planned" style="left:${at(item.start)}%;width:${at(item.end) - at(item.start)}%" data-tip="${timelineEscape(text)}"></span>`;
    });
    return `<div class="timeline-name"><button type="button" class="mgmt-link" data-job-action="JOB4" data-job="${timelineEscape(lane.job)}" title="${timelineEscape(lane.job)} — its history">${timelineEscape(lane.job)}</button></div>
        <div class="timeline-lane">${marks.join('')}${bars.join('')}</div>`;
}

function timelineHtml(report) {
    const { from, to, now, lanes } = report.timeline;
    if (!lanes.length) return '<p class="management-empty">No job ran in this period and none is planned.</p>';
    const scale = { from, width: to - from };
    const at = time => (time - from) / scale.width * 100;
    const ticks = timelineTicks(from, to);
    const grid = ticks.map(tick => `<span class="timeline-tick${tick.midnight ? ' midnight' : ''}" style="left:${at(tick.time)}%"></span>`).join('');
    // "now" is written on the axis: what would be under it is left out, and what would go past the edge.
    const labels = ticks.filter(tick => Math.abs(at(tick.time) - at(now)) > 4 && at(tick.time) > 1 && at(tick.time) < 98)
        .map(tick => `<span class="${tick.midnight ? 'midnight' : ''}" style="left:${at(tick.time)}%">${tick.label}</span>`).join('');
    const statuses = [...new Set(lanes.flatMap(lane => lane.runs.map(run => run.status)))];
    const legend = Object.keys(TIMELINE_TONES).filter(status => statuses.includes(status))
        .map(status => `<span><i class="timeline-key timeline-${TIMELINE_TONES[status]}"></i>${status}</span>`);
    if (lanes.some(lane => lane.planned.length)) legend.push('<span><i class="timeline-key timeline-planned"></i>Planned</span>');
    return `<div class="timeline" role="group" aria-label="Runs of the jobs over time; the same runs are in the grid below">
        <div class="timeline-legend">${legend.join('')}</div>
        <div class="timeline-grid">
            <div></div><div class="timeline-axis">${labels}<span class="now" style="left:${at(now)}%">now</span></div>
            <div class="timeline-back">${grid}<span class="timeline-now" style="left:${at(now)}%"></span></div>
            ${lanes.map(lane => laneHtml(lane, scale)).join('')}
        </div>
        <div class="timeline-tip" role="tooltip" hidden></div>
    </div>`;
}

// What is under the mouse, in words.
function timelineHover(event) {
    const holder = event.target.closest ? event.target.closest('.timeline') : null;
    if (!holder) return;
    const tip = holder.querySelector('.timeline-tip');
    const mark = event.target.closest('[data-tip]');
    tip.hidden = !mark;
    if (!mark) return;
    if (tip.textContent !== mark.dataset.tip) tip.textContent = mark.dataset.tip;
    const box = holder.getBoundingClientRect();
    const x = event.clientX - box.left;
    const y = event.clientY - box.top;
    tip.style.left = `${Math.max(0, Math.min(x + 12, box.width - tip.offsetWidth))}px`;
    // Under the mouse, or above it when the pane ends there.
    tip.style.top = `${event.clientY + tip.offsetHeight + 20 > window.innerHeight ? y - tip.offsetHeight - 12 : y + 16}px`;
}

function timelineLeave(event) {
    const holder = event.target.closest ? event.target.closest('.timeline') : null;
    if (holder && !holder.contains(event.relatedTarget)) holder.querySelector('.timeline-tip').hidden = true;
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { timelineHtml, timelineTicks, timelineDuration, mergeRuns, timelineHover, timelineLeave };
}
