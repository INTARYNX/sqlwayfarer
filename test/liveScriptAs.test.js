const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const CommentsService = require('../database/CommentsService');
const ScriptGeneratorService = require('../database/ScriptGeneratorService');
const { readTableModel } = require('../database/schemaCatalog');
const { splitBatches } = require('../database/sqlBatches');

// === Live: what the "Script" button writes is run, on a database at the compatibility level 100 ===
//
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). It creates two scratch
// databases (the table, and the one its script is run on) and drops them.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'SqlWayfarerLiveScriptAs';
const COPY = `${DB}Copy`;

const TABLES = [
	'CREATE TYPE dbo.Code FROM varchar(12) NOT NULL',
	'CREATE TYPE dbo.Lines AS TABLE (n int)',
	'CREATE DEFAULT dbo.D_Zero AS 0',
	'CREATE RULE dbo.R_Positive AS @v >= 0',
	'CREATE TABLE dbo.Parent (a int NOT NULL, b int NOT NULL, CONSTRAINT PK_Parent PRIMARY KEY (b, a))'
];
const SOURCE = [
	...TABLES,
	`CREATE TABLE dbo.[Odd.Table] (
		dropped int NULL,
		Id decimal(38, 0) IDENTITY(100000000000000000000, 5) NOT NULL,
		[a, b] int NOT NULL,
		b int NULL,
		Name nvarchar(20) COLLATE Latin1_General_BIN2 NULL CONSTRAINT DF_Name DEFAULT (N'x'),
		Stamp datetime NOT NULL DEFAULT (getdate()),
		Doubled AS (b * 2) PERSISTED,
		Ref dbo.Code,
		Old int NULL,
		Guid uniqueidentifier ROWGUIDCOL NOT NULL CONSTRAINT DF_Guid DEFAULT (newid()),
		Many varchar(10) SPARSE NULL,
		CONSTRAINT PK_Odd PRIMARY KEY NONCLUSTERED (Id DESC),
		CONSTRAINT UQ_Odd UNIQUE (Ref, [a, b]) WITH (IGNORE_DUP_KEY = ON))`,
	'ALTER TABLE dbo.[Odd.Table] DROP COLUMN dropped',
	"EXEC sp_bindefault 'dbo.D_Zero', 'dbo.[Odd.Table].Old'",
	"EXEC sp_bindrule 'dbo.R_Positive', 'dbo.[Odd.Table].Old'",
	'CREATE CLUSTERED INDEX CX_Odd ON dbo.[Odd.Table] (Stamp DESC, b) WITH (FILLFACTOR = 80)',
	'CREATE INDEX IX_Odd ON dbo.[Odd.Table] (Name, [a, b] DESC) INCLUDE (Guid) WHERE (b IS NOT NULL)',
	'CREATE INDEX IX_Off ON dbo.[Odd.Table] (Old)',
	'ALTER INDEX IX_Off ON dbo.[Odd.Table] DISABLE',
	'ALTER TABLE dbo.[Odd.Table] WITH NOCHECK ADD CONSTRAINT CK_Late CHECK (b > 0)',
	'ALTER TABLE dbo.[Odd.Table] ADD CONSTRAINT CK_Off CHECK (b < 1000)',
	'ALTER TABLE dbo.[Odd.Table] NOCHECK CONSTRAINT CK_Off',
	'ALTER TABLE dbo.[Odd.Table] ADD CONSTRAINT FK_Odd FOREIGN KEY (b, [a, b]) REFERENCES dbo.Parent (b, a) ON DELETE CASCADE',
	'CREATE TRIGGER dbo.TR_Odd ON dbo.[Odd.Table] AFTER INSERT AS RETURN',
	`CREATE PROCEDURE dbo.Everything @id uniqueidentifier, @d datetime, @d2 datetimeoffset, @t time, @q int = 7, @c dbo.Code, @m money, @x xml, @b varbinary(8), @flag bit,
		@l dbo.Lines READONLY, @o int OUTPUT, @h hierarchyid, @n sysname AS SET @o = @q + (SELECT COUNT(*) FROM @l)`,
	"CREATE FUNCTION dbo.OneOf (@id uniqueidentifier, @d datetime, @c dbo.Code) RETURNS int AS BEGIN RETURN 1 END",
	'CREATE TABLE dbo.Plain (Id int IDENTITY PRIMARY KEY, Name nvarchar(20) NOT NULL, Day date NOT NULL, Note varchar(10) NULL)'
];

