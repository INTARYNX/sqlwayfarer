/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The overview of the Management tab =====================================
// Draws the report S0 (database/managementOverview.js) as tiles and cards: what
// is wrong, how much, and where to go. Pure: a report in, HTML out; the buttons
// carry a `data-row-link` like the links of a row, read by the manager.

const OVERVIEW_LINKS = (typeof module !== 'undefined' && module.exports)
    ? require('./managementLinks')
    : { linksOfRow };

const OVERVIEW_DATABASES = 6;
const OVERVIEW_CPU_MINUTES = 5;
const OVERVIEW_CHART = { width: 600, height: 120 };

// What each check of the health report says once for all the databases it is about.
const OVERVIEW_CHECKS = {
    offline: 'Database offline',
    restoring: 'Restore not finished',
    damaged: 'Damaged database',
    fullBackup: 'No full backup in the last 7 days',
    logBackup: 'FULL recovery without a recent log backup: the log only grows',
    checkdb: 'No good DBCC CHECKDB in the last 30 days',
    autoClose: 'AUTO_CLOSE is on',
    autoShrink: 'AUTO_SHRINK is on: it fragments the indexes',
    pageVerify: 'PAGE_VERIFY is not CHECKSUM',
    logParts: 'Too many virtual log files',
    memory: 'max server memory is unlimited',
    parallelism: 'cost threshold for parallelism is still 5'
};

const OVERVIEW_ICONS = { good: 'pass', warn: 'warning', bad: 'error', muted: 'info' };

