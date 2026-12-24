const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const ScriptGeneratorService = require('../database/ScriptGeneratorService');
const { QuerySession } = require('../database/QuerySession');
const InstanceHandlers = require('../panels/handlers/InstanceHandlers');
const { getDependents } = require('../database/instanceActions');

// === Live: the instance tree lists, renames and deletes on a real server ===
//
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). Works in a scratch
// database that is dropped at the end.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'WayfarerInstanceTest';

suite('live SQL Server: instance tree actions', function () {
	this.timeout(60000);
	let live;
	let manager;
	let session;
	let posts;
	let handlers;
	let confirmed;

	const storage = () => ({
		getConnection: () => ({ name: 'live', server: live.server, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
		getConnectionPassword: async () => live.password
	});
	const exists = async name => (await manager.executeQuery(`SELECT OBJECT_ID(N'${DB}.${name}') AS id`)).recordset[0].id !== null;

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager(storage());
		await manager.connectWithSaved('live');
		await manager.executeQuery(`IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}]; END; CREATE DATABASE [${DB}]`);
		session = new QuerySession(manager);
		posts = [];
		confirmed = [];
		handlers = new InstanceHandlers(m => posts.push(m), {
			databaseService: new DatabaseService(manager),
			connectionManager: manager,
			// The statement goes through the panel's session, like QueryHandlers.runStatement.
			query: { runStatement: async (db, sqlText) => (await session.get()).createRequest().batch(`USE [${db}];\n${sqlText}`) },
			ask: async () => 'Renamed',
			confirm: async (message, detail) => { confirmed.push(detail); return true; }
		});
	});
	setup(async () => {
		if (!manager) return;
		posts.length = 0;
		confirmed.length = 0;
		await manager.executeQuery(`USE [${DB}];
			IF OBJECT_ID('dbo.Child') IS NOT NULL DROP TABLE dbo.Child;
			IF OBJECT_ID('a.b') IS NOT NULL DROP TABLE a.b;
			IF SCHEMA_ID('a') IS NOT NULL DROP SCHEMA a;
			IF OBJECT_ID(N'dbo.[a.b]') IS NOT NULL DROP TABLE dbo.[a.b];
			IF OBJECT_ID('dbo.vUses') IS NOT NULL DROP VIEW dbo.vUses;
			IF OBJECT_ID('dbo.Renamed') IS NOT NULL DROP TABLE dbo.Renamed;
			IF OBJECT_ID('dbo.Victim') IS NOT NULL DROP TABLE dbo.Victim;
			IF OBJECT_ID(N'dbo.[we]]ird''name]') IS NOT NULL DROP TABLE dbo.[we]]ird'name];`);
		await manager.executeQuery(`USE [${DB}]; EXEC('CREATE TABLE dbo.Victim (id int PRIMARY KEY)'); EXEC('CREATE VIEW dbo.vUses AS SELECT id FROM dbo.Victim')`);
	});
	suiteTeardown(async () => {
		if (session) await session.dispose();
		if (!manager) return;
		try { await manager.executeQuery(`USE master; ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}]`); } catch { /* ignore */ }
		await manager.dispose();
	});

	test('the databases and the objects are listed, the system ones too', async () => {
		await handlers.handleGetInstanceDatabases();
		assert.ok(posts[0].databases.includes(DB));
		// The system databases of the instance are listed like the others:
		// the tree is a way to browse them.
		assert.ok(posts[0].databases.includes('master'));
		await handlers.handleGetInstanceObjects(DB);
		const names = posts[1].objects.map(o => `${o.object_type}:${o.qualified_name}`).sort();
		assert.deepStrictEqual(names, ['Table:dbo.Victim', 'View:dbo.vUses']);
	});

	test('the server is described, and an offline database says so', async () => {
		await manager.executeQuery(`ALTER DATABASE [${DB}] SET OFFLINE WITH ROLLBACK IMMEDIATE`);
		try {
			await handlers.handleGetInstanceDatabases();
		} finally {
			await manager.executeQuery(`ALTER DATABASE [${DB}] SET ONLINE`);
		}
		const { server } = posts[0];
		assert.ok(server.name && server.login && /^\d+\./.test(server.version), JSON.stringify(server));
		assert.ok(server.engineEdition > 0);
		assert.strictEqual(server.states[DB], 'offline');
	});

	test('what is under a table, a view, a procedure and a function', async () => {
		await manager.executeQuery(`USE [${DB}];
			EXEC('CREATE SCHEMA a');
			EXEC('CREATE TABLE a.b (id int IDENTITY PRIMARY KEY, code nvarchar(20) NOT NULL CONSTRAINT UQ_code UNIQUE, amount decimal(9,2) NULL CONSTRAINT DF_amount DEFAULT (0),
				twice AS amount * 2, victim int NULL CONSTRAINT FK_victim REFERENCES dbo.Victim(id), CONSTRAINT CK_amount CHECK (amount >= 0))');
			EXEC('CREATE INDEX IX_amount ON a.b (amount) WHERE amount > 0');
			EXEC('CREATE TRIGGER a.trg ON a.b AFTER INSERT AS RETURN');
			EXEC('CREATE PROCEDURE a.p @one int, @two nvarchar(10) OUTPUT AS RETURN');
			EXEC('CREATE FUNCTION a.f (@x int) RETURNS bigint AS BEGIN RETURN @x END');
			EXEC('CREATE FUNCTION a.t (@x int) RETURNS TABLE AS RETURN (SELECT @x AS y)')`);
		try {
			const read = async (schema, name, type) => {
				posts.length = 0;
				await handlers.handleGetInstanceParts(DB, schema, name, type);
				assert.strictEqual(posts[0].message, undefined);
				return Object.fromEntries(posts[0].parts.map(part => [part.label, part.items.map(item => `${item.name}: ${item.detail}`)]));
			};
			const table = await read('a', 'b', 'Table');
			assert.deepStrictEqual(table.Columns, ['id: PK, int, identity, not null', 'code: nvarchar(20), not null', 'amount: decimal(9,2), null', 'twice: computed, decimal(11,2), null', 'victim: FK, int, null']);
			assert.deepStrictEqual(table.Keys.slice(1), ['UQ_code: unique', 'FK_victim: → dbo.Victim']);
			assert.ok(table.Keys[0].endsWith(': primary key'));
			assert.deepStrictEqual(table.Constraints, ['CK_amount: check', 'DF_amount: default']);
			assert.deepStrictEqual(table.Triggers, ['trg: after']);
			assert.deepStrictEqual(table.Indexes.slice(1), ['IX_amount: nonclustered, filtered', 'UQ_code: unique, nonclustered']);
			assert.deepStrictEqual(table.Statistics.slice(0, 1), ['IX_amount: filtered, never updated']);
			assert.deepStrictEqual(await read('dbo', 'vUses', 'View'), { Columns: ['id: int, not null'], Triggers: [], Indexes: [], Statistics: [] });
			assert.deepStrictEqual(await read('a', 'p', 'Procedure'), { Parameters: ['@one: int', '@two: nvarchar(10), output'] });
			assert.deepStrictEqual(await read('a', 'f', 'Function'), { Parameters: ['Returns: bigint', '@x: int'] });
			assert.deepStrictEqual(await read('a', 't', 'Function'), { Parameters: ['@x: int'], Columns: ['y: int, null'] });

			// "Modify", "DROP To" and "DELETE To" give scripts the server accepts.
			const scripts = new ScriptGeneratorService(manager, new DatabaseService(manager));
			for (const [name, type, script] of [['a.p', 'Procedure', 'alter'], ['a.f', 'Function', 'alter'], ['dbo.vUses', 'View', 'alter'], ['a.b', 'Table', 'delete']]) {
				await (await session.get()).createRequest().batch(`USE [${DB}]`);
				await (await session.get()).createRequest().batch(await scripts.generateScript(DB, name, type, script));
			}
			await (await session.get()).createRequest().batch(await scripts.generateScript(DB, 'a.p', 'Procedure', 'drop'));
			assert.strictEqual(await exists('a.p'), false);
		} finally {
			await manager.executeQuery(`USE [${DB}]; DROP PROCEDURE IF EXISTS a.p; DROP FUNCTION IF EXISTS a.f; DROP FUNCTION IF EXISTS a.t; DROP TABLE IF EXISTS a.b; DROP SCHEMA a`);
		}
	});

	test('the objects that refer to one are found', async () => {
		assert.deepStrictEqual(await getDependents(manager, DB, 'dbo', 'Victim'), ['dbo.vUses']);
		assert.deepStrictEqual(await getDependents(manager, DB, 'dbo', 'vUses'), []);
	});

	test('rename: the table has the new name, and the confirmation had listed the view that refers to it', async () => {
		await handlers.handleRename(DB, 'dbo', 'Victim', 'Table');
		assert.ok(confirmed[0].includes('dbo.vUses'));
		assert.strictEqual(await exists('dbo.Victim'), false);
		assert.strictEqual(await exists('dbo.Renamed'), true);
		assert.deepStrictEqual(posts.map(p => p.command), ['instanceChanged']);
	});

	test('delete: the table is gone', async () => {
		await handlers.handleDrop(DB, 'dbo', 'vUses', 'View');
		assert.strictEqual(await exists('dbo.vUses'), false);
		assert.strictEqual(await exists('dbo.Victim'), true);
	});

	test('delete of a table a foreign key points to is refused by the server, and reported', async () => {
		await manager.executeQuery(`USE [${DB}]; EXEC('CREATE TABLE dbo.Child (id int, v int REFERENCES dbo.Victim(id))')`);
		await handlers.handleDrop(DB, 'dbo', 'Victim', 'Table');
		assert.strictEqual(posts[0].command, 'error');
		assert.strictEqual(await exists('dbo.Victim'), true);
	});

	test('a name with brackets and quotes is dealt with', async () => {
		await manager.executeQuery(`USE [${DB}]; EXEC('CREATE TABLE dbo.[we]]ird''name] (id int)')`);
		await handlers.handleDrop(DB, 'dbo', "we]ird'name", 'Table');
		assert.strictEqual(await exists("dbo.[we]]ird''name]"), false);
	});

	test('a table named with a dot is dropped, and the one it looks like is left', async () => {
		await manager.executeQuery(`USE [${DB}]; EXEC('CREATE SCHEMA a'); EXEC('CREATE TABLE a.b (id int)'); EXEC('CREATE TABLE dbo.[a.b] (id int)')`);
		await handlers.handleDrop(DB, 'dbo', 'a.b', 'Table');
		assert.strictEqual(await exists('dbo.[a.b]'), false);
		assert.strictEqual(await exists('a.b'), true);
		await manager.executeQuery(`USE [${DB}]; DROP TABLE a.b; DROP SCHEMA a`);
	});
});