suite('live SQL Server: the scripts of the "Script" button', function () {
	this.timeout(60000);
	let manager;
	let service;
	let scripts;
	const run = (database, text) => manager.executeQueryInDatabase(database, text);
	const inBatches = async (database, text) => { for (const batch of splitBatches(text)) await run(database, `EXEC(N'${batch.sql.replace(/'/g, "''")}')`); };

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager({
			getConnection: () => ({ name: 'live', server: live.server, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
			getConnectionPassword: async () => live.password
		});
		await manager.connectWithSaved('live');
		for (const name of [DB, COPY]) await manager.executeQuery(`IF DB_ID('${name}') IS NOT NULL BEGIN ALTER DATABASE ${name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${name}; END; CREATE DATABASE ${name}; ALTER DATABASE ${name} SET COMPATIBILITY_LEVEL = 100`);
		for (const text of SOURCE) await run(DB, `EXEC(N'${text.replace(/'/g, "''")}')`);
		for (const text of TABLES) await run(COPY, `EXEC(N'${text.replace(/'/g, "''")}')`);
		service = new DatabaseService(manager);
		scripts = new ScriptGeneratorService(manager, service);
	});
	suiteTeardown(async () => {
		if (!manager) return;
		for (const name of [DB, COPY]) try { await manager.executeQuery(`USE master; ALTER DATABASE ${name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${name}`); } catch { /* ignore */ }
		await manager.dispose();
	});

	test('the details of a table at the compatibility level 100, its keys in their order', async () => {
		const details = await service.getTableDetails(DB, 'dbo.Parent');
		assert.strictEqual(details.indexes[0].columns, 'b, a');
		const odd = await service.getTableDetails(DB, 'dbo.[Odd.Table]');
		const index = odd.indexes.find(ix => ix.index_name === 'IX_Odd');
		assert.strictEqual(index.columns, 'Name, a, b DESC');
		assert.deepStrictEqual(index.columnNames, ['Name', 'a, b']);
		assert.strictEqual(index.included_columns, 'Guid');
		assert.strictEqual(odd.columns.find(c => c.COLUMN_NAME === 'Id').IDENTITY_SEED, '100000000000000000000');
	});

	test('CREATE: the table made again from its script is the same one', async () => {
		const script = await scripts.generateScript(DB, 'dbo.[Odd.Table]', 'Table', 'create');
		assert.ok(script.startsWith('-- Not in this script:\n--   - triggers: [TR_Odd]\n'), script);
		await inBatches(COPY, script);
		const [before, after] = [await readTableModel(manager, DB, 'dbo', 'Odd.Table'), await readTableModel(manager, COPY, 'dbo', 'Odd.Table')];
		after.extra.triggers = before.extra.triggers;
		// The name the server chose for the default of Stamp.
		for (const model of [before, after]) for (const c of model.columns) if (c.default && c.default.systemNamed) c.default.name = '';
		assert.deepStrictEqual(after, before);
		assert.deepStrictEqual(before.extra.bound.map(b => [b.kind, b.object, b.column]), [['default', '[dbo].[D_Zero]', 'Old'], ['rule', '[dbo].[R_Positive]', 'Old']]);
	});

	test('EXEC and SELECT run as they are written, on the types a constant is not obvious for', async () => {
		const exec = await scripts.generateScript(DB, 'dbo.Everything', 'Procedure', 'exec');
		assert.ok(exec.includes('@q = 7, -- int, optional'), exec);
		assert.strictEqual((await run(DB, exec)).recordset[0].o, 7);
		assert.strictEqual((await run(DB, await scripts.generateScript(DB, 'dbo.OneOf', 'Function', 'select'))).recordset[0].result, 1);
	});

	test('INSERT, UPDATE and DELETE run as they are written', async () => {
		await run(DB, await scripts.generateScript(DB, 'dbo.Plain', 'Table', 'insert'));
		assert.strictEqual((await run(DB, 'SELECT COUNT(*) AS n FROM dbo.Plain')).recordset[0].n, 1);
		await run(DB, await scripts.generateScript(DB, 'dbo.Plain', 'Table', 'update'));
		await run(DB, await scripts.generateScript(DB, 'dbo.Plain', 'Table', 'delete'));
	});

	test('the descriptions stay on their column once another one was dropped', async () => {
		const comments = new CommentsService(manager);
		await comments.updateColumnDescription(DB, 'dbo.[Odd.Table]', 'b', 'the b');
		await comments.updateColumnDescription(DB, 'dbo.[Odd.Table]', 'b', 'the b, again');
		const read = async () => (await comments.getTableExtendedProperties(DB, 'dbo.[Odd.Table]')).columnDescriptions.map(c => [c.columnName, c.description]);
		assert.deepStrictEqual(await read(), [['b', 'the b, again']]);
		await comments.deleteColumnDescription(DB, 'dbo.[Odd.Table]', 'b');
		assert.deepStrictEqual(await read(), []);
	});

	test('a table that is not there is said', async () => {
		await assert.rejects(() => scripts.generateScript(DB, 'dbo.Nothing', 'Table', 'create'), /could not be read/);
	});
});
