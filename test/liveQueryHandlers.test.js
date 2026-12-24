const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const QueryHandlers = require('../panels/handlers/QueryHandlers');

// === Live: the editor's queries against a real SQL Server ===
//
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). It creates its own
// scratch database and drops it at the end.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'SqlWayfarerLiveQuery';

suite('live SQL Server: running a query from the editor', function () {
	this.timeout(60000);
	let manager;
	let handlers;
	let posts;

	const memento = { get: (k, d) => d, update: async () => {} };
	const run = async (sqlText, actualPlan = false) => {
		posts.length = 0;
		await handlers.handleExecuteQuery(DB, sqlText, 1000, actualPlan);
		return posts.find(p => p.command === 'queryResult' || p.command === 'queryError');
	};

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager({
			getConnection: () => ({ name: 'live', server: live.server, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
			getConnectionPassword: async () => live.password
		});
		await manager.connectWithSaved('live');
		await manager.executeQuery(`IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END; CREATE DATABASE ${DB}`);
	});
	setup(() => {
		if (!manager) return;
		posts = [];
		handlers = new QueryHandlers(m => posts.push(m), manager, memento);
	});
	teardown(async () => { if (handlers) await handlers.resetSession(); });
	suiteTeardown(async () => {
		if (!manager) return;
		try { await manager.executeQuery(`USE master; ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}`); } catch { /* ignore */ }
		await manager.dispose();
	});

	test('each query tab is a session of its own, past the ten connections a pool has by default', async () => {
		const runIn = async (tabId, sqlText) => {
			await handlers.handleExecuteQuery(DB, sqlText, 1000, false, tabId);
			const reply = posts.filter(p => p.tabId === tabId && (p.command === 'queryResult' || p.command === 'queryError')).pop();
			assert.strictEqual(reply.command, 'queryResult', reply.message);
			return reply.resultSets[0] && reply.resultSets[0].rows[0];
		};
		const spids = [];
		for (let tabId = 1; tabId <= 12; tabId++) spids.push((await runIn(tabId, 'SELECT @@SPID AS spid')).spid);
		assert.strictEqual(new Set(spids).size, 12);
		// The Explorer still gets a connection.
		await manager.executeQuery('SELECT 1 AS one');

		await runIn(1, 'CREATE TABLE dbo.PerTab (id int)');
		// The temporary table is created outside the transaction: inside, its
		// uncommitted row would block whoever reads the catalogue of tempdb.
		await runIn(1, 'CREATE TABLE #per_tab_marker (i int)');
		await runIn(1, 'BEGIN TRAN; INSERT dbo.PerTab VALUES (1)');
		assert.strictEqual((await runIn(2, 'SELECT @@TRANCOUNT AS n, OBJECT_ID(\'tempdb..#per_tab_marker\') AS marker')).n, 0);

		// A long query in one tab does not make the others wait.
		const slow = handlers.handleExecuteQuery(DB, 'WAITFOR DELAY \'00:00:20\'', 10, false, 3);
		const startedAt = Date.now();
		await runIn(2, 'SELECT 1 AS one');
		assert.ok(Date.now() - startedAt < 10000);
		handlers.handleCancelQuery(3);
		await slow;

		const markers = 'SELECT COUNT(*) AS n FROM tempdb.sys.tables WHERE name LIKE \'#per[_]tab[_]marker%\'';
		assert.strictEqual((await runIn(2, markers)).n, 1);

		// Closing the tab rolls its transaction back, and its connection is not
		// handed to anyone with what it held.
		await handlers.handleCloseTab(1);
		assert.strictEqual((await runIn(2, 'SELECT COUNT(*) AS n FROM dbo.PerTab')).n, 0);
		await new Promise(resolve => setTimeout(resolve, 1000));
		assert.strictEqual((await runIn(2, markers)).n, 0);
		await handlers.closeSession('rollback');
	});

	test('closing the connection does not wait for the connections the tabs hold', async () => {
		const live = JSON.parse(LIVE_CONFIG);
		const other = new ConnectionManager({
			getConnection: () => ({ name: 'live', server: live.server, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
			getConnectionPassword: async () => live.password
		});
		await other.connectWithSaved('live');
		const tabs = new QueryHandlers(() => {}, other, memento);
		await tabs.handleExecuteQuery(DB, 'BEGIN TRAN', 10, false, 1);
		await tabs.handleExecuteQuery(DB, 'SELECT 1', 10, false, 2);
		const closed = await Promise.race([
			other.dispose().then(() => true),
			new Promise(resolve => setTimeout(() => resolve(false), 8000))
		]);
		assert.strictEqual(closed, true);
		await tabs.resetSession();
	});

	test('a CREATE PROCEDURE, VIEW, FUNCTION or TRIGGER runs as the first statement of its batch', async () => {
		await run('CREATE TABLE dbo.T (id int)');
		for (const create of [
			'CREATE PROCEDURE dbo.p AS SELECT 1 AS one',
			'CREATE VIEW dbo.v AS SELECT id FROM dbo.T',
			'CREATE FUNCTION dbo.f() RETURNS int AS BEGIN RETURN 1 END',
			'CREATE TRIGGER dbo.tr ON dbo.T AFTER INSERT AS SELECT 1'
		]) {
			const result = await run(create);
			assert.strictEqual(result.command, 'queryResult', `${create} -> ${result.message}`);
		}
		const objects = await run("SELECT name FROM sys.objects WHERE name IN ('p', 'v', 'f', 'tr')");
		assert.strictEqual(objects.resultSets[0].totalRows, 4);
	});

	test('the same, with the actual plan', async () => {
		const result = await run('CREATE OR ALTER PROCEDURE dbo.p AS SELECT 2 AS two', true);
		assert.strictEqual(result.command, 'queryResult', result.message);
		assert.strictEqual((await run('SELECT OBJECT_ID(\'dbo.p\') AS id')).resultSets[0].totalRows, 1);
	});

	test('a result set with no column name, or a name twice, keeps every value', async () => {
		const result = await run('SELECT COUNT(*), MAX(5), 1 AS id, 2 AS id FROM (VALUES (1), (2)) AS v(x)');
		assert.strictEqual(result.command, 'queryResult', result.message);
		const set = result.resultSets[0];
		assert.deepStrictEqual(set.columns, ['(No column name)', '(No column name) (2)', 'id', 'id (2)']);
		assert.deepStrictEqual({ ...set.rows[0] }, { '(No column name)': 2, '(No column name) (2)': 5, id: 1, 'id (2)': 2 });
	});

	test('the types and the values of an ordinary result set are unchanged', async () => {
		const result = await run("SELECT CAST(1 AS int) AS n, N'x' AS s, CAST('2020-01-02' AS datetime) AS d, NULL AS z");
		const set = result.resultSets[0];
		assert.deepStrictEqual(set.columns, ['n', 's', 'd', 'z']);
		assert.deepStrictEqual(set.types.slice(0, 2).map(t => t.sql), ['int', 'nvarchar(1)']);
		assert.strictEqual(set.rows[0].n, 1);
		assert.strictEqual(set.rows[0].z, null);
	});

	test('the actual plan still comes back beside the results', async () => {
		const result = await run('SELECT name FROM sys.objects WHERE object_id = 3', true);
		assert.strictEqual(result.command, 'queryResult', result.message);
		assert.strictEqual(result.resultSets.length, 1);
		assert.strictEqual(result.planXmls.length, 1);
		assert.ok(result.planXmls[0].includes('ShowPlanXML'));
	});

	test('an error inside a procedure says which, an error of the script says its line', async () => {
		await run('CREATE OR ALTER PROCEDURE dbo.boom AS\nBEGIN\n SELECT 1;\n SELECT 1/0;\nEND');
		assert.strictEqual((await run('EXEC dbo.boom')).message, 'In dbo.boom, line 4: Divide by zero error encountered.');
		assert.strictEqual((await run('SELECT 1\n\nSELECT 1/0')).message, 'Line 3: Divide by zero error encountered.');
	});

	test('a USE that was run is reported: the tab goes on there', async () => {
		assert.strictEqual((await run('USE master')).movedTo, 'master');
		assert.strictEqual((await run('SELECT 1 AS n')).movedTo, undefined);
		assert.strictEqual((await run('USE master;\nGO\nSELECT 1/0')).movedTo, 'master', 'a script that fails moved too');
	});

	test('a screen gives up on a lock and says why, the editor waits for it', async () => {
		await run('CREATE TABLE dbo.locked (id int)');
		const conn = await manager.acquireConnection();
		const limit = ConnectionManager.LOCK_TIMEOUT_MS;
		ConnectionManager.LOCK_TIMEOUT_MS = 300;
		try {
			await conn.createRequest().batch(`USE [${DB}]; BEGIN TRAN; ALTER TABLE dbo.locked ADD n int;`);
			await assert.rejects(manager.executeQueryInDatabase(DB, "SELECT name FROM sys.columns WHERE object_id = OBJECT_ID('dbo.locked')"), /Another session holds a lock/);
			const waiting = run('SELECT COUNT(*) AS n FROM dbo.locked');
			await new Promise(resolve => setTimeout(resolve, 800));
			await conn.endTransaction('rollback');
			assert.strictEqual((await waiting).command, 'queryResult');
		} finally {
			ConnectionManager.LOCK_TIMEOUT_MS = limit;
			await conn.endTransaction('rollback');
			await conn.createRequest().batch('USE master');
			conn.release();
		}
	});

	test('the query runs in the database chosen, and a missing one is an error without a line', async () => {
		assert.strictEqual((await run('SELECT DB_NAME() AS db')).resultSets[0].rows[0].db, DB);
		posts.length = 0;
		await handlers.handleExecuteQuery('NoSuchDatabase', 'SELECT 1', 1000);
		const error = posts.find(p => p.command === 'queryError');
		assert.ok(error && !/^Line \d+:/.test(error.message), error && error.message);
	});
});
