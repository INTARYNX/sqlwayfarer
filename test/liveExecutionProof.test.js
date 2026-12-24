// A procedure really run, rolled back, and what its plans prove. Opt-in: SQLWAYFARER_TEST_SQL (see AGENTS.md).
const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const ExecutionProof = require('../database/ExecutionProof');
const { PlanEvidence } = require('../database/planEvidence');
const BabelfishSqlParser = require('../database/BabelfishSqlParser');
const { liveStorage } = require('./support/liveTabs');

const DATABASE = "Wayfarer]Proof's";
const quoted = `[${DATABASE.replace(/]/g, ']]')}]`;

suite('live SQL Server: a run that proves what a procedure does', function () {
	this.timeout(120000);
	let manager, proof;
	const run = text => manager.executeQueryInDatabase(DATABASE, `${text}\nUSE master;`);
	const value = async text => Object.values((await run(text)).recordset[0])[0];
	const drop = () => manager.executeQuery(`IF DB_ID(N'${DATABASE.replace(/'/g, "''")}') IS NOT NULL BEGIN ALTER DATABASE ${quoted} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${quoted}; END`);
	const table = (result, name) => result.evidence.tables.find(t => t.name === name);

	suiteSetup(async function () {
		if (!process.env.SQLWAYFARER_TEST_SQL) return this.skip();
		manager = new ConnectionManager(liveStorage(JSON.parse(process.env.SQLWAYFARER_TEST_SQL)));
		await manager.connectWithSaved('live');
		await drop();
		await manager.executeQuery(`CREATE DATABASE ${quoted}`);
		for (const text of [
			'CREATE TABLE dbo.Customers (Id int PRIMARY KEY, Name nvarchar(50))',
			'CREATE TABLE dbo.Orders (Id int IDENTITY PRIMARY KEY, CustomerId int NOT NULL REFERENCES dbo.Customers(Id) ON DELETE CASCADE, Total money)',
			'CREATE TABLE dbo.Audit (Id int IDENTITY PRIMARY KEY, What nvarchar(100), Amount money)',
			'CREATE TABLE dbo.Archive_2026 (Id int, Total money)', 'CREATE TABLE dbo.Staging (Id int)', 'CREATE TABLE dbo.ErrorLog (Message nvarchar(4000))',
			"INSERT dbo.Customers VALUES (1, N'Ann'), (2, N'Bob'); INSERT dbo.Staging VALUES (1), (2)",
			'CREATE FUNCTION dbo.Opaque(@i int) RETURNS int AS BEGIN DECLARE @r int = 0; WHILE @r < 2 SELECT @r += COUNT(*) + 1 FROM dbo.ErrorLog; RETURN @r END',
			"CREATE TRIGGER dbo.trOrders ON dbo.Orders AFTER INSERT AS\r\nINSERT dbo.Audit(What, Amount) SELECT N'order of ' + c.Name, i.Total * 1.2 FROM inserted i JOIN dbo.Customers c ON c.Id = i.CustomerId",
			'CREATE PROC dbo.Purge @id int AS DELETE dbo.Customers WHERE Id = @id',
			`CREATE PROC dbo.PlaceOrder @customer int, @year int AS
BEGIN
    SET NOCOUNT ON;
    TRUNCATE TABLE dbo.Staging;
    IF @customer = 99
        UPDATE dbo.Customers SET Name = N'never' WHERE Id = 99;
    BEGIN TRY
        INSERT dbo.Orders(CustomerId, Total) VALUES (@customer, 100);
        DECLARE @sql nvarchar(max) = N'INSERT dbo.Archive_' + CAST(@year AS nvarchar(4)) + N' SELECT Id, Total FROM dbo.Orders WHERE CustomerId = @c';
        EXEC sp_executesql @sql, N'@c int', @c = @customer;
    END TRY
    BEGIN CATCH
        INSERT dbo.ErrorLog VALUES (ERROR_MESSAGE());
    END CATCH;
    SELECT dbo.Opaque(1) AS n;
    EXEC dbo.Purge @customer;
END`,
			'CREATE PROC dbo.OwnTransaction AS BEGIN BEGIN TRAN; INSERT dbo.Staging VALUES (7); COMMIT; END',
			"CREATE PROC dbo.Ends AS BEGIN ROLLBACK; INSERT dbo.Staging VALUES (8); END",
			'CREATE PROC dbo.Commits AS BEGIN WHILE @@TRANCOUNT > 0 COMMIT; END',
			"CREATE PROC dbo.Outside AS BEGIN /* sp_start_job */ IF 1 = 0 EXEC (N'EXEC xp_cmdshell ''dir'''); EXEC dbo.Ends; END",
			'CREATE PROC dbo.Loops @n int AS BEGIN SET NOCOUNT ON; DECLARE @i int = 0; WHILE @i < @n BEGIN INSERT dbo.Staging VALUES (@i); SET @i += 1; END END',
			"CREATE PROC dbo.Fails AS BEGIN INSERT dbo.Staging VALUES (9); RAISERROR(N'no luck', 16, 1); END"
		]) await run(`EXEC sp_executesql N'${text.replace(/'/g, "''")}'`);
		const parser = new BabelfishSqlParser();
		parser.setEnabled(true);
		proof = new ExecutionProof(manager, parser);
	});
	suiteTeardown(async () => { if (manager) { await drop(); await manager.dispose(); } });

	test('triggers, dynamic SQL, cascades and TRUNCATE are seen, and nothing is kept', () => placeOrder());

	test('the same when the plans do not name their module, as before SQL Server 2022', async () => {
		const { add } = PlanEvidence.prototype;
		PlanEvidence.prototype.add = function (xml) { return add.call(this, String(xml).replace(/ ParentObjectId="[^"]*"/g, '')); };
		try { await placeOrder(); } finally { PlanEvidence.prototype.add = add; }
	});

	async function placeOrder() {
		const result = await proof.run(DATABASE, 'EXEC dbo.PlaceOrder @customer = 1, @year = 2026;', { objectName: 'dbo.PlaceOrder' });
		assert.deepStrictEqual([result.errors, result.stopped, result.kept, result.results], [[], null, 'no', { sets: 1, rows: 1 }]);
		const { tables, columns, opaque } = result.evidence;
		assert.deepStrictEqual(tables.map(t => t.name).sort(), ['Archive_2026', 'Audit', 'Customers', 'Orders']);
		assert.strictEqual(table(result, 'Audit').rowsWritten, 1);
		assert.strictEqual(table(result, 'Archive_2026').writes, 1);
		assert.strictEqual(table(result, 'Orders').writes, 2, 'the insert, and the cascade');
		assert.deepStrictEqual(result.truncated.map(t => t.name), ['Staging']);
		assert.deepStrictEqual(opaque, ['dbo.Opaque']);
		const amount = columns.find(c => c.name === 'Audit' && c.column === 'Amount');
		assert.deepStrictEqual(amount.sources, ['dbo.Orders.Total']);
		assert.match(amount.expressions[0], /1\.2/);
		assert.deepStrictEqual(columns.find(c => c.name === 'Audit' && c.column === 'What').sources, ['dbo.Customers.Name']);

		const module = name => result.modules.find(m => m.name === name);
		assert.deepStrictEqual(result.modules.map(m => m.name).sort(), ['Dynamic SQL and the call itself', 'dbo.PlaceOrder', 'dbo.Purge', 'dbo.trOrders']);
		assert.deepStrictEqual(module('dbo.PlaceOrder').notRun.map(s => s.line), [6, 13], 'the branch and the CATCH that were not taken');
		assert.deepStrictEqual(module('dbo.PlaceOrder').statements.map(s => s.line), [8, 15]);
		assert.deepStrictEqual(module('dbo.trOrders').statements.map(s => [s.line, s.rows]), [[2, 1]]);

		assert.strictEqual(await value('SELECT (SELECT COUNT(*) FROM dbo.Customers) * 100 + (SELECT COUNT(*) FROM dbo.Staging) * 10 + (SELECT COUNT(*) FROM dbo.Audit)'), 220);
	}

	test('a procedure with its own transaction is rolled back too', async () => {
		assert.strictEqual((await proof.run(DATABASE, 'EXEC dbo.OwnTransaction')).kept, 'no');
		assert.strictEqual(await value('SELECT COUNT(*) FROM dbo.Staging'), 2);
	});

	test('a procedure that ends our transaction is told', async () => {
		assert.strictEqual((await proof.run(DATABASE, 'EXEC dbo.Ends')).kept, 'maybe');
		assert.strictEqual(await value('SELECT COUNT(*) FROM dbo.Staging'), 2, 'what followed its ROLLBACK was in a transaction again');
		assert.strictEqual((await proof.run(DATABASE, 'EXEC dbo.Commits')).kept, 'yes');
	});

	test('what outlives a rollback is found before the run, not in the comments', async () => {
		const cautions = await proof.cautions(DATABASE, 'dbo.Outside');
		assert.deepStrictEqual(cautions.find(c => c.kind === 'outside'), { kind: 'outside', modules: ['dbo.Outside'] });
		assert.deepStrictEqual(cautions.find(c => c.kind === 'transaction'), { kind: 'transaction', modules: ['dbo.Ends'] });
		assert.strictEqual(cautions.length, 2);
		assert.deepStrictEqual(await proof.cautions(DATABASE, 'dbo.PlaceOrder'), []);
	});

	test('a call that fails still tells what it did', async () => {
		const result = await proof.run(DATABASE, 'EXEC dbo.Fails');
		assert.deepStrictEqual([result.errors, result.kept, table(result, 'Staging').writes], [['no luck'], 'no', 1]);
	});

	test('a long loop is counted, and can be stopped', async () => {
		const startedAt = Date.now();
		const all = await proof.run(DATABASE, 'EXEC dbo.Loops 3000');
		console.log(`      3000 plans in ${Date.now() - startedAt} ms`);
		assert.deepStrictEqual([all.evidence.plans, all.evidence.statements[0].count, table(all, 'Staging').rowsWritten], [3000, 3000, 3000]);
		const controller = new AbortController();
		const stopped = await proof.run(DATABASE, 'EXEC dbo.Loops 100000', { signal: controller.signal, onProgress: () => controller.abort() });
		assert.deepStrictEqual([stopped.stopped, stopped.errors, stopped.kept], ['cancelled', [], 'no']);
		assert.strictEqual((await proof.run(DATABASE, 'EXEC dbo.Loops 100000')).stopped, 'plans');
		assert.strictEqual(await value('SELECT COUNT(*) FROM dbo.Staging'), 2);
	});

	test('one batch only', async () => {
		await assert.rejects(proof.run(DATABASE, 'EXEC dbo.Ends\nGO\nEXEC dbo.Ends'), /remove GO/);
		await assert.rejects(proof.run(DATABASE, '  '), /Type the call/);
	});
});
