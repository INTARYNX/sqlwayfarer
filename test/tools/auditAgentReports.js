'use strict';

// Live read-only audit of the Agent tab: runs every report through the real
// AgentHandlers on a real connection, reads every option list and generates
// every script without executing it. SQL Server Agent metadata in msdb / master
// is never modified: every statement sent to the server passes a read-only guard
// (SELECT / WITH and a short list of read-only msdb / master procedures), and a
// snapshot of the Agent tables is compared before and after the run.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ConnectionManager = require('../../database/ConnectionManager');
const DatabaseService = require('../../database/DatabaseService');
const AgentHandlers = require('../../panels/handlers/AgentHandlers');
const { AGENT_GROUPS } = require('../../webview/agentCatalog');

function connectionConfig() {
	const raw = process.env.SQLWAYFARER_TEST_SQL;
	if (raw) {
		const cfg = JSON.parse(raw);
		const windows = cfg.authType === 'windows';
		return {
			server: cfg.server || 'localhost',
			authType: cfg.authType || (windows || cfg.user || cfg.username ? undefined : 'windows'),
			username: cfg.user || cfg.username,
			password: cfg.password,
			database: cfg.database || 'master',
			encrypt: cfg.options && cfg.options.encrypt !== undefined ? cfg.options.encrypt : !!cfg.encrypt,
			trustServerCertificate: cfg.options && cfg.options.trustServerCertificate !== undefined ? cfg.options.trustServerCertificate : cfg.trustServerCertificate !== false
		};
	}
	return {
		server: process.env.SQLWAYFARER_SERVER || 'localhost',
		authType: 'windows',
		encrypt: false,
		trustServerCertificate: true
	};
}

// === Read-only SQL guard ====================================================
// Comments, string literals and bracketed names are blanked before the check, so
// a keyword inside a literal does not count and nothing can hide after a literal.

function stripSqlNoise(sql) {
	const source = String(sql || '');
	let out = '';
	let i = 0;
	while (i < source.length) {
		const c = source[i];
		const n = source[i + 1];
		if (c === '-' && n === '-') {
			while (i < source.length && source[i] !== '\n') i += 1;
			continue;
		}
		if (c === '/' && n === '*') {
			i += 2;
			while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
			i += 2;
			continue;
		}
		if (c === "'" || ((c === 'N' || c === 'n') && n === "'")) {
			if (c !== "'") i += 1;
			i += 1;
			while (i < source.length) {
				if (source[i] === "'") {
					if (source[i + 1] === "'") { i += 2; continue; }
					i += 1;
					break;
				}
				i += 1;
			}
			out += "''";
			continue;
		}
		if (c === '[') {
			i += 1;
			while (i < source.length) {
				if (source[i] === ']') {
					if (source[i + 1] === ']') { i += 2; continue; }
					i += 1;
					break;
				}
				i += 1;
			}
			out += '[name]';
			continue;
		}
		out += c;
		i += 1;
	}
	return out;
}

const READ_ONLY_PROCS = new Set([
	'sp_get_sqlagent_properties',
	'sp_help_jobhistory',
	'sp_help_jobschedule',
	'sp_help_jobactivity',
	'sp_help_jobstep',
	'sp_help_jobsteplog',
	'sp_help_targetserver',
	'sp_help_proxy',
	'sp_help_alert',
	'sp_help_operator',
	'sp_help_schedule',
	'sp_enum_sqlagent_subsystems',
	'sp_readerrorlog',
	'xp_dirtree'
]);
const WRITE_KEYWORDS = /\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|EXEC|EXECUTE|USE|GRANT|REVOKE|DENY|DBCC|BACKUP|RESTORE|RECONFIGURE|KILL|BULK|WRITETEXT|UPDATETEXT|OPENROWSET|OPENDATASOURCE|OPENQUERY)\b/i;