function overviewEscape(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// The rows of a section, or null when this server did not answer it.
function overviewRows(report, title) {
    const part = (report.sections || []).find(item => item.title === title);
    return part ? part.rows || [] : null;
}

// The findings, one entry per check: the databases it is about, the worst first.
function groupFindings(findings) {
    const groups = new Map();
    for (const row of findings) {
        const key = row.check || row.finding;
        if (!groups.has(key)) groups.set(key, { severity: row.severity, label: OVERVIEW_CHECKS[key] || row.finding, rows: [] });
        groups.get(key).rows.push(row);
    }
    const rank = { High: 0, Medium: 1, Low: 2 };
    return [...groups.values()].sort((a, b) => rank[a.severity] - rank[b.severity] || b.rows.length - a.rows.length);
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

// The figures at the top: { id, label, value, detail, tone, target }.
function overviewTiles(report) {
    const tiles = [];
    const findings = overviewRows(report, 'Findings');
    if (findings) {
        const count = severity => findings.filter(row => row.severity === severity).length;
        tiles.push({
            id: 'health', label: 'Health', value: findings.length === 0 ? 'Nothing to report' : plural(findings.length, 'finding'),
            detail: findings.length === 0 ? '' : `${count('High')} high, ${count('Medium')} medium, ${count('Low')} low`,
            tone: count('High') ? 'bad' : (count('Medium') ? 'warn' : 'good'), target: { action: 'S12', values: {} }
        });
        const late = new Set(findings.filter(row => row.check === 'fullBackup').map(row => row.database_name)).size;
        const total = (overviewRows(report, 'Databases') || []).filter(row => row.database_name !== 'tempdb').length;
        tiles.push({
            id: 'backups', label: 'Backups', value: late ? `${late} of ${total} late` : 'Up to date',
            detail: late ? 'No full backup in the last 7 days' : `${plural(total, 'database')} backed up in the last 7 days`,
            tone: late ? 'bad' : 'good', target: { action: 'S12', values: {} }
        });
    }
    const volumes = overviewRows(report, 'Volumes');
    if (volumes && volumes.length) {
        const lowest = volumes.reduce((a, b) => (Number(b.volume_free_pct) < Number(a.volume_free_pct) ? b : a));
        tiles.push({
            id: 'disks', label: 'Disks', value: `${Number(lowest.volume_free_pct)} % free`, detail: `${lowest.volume} — ${lowest.free_gb} GB left`,
            tone: volumeTone(lowest), target: { action: 'S3', values: {} }
        });
    }
    const cpu = overviewRows(report, 'Processor');
    if (cpu && cpu.length) {
        const latest = cpu.slice(-OVERVIEW_CPU_MINUTES);
        const average = Math.round(latest.reduce((sum, row) => sum + Number(row.cpu_pct), 0) / latest.length);
        tiles.push({
            id: 'cpu', label: 'Processor', value: `${average} %`, detail: `SQL Server, last ${plural(latest.length, 'minute')}`,
            tone: average >= 90 ? 'bad' : (average >= 75 ? 'warn' : 'good'), target: { action: 'S21', values: {} }
        });
    }
    const blocked = overviewRows(report, 'Blocked sessions');
    if (blocked) {
        const longest = Math.max(0, ...blocked.map(row => Number(row.wait_s) || 0));
        tiles.push({
            id: 'blocking', label: 'Blocking', value: blocked.length ? `${blocked.length} blocked` : 'None',
            detail: blocked.length ? `Waiting for up to ${longest} s` : 'No session waits for another one',
            tone: blocked.length === 0 ? 'good' : (longest >= 30 ? 'bad' : 'warn'), target: { action: 'S8', values: {} }
        });
    }
    const jobs = overviewRows(report, 'Failed jobs');
    if (jobs) {
        const still = jobs.filter(row => row.last_outcome === 'Failed').length;
        tiles.push({
            id: 'jobs', label: 'Agent jobs', value: jobs.length ? `${jobs.length} failed` : 'No failure',
            detail: jobs.length && still < jobs.length ? `Last 24 hours, ${jobs.length - still} succeeded since` : 'Last 24 hours',
            tone: still ? 'bad' : (jobs.length ? 'warn' : 'good'), target: { tab: 'agent', action: 'JOB1', values: {} }
        });
    }
    const replicas = overviewRows(report, 'Availability groups');
    if (replicas) {
        const sick = replicas.filter(row => row.synchronization_health_desc !== 'HEALTHY').length;
        tiles.push({
            id: 'groups', label: 'Always On', value: sick ? `${sick} of ${replicas.length} not healthy` : 'Healthy', detail: plural(replicas.length, 'replica'),
            tone: sick ? 'bad' : 'good', target: { action: 'HA1', values: {} }
        });
    }
    return tiles;
}

function volumeTone(row) {
    const free = Number(row.volume_free_pct);
    return free < 5 ? 'bad' : (free < 15 ? 'warn' : 'good');
}

// --- HTML --------------------------------------------------------------------

const linkAttribute = target => ` data-row-link="${overviewEscape(JSON.stringify(target))}"`;
const linkButton = (target, label, title) => `<button type="button" class="mgmt-link"${linkAttribute(target)}${title ? ` title="${overviewEscape(title)}"` : ''}>${overviewEscape(label)}</button>`;
const toneIcon = tone => `<i class="codicon codicon-${OVERVIEW_ICONS[tone]} overview-${tone}" aria-hidden="true"></i>`;

function tileHtml(tile) {
    const state = { good: 'good', warn: 'to watch', bad: 'to fix' }[tile.tone];
    return `<button type="button" class="overview-tile overview-tile-${tile.tone}" data-tile="${tile.id}"${linkAttribute(tile.target)} aria-label="${overviewEscape(`${tile.label}: ${tile.value}, ${state}. ${tile.detail}`)}">
        <span class="overview-tile-label">${toneIcon(tile.tone)} ${overviewEscape(tile.label)}</span>
        <span class="overview-tile-value">${overviewEscape(tile.value)}</span>
        <span class="overview-tile-detail">${overviewEscape(tile.detail)}</span>
    </button>`;
}

// One line per check: its databases are the way to the first fix, "all" to the report.
function findingHtml(group) {
    const tone = { High: 'bad', Medium: 'warn' }[group.severity] || 'muted';
    const chips = group.rows.slice(0, OVERVIEW_DATABASES).map(row => {
        const fix = OVERVIEW_LINKS.linksOfRow('S12', 'Findings', row, {})[0];
        const label = row.database_name === '(instance)' ? (fix ? fix.label : '') : row.database_name;
        return fix ? linkButton(fix, label, `${row.finding} ${fix.label}`) : `<span>${overviewEscape(label)}</span>`;
    });
    const more = group.rows.length - OVERVIEW_DATABASES;
    if (more > 0) chips.push(linkButton({ action: 'S12', values: {} }, `+${more} more`, 'Every finding, in the health check'));
    return `<li class="overview-finding"><span class="agent-badge agent-badge-${tone}">${overviewEscape(group.severity)}</span>
        <div><div>${overviewEscape(group.label)}</div><div class="overview-chips">${chips.join('')}</div></div></li>`;
}

function volumeHtml(row) {
    const used = Math.max(0, Math.min(100, 100 - Number(row.volume_free_pct)));
    const tone = volumeTone(row);
    return `<li class="overview-volume" title="${overviewEscape(`${row.free_gb} GB free of ${row.size_gb} GB`)}">
        <span class="overview-volume-name">${overviewEscape(row.volume)}${row.label ? ` <span class="overview-soft">${overviewEscape(row.label)}</span>` : ''}</span>
        <span class="overview-meter overview-meter-${tone}" role="img" aria-label="${overviewEscape(`${Math.round(used)} % used`)}"><span style="width:${used}%"></span></span>
        <span class="overview-volume-figure">${overviewEscape(row.free_gb)} GB free (${Number(row.volume_free_pct)} %)</span></li>`;
}

// The processor over time: one line, a scale at 0, 50 and 100, a reading under the mouse.
function cpuPoints(rows) {
    const { width, height } = OVERVIEW_CHART;
    const oldest = Math.max(1, ...rows.map(row => Number(row.minutes_ago)));
    return rows.map(row => ({
        minutes: Number(row.minutes_ago), cpu: Number(row.cpu_pct),
        x: Math.round((1 - Number(row.minutes_ago) / oldest) * width * 10) / 10,
        y: Math.round((1 - Math.min(100, Number(row.cpu_pct)) / 100) * height * 10) / 10
    }));
}

function agoText(minutes) {
    if (minutes < 1) return 'now';
    return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} ago`;
}

function cpuHtml(rows) {
    const { width, height } = OVERVIEW_CHART;
    const points = cpuPoints(rows);
    const line = points.map(point => `${point.x},${point.y}`).join(' ');
    const peak = Math.max(...points.map(point => point.cpu));
    const grid = [0, 50, 100].map(value => `<line x1="0" x2="${width}" y1="${height * (1 - value / 100)}" y2="${height * (1 - value / 100)}"/>`).join('');
    return `<div class="overview-cpu" data-points="${overviewEscape(JSON.stringify(points))}">
        <div class="overview-cpu-scale" aria-hidden="true"><span>100 %</span><span>50</span><span>0</span></div>
        <div class="overview-cpu-plot">
            <svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Processor used by SQL Server, highest ${peak} %">
                <g class="overview-grid">${grid}</g>
                <polygon points="0,${height} ${line} ${width},${height}"/><polyline points="${line}"/>
            </svg>
            <span class="overview-cpu-cross" hidden></span><span class="overview-cpu-tip" hidden></span>
        </div>
        <div class="overview-cpu-axis"><span>${overviewEscape(agoText(points[0].minutes))}</span><span>highest ${peak} %</span><span>now</span></div>
    </div>`;
}

function blockedHtml(row) {
    return `<li><strong>${overviewEscape(row.session_id)}</strong> waits for <strong>${overviewEscape(row.blocking_session_id)}</strong> since ${overviewEscape(row.wait_s)} s
        <span class="overview-soft">${overviewEscape([row.database_name, row.login_name, row.wait_type].filter(Boolean).join(' · '))}</span>
        ${linkButton({ action: 'S11', values: { spid: row.blocking_session_id } }, 'Kill the blocker…')}</li>`;
}

function jobHtml(row) {
    const again = row.last_outcome === 'Succeeded' ? ', succeeded since' : '';
    return `<li>${linkButton({ tab: 'agent', action: 'JOB4', values: { jobName: row.job_name } }, row.job_name, 'The history of this job')}
        <span class="overview-soft">${overviewEscape(`${plural(Number(row.failures), 'failure')}, last at ${row.last_failure}${again}`)}</span>
        ${row.message ? `<div class="overview-message" title="${overviewEscape(row.message)}">${overviewEscape(row.step_name ? `${row.step_name}: ` : '')}${overviewEscape(row.message)}</div>` : ''}</li>`;
}

const cardHtml = (title, body, wide) => `<section class="overview-card${wide ? ' overview-wide' : ''}"><h3>${overviewEscape(title)}</h3>${body}</section>`;
const listHtml = items => `<ul>${items.join('')}</ul>`;

function overviewHtml(report) {
    const findings = overviewRows(report, 'Findings');
    const volumes = overviewRows(report, 'Volumes');
    const cpu = overviewRows(report, 'Processor');
    const blocked = overviewRows(report, 'Blocked sessions');
    const jobs = overviewRows(report, 'Failed jobs');
    const cards = [];
    if (findings) {
        cards.push(cardHtml('To fix first', findings.length ? listHtml(groupFindings(findings).map(findingHtml)) : `<p class="overview-soft">${toneIcon('good')} Nothing to report.</p>`, true));
    }
    if (blocked && blocked.length) cards.push(cardHtml('Blocked sessions', listHtml(blocked.map(blockedHtml)), true));
    if (jobs && jobs.length) cards.push(cardHtml('Failed jobs, last 24 hours', listHtml(jobs.map(jobHtml)), true));
    if (cpu && cpu.length > 1) cards.push(cardHtml('Processor used by SQL Server', cpuHtml(cpu)));
    if (volumes && volumes.length) cards.push(cardHtml('Volumes', listHtml(volumes.map(volumeHtml))));
    return `<div class="overview"><div class="overview-tiles">${overviewTiles(report).map(tileHtml).join('')}</div><div class="overview-cards">${cards.join('')}</div></div>`;
}

// The reading under the mouse: the point nearest to it.
function overviewHover(event) {
    const plot = event.target.closest ? event.target.closest('.overview-cpu-plot') : null;
    if (!plot) return;
    const points = JSON.parse(plot.closest('.overview-cpu').dataset.points);
    const box = plot.getBoundingClientRect();
    const at = (event.clientX - box.left) / box.width * OVERVIEW_CHART.width;
    const point = points.reduce((a, b) => (Math.abs(b.x - at) < Math.abs(a.x - at) ? b : a));
    const left = point.x / OVERVIEW_CHART.width * 100;
    const cross = plot.querySelector('.overview-cpu-cross');
    const tip = plot.querySelector('.overview-cpu-tip');
    cross.hidden = tip.hidden = false;
    cross.style.left = `${left}%`;
    tip.style.left = `${left}%`;
    tip.classList.toggle('left', left > 60);
    tip.textContent = `${point.cpu} % — ${agoText(point.minutes)}`;
}

function overviewLeave(event) {
    const plot = event.target.closest ? event.target.closest('.overview-cpu-plot') : null;
    if (!plot || plot.contains(event.relatedTarget)) return;
    plot.querySelector('.overview-cpu-cross').hidden = true;
    plot.querySelector('.overview-cpu-tip').hidden = true;
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { OVERVIEW_CHECKS, groupFindings, overviewTiles, overviewHtml, cpuPoints, agoText, overviewHover, overviewLeave };
}
