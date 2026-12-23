const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');

// === Live: a database whose collation is not the one of the server ===
//
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). A parameter has the collation of the
// database the connection is in when the query arrives, before its USE: a query that compares
// one with the result of a function fails with "Cannot resolve the collation conflict". Only
// the first one does, the connection then stays in the database: `setup` puts it back.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = `WayfarerCollation${process.pid}`;

(LIVE_CONFIG ? suite : suite.skip)('live SQL Server: a database with another collation', function () {
	this.timeout(60000);
	let manager;
	let service;

	suiteSetup(async () => {
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager({
			getConnection: () => ({ name: 'live', server: live.server, port: live.port, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
			getConnectionPassword: async () => live.password
		});
		await manager.connectWithSaved('live');
		await manager.executeQuery(`CREATE DATABASE ${DB} COLLATE French_CI_AS`);
		for (const sql of [
			'CREATE TABLE dbo.Parent (Id int PRIMARY KEY, Name nvarchar(20) NOT NULL UNIQUE, CHECK (Id > 0))',
			'CREATE TABLE dbo.Child (Id int PRIMARY KEY, ParentId int REFERENCES dbo.Parent (Id))',
			'CREATE VIEW dbo.Names AS SELECT Name FROM dbo.Parent',
			'CREATE FUNCTION dbo.Twice (@n int) RETURNS int AS BEGIN RETURN @n * 2 END',
			'CREATE PROCEDURE dbo.Load @n int AS SELECT Id FROM dbo.Parent WHERE Id = @n',
			'CREATE TRIGGER dbo.trChild ON dbo.Child AFTER INSERT AS SELECT 1 AS x'
		]) await manager.executeQueryInDatabase(DB, `EXEC(N'${sql.replace(/'/g, "''")}')`);
		service = new DatabaseService(manager);
	});
	suiteTeardown(async () => {
		if (!manager) return;
		try { await manager.executeQuery(`USE master; ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}`); } finally { await manager.dispose(); }
	});

	setup(() => manager.executeQuery('USE master'));

	test('the two collations really differ', async () => {
		const { recordset } = await manager.executeQuery(`SELECT CONVERT(nvarchar(128), DATABASEPROPERTYEX('master', 'Collation')) AS a, CONVERT(nvarchar(128), DATABASEPROPERTYEX('${DB}', 'Collation')) AS b`);
		assert.notStrictEqual(recordset[0].a, recordset[0].b);
	});

	test('the details of every kind of object are read', async () => {
		for (const [name, type] of [['Parent', 'Table'], ['Names', 'View'], ['Twice', 'Function'], ['Load', 'Procedure']]) {
			for (const written of [`dbo.${name}`, name]) {
				await manager.executeQuery('USE master');
				const info = await service.getObjectInfo(DB, written);
				assert.deepStrictEqual([info.name, info.schema_name, info.object_type], [name, 'dbo', type]);
			}
		}
		assert.strictEqual(await service.getObjectInfo(DB, 'dbo.Ghost'), null);
		await manager.executeQuery('USE master');
		assert.deepStrictEqual(await service.getObjectTypes(DB, ['dbo.Parent', 'dbo.Twice', 'dbo.trChild', 'dbo.Ghost']),
			{ 'dbo.parent': 'Table', 'dbo.twice': 'Function', 'dbo.trchild': 'Trigger' });
	});

	// Each one compares names given as parameters with those of the catalog.
	for (const [method, ...args] of [
		['getObjects'], ['searchInDefinitions', 'Parent'], ['getForeignKeys'], ['getTableColumnCatalog'], ['getObjectColumns', 'dbo.Parent'],
		['getObjectParameters', 'dbo.Load'], ['getTableDetails', 'dbo.Child'], ['getObjectDefinition', 'dbo.Twice'], ['searchObjects', '%Par%'],
		['getAllTableStats'], ['getTableStats', 'dbo.Parent'], ['getTableRowCount', 'dbo.Parent']
	]) test(`${method} answers`, async () => {
		const answer = await service[method](DB, ...args);
		assert.ok(answer !== null && answer !== undefined && (!Array.isArray(answer) || answer.length), JSON.stringify(answer));
	});
});
