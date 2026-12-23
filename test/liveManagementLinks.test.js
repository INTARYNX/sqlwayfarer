const assert = require('assert');
const sql = require('mssql');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const ManagementReports = require('../database/managementReports');
const { unavailableOn, MANAGEMENT_GROUPS } = require('../webview/managementManager');
const { REPORT_LINKS } = require('../webview/managementLinks');
const { ENGINE_SQL, describeEngine } = require('../database/serverVersion');
const { liveStorage } = require('./support/liveTabs');

const live = process.env.SQLWAYFARER_TEST_SQL ? JSON.parse(process.env.SQLWAYFARER_TEST_SQL) : null;
const DB = 'WayfarerLinks';

// The database has another collation than the server: a report that mixes both names must cope.
// The links read columns of the reports: a report that renames one must not leave a dead button.
(live ? suite : suite.skip)('Management links on a real server', function () {
	this.timeout(120000);
	let pool, connections, reports, engine;

	suiteSetup(async () => {
		pool = await new sql.ConnectionPool({ ...live, database: 'master' }).connect();
		await pool.request().batch(`IF DB_ID('${DB}') IS NOT NULL DROP DATABASE ${DB}; CREATE DATABASE ${DB} COLLATE French_CI_AS`);
		await pool.request().batch(`EXEC ${DB}.sys.sp_executesql N'CREATE TABLE dbo.T (id int PRIMARY KEY, a int)'`);
		engine = describeEngine((await pool.request().query(ENGINE_SQL)).recordset[0]);
		connections = new ConnectionManager(liveStorage(live));
		await connections.connectWithSaved('live');
		reports = new ManagementReports({ connectionManager: connections, databaseService: new DatabaseService(connections) });
	});

	suiteTeardown(async () => {
		if (connections) await connections.dispose();
		if (!pool) return;
		await pool.request().batch(`IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END`);
		await pool.close();
	});

	const catalogue = new Map(MANAGEMENT_GROUPS.flatMap(group => group.actions).map(action => [action.id, action]));
	for (const [id, sections] of Object.entries(REPORT_LINKS)) {
		test(`${id}: the links read columns the report has`, async function () {
			const action = catalogue.get(id);
			if (unavailableOn(action, engine)) this.skip();
			const params = Object.fromEntries((action.params || []).filter(param => param.value != null).map(param => [param.name, param.value]));
			for (const param of action.params || []) if (/^(tableName|objectName)$/.test(param.name) && param.required) params[param.name] = 'dbo.T';
			const report = await reports.run(id, DB, params);
			const titles = report.sections.map(part => part.title);
			for (const [title, links] of Object.entries(sections)) {
				// A database without a Query Store answers its state only.
				if (id === 'B22' && !titles.includes(title)) continue;
				// The hints of the Query Store came with SQL Server 2022.
				if (title === 'Hints in place' && engine.version < 16) continue;
				const part = report.sections.find(item => item.title === title);
				assert.ok(part, `${id} has a section ${title}: ${titles.join(', ')}`);
				if (typeof links === 'function') continue;
				const read = new Set();
				// Read once with every cell empty and once with every cell filled in: a condition stops at the first that fails.
				const rows = ['', '1'].map(value => new Proxy({}, { get: (_row, name) => { if (typeof name === 'string') read.add(name); return value; } }));
				const given = new Proxy({}, { get: (_params, name) => { if (typeof name === 'string') assert.ok(name in params, `${id} has a parameter ${name}`); return ''; } });
				for (const [link, row] of links.flatMap(link => rows.map(row => [link, row]))) {
					link.values(row, given);
					if (link.when) link.when(row);
					if (link.database) link.database(row);
				}
				for (const column of read) assert.ok(part.columns.includes(column), `${id} ${title} has a column ${column}: ${part.columns.join(', ')}`);
			}
		});
	}
});