function assertReadOnly(sql) {
	const statements = stripSqlNoise(sql).split(';').map(item => item.trim()).filter(Boolean);
	if (!statements.length) throw new Error('Read-only guard: empty statement');
	for (const statement of statements) {
		if (/^EXEC(UTE)?\b/i.test(statement)) {
			const match = /^EXEC(?:UTE)?\s+(?:msdb\.dbo\.|master\.dbo\.|master\.sys\.)?(\w+)/i.exec(statement);
			const proc = match ? match[1].toLowerCase() : '';
			if (!READ_ONLY_PROCS.has(proc)) throw new Error('Read-only guard: procedure not allowed: ' + (proc || statement.slice(0, 60)));
			if (proc === 'sp_readerrorlog' && !/,\s*2\b/.test(statement)) {
				throw new Error('Read-only guard: sp_readerrorlog is only allowed on the Agent log (provider 2)');
			}
			continue;
		}
		if (!/^(SELECT|WITH)\b/i.test(statement)) throw new Error('Read-only guard: statement not allowed: ' + statement.slice(0, 80));
		const write = WRITE_KEYWORDS.exec(statement);
		if (write) throw new Error('Read-only guard: write keyword ' + write[1] + ' in a SELECT');
	}
}

// === Discovery and snapshots ================================================

async function snapshot(query) {
	const tables = [
		['jobs', 'SELECT * FROM msdb.dbo.sysjobs ORDER BY job_id'],
		['jobsteps', 'SELECT * FROM msdb.dbo.sysjobsteps ORDER BY job_id, step_id'],
		['jobservers', 'SELECT * FROM msdb.dbo.sysjobservers ORDER BY job_id, server_id'],
		['jobschedules', 'SELECT * FROM msdb.dbo.sysjobschedules ORDER BY job_id, schedule_id'],
		['schedules', 'SELECT * FROM msdb.dbo.sysschedules ORDER BY schedule_id'],
		['operators', 'SELECT * FROM msdb.dbo.sysoperators ORDER BY id'],
		['alerts', 'SELECT * FROM msdb.dbo.sysalerts ORDER BY id'],
		['notifications', 'SELECT * FROM msdb.dbo.sysnotifications ORDER BY alert_id, operator_id'],
		['proxies', 'SELECT * FROM msdb.dbo.sysproxies ORDER BY proxy_id'],
		['proxyLogins', 'SELECT * FROM msdb.dbo.sysproxylogin ORDER BY proxy_id, sid'],
		['proxySubsystems', 'SELECT * FROM msdb.dbo.sysproxysubsystem ORDER BY proxy_id, subsystem_id'],
		['categories', 'SELECT * FROM msdb.dbo.syscategories ORDER BY category_id'],
		['targetServers', 'SELECT * FROM msdb.dbo.systargetservers ORDER BY server_id'],
		['targetGroups', 'SELECT * FROM msdb.dbo.systargetservergroups ORDER BY servergroup_id'],
		['targetGroupMembers', 'SELECT * FROM msdb.dbo.systargetservergroupmembers ORDER BY servergroup_id, server_id'],
		['configurations', "SELECT name, CAST(value AS int) AS value, CAST(value_in_use AS int) AS value_in_use FROM sys.configurations WHERE name IN (N'Agent XPs', N'Database Mail XPs') ORDER BY name"],
		['agentServices', "SELECT servicename, status_desc, startup_type_desc FROM sys.dm_server_services WHERE servicename LIKE N'SQL Server Agent%' OR servicename LIKE N'SQLAgent%' ORDER BY servicename"]
	];
	const out = {};
	for (const [label, sql] of tables) {
		try {
			const rows = (await query(sql)).recordset || [];
			out[label] = crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
		} catch (error) {
			out[label] = 'unreadable: ' + error.message;
		}
	}
	try {
		const rows = (await query('SELECT credential_id, name, credential_identity, create_date, modify_date, target_type, target_id FROM master.sys.credentials ORDER BY credential_id')).recordset || [];
		out.credentials = crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
	} catch (error) {
		out.credentials = 'unreadable: ' + error.message;
	}
	return out;
}

