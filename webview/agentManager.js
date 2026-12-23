/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// The Agent catalogue (webview/agentCatalog.js) is a global of the page; under Node it is require()'d.
const AGENT_CATALOG = (typeof module !== 'undefined' && module.exports)
    ? require('./agentCatalog').AGENT_GROUPS
    : AGENT_GROUPS;
const AGENT_CATEGORY_LIST = (typeof module !== 'undefined' && module.exports)
    ? require('./agentCatalog').AGENT_CATEGORIES
    : AGENT_CATEGORIES;
// Under Node the base class and its validation are require()'d; in the page they are globals.
const AGENT_BASE_MODULE = (typeof module !== 'undefined' && module.exports)
    ? require('./managementManager')
    : null;
const AgentBaseManager = AGENT_BASE_MODULE ? AGENT_BASE_MODULE.ManagementManager : ManagementManager;
const agentEscape = AGENT_BASE_MODULE ? AGENT_BASE_MODULE.escapeHtml : escapeHtml;

const AGENT_SCHEDULE = (typeof module !== 'undefined' && module.exports)
    ? require('./agentSchedule')
    : { nextRuns, describeFrequency, scheduleFromForm, scheduleText, SCHEDULE_DAYS };

const AGENT_TIMELINE = (typeof module !== 'undefined' && module.exports)
    ? require('./agentTimeline')
    : { timelineHtml, timelineHover, timelineLeave };

const AGENT_JOB_EDITOR = (typeof module !== 'undefined' && module.exports)
    ? require('./agentJobEditor').AgentJobEditor
    : AgentJobEditor;

// The report the tab opens on: every job, what needs a look first.
const AGENT_OVERVIEW = 'JOB1';

// SERVERPROPERTY('EngineEdition') of Azure SQL Database, of Azure SQL Managed Instance and of Express.
const AGENT_AZURE_SQL_DATABASE = 5;
const AGENT_AZURE_SQL_MANAGED_INSTANCE = 8;
// The Express edition has the tables of msdb but no Agent service.
const AGENT_EXPRESS = 4;

// === Validation of the Agent actions ========================================
// Beyond the required fields, masks and ranges checked for every tab, an Agent
// action has rules of its own (an alert type, a schedule window, an operator
// needed by a notification level...). Pure, so it can be unit-tested without a
// page; the builder repeats the checks before it writes a script.

