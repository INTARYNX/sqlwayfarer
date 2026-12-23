'use strict';

const { buildAgentScript } = require('../../database/agentScripts');
const { jobDefinition, buildJobScript } = require('../../database/agentJobEditor');
const AgentReports = require('../../database/agentReports');
const { ENGINE_SQL, describeEngine } = require('../../database/serverVersion');
const { readers: CURRENT } = require('../../database/agentCurrent');
const { readCurrent } = require('../../database/management/current');

// === Agent handler =========================================================
// Reports (database/agentReports.js) are read-only queries on msdb / master
// run on the tab's own connection and rendered in the Agent tab. Scripts are
// only text: they are posted as scriptGenerated (preview false) and land in a
// new query tab. Nothing here runs an Agent action or writes to msdb.

const JOB_CONTEXT_SQL = [
    'SELECT j.job_id, j.name AS job_name, j.enabled, j.description, j.start_step_id,',
    '       SUSER_SNAME(j.owner_sid) AS owner_login_name,',
    '       j.notify_level_eventlog, j.notify_level_email, j.notify_level_netsend, j.notify_level_page,',
    '       oe.name AS notify_email_operator_name,',
    '       onet.name AS notify_netsend_operator_name,',
    '       opg.name AS notify_page_operator_name,',
    '       j.delete_level, c.name AS category_name',
    'FROM msdb.dbo.sysjobs_view j',
    'LEFT JOIN msdb.dbo.syscategories c ON c.category_id = j.category_id',
    'LEFT JOIN msdb.dbo.sysoperators oe ON oe.id = j.notify_email_operator_id',
    'LEFT JOIN msdb.dbo.sysoperators onet ON onet.id = j.notify_netsend_operator_id',
    'LEFT JOIN msdb.dbo.sysoperators opg ON opg.id = j.notify_page_operator_id',
    'WHERE j.name = @jobName'
].join('\n');

const JOB_STEPS_SQL = [
    'SELECT s.step_id, s.step_name, s.subsystem, s.command, s.flags,',
    '       s.cmdexec_success_code, s.on_success_action, s.on_success_step_id,',
    '       s.on_fail_action, s.on_fail_step_id, s.server, s.database_name, s.database_user_name,',
    '       s.retry_attempts, s.retry_interval, s.os_run_priority, s.output_file_name,',
    '       p.name AS proxy_name',
    'FROM msdb.dbo.sysjobsteps s',
    'JOIN msdb.dbo.sysjobs_view j ON j.job_id = s.job_id',
    'LEFT JOIN msdb.dbo.sysproxies p ON p.proxy_id = s.proxy_id',
    'WHERE j.name = @jobName',
    'ORDER BY s.step_id'
].join('\n');

const JOB_SCHEDULES_SQL = [
    'SELECT sch.schedule_id, js.next_run_date, js.next_run_time, sch.name AS schedule_name, sch.enabled, sch.freq_type, sch.freq_interval,',
    '       sch.freq_subday_type, sch.freq_subday_interval, sch.freq_relative_interval,',
    '       sch.freq_recurrence_factor, sch.active_start_date, sch.active_end_date,',
    '       sch.active_start_time, sch.active_end_time,',
    '       SUSER_SNAME(sch.owner_sid) AS owner_login_name,',
    '       (SELECT COUNT(*) FROM msdb.dbo.sysjobschedules users',
    '        WHERE users.schedule_id = sch.schedule_id) AS job_count',
    'FROM msdb.dbo.sysschedules_localserver_view sch',
    'JOIN msdb.dbo.sysjobschedules js ON js.schedule_id = sch.schedule_id',
    'JOIN msdb.dbo.sysjobs_view j ON j.job_id = js.job_id',
    'WHERE j.name = @jobName',
    'ORDER BY sch.name'
].join('\n');

function text(value) {
    return String(value == null ? '' : value).trim();
}

