const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs').promises;
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const IndexService = require('../database/IndexServices');
const RelatedTablesService = require('../database/RelatedTablesService');

// === Live: the tables panel of the Schema tab, against a real server ===
//
// The catalog of the tables (with their columns, to search a column name)
// and the ranking of the tables the code uses most, mined from a real index.
//
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). It creates its own
// scratch database and drops it at the end.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'SqlWayfarerLiveTablesPanel';

suite('live SQL Server: the tables panel of the Schema tab', function () {
	this.timeout(120000);
	let manager;
	let indexService;
	let related;
	let databaseService;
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
		await run('CREATE TABLE dbo.Customers (CustomerID int PRIMARY KEY, Name nvarchar(50))');
		await run('CREATE TABLE dbo.Orders (OrderID int PRIMARY KEY, CustomerID int NOT NULL REFERENCES dbo.Customers(CustomerID))');
		await run('CREATE TABLE dbo.Shipments (ShipmentID int PRIMARY KEY, OrderID int NOT NULL)');
		await run('CREATE TABLE dbo.Unrelated (X int PRIMARY KEY)');
		await run('CREATE PROCEDURE dbo.pCreateOrder AS BEGIN INSERT dbo.Orders (OrderID, CustomerID) VALUES (1, 1); INSERT dbo.Shipments (ShipmentID, OrderID) VALUES (1, 1); END');
		await run('CREATE PROCEDURE dbo.pShipOrder AS UPDATE dbo.Shipments SET ShipmentID = ShipmentID WHERE OrderID IN (SELECT OrderID FROM dbo.Orders)');
		await run('CREATE PROCEDURE dbo.pUnrelated AS SELECT * FROM dbo.Unrelated');
		conn.release();
		databaseService = new DatabaseService(manager);
		indexService = new IndexService(manager, databaseService);
		indexDir = path.join(os.tmpdir(), `sqlwayfarer-live-panel-${Date.now()}`);
		indexService._indexDir = indexDir;
		await indexService.forceReindex(DB);
		related = new RelatedTablesService(indexService, databaseService);
	});
	suiteTeardown(async function () {
		if (indexService) await indexService.dispose();
		if (indexDir) await fs.rm(indexDir, { recursive: true, force: true }).catch(() => {});
		if (!manager) return;
		try { await manager.executeQuery(`USE master; ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}`); } catch { /* ignore */ }
		await manager.dispose();
	});

	test('the catalog lists every table with its columns', async function () {
		if (!LIVE_CONFIG) return this.skip();
		const tables = await databaseService.getTableColumnCatalog(DB);
		const byName = Object.fromEntries(tables.map(t => [t.name, t.columns]));

		assert.deepStrictEqual(Object.keys(byName).sort(), ['dbo.Customers', 'dbo.Orders', 'dbo.Shipments', 'dbo.Unrelated']);
		assert.deepStrictEqual(byName['dbo.Orders'], ['OrderID', 'CustomerID']);
		assert.deepStrictEqual(byName['dbo.Unrelated'], ['X']);
	});

	test('the tables the code uses most are ranked, with the count of the objects that use them', async function () {
		if (!LIVE_CONFIG) return this.skip();
		const result = await related.frequentlyUsed(DB);
		assert.strictEqual(result.available, true);
		const byName = Object.fromEntries(result.tables.map(t => [t.qualifiedName, t.count]));

		// Orders is written by one procedure and read by another; Shipments
		// is written by one and read by the other; Customers is read by two.
		assert.ok(byName['dbo.Orders'] >= 2, JSON.stringify(result.tables));
		assert.ok(byName['dbo.Shipments'] >= 2, JSON.stringify(result.tables));
		assert.ok(byName['dbo.Unrelated'] >= 1, JSON.stringify(result.tables));
		assert.strictEqual(byName['dbo.Customers'], undefined, 'a table nobody reads is not ranked');
	});
});