function validateAgentParams(action, params) {
    const values = params || {};
    const base = AgentBaseManager.validateParams(action, values);
    if (base) return base;
    const value = name => String(values[name] == null ? '' : values[name]).trim();
    const fail = (message, names) => ({ message, names: names || [] });
    const any = names => names.some(name => value(name) !== '');
    const id = action && action.id;

    switch (id) {
        case 'SVC2':
            if (!any(['autoStart', 'sqlserverRestart', 'jobhistoryMaxRows', 'jobhistoryMaxRowsPerJob', 'errorloggingLevel',
                'errorlogFile', 'monitorAutostart', 'jobShutdownTimeout', 'useDatabasemail', 'databasemailProfile',
                'emailProfile', 'sysadminOnly'])) {
                return fail('Fill in at least one Agent property to change.');
            }
            break;

        case 'JOB7':
        case 'JOB13':
        case 'JOB14':
            if (value('onSuccessAction') === '4' && !value('onSuccessStepId')) {
                return fail('On success step is required.', ['onSuccessStepId']);
            }
            if (value('onFailAction') === '4' && !value('onFailStepId')) {
                return fail('On failure step is required.', ['onFailStepId']);
            }
            break;

        case 'JOB8':
            if (!any(['newName', 'description', 'categoryName', 'ownerLoginName', 'enabled'])) {
                return fail('Fill in at least one property to change.');
            }
            break;

        case 'JOB22N':
        case 'JOB16': {
            const level = name => value(name) || '0';
            if (level('notifyLevelEmail') !== '0' && !value('notifyEmailOperatorName')) {
                return fail('The e-mail operator is required when the e-mail level is not Never.', ['notifyEmailOperatorName']);
            }
            if (level('notifyLevelPage') !== '0' && !value('notifyPageOperatorName')) {
                return fail('The pager operator is required when the pager level is not Never.', ['notifyPageOperatorName']);
            }
            if (level('notifyLevelNetsend') !== '0' && !value('notifyNetsendOperatorName')) {
                return fail('The net send operator is required when the net send level is not Never.', ['notifyNetsendOperatorName']);
            }
            break;
        }

        case 'JOB21':
            if ((value('operation') === 'APPLY' || value('operation') === 'REMOVE') && !value('targetGroup') && !value('targetServers')) {
                return fail('Choose a target group or list at least one target server.', ['targetGroup', 'targetServers']);
            }
            break;

        case 'OP3':
        case 'OP4': {
            if (id === 'OP4' && !any(['newName', 'enabled', 'emailAddress', 'pagerAddress', 'pagerDays', 'pagerStart', 'pagerEnd', 'netsendAddress', 'categoryName'])) {
                return fail('Fill in at least one property to change.');
            }
            if (!!value('pagerStart') !== !!value('pagerEnd')) {
                return fail('The pager start and end times go together.', [value('pagerStart') ? 'pagerEnd' : 'pagerStart']);
            }
            break;
        }

        case 'AL3': {
            const alertType = (value('alertType') || 'SQL').toUpperCase();
            if (alertType === 'SQL') {
                const severity = value('severity');
                const messageId = value('messageId');
                if (severity && messageId) return fail('Specify a severity or a message id, not both.', ['severity', 'messageId']);
                if (!severity && (!messageId || messageId === '0')) {
                    return fail('A SQL Server alert needs a severity (1-25) or a message id.', ['severity', 'messageId']);
                }
            } else if (alertType === 'PERFORMANCE') {
                if (!value('performanceCondition')) return fail('Performance condition is required.', ['performanceCondition']);
            } else if (alertType === 'WMI') {
                if (!value('wmiNamespace')) return fail('WMI namespace is required.', ['wmiNamespace']);
                if (!value('wmiQuery')) return fail('WMI query is required.', ['wmiQuery']);
            }
            break;
        }

        case 'AL5': {
            const alertType = (value('alertType') || 'SQL').toUpperCase();
            if (!any(['newName', 'enabled', 'severity', 'messageId', 'performanceCondition', 'wmiNamespace', 'wmiQuery',
                'delayBetweenResponses', 'includeEventDescriptionIn', 'notificationMessage', 'databaseName',
                'eventDescriptionKeyword', 'jobName', 'raiseSnmpTrap', 'categoryName'])) {
                return fail('Fill in at least one property to change.');
            }
            if (alertType === 'SQL' && value('severity') && value('messageId')) {
                return fail('Specify a severity or a message id, not both.', ['severity', 'messageId']);
            }
            if (alertType === 'WMI' && !!value('wmiNamespace') !== !!value('wmiQuery')) {
                return fail('WMI namespace and WMI query go together.', [value('wmiNamespace') ? 'wmiQuery' : 'wmiNamespace']);
            }
            break;
        }

        case 'PRX4':
            if (!any(['newName', 'enabled', 'description', 'credentialName'])) {
                return fail('Fill in at least one property to change.');
            }
            break;

        case 'CAT2': {
            const actionWord = value('action') || 'ADD';
            const categoryClass = (value('categoryClass') || 'JOB').toUpperCase();
            const categoryType = (value('categoryType') || (categoryClass === 'JOB' ? 'LOCAL' : 'NONE')).toUpperCase();
            if (actionWord === 'ADD') {
                if (categoryClass === 'JOB' && !['LOCAL', 'MULTI-SERVER'].includes(categoryType)) {
                    return fail('Category type must be one of: LOCAL, MULTI-SERVER.', ['categoryType']);
                }
                if (categoryClass !== 'JOB' && categoryType !== 'NONE') {
                    return fail('The type of an alert or operator category must be NONE.', ['categoryType']);
                }
            }
            break;
        }

        case 'SCH2':
        case 'JOB22C':
        case 'SCH4': {
            const checkNumber = (raw, name, label, min, max) => {
                if (!/^-?\d+$/.test(raw)) return fail(label + ' must be a whole number.', [name]);
                const number = Number(raw);
                if (number < min || number > max) return fail(label + ' must be between ' + min + ' and ' + max + '.', [name]);
                return null;
            };
            const freqType = value('freqType') || '4';
            const recurrence = value('freqRecurrenceFactor') || '1';
            let problem = null;
            if (freqType === '4') {
                problem = checkNumber(value('freqInterval'), 'freqInterval', 'Interval (days)', 1, 365);
            } else if (freqType === '8') {
                problem = checkNumber(value('freqInterval'), 'freqInterval', 'Days', 1, 127)
                    || checkNumber(recurrence, 'freqRecurrenceFactor', 'Recurrence (weeks)', 1, 999);
            } else if (freqType === '16') {
                problem = checkNumber(value('freqInterval'), 'freqInterval', 'Interval (day of month)', 1, 31)
                    || checkNumber(recurrence, 'freqRecurrenceFactor', 'Recurrence (months)', 1, 999);
            } else if (freqType === '32') {
                problem = checkNumber(value('freqInterval'), 'freqInterval', 'Interval (relative day)', 1, 10);
                if (!problem && !['1', '2', '4', '8', '16'].includes(value('freqRelativeInterval') || '1')) {
                    problem = fail('Relative interval must be one of: 1, 2, 4, 8, 16.', ['freqRelativeInterval']);
                }
                if (!problem) problem = checkNumber(recurrence, 'freqRecurrenceFactor', 'Recurrence (months)', 1, 999);
            }
            if (!problem && (value('freqSubdayType') || '1') !== '1') {
                problem = checkNumber(value('freqSubdayInterval'), 'freqSubdayInterval', 'Sub-day interval', 1, 999);
            }
            if (!problem && value('dayEnd') && !/^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(value('dayEnd'))) {
                problem = fail('Until, each day must be a time: hh:mm or hh:mm:ss.', ['dayEnd']);
            }
            if (problem) return problem;
            break;
        }

        case 'MSX7':
            if (!value('targetGroup') && !value('targetServers')) {
                return fail('Choose a target group or list at least one target server.', ['targetGroup', 'targetServers']);
            }
            break;

        default:
            break;
    }
    return null;
}

