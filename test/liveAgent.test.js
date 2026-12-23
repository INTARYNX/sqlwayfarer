const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const AgentHandlers = require('../panels/handlers/AgentHandlers');
const { AGENT_GROUPS } = require('../webview/agentCatalog');
const { validateAgentParams } = require('../webview/agentManager');
const { LiveTab, liveStorage, rowsOf } = require('./support/liveTabs');

// === Live: every action of the Agent tab on a real server ==================
//
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). The scripts are really run,
// on jobs, operators, alerts... of their own (WayfarerLive*), removed at the end.
// What changes the server itself (service, Agent properties, MSX) is only parsed.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const P = 'WayfarerLive';
const JOB = `${P} job's`;
const COPY = `${P} copy`;
const START = '2026-01-01T02:00:00';

suite('live SQL Server: the Agent tab', function () {
	this.timeout(120000);
	let manager;
	let tab;
	let agentRunning;

	const cleanup = () => tab.query(`
		DECLARE @n sysname, @id uniqueidentifier, @s int;
		WHILE EXISTS (SELECT 1 FROM msdb.dbo.sysalerts WHERE name LIKE '${P}%') BEGIN SELECT TOP (1) @n = name FROM msdb.dbo.sysalerts WHERE name LIKE '${P}%'; EXEC msdb.dbo.sp_delete_alert @name = @n; END;
		WHILE EXISTS (SELECT 1 FROM msdb.dbo.sysjobs WHERE name LIKE '${P}%') BEGIN SELECT TOP (1) @id = job_id FROM msdb.dbo.sysjobs WHERE name LIKE '${P}%'; EXEC msdb.dbo.sp_delete_job @job_id = @id; END;
		WHILE EXISTS (SELECT 1 FROM msdb.dbo.sysschedules WHERE name LIKE '${P}%') BEGIN SELECT TOP (1) @s = schedule_id FROM msdb.dbo.sysschedules WHERE name LIKE '${P}%'; EXEC msdb.dbo.sp_delete_schedule @schedule_id = @s, @force_delete = 1; END;
		WHILE EXISTS (SELECT 1 FROM msdb.dbo.sysoperators WHERE name LIKE '${P}%') BEGIN SELECT TOP (1) @n = name FROM msdb.dbo.sysoperators WHERE name LIKE '${P}%'; EXEC msdb.dbo.sp_delete_operator @name = @n; END;
		WHILE EXISTS (SELECT 1 FROM msdb.dbo.sysproxies WHERE name LIKE '${P}%') BEGIN SELECT TOP (1) @n = name FROM msdb.dbo.sysproxies WHERE name LIKE '${P}%'; EXEC msdb.dbo.sp_delete_proxy @proxy_name = @n; END;
		IF EXISTS (SELECT 1 FROM sys.credentials WHERE name = '${P}Credential') DROP CREDENTIAL ${P}Credential;
		DELETE FROM msdb.dbo.syscategories WHERE name LIKE '${P}%';
		DELETE FROM msdb.dbo.systargetservergroups WHERE name LIKE '${P}%';`);
	const one = async text => Object.values((await tab.query(text))[0] || { none: undefined })[0];
	const job = column => one(`SELECT ${column} FROM msdb.dbo.sysjobs WHERE name = N'${JOB.replace(/'/g, "''")}'`);

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager(liveStorage(live));
		await manager.connectWithSaved('live');
		tab = new LiveTab({
			prefix: 'agent', catalog: AGENT_GROUPS, live, validate: validateAgentParams,
			createHandlers: post => new AgentHandlers(post, { connectionManager: manager, databaseService: new DatabaseService(manager) })
		});
		await tab.open();
		await cleanup();
		// Its own session: on Linux it is not a service of its own.
		agentRunning = (await one("SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE program_name LIKE 'SQLAgent%'")) > 0;
	});
	suiteTeardown(async () => {
		if (tab) { try { await cleanup(); } finally { await tab.close(); } }
		if (manager) await manager.dispose();
	});

	test('a category is added, renamed and used', async () => {
		await tab.run('CAT2', { action: 'ADD', newName: `${P} cat` });
		await tab.run('CAT2', { action: 'RENAME', categoryName: `${P} cat`, newName: `${P} category` });
		await tab.run('CAT2', { action: 'ADD', categoryClass: 'OPERATOR', categoryType: 'NONE', newName: `${P} op category` });
		await tab.run('CAT2', { action: 'DELETE', categoryClass: 'OPERATOR', categoryName: `${P} op category` });
		assert.ok(rowsOf(await tab.report('CAT1'), 'Categories').length > 0);
	});

	test('a new job has a target server, so it can run', async () => {
		await tab.run('JOB7', { newJobName: JOB, description: 'live test', categoryName: `${P} category`, stepName: "Step o'ne", command: "SELECT 'one';" });
		assert.strictEqual(await one(`SELECT COUNT(*) FROM msdb.dbo.sysjobservers s JOIN msdb.dbo.sysjobs j ON j.job_id = s.job_id WHERE j.name = N'${JOB.replace(/'/g, "''")}' AND s.server_id = 0`), 1);
	});

	test('its steps are added, changed and deleted', async () => {
		await tab.run('JOB13', { jobName: JOB, stepName: 'Step two', command: 'SELECT 2;', databaseName: 'master', retryAttempts: '2' });
		await tab.run('JOB13', { jobName: JOB, stepName: 'Step three', command: "WAITFOR DELAY '00:00:20';" });
		await tab.run('JOB14', { jobName: JOB, stepId: 'Step two', stepName: 'Step 2', command: 'SELECT 22;', onSuccessAction: '3' });
		await tab.run('JOB14', { jobName: JOB, stepId: "Step o'ne", command: 'SELECT 1;', onSuccessAction: '4', onSuccessStepId: '2' });
		const rows = rowsOf(await tab.report('JOB3', { jobName: JOB }), 'Steps');
		assert.strictEqual(rows.length, 3);
	});

	test('its properties, state and notifications are changed', async () => {
		await tab.run('OP3', { operatorName: `${P} operator`, emailAddress: 'dba@example.com', pagerStart: '2026-01-01T08:00:00', pagerEnd: '2026-01-01T18:00:00' });
		await tab.run('OP4', { operatorName: `${P} operator`, newName: `${P} dba`, pagerDays: '62' });
		await tab.run('JOB8', { jobName: JOB, description: 'changed', enabled: '0' });
		assert.strictEqual(await job('description'), 'changed');
		await tab.run('JOB9', { jobName: JOB, enabled: '1' });
		assert.strictEqual(await job('enabled'), 1);
		await tab.run('JOB16', { jobName: JOB, notifyLevelEmail: '2', notifyEmailOperatorName: `${P} dba` });
		assert.strictEqual(await job('notify_level_email'), 2);
	});

	test('schedules are created, changed, attached and detached', async () => {
		const name = `${P} schedule`;
		await tab.run('SCH2', { scheduleName: name, activeStart: START, jobName: JOB });
		await tab.run('SCH4', { scheduleName: name, freqType: '8', freqInterval: '62', freqSubdayType: '4', freqSubdayInterval: '15', activeStart: START, activeEnd: '2030-01-01T23:00:00' });
		await tab.run('SCH4', { scheduleName: name, freqType: '32', freqInterval: '9', freqRelativeInterval: '16', activeStart: START });
		await tab.run('SCH4', { scheduleName: name, freqType: '16', freqInterval: '1', activeStart: START });
		await tab.run('SCH4', { scheduleName: name, freqType: '1', activeStart: '2030-01-01T02:00:00' });
		await tab.run('SCH4', { scheduleName: name, freqType: '64', activeStart: START });
		await tab.run('SCH3', { scheduleName: name, enabled: '0' });
		await tab.run('JOB19', { jobName: JOB, scheduleName: name });
		await tab.run('JOB18', { jobName: JOB, scheduleName: name });
		assert.strictEqual(rowsOf(await tab.report('JOB5', { jobName: JOB }), 'Schedules').length, 1);
		assert.ok((await tab.report('SCH1')).sections[0].rows.some(row => Object.values(row).includes(name)));
	});

	test('the forms start from the current settings, which can be written back', async () => {
		const properties = await tab.writeBack('JOB8', { jobName: JOB });
		assert.strictEqual(properties.enabled, String(Number(await job('enabled'))));
		await tab.writeBack('JOB16', { jobName: JOB });
		await tab.writeBack('JOB9', { jobName: JOB });
		const step = (await tab.query(`SELECT TOP (1) s.step_id, s.command FROM msdb.dbo.sysjobsteps s JOIN msdb.dbo.sysjobs j ON j.job_id = s.job_id WHERE j.name = N'${JOB.replace(/'/g, "''")}' ORDER BY s.step_id`))[0];
		assert.strictEqual((await tab.current('JOB14', { jobName: JOB, stepId: String(step.step_id) })).command, step.command);
		const scheduleName = await one(`SELECT TOP (1) name FROM msdb.dbo.sysschedules WHERE name LIKE '${P}%'`);
		if (scheduleName) {
			assert.match((await tab.writeBack('SCH4', { scheduleName })).activeStart, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
			await tab.writeBack('SCH3', { scheduleName });
		}
		await tab.current('SVC2');
		for (const [id, name] of [['OP4', 'operatorName'], ['AL5', 'alertName'], ['AL4', 'alertName'], ['PRX4', 'proxyName'], ['CRD2', 'credentialName']]) await tab.current(id, { [name]: 'Nothing' });
	});

	test('the copy of a job keeps its steps, its schedule and a target server', async () => {
		await tab.run('JOB6', { jobName: JOB, newJobName: COPY });
		assert.strictEqual(await one(`SELECT COUNT(*) FROM msdb.dbo.sysjobsteps s JOIN msdb.dbo.sysjobs j ON j.job_id = s.job_id WHERE j.name = '${COPY}'`), 3);
		assert.strictEqual(await one(`SELECT COUNT(*) FROM msdb.dbo.sysjobservers s JOIN msdb.dbo.sysjobs j ON j.job_id = s.job_id WHERE j.name = '${COPY}'`), 1);
		assert.strictEqual(await one(`SELECT COUNT(*) FROM msdb.dbo.sysjobschedules s JOIN msdb.dbo.sysjobs j ON j.job_id = s.job_id WHERE j.name = '${COPY}'`), 1);
	});

	test('a job starts at the step that was chosen, shows as running, and stops', async function () {
		await tab.script('JOB10', { jobName: JOB, stepName: 'Step three' });
		await tab.script('JOB11', { jobName: JOB });
		if (!agentRunning) return this.skip();
		await tab.run('JOB10', { jobName: JOB, stepName: 'Step three' });
		const stateOf = async (id, title) => (rowsOf(await tab.report(id), title).find(row => row.job_name === JOB) || {}).state;
		let state;
		for (let i = 0; i < 40 && state !== 'Running'; i++) {
			await new Promise(resolve => setTimeout(resolve, 250));
			state = await stateOf('JOB1', 'Jobs');
		}
		assert.strictEqual(state, 'Running', 'the overview shows the job running');
		assert.strictEqual(await stateOf('JAM1', 'Jobs'), 'Running', 'the activity monitor too');
		const lane = async () => (await tab.report('JAM3')).timeline.lanes.find(item => item.job === JOB);
		assert.strictEqual((await lane()).runs.at(-1).status, 'In progress', 'and the timeline');
		await tab.run('JOB11', { jobName: JOB });
		for (let i = 0; i < 40 && state === 'Running'; i++) {
			await new Promise(resolve => setTimeout(resolve, 250));
			state = await stateOf('JAM1', 'Jobs');
		}
		assert.strictEqual(state, 'Idle', 'and stopped after the stop');
		const history = (await tab.report('JOB4', { jobName: JOB })).sections[0].rows;
		assert.ok(history.length > 0, 'the run is in the history');
		assert.strictEqual((await lane()).runs.at(-1).status, 'Canceled', 'the timeline shows how it ended');
	});

	test('alerts and their notifications', async () => {
		await tab.run('AL3', { alertName: `${P} severity`, severity: '19', jobName: JOB, operatorName: `${P} dba`, databaseName: 'master' });
		await tab.run('AL3', { alertName: `${P} message`, messageId: '1205', notificationMessage: "It's a deadlock" });
		await tab.run('AL3', { alertName: `${P} perf`, alertType: 'PERFORMANCE', performanceCondition: 'General Statistics|User Connections||>|30000' });
		await tab.run('AL4', { alertName: `${P} severity`, enabled: '0' });
		await tab.run('AL5', { alertName: `${P} message`, newName: `${P} deadlock`, delayBetweenResponses: '10' });
		await tab.run('AL8', { alertName: `${P} severity`, operatorName: `${P} dba` });
		await tab.run('AL7', { alertName: `${P} severity`, operatorName: `${P} dba`, method: '1' });
		await tab.report('AL1');
		await tab.report('AL2', { alertName: `${P} severity` });
		await tab.report('OP1');
		await tab.report('OP2', { operatorName: `${P} dba` });
		await tab.report('JOB2', { jobName: JOB });
		await tab.run('AL6', { alertName: `${P} severity` });
	});

	test('credentials and proxies', async () => {
		const secret = text => text.replace('<REPLACE_WITH_SECRET>', 'x');
		await tab.run('CRD1', { credentialName: `${P}Credential`, credentialIdentity: 'nobody' }, null, secret);
		await tab.run('CRD2', { credentialName: `${P}Credential`, credentialIdentity: 'somebody' }, null, secret);
		await tab.check('PRX3', { proxyName: `${P} proxy`, credentialName: `${P}Credential` });
		// sp_add_proxy checks that the identity is a Windows account: the row is put in place by hand.
		await tab.query(`INSERT INTO msdb.dbo.sysproxies (name, credential_id, enabled, user_sid, credential_date_created) SELECT N'${P} proxy', credential_id, 1, 0x01, create_date FROM sys.credentials WHERE name = '${P}Credential'`);
		await tab.check('PRX4', { proxyName: `${P} proxy`, description: 'changed', enabled: '0' });
		// Linux has fewer of them.
		const subsystem = (await tab.options('subsystems')).find(option => option.value !== 'TSQL').value;
		await tab.check('PRX7', { proxyName: `${P} proxy`, action: 'GRANT', subsystem });
		await tab.run('PRX6', { proxyName: `${P} proxy`, principalType: 'MSDB_ROLE', msdbRole: 'SQLAgentUserRole' });
		await tab.run('PRX6', { proxyName: `${P} proxy`, action: 'REVOKE', principalType: 'MSDB_ROLE', msdbRole: 'SQLAgentUserRole' });
		await tab.check('PRX6', { proxyName: `${P} proxy`, principalType: 'FIXED_SERVER_ROLE', fixedServerRole: 'sysadmin' });
		await tab.check('PRX6', { proxyName: `${P} proxy`, loginName: 'sa' });
		await tab.check('PRX7', { proxyName: `${P} proxy`, action: 'REVOKE', subsystem });
		await tab.report('PRX1');
		await tab.report('PRX2');
		await tab.run('PRX5', { proxyName: `${P} proxy` });
		await tab.run('CRD3', { credentialName: `${P}Credential` });
	});

	test('targets and server groups', async () => {
		await tab.run('JOB21', { jobName: COPY, operation: 'DELETE' });
		await tab.run('JOB21', { jobName: COPY, operation: 'ADD' });
		await tab.run('MSX5', { action: 'ADD', groupName: `${P} group` });
		await tab.run('MSX5', { action: 'RENAME', targetGroup: `${P} group`, newName: `${P} servers` });
		await tab.check('JOB21', { jobName: COPY, operation: 'APPLY', targetGroup: `${P} servers` });
		await tab.check('JOB21', { jobName: COPY, operation: 'REMOVE', targetServers: 'SRV1' });
		await tab.check('MSX7', { jobName: COPY, targetGroup: `${P} servers` });
		await tab.run('MSX5', { action: 'DELETE', targetGroup: `${P} servers` });
		await tab.report('MSX1');
	});

	test('what changes the server itself parses and calls what exists', async () => {
		await tab.check('SVC2', { autoStart: '1', sqlserverRestart: '1', jobhistoryMaxRows: '1000', jobhistoryMaxRowsPerJob: '100', errorloggingLevel: '3', errorlogFile: 'SQLAGENT.OUT', monitorAutostart: '1', jobShutdownTimeout: '15', useDatabasemail: '1', databasemailProfile: 'x', emailProfile: 'x', sysadminOnly: '0' });
		await tab.check('SVC3', { enabled: '1' });
		await tab.check('SVC4', { action: 'RESTART' });
		await tab.check('LOG3');
		await tab.check('OP6', { operatorName: `${P} dba`, profileName: 'x', fileAttachments: 'C:\\x.txt' });
		await tab.check('MSX2', { msxServerName: 'MSX01', location: 'here' });
		await tab.check('MSX3');
	});

	test('the reports of the service, the activity and the logs', async function () {
		await tab.report('SVC1');
		await tab.report('JAM2');
		for (const hours of ['6', '168']) assert.strictEqual((await tab.report('JAM3', { hours })).layout, 'timeline');
		await tab.report('JOB17', { jobName: JOB });
		if (!agentRunning) { tab.used.add('LOG1'); tab.used.add('LOG2'); return this.skip(); }
		assert.ok((await tab.report('LOG1')).sections[0].rows.length > 0);
		await tab.report('LOG2', { hours: '0' });
	});

	test('the history is purged and everything is deleted', async () => {
		await tab.run('JOB20', { jobName: JOB, oldestDate: START });
		await tab.run('JOB20', { jobName: JOB });
		await tab.run('JOB15', { jobName: JOB, stepId: 'Step three' });
		await tab.run('JOB12', { jobName: COPY });
		await tab.run('JOB12', { jobName: JOB, deleteUnusedSchedule: '0' });
		await tab.run('SCH5', { scheduleName: `${P} schedule` });
		await tab.run('OP5', { operatorName: `${P} dba` });
		await tab.run('CAT2', { action: 'DELETE', categoryName: `${P} category` });
		assert.strictEqual(await one(`SELECT COUNT(*) FROM msdb.dbo.sysjobs WHERE name LIKE '${P}%'`), 0);
	});

	test('every action of the catalogue was driven', () => {
		// These need a master server and an enlisted target server: their scripts are unit-tested.
		// JOB22, the job editor, has its own suite: test/liveAgentJobEditor.test.js.
		tab.assertCovered(['report', 'script'], ['JOB22', 'MSX4', 'MSX6', 'MSX8', 'MSX9']);
	});
});
