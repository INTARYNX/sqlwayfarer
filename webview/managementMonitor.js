/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === Activity monitor (live) ================================================
// An action of kind "live" of the Management tab: instead of one answer it asks the
// server for a sample every few seconds (database/managementActivity.js turns the
// counters into rates) and draws what comes back: four curves (CPU, batches per
// second, disk, waiting tasks) above the processes, what they wait for and the
// disk by file. The tables are the grid of the reports (sort, filter, copy, CSV).
// Nothing here changes the server; "Kill" only writes a KILL script in a new query tab.

// Samples kept for the curves: five minutes at the default five seconds.
const MONITOR_HISTORY = 60;
const MONITOR_INTERVALS = [2, 5, 10, 30];
const MONITOR_DEFAULT_INTERVAL = 5;
// A sample that fails once (a deadlock, a timeout) does not end the monitor; this many in a row do.
const MONITOR_MAX_FAILURES = 3;

const MONITOR_METRICS = [
    { key: 'cpu', label: 'CPU', unit: '%', field: 'cpu', max: 100, digits: 1 },
    { key: 'batches', label: 'Batches', unit: '/s', field: 'batchesPerSecond', max: null, digits: 1 },
    { key: 'disk', label: 'Disk', unit: 'MB/s', field: 'diskMbPerSecond', max: null, digits: 2 },
    { key: 'waiting', label: 'Waiting tasks', unit: '', field: 'waitingTasks', max: null, digits: 0 }
];

const SPARKLINE_WIDTH = 120;
const SPARKLINE_HEIGHT = 32;

// The newest `limit` samples, the oldest first; the history is not modified.
function pushSample(history, sample, limit) {
    return history.concat([sample]).slice(-(limit || MONITOR_HISTORY));
}

// The points of a curve for an SVG polyline: the newest value on the right edge, one step per sample,
// a missing value (the first sample has no rate) leaves a gap. `max` fixes the top of the scale
// (100 for a percentage), otherwise the highest value of the window does.
function sparklinePoints(values, width, height, max, limit) {
    const count = limit || MONITOR_HISTORY;
    const step = count > 1 ? width / (count - 1) : 0;
    const known = values.filter(value => typeof value === 'number' && Number.isFinite(value));
    const top = max && max > 0 ? max : Math.max(1, ...known) * 1.1;
    const points = [];
    values.forEach((value, index) => {
        if (typeof value !== 'number' || !Number.isFinite(value)) return;
        const x = width - (values.length - 1 - index) * step;
        const y = height - Math.min(1, Math.max(0, value / top)) * height;
        points.push(`${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`);
    });
    return points.join(' ');
}

function formatMetric(value, metric) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '…';
    const text = metric.digits === 0 ? String(Math.round(value)) : value.toFixed(metric.digits).replace(/\.?0+$/, '');
    return metric.unit ? `${text} ${metric.unit}` : text;
}

// The sections of the grid for one sample.
function activitySections(sample) {
    return [
        {
            title: 'Processes',
            columns: ['session_id', 'login_name', 'host_name', 'program_name', 'database_name', 'status', 'command', 'wait_type', 'wait_ms', 'blocked_by', 'blocking_count', 'open_tran', 'cpu_ms', 'reads', 'elapsed_ms'],
            rows: sample.processes || []
        },
        { title: 'Waiting now', columns: ['wait_type', 'tasks', 'longest_ms'], rows: sample.waitTypes || [] },
        {
            title: 'Disk by file, since the last sample',
            columns: ['database_name', 'logical_name', 'type_desc', 'read_mb_s', 'write_mb_s', 'reads', 'writes', 'avg_read_ms', 'avg_write_ms'],
            rows: sample.files || []
        }
    ];
}

// The text of every process, by session, for the "SQL" button of a row.
function processQueries(sample) {
    const queries = {};
    for (const row of sample.processes || []) {
        if (row.query_text) queries[String(row.session_id)] = String(row.query_text);
    }
    return queries;
}

class ActivityMonitor {
    // `manager` is the ManagementManager: it owns the report pane the monitor draws in.
    constructor(manager) {
        this.manager = manager;
        this.active = false;
        this.paused = false;
        this.interval = MONITOR_DEFAULT_INTERVAL;
        this.history = [];
        this.timer = null;
        this.pending = false;
        this.requestId = 0;
        this.firstSample = true;
        this.failures = 0;
    }

    get el() {
        return this.manager.el.monitor;
    }