// === What a schedule form says ==============================================
// The schedule in words and its next dates, from the values of its form. `now` is
// the clock of the server (see webview/agentSchedule.js). Pure.

const SCHEDULE_PREVIEW_DATES = 5;

function schedulePreviewHtml(values, now, planned) {
    const row = AGENT_SCHEDULE.scheduleFromForm(values);
    if (!row) return '<span class="mgmt-preview-soft">Fill in the date and time it starts from to see when it runs.</span>';
    const sentence = `<strong>${agentEscape(AGENT_SCHEDULE.describeFrequency(row))}</strong>`;
    if (row.freq_type === 64 || row.freq_type === 128) return sentence;
    const runs = AGENT_SCHEDULE.nextRuns(row, now, SCHEDULE_PREVIEW_DATES, undefined, planned);
    if (!runs.length) return `${sentence}<span class="mgmt-preview-warn">It never runs: every date is in the past, or no date matches.</span>`;
    const dates = runs.map(time => `<li>${AGENT_SCHEDULE.SCHEDULE_DAYS[new Date(time).getUTCDay()].slice(0, 3)} ${agentEscape(AGENT_SCHEDULE.scheduleText(time))}</li>`).join('');
    return `${sentence}<span class="mgmt-preview-soft">${values.enabled === '0' ? 'Disabled. Once enabled, it runs next at' : 'Runs next at'}</span><ol>${dates}</ol>`;
}

// === Status badges and job links ============================================
// A report cell that says how a job went is shown as a badge: the colour is only
// a help, the word is always there. Pure, so it can be unit-tested without a page.

const AGENT_OUTCOME_TONES = {
    'failed': 'bad',
    'succeeded': 'good',
    'retry': 'warn',
    'canceled': 'warn',
    'in progress': 'active',
    'running': 'active',
    'queued': 'active',
    'never run': 'muted',
    'no stop recorded': 'warn'
};
const AGENT_OUTCOME_COLUMNS = new Set(['last_outcome', 'status', 'state']);
// A date, a date and time or a duration stays on one line.
const AGENT_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?|\d{2}:\d{2}:\d{2})$/;

// { tone, label } for a cell shown as a badge, null for a plain cell.
function agentBadge(column, value) {
    const text = value === null || value === undefined ? '' : String(value).trim();
    if (!text) return null;
    if (column === 'enabled' || column === 'alert_enabled') return text === 'No' ? { tone: 'warn', label: text } : null;
    if (column === 'failures_24h') return Number(text) > 0 ? { tone: 'bad', label: text } : null;
    if (column === 'status_desc') {
        const tone = { running: 'good', stopped: 'bad' }[text.toLowerCase()];
        return tone ? { tone, label: text } : null;
    }
    if (!AGENT_OUTCOME_COLUMNS.has(column)) return null;
    const tone = AGENT_OUTCOME_TONES[text.toLowerCase()];
    return tone ? { tone, label: text } : null;
}

