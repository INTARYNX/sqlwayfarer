const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs').promises;
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const IndexService = require('../database/IndexServices');
const WriteFootprintService = require('../database/WriteFootprintService');
const DependencyService = require('../database/DependencyService');

// === Live: the write footprint follows the triggers that fire on the kind of write ===
//
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). It creates its own
// scratch database and drops it at the end.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'SqlWayfarerLiveFootprint';

suite('live SQL Server: write footprint and triggers', function () {
	this.timeout(120000);
	let manager;
	let indexService;
	let footprint;
	let indexDir;

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager({
			getConnection: () => ({ name: 'live', server: live.server, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
			getConnectionPassword: async () => live.password
		});
		await manager.connectWithSaved('live');
		await manager.executeQuery(`IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END; CREATE DATABASE ${DB}`);
		const conn = await manager.acquireConnection();
		const run = async sql => { await conn.createRequest().batch(`USE ${DB}`); await conn.createRequest().batch(sql); };
		await run('CREATE TABLE dbo.T (id int PRIMARY KEY, v int)');
		await run('CREATE TABLE dbo.Audit (id int, what nvarchar(10))');
		await run("CREATE TRIGGER dbo.trgT ON dbo.T AFTER INSERT AS INSERT dbo.Audit SELECT id, N'insert' FROM inserted");
		await run('CREATE PROCEDURE dbo.pDelete AS DELETE FROM dbo.T WHERE id = 1');
		await run('CREATE PROCEDURE dbo.pInsert AS INSERT dbo.T (id, v) VALUES (1, 1)');
		await run('CREATE TYPE dbo.Flag FROM bit NOT NULL');
		await run('CREATE PROCEDURE dbo.pTyped @f dbo.Flag AS INSERT dbo.T (id, v) VALUES (3, @f)');
		await run('CREATE PROCEDURE dbo.pBoth AS BEGIN INSERT dbo.T (id, v) VALUES (2, 2); DELETE FROM dbo.T WHERE id = 2; END');
		for (const sql of [
			'CREATE TABLE dbo.Orders (Id int PRIMARY KEY, Status varchar(20))', 'CREATE TABLE dbo.MergeAudit (OrderId int, OldStatus varchar(20), ActionTaken nvarchar(10))', 'CREATE TABLE dbo.OrderLog (Id int)',
			'CREATE TRIGGER dbo.trOrders ON dbo.Orders AFTER UPDATE AS INSERT dbo.OrderLog SELECT Id FROM inserted',
			"CREATE PROCEDURE dbo.pMerge AS BEGIN WITH Src AS (SELECT Id, 'SHIPPED' AS NewStatus FROM dbo.Orders) MERGE dbo.Orders AS tgt USING Src AS s ON tgt.Id = s.Id WHEN MATCHED THEN UPDATE SET tgt.Status = s.NewStatus OUTPUT deleted.Id, deleted.Status, $action INTO dbo.MergeAudit (OrderId, OldStatus, ActionTaken); END",
			'CREATE TABLE dbo.CycleA (Id int PRIMARY KEY, Val int); CREATE TABLE dbo.CycleB (Id int PRIMARY KEY, Val int)',
			'CREATE TRIGGER dbo.trA ON dbo.CycleA AFTER UPDATE AS UPDATE b SET b.Val = i.Val FROM dbo.CycleB b JOIN inserted i ON i.Id = b.Id',
			'CREATE TRIGGER dbo.trB ON dbo.CycleB AFTER UPDATE AS UPDATE a SET a.Val = i.Val FROM dbo.CycleA a JOIN inserted i ON i.Id = a.Id',
			'CREATE PROCEDURE dbo.pCycle AS UPDATE dbo.CycleA SET Val = Val + 1 WHERE Id = 1',
			'CREATE SCHEMA legacy', 'CREATE TABLE legacy.RealLedger (Id int IDENTITY, Note varchar(50))', 'CREATE SYNONYM dbo.LedgerAlias FOR legacy.RealLedger', `CREATE SYNONYM dbo.LongAlias FOR [${DB}].[legacy].[RealLedger]`,
			"CREATE PROCEDURE dbo.pAlias AS INSERT dbo.LedgerAlias (Note) VALUES ('a')", "CREATE PROCEDURE dbo.pLongAlias AS UPDATE dbo.LongAlias SET Note = 'b'",
			'CREATE TABLE dbo.Emptied (Id int)', 'CREATE PROCEDURE dbo.pSecret WITH ENCRYPTION AS BEGIN UPDATE dbo.T SET v = 0; SELECT Status FROM dbo.Orders; TRUNCATE TABLE dbo.Emptied; END', 'CREATE PROCEDURE dbo.pOuter AS EXEC dbo.pSecret'
		]) await run(sql);
		conn.release();
		const databaseService = new DatabaseService(manager);
		indexService = new IndexService(manager, databaseService);
		indexDir = path.join(os.tmpdir(), `sqlwayfarer-live-fp-${Date.now()}`);
		indexService._indexDir = indexDir;
		await indexService.forceReindex(DB);
		footprint = new WriteFootprintService(manager, indexService, databaseService);
	});
	suiteTeardown(async () => {
		if (indexService) await indexService.dispose();
		if (indexDir) await fs.rm(indexDir, { recursive: true, force: true }).catch(() => {});
		if (!manager) return;
		try { await manager.executeQuery(`USE master; ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}`); } catch { /* ignore */ }
		await manager.dispose();
	});

	const touched = result => result.tables.map(t => `${t.qualifiedName}:${t.access}${t.viaTriggerOnly ? ':trigger' : ''}`);

	test('a procedure that only deletes does not reach what an AFTER INSERT trigger writes', async () => {
		const result = await footprint.analyze(DB, 'dbo.pDelete');
		assert.deepStrictEqual(result.triggersFired, []);
		assert.deepStrictEqual(touched(result), ['dbo.T:write']);
	});

	test('a procedure that inserts does, and the audit table is reached through the trigger', async () => {
		const result = await footprint.analyze(DB, 'dbo.pInsert');
		assert.deepStrictEqual(result.triggersFired, ['dbo.trgT']);
		assert.deepStrictEqual(touched(result), ['dbo.Audit:write:trigger', 'dbo.T:write']);
	});

	test('a procedure that does both fires it', async () => {
		assert.deepStrictEqual((await footprint.analyze(DB, 'dbo.pBoth')).triggersFired, ['dbo.trgT']);
	});

	test('the kinds of write are in the index', async () => {
		const index = await indexService.peekIndex(DB);
		assert.deepStrictEqual(index.objects['dbo.pDelete'].tableWriteOps, { 'dbo.t': ['delete'] });
		assert.deepStrictEqual(index.objects['dbo.pBoth'].tableWriteOps, { 'dbo.t': ['delete', 'insert'] });
	});

	test('a MERGE writes its target and the table of its OUTPUT INTO, and fires the triggers of the target', async () => {
		const result = await footprint.analyze(DB, 'dbo.pMerge');
		assert.deepStrictEqual(touched(result), ['dbo.MergeAudit:write', 'dbo.OrderLog:write:trigger', 'dbo.Orders:write']);
	});

	test('two triggers that write the table of each other end', async () => {
		const result = await footprint.analyze(DB, 'dbo.pCycle');
		assert.deepStrictEqual(touched(result), ['dbo.CycleA:write', 'dbo.CycleB:write:trigger']);
		assert.deepStrictEqual(result.triggersFired, ['dbo.trA', 'dbo.trB']);
	});

	test('a synonym is followed both ways, with a name of two or three parts', async () => {
		for (const name of ['dbo.pAlias', 'dbo.pLongAlias']) assert.deepStrictEqual(touched(await footprint.analyze(DB, name)), ['legacy.RealLedger:write'], name);
		const dependencies = new DependencyService();
		dependencies.setIndexService(indexService);
		dependencies.setConnectionManager(manager);
		const { referencedBy } = await dependencies.getDependencies(DB, 'legacy.RealLedger');
		assert.deepStrictEqual(referencedBy.map(item => [item.referencing_object, item.via_synonym, item.operations]).sort(), [['pAlias', 'dbo.LedgerAlias', ['INSERT']], ['pLongAlias', 'dbo.LongAlias', ['UPDATE']]]);
		assert.deepStrictEqual((await dependencies.getDependencies(DB, 'dbo.pAlias')).dependsOn.map(item => [item.referenced_object, item.referenced_object_type]), [['legacy.RealLedger', 'Table']]);
		assert.deepStrictEqual((await dependencies.getDependencyTree(DB, 'dbo.pLongAlias')).dependencies.map(item => item.name), ['legacy.RealLedger']);
		assert.strictEqual((await indexService.getColumnUsage(DB, 'legacy.RealLedger')).note.length, 2);
	});

	test('an encrypted procedure is said, with what the server knows of it', async () => {
		const result = await footprint.analyze(DB, 'dbo.pOuter');
		assert.deepStrictEqual(result.unreadable, ['dbo.pSecret']);
		// The server does not say what is done to dbo.Emptied (a TRUNCATE).
		const access = Object.fromEntries(result.tables.map(table => [table.qualifiedName, table.access]));
		assert.deepStrictEqual([access['dbo.T'], access['dbo.Orders'], access['dbo.Emptied']], ['write', 'read', 'possible']);
		assert.deepStrictEqual((await footprint.analyze(DB, 'dbo.pDelete')).unreadable, []);
	});

	test('the index of an older version stays usable, and is offered an update of its modules', async () => {
		const index = await indexService.peekIndex(DB);
		assert.strictEqual((await indexService.getIndexStatus(DB)).state, 'ready');
		const current = index.formatVersion;
		index.formatVersion = 13;
		try {
			const status = await indexService.getIndexStatus(DB);
			assert.strictEqual(status.state, 'stale');
			assert.ok(status.changes.modified.includes('dbo.pSecret') && status.changes.modified.includes('dbo.pOuter'));
			assert.ok(!status.changes.modified.includes('dbo.Orders'), 'a table has no code to read again');
		} finally {
			index.formatVersion = current;
		}
	});

	test('a user-defined type a procedure uses is not reported as an unresolved reference', async () => {
		const result = await footprint.analyze(DB, 'dbo.pTyped');
		assert.deepStrictEqual(result.unresolved, []);
		assert.deepStrictEqual(touched(result), ['dbo.Audit:write:trigger', 'dbo.T:write']);
	});
});
