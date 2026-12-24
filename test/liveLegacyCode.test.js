'use strict';

// === The code of an old application, on a real server ======================
// Opt-in: reads the connection from SQLWAYFARER_TEST_SQL. Procedures called without their schema,
// tables read with a hint after the alias, writes through an inline function, and what an update of
// the index has to see when objects appear, disappear and change names.
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs').promises;
const sql = require('mssql');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const IndexService = require('../database/IndexServices');
const WriteFootprintService = require('../database/WriteFootprintService');
const { liveStorage } = require('./support/liveTabs');

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'WayfarerLegacyCode';

const SETUP = [
	'CREATE SCHEMA app', 'CREATE SCHEMA other',
	'CREATE TABLE dbo.Task (Id int PRIMARY KEY, Done bit, Note varchar(10))', 'CREATE TABLE dbo.Session (Id int, Seen bit)', 'CREATE TABLE dbo.Dropped (Id int)', 'CREATE TABLE dbo.Renamed (Id int)',
	'CREATE FUNCTION dbo.fw_Task (@done bit) RETURNS TABLE AS RETURN SELECT Id, Done, Note FROM dbo.Task WHERE Done = @done',
	'CREATE PROC dbo.Touch AS UPDATE dbo.Session SET Seen = 1',
	'CREATE PROC app.Touch AS UPDATE dbo.Task SET Done = 1', 'CREATE PROC other.Alone AS SELECT 1 AS a',
	'CREATE PROC dbo.CallsBare AS EXEC Touch', 'CREATE PROC app.CallsBare AS EXEC Touch', `CREATE PROC app.CallsThree AS EXEC ${DB}..Touch`, 'CREATE PROC dbo.CallsNumbered AS EXEC Touch;1',
	'CREATE PROC dbo.CallsAlone AS EXEC Alone', 'CREATE PROC dbo.CallsVariable @name sysname AS EXEC @name',
	"CREATE PROC dbo.ThroughFunction AS UPDATE dbo.fw_Task(0) SET Note = 'x' WHERE Id = 1; DELETE dbo.Session WHERE Id = 2",
	'CREATE PROC dbo.Hints AS SELECT t.Note, s.Seen FROM dbo.Task t (NOLOCK) JOIN dbo.Session s (NOLOCK) ON s.Id = t.Id',
	'CREATE PROC dbo.ReadsFunction AS SELECT Note FROM dbo.fw_Task(1)', 'CREATE VIEW dbo.vStar AS SELECT * FROM dbo.Task', 'CREATE PROC dbo.ReadsView AS SELECT v.Note FROM dbo.vStar v',
	'CREATE PROC dbo.Unread @s nvarchar(max) AS BEGIN DELETE dbo.Task WHERE Id = 0; EXEC (@s) END',
	'CREATE PROC dbo.AliasOfTemp AS BEGIN CREATE TABLE #w (Id int, Note varchar(10)); UPDATE c SET Note = t.Note FROM #w c JOIN dbo.Task t ON t.Id = c.Id END',
	'CREATE PROC dbo.UsesLater AS SELECT Id FROM Later', 'CREATE PROC dbo.UsesDropped AS SELECT Id FROM dbo.Dropped', 'CREATE PROC dbo.UsesRenamed AS SELECT Id FROM dbo.Renamed'
];