// What a row of a job report can lead to: reports open and run, scripts are only
// written to a query tab. The name itself leads to the history (the first entry).
function agentJobActions(row) {
    const values = row || {};
    const actions = [
        { id: 'JOB4', label: 'History', title: 'The last runs of this job' },
        { id: 'JOB3', label: 'Steps', title: 'The steps of this job' },
        { id: 'JOB5', label: 'Schedules', title: 'The schedules of this job' },
        { id: 'JOB2', label: 'Details', title: 'The properties, targets and alerts of this job' },
        { id: 'JOB22', label: 'Edit…', title: 'The properties, the steps and the schedules of this job on one screen' },
        { id: 'JOB10', label: 'Start…', title: 'Write the script that starts this job in a new query tab' }
    ];
    if (values.state === 'Running' || values.status === 'In progress') {
        actions.push({ id: 'JOB11', label: 'Stop…', title: 'Write the script that stops this job in a new query tab' });
    }
    if (values.enabled === 'Yes' || values.enabled === 'No') {
        const enable = values.enabled === 'No';
        actions.push({
            id: 'JOB9',
            label: enable ? 'Enable…' : 'Disable…',
            title: 'Write the script that ' + (enable ? 'enables' : 'disables') + ' this job in a new query tab',
            values: { enabled: enable ? '1' : '0' }
        });
    }
    return actions;
}

// === Agent tab manager ======================================================
// The Agent tab is the Management tab with its own catalogue of Agent actions,
// its own elements and its own messages. Everything else (parameter controls,
// server-fed lists, reports, sorting, filtering, copy, CSV, refresh) is reused.
class AgentManager extends AgentBaseManager {
    constructor() {
        const root = document.getElementById('agentTab');
        super({
            root: root || document,
            catalog: AGENT_CATALOG,
            categories: AGENT_CATEGORY_LIST,
            overview: AGENT_OVERVIEW,
            ids: {
                filter: 'agentFilter',
                database: 'agentDatabase',
                engine: 'agentEngine',
                catalog: 'agentCatalog',
                title: 'agentReportTitle',
                note: 'agentReportNote',
                body: 'agentReportBody',
                openQuery: 'agentOpenQueryBtn',
                openCompare: null,
                useLogical: null,
                monitor: null,
                refresh: 'agentRefreshBtn',
                time: 'agentReportTime',
                back: 'agentBackBtn',
                autoRefresh: 'agentAutoRefresh',
                kindFilter: 'agentKindFilter'
            },
            commands: {
                options: 'agentOptions',
                report: 'agentReport',
                script: 'agentScript'
            }
        });
        this.el.body.addEventListener('click', event => this.onBodyClick(event));
        this.el.body.addEventListener('mousemove', event => AGENT_TIMELINE.timelineHover(event));
        this.el.body.addEventListener('mouseout', event => AGENT_TIMELINE.timelineLeave(event));
    }

    layoutHtml(report) {
        if (report.layout === 'timeline') return AGENT_TIMELINE.timelineHtml(report);
        if (this.reportAction !== AGENT_OVERVIEW) return '';
        return '<div class="agent-overview-bar"><button type="button" class="mgmt-btn" data-open-action="JAM3"><i class="codicon codicon-graph"></i> Timeline of the jobs</button>'
            + '<button type="button" class="mgmt-btn" data-open-action="JOB22"><i class="codicon codicon-add"></i> New job…</button></div>';
    }

    openEditor(action, params) {
        if (!this.jobEditor) this.jobEditor = new AGENT_JOB_EDITOR(this);
        this.jobEditor.show(params.jobName);
    }

    onOptionsResult(message) {
        super.onOptionsResult(message);
        if (this.jobEditor) this.jobEditor.onOptions();
    }

    // The script of the job editor failed: what is on screen stays, to be put right.
    onError(message) {
        if (message.action === 'JOB22' && this.shownAction === 'JOB22') this.setNote(message.message, 'error');
        else super.onError(message);
    }

    // The server is another one.
    refreshOptions() {
        super.refreshOptions();
        if (this.jobEditor) this.jobEditor.forget();
    }

