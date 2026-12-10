const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs').promises;
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const IndexService = require('../database/IndexServices');
const WriteFootprintService = require('../database/WriteFootprintService');
const DependencyService = require('../database/DependencyService');

// === Live: a reference to another database ===
//
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). It creates two
// scratch databases - one that reads and writes the other - and drops them
// at the end.
//
// The index of a database is built when the user asks for it: a reference to
// another database is resolved in the index of THAT database, and what it
// reads is read there - the tables it reads are part of the footprint, named
// with the database they belong to.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'SqlWayfarerLiveApp';
const OTHER = 'SqlWayfarerLiveOther';

suite('live SQL Server: a reference to another database', function () {
	this.timeout(180000);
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
		await manager.executeQueryInDatabase('master', `
			IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END;
			IF DB_ID('${OTHER}') IS NOT NULL BEGIN ALTER DATABASE ${OTHER} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${OTHER}; END;
			CREATE DATABASE ${DB};
			CREATE DATABASE ${OTHER};`);
		const conn = await manager.acquireConnection();
		// The other database: a table, a trigger on it, and a procedure that
		// reads it.
		await conn.createRequest().batch(`USE ${OTHER}`);
		await conn.createRequest().batch('CREATE TABLE dbo.Orders (id int PRIMARY KEY, total money)');
		await conn.createRequest().batch('CREATE TABLE dbo.Audit (id int IDENTITY PRIMARY KEY, what nvarchar(50))');
		await conn.createRequest().batch("CREATE TRIGGER dbo.trgOrdersIns ON dbo.Orders AFTER INSERT AS INSERT dbo.Audit (what) SELECT 'ins' FROM inserted");
		await conn.createRequest().batch('CREATE PROCEDURE dbo.uspLoad AS SELECT id, total FROM dbo.Orders');
		// The database that writes and reads it.
		await conn.createRequest().batch(`USE ${DB}`);
		await conn.createRequest().batch(`CREATE PROCEDURE dbo.uspCross AS BEGIN INSERT ${OTHER}.dbo.Orders (id, total) VALUES (1, 10); EXEC ${OTHER}.dbo.uspLoad; END`);
		conn.release();

		const databaseService = new DatabaseService(manager);
		indexService = new IndexService(manager, databaseService);
		indexDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlwayfarer-live-cross-'));
		indexService._indexDir = indexDir;
		// The index of the other database is built first: the reference to it
		// is resolved in it.
		await indexService.forceReindex(OTHER);
		await indexService.forceReindex(DB);
		footprint = new WriteFootprintService(manager, indexService, databaseService);
	});

	suiteTeardown(async () => {
		if (indexService) await indexService.dispose();
		if (indexDir) await fs.rm(indexDir, { recursive: true, force: true }).catch(() => {});
		if (!manager) return;
		try {
			await manager.executeQueryInDatabase('master', `
				IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END;
				IF DB_ID('${OTHER}') IS NOT NULL BEGIN ALTER DATABASE ${OTHER} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${OTHER}; END;`);
		} catch { /* ignore */ }
		await manager.dispose();
	});

	test('the table of the other database is in the footprint of the procedure that writes it', async () => {
		const result = await footprint.analyze(DB, 'dbo.uspCross');
		const names = result.tables.map(t => t.qualifiedName);
		assert.ok(names.includes(`${OTHER}.dbo.Orders`), `tables: ${names.join(', ')}`);
		const orders = result.tables.find(t => t.qualifiedName === `${OTHER}.dbo.Orders`);
		assert.strictEqual(orders.database, OTHER, 'it is told which database it belongs to');
		assert.strictEqual(orders.access, 'write');
	});

	test('the trigger of the other database fires, and what it writes comes with it', async () => {
		const result = await footprint.analyze(DB, 'dbo.uspCross');
		const names = result.tables.map(t => t.qualifiedName);
		assert.ok(names.includes(`${OTHER}.dbo.Audit`), `tables: ${names.join(', ')}`);
		assert.ok(result.triggersFired.some(name => name === `${OTHER}.dbo.trgOrdersIns`), `triggers: ${result.triggersFired.join(', ')}`);
	});

	test('the procedure of the other database is followed', async () => {
		const result = await footprint.analyze(DB, 'dbo.uspCross');
		const names = result.tables.map(t => t.qualifiedName);
		assert.ok(names.includes(`${OTHER}.dbo.Orders`), `tables: ${names.join(', ')}`);
		assert.strictEqual(result.unresolved.length, 0, `unresolved: ${result.unresolved.join(', ')}`);
	});

	test('the type of the object of the other database comes from its index', async () => {
		const deps = new DependencyService();
		deps.setIndexService(indexService);
		deps.setConnectionManager(manager);
		const result = await deps.getDependencies(DB, 'dbo.uspCross');
		const dep = result.dependsOn.find(d => d.referenced_object === `${OTHER}.dbo.Orders`);
		assert.ok(dep, `depends on: ${result.dependsOn.map(d => d.referenced_object).join(', ')}`);
		assert.strictEqual(dep.referenced_object_type, 'Table');
		assert.strictEqual(dep.is_external, true);
	});
});