async function discover(query) {
	const first = async (sql, params, fallback) => {
		try {
			const rows = (await query(sql, params || null)).recordset || [];
			return rows[0] ? Object.values(rows[0])[0] : (fallback === undefined ? null : fallback);
		} catch {
			return fallback === undefined ? null : fallback;
		}
	};
	const objects = {
		job: await first('SELECT TOP (1) name FROM msdb.dbo.sysjobs_view ORDER BY name'),
		operator: await first('SELECT TOP (1) name FROM msdb.dbo.sysoperators ORDER BY name'),
		alert: await first('SELECT TOP (1) name FROM msdb.dbo.sysalerts ORDER BY name'),
		proxy: await first('SELECT TOP (1) name FROM msdb.dbo.sysproxies ORDER BY name'),
		schedule: await first('SELECT TOP (1) name FROM msdb.dbo.sysschedules_localserver_view ORDER BY name'),
		credential: await first("SELECT TOP (1) name FROM master.sys.credentials WHERE name NOT LIKE N'##%' ORDER BY name"),
		subsystem: await first("SELECT TOP (1) subsystem FROM msdb.dbo.syssubsystems ORDER BY CASE WHEN subsystem = N'TSQL' THEN 0 ELSE 1 END, subsystem", null, 'TSQL'),
		jobCategory: await first('SELECT TOP (1) name FROM msdb.dbo.syscategories WHERE category_class = 1 ORDER BY name'),
		alertCategory: await first('SELECT TOP (1) name FROM msdb.dbo.syscategories WHERE category_class = 2 ORDER BY name'),
		operatorCategory: await first('SELECT TOP (1) name FROM msdb.dbo.syscategories WHERE category_class = 3 ORDER BY name'),
		targetServer: await first('SELECT TOP (1) server_name FROM msdb.dbo.systargetservers ORDER BY server_name'),
		targetGroup: await first('SELECT TOP (1) name FROM msdb.dbo.systargetservergroups ORDER BY name'),
		login: await first("SELECT TOP (1) name FROM sys.server_principals WHERE type IN ('S', 'U', 'G') AND name NOT LIKE '##%' AND name NOT LIKE 'NT SERVICE%' ORDER BY CASE WHEN type = 'S' THEN 0 ELSE 1 END, name", null, 'sa')
	};
	objects.stepId = null;
	objects.stepName = null;
	if (objects.job) {
		try {
			const rows = (await query('SELECT TOP (1) s.step_id, s.step_name FROM msdb.dbo.sysjobsteps s JOIN msdb.dbo.sysjobs_view j ON j.job_id = s.job_id WHERE j.name = @job ORDER BY s.step_id', { job: objects.job })).recordset || [];
			if (rows[0]) {
				objects.stepId = rows[0].step_id;
				objects.stepName = rows[0].step_name;
			}
		} catch { /* no step */ }
	}
	let name = 'SqlWayfarerAuditCredential';
	let suffix = 0;
	const existing = new Set();
	try {
		for (const row of (await query('SELECT name FROM master.sys.credentials')).recordset || []) existing.add(String(row.name).toLowerCase());
	} catch { /* unreadable */ }
	while (existing.has(name.toLowerCase())) {
		suffix += 1;
		name = 'SqlWayfarerAuditCredential' + suffix;
	}
	objects.newCredential = name;
	return objects;
}

function reportParams(action, objects) {
	const needsJob = ['JOB2', 'JOB3', 'JOB4', 'JOB5', 'JOB17'];
	if (needsJob.includes(action) && !objects.job) return null;
	switch (action) {
		case 'JOB1': return { top: '100' };
		case 'JOB2':
		case 'JOB3':
		case 'JOB5': return { jobName: objects.job };
		case 'JOB4': return { jobName: objects.job, status: 'ALL', top: '100', hours: '0' };
		case 'JOB17': return { jobName: objects.job, stepId: objects.stepId == null ? '' : String(objects.stepId) };
		case 'OP2': return objects.operator ? { operatorName: objects.operator } : null;
		case 'AL2': return objects.alert ? { alertName: objects.alert } : null;
		case 'LOG2': return { log: '0', hours: '0', search: '' };
		default: return {};
	}
}