    start(action) {
        this.stop();
        this.active = true;
        this.paused = false;
        this.history = [];
        this.firstSample = true;
        this.failures = 0;
        this.manager.beginLive(action);
        this.el.hidden = false;
        this.el.innerHTML = this.tilesHtml();
        this.el.querySelector('.mgmt-monitor-interval').value = String(this.interval);
        this.el.querySelector('.mgmt-monitor-interval').addEventListener('change', event => this.setInterval(Number(event.target.value)));
        this.el.querySelector('.mgmt-monitor-pause').addEventListener('click', () => this.togglePause());
        this.schedule();
        this.tick();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.active = false;
        this.pending = false;
        if (this.manager.el.monitor) {
            this.manager.el.monitor.hidden = true;
            this.manager.el.monitor.innerHTML = '';
            this.manager.el.autoRefresh.closest('label').hidden = false;
        }
    }

    schedule() {
        if (this.timer) clearInterval(this.timer);
        this.timer = setInterval(() => this.tick(), this.interval * 1000);
    }

    setInterval(seconds) {
        if (!MONITOR_INTERVALS.includes(seconds)) return;
        this.interval = seconds;
        if (this.active) this.schedule();
    }

    togglePause() {
        this.paused = !this.paused;
        const button = this.el.querySelector('.mgmt-monitor-pause');
        if (button) button.textContent = this.paused ? 'Resume' : 'Pause';
        if (!this.paused) this.tick();
    }

    // One sample, unless the previous one is still being read, the monitor is paused or nobody sees it.
    tick() {
        if (!this.active || this.paused || this.pending) return;
        if (document.hidden || this.manager.el.body.offsetParent === null) return;
        this.pending = true;
        this.requestId += 1;
        vscode.postMessage({ command: 'managementActivitySample', requestId: this.requestId, reset: this.firstSample });
        this.firstSample = false;
    }

    onResult(message) {
        if (!this.active || message.requestId !== this.requestId) return;
        this.pending = false;
        if (message.error) {
            this.failures += 1;
            // A right that is missing does not come back by itself.
            if (this.failures < MONITOR_MAX_FAILURES && !/permission/i.test(message.error)) {
                this.manager.setNote(`A sample failed, the monitor tries again: ${message.error}`, 'error');
                return;
            }
            this.manager.setNote(`Activity monitor stopped: ${message.error}`, 'error');
            this.stop();
            return;
        }
        this.failures = 0;
        this.history = pushSample(this.history, message.sample, MONITOR_HISTORY);
        this.draw(message.sample);
    }

    tilesHtml() {
        const tiles = MONITOR_METRICS.map(metric => `<div class="mgmt-tile" data-metric="${metric.key}">
            <div class="mgmt-tile-label">${metric.label}</div>
            <div class="mgmt-tile-value">…</div>
            <svg class="mgmt-tile-curve" viewBox="0 0 ${SPARKLINE_WIDTH} ${SPARKLINE_HEIGHT}" preserveAspectRatio="none" aria-hidden="true"><polyline points="" fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"></polyline></svg>
        </div>`).join('');
        const options = MONITOR_INTERVALS.map(seconds => `<option value="${seconds}">${seconds} s</option>`).join('');
        return `<div class="mgmt-monitor-bar">
            <span class="mgmt-monitor-live">&#9679; Live</span>
            <span class="mgmt-monitor-meta" role="status"></span>
            <label class="mgmt-auto-refresh"><span>Every</span><select class="mgmt-monitor-interval" aria-label="Sampling interval">${options}</select></label>
            <button type="button" class="mgmt-btn mgmt-monitor-pause">Pause</button>
        </div>
        <div class="mgmt-tiles">${tiles}</div>`;
    }

    draw(sample) {
        for (const metric of MONITOR_METRICS) {
            const tile = this.el.querySelector(`.mgmt-tile[data-metric="${metric.key}"]`);
            if (!tile) continue;
            const values = this.history.map(entry => entry[metric.field]);
            tile.querySelector('.mgmt-tile-value').textContent = formatMetric(sample[metric.field], metric);
            tile.querySelector('polyline').setAttribute('points', sparklinePoints(values, SPARKLINE_WIDTH, SPARKLINE_HEIGHT, metric.max, MONITOR_HISTORY));
        }
        const processes = (sample.processes || []).length;
        const time = String(sample.at || '').slice(11, 19);
        this.el.querySelector('.mgmt-monitor-meta').textContent = `${sample.connections === null || sample.connections === undefined ? '?' : sample.connections} connections · ${processes} process${processes === 1 ? '' : 'es'} shown · sampled at ${time} UTC`;
        this.manager.showLiveReport({
            live: true,
            sections: activitySections(sample),
            rowLink: { kind: 'session', column: 'session_id', queries: processQueries(sample) }
        });
    }
}

// Allow unit tests to require() this file; in the webview `module` is undefined.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ActivityMonitor, pushSample, sparklinePoints, formatMetric, activitySections, processQueries, MONITOR_HISTORY, MONITOR_METRICS };
}
