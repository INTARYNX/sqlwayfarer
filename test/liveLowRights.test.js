'use strict';

// === An account that may only read the rows (db_datareader) =================
// Opt-in: reads the connection from SQLWAYFARER_TEST_SQL. Every report either answers or says
// which permission is missing, and what the account does not see is never taken for "nothing".
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sql = require('mssql');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const IndexService = require('../database/IndexServices');
const ScriptGeneratorService = require('../database/ScriptGeneratorService');
const ManagementHandlers = require('../panels/handlers/ManagementHandlers');
const DatabaseHandlers = require('../panels/handlers/DatabaseHandlers');
const { MANAGEMENT_GROUPS } = require('../webview/managementCatalog');
const { liveStorage } = require('./support/liveTabs');

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'WayfarerLowRights';
const LOGIN = 'WayfarerLowRights';

suite('live SQL Server: an account that is only db_datareader', function () {
	this.timeout(120000);
	let manager;
	let admin;
	let databaseService;
	const query = async text => (await admin.request().batch(text)).recordset;
	const drop = () => query(`USE master; IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END; IF SUSER_ID('${LOGIN}') IS NOT NULL DROP LOGIN ${LOGIN}`);

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const config = JSON.parse(LIVE_CONFIG);
		admin = await new sql.ConnectionPool({ ...config, pool: { min: 1, max: 1 } }).connect();
		await drop();
		await query(`CREATE DATABASE ${DB}`);
		await query(`USE ${DB}`);
		const password = `Wf!${crypto.randomBytes(12).toString('hex')}A1`;
		for (const text of ['CREATE TABLE dbo.Orders (Id int PRIMARY KEY, Status varchar(20))', 'CREATE VIEW dbo.vOrders AS SELECT Id FROM dbo.Orders', 'CREATE PROCEDURE dbo.Hidden AS UPDATE dbo.Orders SET Status = 1',
			`CREATE LOGIN ${LOGIN} WITH PASSWORD = '${password}', CHECK_POLICY = OFF`, `CREATE USER ${LOGIN} FOR LOGIN ${LOGIN}; ALTER ROLE db_datareader ADD MEMBER ${LOGIN}`]) await query(text);
		manager = new ConnectionManager(liveStorage({ ...config, user: LOGIN, password, database: DB }));
		await manager.connectWithSaved('live');
		databaseService = new DatabaseService(manager);
	});
	suiteTeardown(async () => {
		if (manager) await manager.dispose();
		if (admin) { try { await drop(); } finally { await admin.close(); } }
	});

	test('its index does not take the place of the one of an account that sees everything', async () => {
		const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-lowrights-'));
		const full = new ConnectionManager(liveStorage({ ...JSON.parse(LIVE_CONFIG), database: DB }));
		const services = [];
		const open = (connection, options = {}) => { const service = new IndexService(connection, new DatabaseService(connection), { indexDir, ...options }); services.push(service); return service; };
		try {
			await full.connectWithSaved('live');
			const complete = open(full);
			const limited = open(manager);
			await complete.getIndex(DB);
			assert.ok((await complete.peekIndex(DB)).objects['dbo.Hidden']);
			assert.strictEqual((await limited.getIndexStatus(DB)).state, 'stale', 'it starts from the shared one');
			await limited.getIndex(DB);
			assert.strictEqual((await limited.peekIndex(DB)).objects['dbo.Hidden'], undefined);
			assert.strictEqual((await limited.getIndexStatus(DB)).state, 'ready');
			assert.strictEqual((await open(full).getIndexStatus(DB)).state, 'ready');
			assert.ok((await open(full).peekIndex(DB)).objects['dbo.Hidden']);
			await limited.forceReindex(DB);
			assert.strictEqual((await open(full).getIndexStatus(DB)).state, 'ready');
			assert.strictEqual((await limited.getBuildStats(DB)).runs.length, 2);
			// In memory only too.
			const memory = open(manager, { isPersistEnabled: () => false });
			await memory.getIndex(DB);
			assert.ok((await memory.peekIndex(DB)).objects['dbo.Orders']);
		} finally {
			for (const service of services) await service.dispose();
			await full.dispose();
			fs.rmSync(indexDir, { recursive: true, force: true });
		}
	});

	test('no report fails without naming what is missing', async () => {
		const posts = [];
		const handlers = new ManagementHandlers(message => posts.push(message), { connectionManager: manager, databaseService, scriptGeneratorService: new ScriptGeneratorService(manager, databaseService) });
		const reports = MANAGEMENT_GROUPS.flatMap(group => group.actions).filter(action => action.kind === 'report' && !(action.params || []).some(param => param.required && !param.value));
		assert.ok(reports.length > 40, String(reports.length));
		for (const action of reports) await handlers.handleReport(action.id, DB, Object.fromEntries((action.params || []).map(param => [param.name, param.value == null ? '' : String(param.value)])), 1);
		const errors = posts.filter(post => post.error).map(post => `${post.action}: ${post.error}`);
		assert.deepStrictEqual(errors.filter(text => /^\w+: (The user does not have permission|Caller does not have permissions?).*(action|procedure)\.$/.test(text)), []);
		assert.ok(errors.some(text => /^S14: .*VIEW SERVER (PERFORMANCE )?STATE permission on the server/.test(text)), errors.join('\n'));
		assert.ok(posts.some(post => post.report && /does not have VIEW DEFINITION on WayfarerLowRights: what it is not allowed to see is missing here/.test(post.report.note)), 'a list that may be partial says so');
		assert.match(posts.find(post => post.action === 'S0').report.note, /blocked sessions/);
	});

	test('a login that fails says why, when the server says it', async () => {
		const live = JSON.parse(LIVE_CONFIG);
		const attempt = changes => new ConnectionManager(liveStorage()).testConnection({ server: live.server, username: live.user, password: live.password, encrypt: false, trustServerCertificate: true, ...changes }).then(() => 'connected', error => error.message);
		const messages = await Promise.all([attempt({ database: 'WayfarerNoSuchDatabase' }), attempt({ password: 'wrong' }), attempt({ server: '127.0.0.1', port: 14999 })]);
		assert.match(messages[0], /WayfarerNoSuchDatabase/);
		assert.doesNotMatch(messages[1], /WayfarerNoSuch|undefined/);
		assert.match(messages[2], /^Nothing answers at 127\.0\.0\.1, port 14999/);
	});

	test('the Explorer is told that the account does not see everything', async () => {
		const posts = [];
		const handlers = new DatabaseHandlers(message => posts.push(message), databaseService, null, null, () => DB);
		await handlers.handleGetObjects(DB);
		assert.deepStrictEqual(posts.find(post => post.command === 'objectsLoaded').objects.map(item => item.name).sort(), ['Orders', 'vOrders'], 'the server says nothing of the procedure');
		assert.strictEqual(posts.find(post => post.command === 'objectsVisibility').complete, false);
		await query(`GRANT VIEW DEFINITION TO ${LOGIN}`);
		await handlers.handleGetObjects(DB);
		assert.strictEqual(posts.filter(post => post.command === 'objectsVisibility').pop().complete, true);
	});
});