function scriptParams(action, objects) {
	if (action === 'JOB6' && !objects.job) return null;
	const job = objects.job || 'AuditJob';
	const stepId = objects.stepId == null ? 1 : objects.stepId;
	const schedule = objects.schedule || 'AuditSchedule';
	const operator = objects.operator || 'Audit operator';
	const alert = objects.alert || 'Audit alert';
	const proxy = objects.proxy || 'Audit proxy';
	const credential = objects.credential || objects.newCredential;
	const group = objects.targetGroup || 'Audit group';
	const server = objects.targetServer || 'TSX01';
	const category = objects.jobCategory || '';
	switch (action) {
		case 'SVC2': return { autoStart: '1', jobhistoryMaxRows: '1000', errorloggingLevel: '3' };
		case 'SVC3': return { enabled: '1' };
		case 'SVC4': return { action: 'START', serviceName: 'SQLSERVERAGENT' };
		case 'JOB6': return { jobName: objects.job, newJobName: objects.job + '_copy' };
		case 'JOB7': return {
			newJobName: 'Audit new job', enabled: '1', description: 'Audit job', ownerLoginName: objects.login,
			categoryName: category, stepName: 'Step 1', subsystem: objects.subsystem || 'TSQL', databaseName: 'master',
			command: 'SELECT 1;', onSuccessAction: '1', onSuccessStepId: '', onFailAction: '2', onFailStepId: '',
			retryAttempts: '0', retryInterval: '1', outputFile: '', proxyName: ''
		};
		case 'JOB8': return { jobName: job, newName: '', description: 'Updated by audit', categoryName: '', ownerLoginName: '', enabled: '' };
		case 'JOB9': return { jobName: job, enabled: '0' };
		case 'JOB10': return { jobName: job, stepName: objects.stepName || '' };
		case 'JOB11': return { jobName: job };
		case 'JOB12': return { jobName: job, deleteHistory: '1', deleteUnusedSchedule: '1' };
		case 'JOB13': return {
			jobName: job, stepName: 'Audit step', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;',
			onSuccessAction: '1', onSuccessStepId: '', onFailAction: '2', onFailStepId: '',
			retryAttempts: '0', retryInterval: '1', outputFile: '', proxyName: ''
		};
		case 'JOB14': return {
			jobName: job, stepId: String(stepId), stepName: 'Audit step renamed', subsystem: 'TSQL', databaseName: 'master',
			command: 'SELECT 1;', onSuccessAction: '1', onSuccessStepId: '', onFailAction: '2', onFailStepId: '',
			retryAttempts: '0', retryInterval: '1', outputFile: '', proxyName: ''
		};
		case 'JOB15': return { jobName: job, stepId: String(stepId) };
		case 'JOB16': return { jobName: job, notifyLevelEventlog: '1', notifyLevelEmail: '0', notifyLevelPage: '0', notifyLevelNetsend: '0', deleteLevel: '0' };
		case 'JOB18': return { jobName: job, scheduleName: schedule };
		case 'JOB19': return { jobName: job, scheduleName: schedule };
		case 'JOB20': return { jobName: job, oldestDate: '2026-01-01T00:00:00' };
		case 'JOB21': return { jobName: job, operation: 'APPLY', serverName: '', targetGroup: group, targetServers: '' };
		case 'OP3': return {
			operatorName: 'Audit operator', enabled: '1', emailAddress: 'audit@example.com', pagerAddress: '',
			pagerDays: '127', pagerStart: '2026-01-01T00:00:00', pagerEnd: '2026-01-01T23:59:59',
			netsendAddress: '', categoryName: objects.operatorCategory || ''
		};
		case 'OP4': return { operatorName: operator, newName: 'Audit operator renamed', enabled: '1', emailAddress: 'audit2@example.com', pagerAddress: '', pagerDays: '', pagerStart: '', pagerEnd: '', netsendAddress: '', categoryName: '' };
		case 'OP5': return { operatorName: operator, reassignTo: '' };
		case 'OP6': return { operatorName: operator, subject: 'Audit test', body: 'Test message from the audit.', profileName: '', fileAttachments: '' };
		case 'AL3': return {
			alertName: 'Audit alert', alertType: 'SQL', severity: '16', messageId: '', performanceCondition: '',
			wmiNamespace: '', wmiQuery: '', enabled: '1', delayBetweenResponses: '60', includeEventDescriptionIn: '7',
			notificationMessage: 'Audit alert', databaseName: 'master', eventDescriptionKeyword: '', jobName: '',
			raiseSnmpTrap: '0', categoryName: objects.alertCategory || '', operatorName: '', notificationMethod: '1'
		};
		case 'AL4': return { alertName: alert, enabled: '0' };
		case 'AL5': return {
			alertName: alert, newName: 'Audit alert renamed', alertType: 'SQL', severity: '', messageId: '',
			performanceCondition: '', wmiNamespace: '', wmiQuery: '', enabled: '1', delayBetweenResponses: '',
			includeEventDescriptionIn: '', notificationMessage: '', databaseName: '', eventDescriptionKeyword: '',
			jobName: '', raiseSnmpTrap: '', categoryName: ''
		};
		case 'AL6': return { alertName: alert };
		case 'AL7': return { alertName: alert, operatorName: operator, method: '1' };
		case 'AL8': return { alertName: alert, operatorName: operator };
		case 'PRX3': return { proxyName: 'Audit proxy', enabled: '1', description: 'Audit proxy', credentialName: objects.credential || '' };
		case 'PRX4': return { proxyName: proxy, newName: 'Audit proxy renamed', enabled: '1', description: 'Changed by audit', credentialName: '' };
		case 'PRX5': return { proxyName: proxy };
		case 'PRX6': return { proxyName: proxy, action: 'GRANT', principalType: 'LOGIN', loginName: objects.login, fixedServerRole: '', msdbRole: '' };
		case 'PRX7': return { proxyName: proxy, action: 'GRANT', subsystem: objects.subsystem || 'TSQL' };
		case 'CRD1': return { credentialName: objects.newCredential, credentialIdentity: 'CONTOSO\\svc_agent' };
		case 'CRD2': return { credentialName: credential, credentialIdentity: 'CONTOSO\\svc_agent2' };
		case 'CRD3': return { credentialName: credential };
		case 'LOG3': return {};
		case 'CAT2': return { action: 'ADD', categoryClass: 'JOB', categoryType: 'LOCAL', categoryName: '', newName: 'Audit category' };
		case 'SCH2': return {
			scheduleName: 'Audit schedule', jobName: '', enabled: '1', freqType: '4', freqInterval: '1',
			freqSubdayType: '1', freqSubdayInterval: '0', freqRelativeInterval: '', freqRecurrenceFactor: '',
			activeStart: '2026-01-01T02:00:00', activeEnd: '2026-01-01T03:00:00', ownerLoginName: ''
		};
		case 'SCH3': return { scheduleName: schedule, enabled: '0' };
		case 'SCH4': return {
			scheduleName: schedule, newName: 'Audit schedule renamed', enabled: '1', freqType: '4', freqInterval: '1',
			freqSubdayType: '1', freqSubdayInterval: '0', freqRelativeInterval: '', freqRecurrenceFactor: '',
			activeStart: '2026-01-01T02:00:00', activeEnd: '2026-01-01T03:00:00', ownerLoginName: ''
		};
		case 'SCH5': return { scheduleName: schedule, forceDelete: '1' };
		case 'MSX2': return { msxServerName: 'MSX01', location: 'Audit lab' };
		case 'MSX3': return { forcedDefection: '1' };
		case 'MSX4': return { credentialName: credential };
		case 'MSX5': return { action: 'ADD', targetGroup: '', groupName: 'Audit group', newName: '' };
		case 'MSX6': return { action: 'ADD', groupName: group, targetServer: server };
		case 'MSX7': return { jobName: job, operation: 'APPLY', targetGroup: group, targetServers: '' };
		case 'MSX8': return { targetServer: server };
		case 'MSX9': return { targetServer: server, clearDownloadlist: '1', postDefection: '1' };
		default: return {};
	}
}