    // The job name of a job report leads to the history of the job, with the other
    // reports and scripts of the job under it; the states are badges.
    cellHtml(column, value, row) {
        const links = this.report && this.report.rowLink;
        const name = value === null || value === undefined ? '' : String(value);
        if (links && links.kind === 'job' && links.column === column && name !== '') {
            const [history, ...others] = agentJobActions(row);
            const button = (action, label, className) => '<button type="button" class="mgmt-link ' + className + '" data-job-action="' + action.id
                + '" data-job="' + agentEscape(name) + '"'
                + (action.values ? ' data-values="' + agentEscape(JSON.stringify(action.values)) + '"' : '')
                + ' title="' + agentEscape(action.title) + '">' + agentEscape(label) + '</button>';
            return '<td class="agent-job-cell">' + button(history, name, 'agent-job-name')
                + '<div class="agent-job-actions">' + others.map(action => button(action, action.label, '')).join('') + '</div></td>';
        }
        const badge = agentBadge(column, value);
        if (badge) return '<td><span class="agent-badge agent-badge-' + badge.tone + '">' + agentEscape(badge.label) + '</span></td>';
        if (AGENT_TIMESTAMP.test(name)) return '<td class="agent-nowrap">' + agentEscape(name) + '</td>';
        return super.cellHtml(column, value, row);
    }

    // The action of a row link: its form is filled in and shown on the left, then it runs.
    openAction(actionId, values) {
        if (this.fillAction(actionId, values)) this.run(actionId);
    }

    // The clock of the server, as if it were UTC; the one of this computer until the server has answered.
    serverNow() {
        const entry = this.optionCache.get(this.optionKey('clock', null, ''));
        if (entry && entry.clock) return entry.clock + Date.now() - entry.at;
        return Date.now() - new Date().getTimezoneOffset() * 60000;
    }

    formChanged(actionId) {
        const action = this.actions.get(actionId);
        if (!action || action.preview !== 'schedule') return;
        this.requestOptions([{ key: this.optionKey('clock', null, ''), kind: 'clock' }]);
        const preview = this.rows.get(actionId).querySelector('.mgmt-preview');
        const html = schedulePreviewHtml(this.currentValues(actionId), this.serverNow());
        if (preview.innerHTML !== html) preview.innerHTML = html;
    }

    // The links of the Agent rows are those of the job, under its name.
    rowLinks() {
        return [];
    }

    onBodyClick(event) {
        const opener = event.target.closest('[data-open-action]');
        if (opener) {
            this.openAction(opener.dataset.openAction, opener.dataset.openAction === 'JOB22' ? { jobName: '' } : {});
            return;
        }
        const button = event.target.closest('[data-job-action]');
        if (!button) return;
        const extra = button.dataset.values ? JSON.parse(button.dataset.values) : {};
        this.openAction(button.dataset.jobAction, Object.assign({ jobName: button.dataset.job }, extra));
    }

    // SQL Server Agent is absent on Azure SQL Database; multi-server administration
    // (MSX) is not supported on Azure SQL Managed Instance.
    blockedReason(action) {
        if (this.engineEdition === AGENT_AZURE_SQL_DATABASE) {
            return 'SQL Server Agent is not available on Azure SQL Database.';
        }
        if (this.engineEdition === AGENT_AZURE_SQL_MANAGED_INSTANCE && action.notOnAzureSqlMi) {
            return 'Multi-server administration (MSX) is not supported on Azure SQL Managed Instance.';
        }
        if (this.engineEdition === AGENT_EXPRESS) return 'The Express edition has no SQL Server Agent.';
        return super.blockedReason(action);
    }

    validateAction(action, params) {
        return validateAgentParams(action, params);
    }

    // Every Agent list is server-level: the database selector does not partition the cache.
    optionKey(kind, database, tableName) {
        return kind + '|' + (tableName || '');
    }

    dependsOnHint(def) {
        return def.dependsOn === 'jobName' ? 'Choose a job first.' : 'Choose ' + def.dependsOn + ' first.';
    }

    // The Agent works on msdb and master of the connection: no database is selected for it.
    updateDatabaseLabel() {
        if (!this.el.database) return;
        this.el.database.textContent = 'Server-level actions (msdb)';
        this.el.database.classList.remove('missing');
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        AgentManager,
        validateAgentParams,
        agentBadge,
        agentJobActions,
        schedulePreviewHtml,
        AGENT_AZURE_SQL_DATABASE,
        AGENT_AZURE_SQL_MANAGED_INSTANCE
    };
}