class AgentHandlers {
    constructor(post, { connectionManager, databaseService }) {
        this._post = post;
        this._connectionManager = connectionManager;
        this._databaseService = databaseService;
        this._reports = new AgentReports({ connectionManager, databaseService });
    }

    async handleReport(action, database, params, requestId) {
        try {
            const report = await this._reports.run(action, database || null, params || {});
            this._post({
                command: 'agentReportResult',
                action,
                database: database || null,
                requestId,
                report
            });
        } catch (error) {
            this._post({
                command: 'agentReportResult',
                action,
                database: database || null,
                requestId,
                error: error.message
            });
        }
    }

    async handleScript(action, database, params) {
        try {
            const script = await this._script(action, params || {});
            this._post({
                command: 'scriptGenerated',
                objectName: action,
                scriptType: 'agent',
                script,
                preview: false
            });
        } catch (error) {
            this._post({ command: 'agentError', action, message: error.message });
        }
    }

    // === Option lists for parameter controls ===============================
    // Server-fed lists for the selects of the Agent tab. Every query is
    // read-only metadata on msdb / master through the tab's connection.

    // Each list is posted as soon as it is read, so a select is filled without waiting
    // for the slowest list of the batch.
    async handleOptions(database, requests, requestId) {
        for (const request of requests || []) {
            let result;
            try {
                result = await this._optionLookup(request.kind, request.tableName || null);
            } catch (error) {
                result = { error: error.message };
            }
            this._post({ command: 'agentOptionsResult', requestId, database: database || null, results: { [request.key]: result } });
        }
    }

    _optionRows(rows, label, field) {
        return (rows || []).map(row => {
            const value = row[field || (row.name === undefined ? 'value' : 'name')];
            return { value: String(value), label: label ? label(row) : String(value) };
        });
    }

