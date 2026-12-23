const assert = require('assert');
const sql = require('mssql');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const ManagementReports = require('../database/managementReports');
const { overviewTiles } = require('../webview/managementOverview');
const { liveStorage } = require('./support/liveTabs');

const live = process.env.SQLWAYFARER_TEST_SQL ? JSON.parse(process.env.SQLWAYFARER_TEST_SQL) : null;
const DB = 'WayfarerOverview';
const JOB = 'WayfarerOverviewJob';

(live ? suite : suite.skip)('The overview on a real server', function () {
	this.timeout(120000);
	let pool, blocker, connections, reports;
	const drop = `IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END;
		IF EXISTS (SELECT 1 FROM msdb.dbo.sysjobs WHERE name = '${JOB}') EXEC msdb.dbo.sp_delete_job @job_name = '${JOB}'`;

	suiteSetup(async () => {
		pool = await new sql.ConnectionPool({ ...live, database: 'master' }).connect();
		await pool.request().batch(drop);
		await pool.request().batch(`CREATE DATABASE ${DB}`);
		await pool.request().batch(`EXEC ${DB}.sys.sp_executesql N'CREATE TABLE dbo.T (id int PRIMARY KEY); INSERT dbo.T VALUES (1)'`);
		connections = new ConnectionManager(liveStorage(live));
		await connections.connectWithSaved('live');
		reports = new ManagementReports({ connectionManager: connections, databaseService: new DatabaseService(connections) });
	});

	suiteTeardown(async () => {
		if (blocker) await blocker.close();
		if (connections) await connections.dispose();
		if (!pool) return;
		await pool.request().batch(drop);
		await pool.close();
	});

	test('every part is read, and the new database lacks a backup', async () => {
		const report = await reports.run('S0', null, {});
		assert.strictEqual(report.note, '');
		assert.deepStrictEqual(report.sections.slice(0, 6).map(part => part.title), ['Findings', 'Databases', 'Volumes', 'Processor', 'Blocked sessions', 'Failed jobs']);
		const findings = report.sections[0].rows.filter(row => row.database_name === DB).map(row => row.check);
		assert.ok(findings.includes('fullBackup'), findings.join());
		const processor = report.sections[3].rows;
		assert.ok(processor.every(row => row.cpu_pct >= 0 && row.cpu_pct <= 100 && row.minutes_ago >= 0));
	});

	test('a blocked session and a failed job are seen', async () => {
		// The Agent may not run here: the history of the job is written as it would write it.
		await pool.request().batch(`DECLARE @id uniqueidentifier;
			EXEC msdb.dbo.sp_add_job @job_name = '${JOB}', @job_id = @id OUTPUT;
			INSERT msdb.dbo.sysjobhistory (job_id, step_id, step_name, sql_message_id, sql_severity, message, run_status, run_date, run_time, run_duration, operator_id_emailed, operator_id_netsent, operator_id_paged, retries_attempted, server)
			SELECT @id, v.step_id, v.name, 0, 0, v.message, 0, CONVERT(int, CONVERT(char(8), GETDATE(), 112)), CONVERT(int, REPLACE(CONVERT(char(8), GETDATE(), 108), ':', '')), 1, 0, 0, 0, 0, 'x'
			FROM (VALUES (1, 'Load', 'Divide by zero'), (0, '(Job outcome)', 'The job failed.')) v(step_id, name, message)`);
		blocker = await new sql.ConnectionPool({ ...live, database: DB }).connect();
		const holding = new sql.Transaction(blocker);
		await holding.begin();
		await new sql.Request(holding).query('UPDATE dbo.T SET id = 2');
		const waiting = blocker.request().query('SELECT * FROM dbo.T WITH (READCOMMITTEDLOCK)');
		let report;
		try {
			for (let turn = 0; turn < 20; turn++) {
				report = await reports.run('S0', null, {});
				if (report.sections.find(part => part.title === 'Blocked sessions').rows.some(row => row.database_name === DB)) break;
				await new Promise(resolve => setTimeout(resolve, 250));
			}
		} finally {
			await holding.rollback();
			await waiting;
		}
		assert.ok(report.sections.find(part => part.title === 'Blocked sessions').rows.some(row => row.database_name === DB && row.blocking_session_id > 0));
		const job = report.sections.find(part => part.title === 'Failed jobs').rows.find(row => row.job_name === JOB);
		assert.deepStrictEqual([job.failures, job.last_outcome, job.step_name, job.message], [1, 'Failed', 'Load', 'Divide by zero']);
		assert.strictEqual(overviewTiles(report).find(tile => tile.id === 'jobs').tone, 'bad');
	});
});