suite('live SQL Server: the code of an old application', function () {
	this.timeout(120000);
	let manager;
	let pool;
	let index;
	let indexDir;
	let footprint;

	const query = text => pool.request().batch(text);
	const drop = () => query(`USE master; IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END`);
	const touched = async name => (await footprint.analyze(DB, name)).tables.map(table => `${table.name}:${table.access}`).sort();

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const config = JSON.parse(LIVE_CONFIG);
		pool = await new sql.ConnectionPool({ ...config, pool: { min: 1, max: 1 } }).connect();
		await drop();
		await query(`CREATE DATABASE ${DB}`);
		await query(`USE ${DB}`);
		for (const text of SETUP) await query(text);
		manager = new ConnectionManager(liveStorage(config));
		await manager.connectWithSaved('live');
		const databaseService = new DatabaseService(manager);
		index = new IndexService(manager, databaseService);
		indexDir = path.join(os.tmpdir(), `sqlwayfarer-live-legacy-${Date.now()}`);
		index._indexDir = indexDir;
		await index.forceReindex(DB);
		footprint = new WriteFootprintService(manager, index, databaseService);
	});
	suiteTeardown(async () => {
		if (index) await index.dispose();
		if (indexDir) await fs.rm(indexDir, { recursive: true, force: true }).catch(() => {});
		if (manager) await manager.dispose();
		if (pool) { try { await drop(); } finally { await pool.close(); } }
	});

	test('a procedure called without its schema is the one the server runs', async () => {
		assert.deepStrictEqual(await touched('dbo.CallsBare'), ['Session:write']);
		assert.deepStrictEqual(await touched('app.CallsBare'), ['Task:write'], 'the schema of the module comes first');
		assert.deepStrictEqual(await touched('dbo.CallsNumbered'), ['Session:write']);
		assert.strictEqual((await footprint.analyze(DB, 'app.CallsThree')).tables.length, 1);
		const { objects } = await index.peekIndex(DB);
		assert.deepStrictEqual([objects['dbo.CallsAlone'].dependencies, objects['dbo.CallsAlone'].unresolvedRefs.map(ref => ref.name)], [[], ['Alone']], 'the server would not find it either');
	});

	test('a procedure named by a variable is said', async () => {
		assert.deepStrictEqual((await footprint.analyze(DB, 'dbo.CallsVariable')).dynamic, ['dbo.CallsVariable']);
	});

	test('the alias of an UPDATE is not a missing table', async () => {
		const { objects } = await index.peekIndex(DB);
		assert.deepStrictEqual(objects['dbo.AliasOfTemp'].unresolvedRefs.filter(ref => ref.local), []);
	});

	test('a write through a function reaches its table, and the statement after it is read', async () => {
		const result = await footprint.analyze(DB, 'dbo.ThroughFunction');
		assert.deepStrictEqual([result.parseIssues, result.tables.map(table => `${table.name}:${table.access}`).sort()], [[], ['Session:write', 'Task:write', 'fw_Task:read']]);
	});

	test('the columns read through an alias with a hint are used', async () => {
		const usage = await index.getColumnUsage(DB, 'dbo.Task');
		assert.ok(usage.note.some(use => use.object === 'dbo.Hints'));
		assert.deepStrictEqual(usage.note.filter(use => use.via).map(use => [use.object, use.via, use.write, use.confident]).sort(), [['dbo.ReadsFunction', 'dbo.fw_Task', false, true], ['dbo.ReadsView', 'dbo.vStar', false, true], ['dbo.ThroughFunction', 'dbo.fw_Task', true, true]]);
		assert.deepStrictEqual(await index.getPartialReaders(DB, 'dbo.Task'), ['dbo.Unread']);
		assert.ok((await index.getColumnUsage(DB, 'dbo.Session')).seen.some(use => use.object === 'dbo.Hints'));
	});

	test('an update of the index sees a table created, dropped and renamed after the code that names it', async () => {
		await query('CREATE TABLE dbo.Later (Id int)');
		await query('DROP TABLE dbo.Dropped');
		await query("EXEC sp_rename 'dbo.Renamed', 'NewName'");
		await index.getIndex(DB);
		const { objects } = await index.peekIndex(DB);
		assert.deepStrictEqual(objects['dbo.UsesLater'].dependencies, ['dbo.Later']);
		for (const [name, lost] of [['dbo.UsesDropped', 'dbo.Dropped'], ['dbo.UsesRenamed', 'dbo.Renamed']]) {
			assert.deepStrictEqual([objects[name].dependencies, objects[name].unresolvedRefs.map(ref => ref.name)], [[], [lost]]);
		}
	});
});