    async _optionLookup(kind, context) {
        if (kind.startsWith('current:')) return readCurrent(CURRENT, { rows: (database, sql, params) => this._rows(database, sql, params) }, kind.slice(8), null, context);
        const jobName = text(context);
        switch (kind) {
            case 'databases': {
                const rows = await this._rows(null, `
                    SELECT name FROM sys.databases
                    ORDER BY CASE WHEN database_id <= 4 THEN 0 ELSE 1 END, name`);
                return { options: this._optionRows(rows) };
            }
            case 'engine': {
                return describeEngine((await this._rows(null, ENGINE_SQL))[0]);
            }
            // The time of the server, for what is counted from now.
            case 'clock': {
                const rows = await this._rows(null, 'SELECT CONVERT(varchar(19), GETDATE(), 126) AS now');
                return { clock: Date.parse(rows[0].now + 'Z') };
            }
            // What the job editor starts from.
            case 'jobDefinition':
                return { definition: jobDefinition(await this._jobContext(jobName)) };
            case 'logins': {
                const rows = await this._rows(null, `
                    SELECT name FROM sys.server_principals
                    WHERE type IN ('S', 'U', 'G') AND name NOT LIKE '##%'
                    ORDER BY name`);
                return { options: this._optionRows(rows) };
            }
            case 'jobs': {
                const rows = await this._rows(null, 'SELECT name FROM msdb.dbo.sysjobs_view ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            // sp_start_job names the step, the other procedures number it.
            case 'jobStepNames':
            case 'jobSteps': {
                if (!jobName) throw new Error('Select a job first.');
                const rows = await this._rows(null, `
                    SELECT s.step_id, s.step_name
                    FROM msdb.dbo.sysjobsteps s
                    JOIN msdb.dbo.sysjobs_view j ON j.job_id = s.job_id
                    WHERE j.name = @job
                    ORDER BY s.step_id`, { job: jobName });
                return {
                    options: (rows || []).map(row => ({
                        value: String(kind === 'jobStepNames' ? row.step_name : row.step_id),
                        label: row.step_id + ' — ' + row.step_name
                    }))
                };
            }
            case 'operators': {
                const rows = await this._rows(null, 'SELECT name FROM msdb.dbo.sysoperators ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            case 'alerts': {
                const rows = await this._rows(null, 'SELECT name FROM msdb.dbo.sysalerts ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            case 'proxies': {
                const rows = await this._rows(null, 'SELECT name FROM msdb.dbo.sysproxies ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            case 'credentials': {
                const rows = await this._rows(null, "SELECT name FROM master.sys.credentials WHERE name NOT LIKE N'##%' ORDER BY name");
                return { options: this._optionRows(rows) };
            }
            case 'schedules': {
                const rows = await this._rows(null, 'SELECT name FROM msdb.dbo.sysschedules_localserver_view ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            case 'subsystems': {
                const rows = await this._rows(null, 'SELECT subsystem FROM msdb.dbo.syssubsystems ORDER BY subsystem');
                return { options: this._optionRows(rows, row => row.subsystem, 'subsystem') };
            }
            case 'jobCategories': {
                const rows = await this._rows(null, 'SELECT name FROM msdb.dbo.syscategories WHERE category_class = 1 ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            case 'alertCategories': {
                const rows = await this._rows(null, 'SELECT name FROM msdb.dbo.syscategories WHERE category_class = 2 ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            case 'operatorCategories': {
                const rows = await this._rows(null, 'SELECT name FROM msdb.dbo.syscategories WHERE category_class = 3 ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            case 'targetServers': {
                const rows = await this._rows(null, 'SELECT server_name FROM msdb.dbo.systargetservers ORDER BY server_name');
                return { options: this._optionRows(rows, row => row.server_name, 'server_name') };
            }
            case 'targetGroups': {
                const rows = await this._rows(null, 'SELECT name FROM msdb.dbo.systargetservergroups ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            default:
                throw new Error(`Unknown option list '${kind}'.`);
        }
    }

    _rows(database, sql, params) {
        return this._reports.rows(database, sql, params);
    }

    async _jobContext(jobName) {
        const jobs = await this._rows(null, JOB_CONTEXT_SQL, { jobName });
        if (!jobs.length) throw new Error('The job ' + jobName + ' was not found.');
        const steps = await this._rows(null, JOB_STEPS_SQL, { jobName });
        const schedules = await this._rows(null, JOB_SCHEDULES_SQL, { jobName });
        return { job: jobs[0], steps, schedules };
    }

    // === Scripts ============================================================

    async _script(action, params) {
        const p = params || {};
        if (action === 'JOB6') {
            const jobName = text(p.jobName);
            if (!jobName) throw new Error('Source job is required.');
            const context = await this._jobContext(jobName);
            return buildAgentScript(action, null, p, context);
        }
        if (action === 'JOB22') {
            const original = text(p.jobName);
            return buildJobScript(p.design || {}, original ? await this._jobContext(original) : null);
        }
        if (action === 'CRD1') {
            const name = text(p.credentialName);
            if (!name) throw new Error('Credential name is required.');
            const existing = await this._rows(null, 'SELECT name FROM master.sys.credentials WHERE name = @name', { name });
            if (existing.length) throw new Error('A credential named ' + name + ' already exists.');
            return buildAgentScript(action, null, p, {});
        }
        if (action === 'CRD3') {
            const name = text(p.credentialName);
            if (!name) throw new Error('Credential is required.');
            const rows = await this._rows(null, `
                SELECT p.name
                FROM msdb.dbo.sysproxies p
                JOIN master.sys.credentials c ON c.credential_id = p.credential_id
                WHERE c.name = @name
                ORDER BY p.name`, { name });
            const usedByProxies = (rows || []).map(row => row.name);
            return buildAgentScript(action, null, p, { usedByProxies });
        }
        return buildAgentScript(action, null, p, {});
    }
}

module.exports = AgentHandlers;