async function main() {
	const helper = path.resolve(__dirname, '../../helper/SqlWayfarerSspi.exe');
	const config = connectionConfig();
	const storage = { getConnectionPassword: async () => null };
	const connectionManager = new ConnectionManager(storage, null, fs.existsSync(helper) ? helper : null);
	const databaseService = new DatabaseService(connectionManager);
	const posts = [];
	const handlers = new AgentHandlers(message => posts.push(message), { connectionManager, databaseService });

	await connectionManager.connect(config);
	try {
		const rawQuery = connectionManager.executeQuery.bind(connectionManager);
		const rawQueryInDatabase = connectionManager.executeQueryInDatabase.bind(connectionManager);
		let guardedStatements = 0;
		connectionManager.executeQuery = async (sql, params) => {
			assertReadOnly(sql);
			guardedStatements += 1;
			return rawQuery(sql, params);
		};
		connectionManager.executeQueryInDatabase = async (database, sql, params) => {
			assertReadOnly(sql);
			guardedStatements += 1;
			return rawQueryInDatabase(database, sql, params);
		};
		const raw = (sql, params) => rawQuery(sql, params || null);

		const objects = await discover(raw);
		console.log('Connected: server=' + (config.server || '?') + ' auth=' + (config.authType || 'windows'));
		console.log('Objects: ' + JSON.stringify(objects));
		const before = await snapshot(raw);

		// === Option lists ====================================================
		const optionKinds = ['databases', 'engine', 'logins', 'jobs', 'operators', 'alerts', 'proxies', 'credentials',
			'schedules', 'subsystems', 'jobCategories', 'alertCategories', 'operatorCategories', 'targetServers', 'targetGroups'];
		const optionRequests = optionKinds.map(kind => ({ key: kind + '|', kind, tableName: null }));
		if (objects.job) optionRequests.push({ key: 'jobSteps|' + objects.job, kind: 'jobSteps', tableName: objects.job });
		posts.length = 0;
		await handlers.handleOptions(null, optionRequests, 'audit-options');
		const optionResults = {};
		for (const message of posts) {
			if (message.command === 'agentOptionsResult') Object.assign(optionResults, message.results || {});
		}
		let optionErrors = 0;
		for (const request of optionRequests) {
			const result = optionResults[request.key];
			if (!result || result.error) {
				optionErrors += 1;
				console.log('ERROR options ' + request.kind + ' - ' + (result ? result.error : 'no answer'));
			} else if (result.engineEdition !== undefined) {
				console.log('OK    options ' + request.kind + ' - engineEdition=' + result.engineEdition);
			} else {
				console.log('OK    options ' + request.kind + (request.tableName ? ' [' + request.tableName + ']' : '') + ' - ' + (result.options || []).length + ' entries');
			}
		}
		console.log('SUMMARY options: ' + (optionRequests.length - optionErrors) + ' ok / ' + optionRequests.length);

		// === Reports and scripts ============================================
		const actions = AGENT_GROUPS.flatMap(group => group.actions.map(action => ({ ...action, group: group.label })));
		const results = [];
		for (const action of actions) {
			if (action.kind === 'report') {
				const params = reportParams(action.id, objects);
				if (params === null) {
					results.push({ id: action.id, kind: 'report', status: 'skipped', detail: 'missing precondition (existing job, operator or alert)' });
					console.log('SKIP  report ' + action.id + ' - missing precondition');
					continue;
				}
				posts.length = 0;
				await handlers.handleReport(action.id, null, params, 'audit-' + action.id);
				const message = posts[0] || {};
				if (message.error) {
					results.push({ id: action.id, kind: 'report', status: 'error', detail: message.error, params });
					console.log('ERROR report ' + action.id + ' - ' + message.error);
				} else if (message.report) {
					const sections = message.report.sections || [];
					const rows = sections.reduce((total, part) => total + (part.rows || []).length, 0);
					const detail = sections.map(part => part.title + ':' + (part.rows || []).length).join(', ');
					results.push({ id: action.id, kind: 'report', status: 'ok', detail, rows, params });
					console.log('OK    report ' + action.id + ' - ' + detail + ' (' + rows + ' rows)');
				} else {
					results.push({ id: action.id, kind: 'report', status: 'error', detail: 'no answer: ' + JSON.stringify(message), params });
					console.log('ERROR report ' + action.id + ' - no answer');
				}
			} else {
				const params = scriptParams(action.id, objects);
				if (params === null) {
					results.push({ id: action.id, kind: 'script', status: 'skipped', detail: 'missing precondition (existing job)' });
					console.log('SKIP  script ' + action.id + ' - missing precondition');
					continue;
				}
				posts.length = 0;
				await handlers.handleScript(action.id, null, params);
				const message = posts[0] || {};
				if (message.command === 'scriptGenerated' && typeof message.script === 'string' && message.script.length > 0) {
					results.push({ id: action.id, kind: 'script', status: 'ok', detail: message.script.length + ' chars', scriptType: message.scriptType || null, params });
					console.log('OK    script ' + action.id + ' - ' + message.script.length + ' chars');
				} else if (message.command === 'agentError') {
					results.push({ id: action.id, kind: 'script', status: 'error', detail: message.message, params });
					console.log('ERROR script ' + action.id + ' - ' + message.message);
				} else {
					results.push({ id: action.id, kind: 'script', status: 'error', detail: 'unexpected: ' + JSON.stringify(message), params });
					console.log('ERROR script ' + action.id + ' - unexpected ' + JSON.stringify(message));
				}
			}
		}

		// === No mutation proof ===============================================
		const after = await snapshot(raw);
		const changed = Object.keys(before).filter(key => before[key] !== after[key]);
		if (changed.length) {
			console.log('MUTATION DETECTED: ' + changed.join(', '));
			results.push({ id: 'snapshot', kind: 'audit', status: 'error', detail: 'Agent metadata changed: ' + changed.join(', ') });
		} else {
			console.log('SNAPSHOT unchanged: ' + Object.keys(before).length + ' Agent metadata sources identical before and after');
			results.push({ id: 'snapshot', kind: 'audit', status: 'ok', detail: Object.keys(before).length + ' sources identical' });
		}
		console.log('Guard: ' + guardedStatements + ' read-only statements checked');

		const reports = results.filter(item => item.kind === 'report');
		const scripts = results.filter(item => item.kind === 'script');
		console.log('SUMMARY reports: ok=' + reports.filter(item => item.status === 'ok').length + ' error=' + reports.filter(item => item.status === 'error').length + ' skipped=' + reports.filter(item => item.status === 'skipped').length + ' / ' + reports.length);
		console.log('SUMMARY scripts: ok=' + scripts.filter(item => item.status === 'ok').length + ' error=' + scripts.filter(item => item.status === 'error').length + ' skipped=' + scripts.filter(item => item.status === 'skipped').length + ' / ' + scripts.length);
		const out = process.env.SQLWAYFARER_AUDIT_JSON;
		if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));
		if (results.some(item => item.status === 'error')) process.exitCode = 2;
	} finally {
		await connectionManager.dispose();
	}
}

main().catch(error => {
	console.error('FATAL', error && error.stack ? error.stack : error);
	process.exitCode = 1;
});
