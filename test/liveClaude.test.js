const assert = require('assert');
const reader = require('../database/claudeReader');

const config = process.env.SQLWAYFARER_TEST_SQL ? JSON.parse(process.env.SQLWAYFARER_TEST_SQL) : null;
const DATABASE = `WayfarerClaude${process.pid}`;
const ROW = 'a row nobody may see';

// What Claude reads, on a real server: whole, without the rows nor what is hidden.
(config ? suite : suite.skip)('live SQL Server: what Claude can read', function () {
	this.timeout(60000);
	let master, pool, readers, run;
	const nothing = () => false;

	suiteSetup(async () => {
		const sql = require('mssql');
		master = await new sql.ConnectionPool({ ...config, database: 'master' }).connect();
		await master.request().batch(`CREATE DATABASE ${DATABASE} COLLATE French_CI_AS`);
		pool = await new sql.ConnectionPool({ ...config, database: DATABASE }).connect();
		for (const batch of [
			'CREATE SCHEMA hr', 'CREATE TYPE dbo.Code FROM varchar(12)',
			`CREATE TABLE dbo.Customer (Id int IDENTITY PRIMARY KEY, Name nvarchar(50) NOT NULL UNIQUE, Mail varchar(max))`,
			`CREATE TABLE dbo.Orders (Id int NOT NULL, Line int NOT NULL, CustomerId int NOT NULL REFERENCES dbo.Customer (Id) ON DELETE CASCADE, Code dbo.Code, Price decimal(9,2) NOT NULL CONSTRAINT DF_Price DEFAULT (0),
				Quantity int NOT NULL CONSTRAINT CK_Quantity CHECK (Quantity > 0), Total AS (Price * Quantity), At datetime2(3), PRIMARY KEY (Id, Line))`,
			'CREATE TABLE hr.Salary (Id int PRIMARY KEY, Amount money)',
			'CREATE TRIGGER hr.trSalary ON hr.Salary AFTER UPDATE AS SELECT 1 AS x',
			'CREATE TRIGGER dbo.trOrders ON dbo.Orders AFTER INSERT, DELETE AS UPDATE dbo.Customer SET Mail = Mail WHERE Id = 0',
			"CREATE PROCEDURE dbo.Report AS EXEC sp_executesql N'SELECT 1', N'@password varchar(9)', @password = 'hunter2'; SELECT Id, Total FROM dbo.Orders",
			'CREATE PROCEDURE dbo.Hidden WITH ENCRYPTION AS SELECT 1 AS x',
			"EXEC sp_addextendedproperty 'MS_Description', 'What the customer ordered', 'SCHEMA', 'dbo', 'TABLE', 'Orders'",
			`INSERT dbo.Customer (Name, Mail) VALUES (N'${ROW}', '${ROW}'); INSERT dbo.Orders (Id, Line, CustomerId, Code, Quantity) VALUES (1, 1, 1, 'x', 1)`
		]) await pool.request().batch(batch);
		readers = await new sql.ConnectionPool({ ...config, database: 'master' }).connect();
		run = async (text, params) => {
			const request = readers.request();
			for (const [name, value] of Object.entries(params || {})) request.input(name, sql.NVarChar, value);
			// Like the extension: from a connection that is in master, in another collation.
			const { recordset } = await request.query(`USE ${DATABASE};\n${text}\nUSE master;`);
			assert.ok(!JSON.stringify(recordset || []).includes(ROW), 'a row came out');
			return recordset || [];
		};
	});
	suiteTeardown(async () => {
		if (readers) await readers.close();
		if (pool) await pool.close();
		if (master) {
			await master.request().batch(`IF DB_ID('${DATABASE}') IS NOT NULL BEGIN ALTER DATABASE ${DATABASE} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DATABASE}; END`);
			await master.close();
		}
	});

	test('a table, with all that holds it', async () => {
		const { text } = await reader.readObjects(run, { names: ['orders'] }, nothing);
		for (const part of ['TABLE dbo.Orders -- What the customer ordered', 'Code dbo.Code (varchar(12))', 'Price decimal(9,2) NOT NULL DEFAULT ((0))', 'Total AS ([Price]*[Quantity])', 'At datetime2(3)',
			'PRIMARY KEY (Id, Line)', 'CHECK CK_Quantity ([Quantity]>(0))', 'FOREIGN KEY (CustomerId) -> dbo.Customer (Id) ON DELETE CASCADE', 'TRIGGER dbo.trOrders AFTER INSERT, DELETE']) assert.ok(text.includes(part), `${part}\n${text}`);
		const customer = (await reader.readObjects(run, { names: ['dbo.Customer'] }, nothing)).text;
		assert.ok(customer.includes('UNIQUE (Name)') && customer.includes('REFERENCED BY dbo.Orders (CustomerId)') && customer.includes('Mail varchar(max)'), customer);
	});

	test('a code, its password masked, and an encrypted one', async () => {
		const { text } = await reader.readObjects(run, { names: ['dbo.Report', 'dbo.Hidden'] }, nothing);
		assert.ok(text.includes("@password = '***'") && !text.includes('hunter2') && text.includes('SELECT Id, Total FROM dbo.Orders'), text);
		assert.match(text, /PROCEDURE dbo\.Hidden\n\(its code cannot be read/);
	});

	test('the searches, the first look and the uses, without what is hidden', async () => {
		const hidden = reader.hider('hr.*');
		assert.match((await reader.search(run, { text: 'CUSTOMER ordered' }, hidden)).text, /dbo\.Orders \(table\)\n {4}description/);
		assert.match((await reader.search(run, { text: 'quantity', in: 'columns' }, hidden)).text, /column Quantity/);
		assert.match((await reader.search(run, { text: '100%_[x' }, hidden)).text, /Nothing matches/);
		assert.match((await reader.search(run, { text: 'salary' }, hidden)).text, /Nothing matches/);
		assert.match((await reader.search(run, { text: 'salary' }, nothing)).text, /hr\.Salary/);
		assert.ok(!/hr/.test((await reader.search(run, { type: 'trigger' }, hidden)).text));
		const first = (await reader.overview(run, hidden)).text;
		assert.ok(/dbo: /.test(first) && !/hr/.test(first), first);
		const uses = (await reader.whoUses(run, { name: 'dbo.Orders' }, hidden)).text;
		assert.ok(/dbo\.Report \(procedure\)/.test(uses) && /dbo\.Orders -> dbo\.Customer/.test(uses), uses);
	});

	test('a domain is compared with the server, its queries are not run', async () => {
		const domain = {
			format: 'sqlwayfarer.domain', formatVersion: 1, id: 'orders', title: 'Orders', database: DATABASE, summary: '',
			tables: [{ name: 'dbo.Orders', role: '', columns: ['Id', 'Total'] }, { name: 'dbo.Customer', role: '', columns: ['Id'] }], links: [{ from: { table: 'dbo.Orders', column: 'CustomerId' }, to: { table: 'dbo.Customer', column: 'Id' }, kind: 'foreign key' }],
			rules: [{ kind: 'rule', title: 'Computed', text: 'x', about: [{ object: 'dbo.Orders', column: 'Total' }], sources: [{ type: 'constraint', object: 'dbo.Orders', quote: '[Price]*[Quantity]' }] }],
			snippets: [{ title: 'Q', why: '', about: [], parameters: [{ name: '@id', type: 'int' }], sql: 'SELECT Total FROM dbo.Orders WHERE Id = @id; DELETE dbo.Orders' }]
		};
		assert.deepStrictEqual((await reader.checkWritten(run, DATABASE, domain, nothing)).problems, []);
		assert.strictEqual((await pool.request().query('SELECT COUNT(*) AS n FROM dbo.Orders')).recordset[0].n, 1);
		domain.snippets[0].sql = 'SELECT Nope FROM dbo.Orders';
		assert.match((await reader.checkWritten(run, DATABASE, domain, nothing)).problems.join(), /snippet "Q".*Nope/);
	});
});
