// The real SqlPackage on scratch databases: extract, compare, run the script, export, import.
// Opt-in: SQLWAYFARER_TEST_SQL (see AGENTS.md) and SQLWAYFARER_TEST_SQLPACKAGE, the path of the tool.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sql = require('mssql');
const ConnectionManager = require('../database/ConnectionManager');
const { findSqlPackage } = require('../database/sqlPackage');
const { prepareSqlcmd } = require('../database/sqlcmd');
const DacpacHandlers = require('../panels/handlers/DacpacHandlers');
const { liveStorage } = require('./support/liveTabs');

const SOURCE = 'Wayfarer Dac"Source', TARGET = 'WayfarerDacTarget', IMPORTED = 'WayfarerDacImported';
const quote = name => `[${name.replace(/]/g, ']]')}]`;

suite('live SQL Server: DACPAC and BACPAC files', function () {
	this.timeout(600000);
	let manager, folder, handlers, posted, said, answer;

	const run = (database, text) => manager.executeQueryInDatabase(database, `${text}\nUSE master;`);
	const value = async (database, text) => Object.values((await run(database, text)).recordset[0])[0];
	const drop = name => run('master', `IF DB_ID(N'${name}') IS NOT NULL BEGIN ALTER DATABASE ${quote(name)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${quote(name)}; END`);
	const compare = async (dropExtra, dataLoss) => {
		await handlers.handleCompare(TARGET, path.join(folder, 'schema.dacpac'), dropExtra, dataLoss);
		const result = posted[posted.length - 1];
		assert.strictEqual(result.command, 'dacpacResult', result.message);
		return result;
	};
	const names = (result, operation) => result.operations.filter(op => op.name === operation).flatMap(op => op.items.map(item => item.name));
	// Like the editor in SQLCMD mode: batch by batch, until the first error.
	const runScript = async script => {
		const prepared = await prepareSqlcmd(script, {});
		assert.ok(prepared.ok, JSON.stringify(prepared));
		const pool = await new sql.ConnectionPool({ ...JSON.parse(process.env.SQLWAYFARER_TEST_SQL), requestTimeout: 60000, pool: { min: 1, max: 1 } }).connect();
		try {
			for (const batch of prepared.batches) {
				try { await pool.request().batch(batch.sql); } catch (error) {
					if (batch.onError === 'exit') return error.message;
				}
			}
			return null;
		} finally { await pool.close(); }
	};

	suiteSetup(async function () {
		const configured = process.env.SQLWAYFARER_TEST_SQLPACKAGE;
		if (!process.env.SQLWAYFARER_TEST_SQL || !configured) return this.skip();
		const tool = findSqlPackage({ configured });
		assert.ok(tool, `no SqlPackage at ${configured}`);
		manager = new ConnectionManager(liveStorage(JSON.parse(process.env.SQLWAYFARER_TEST_SQL)));
		await manager.connectWithSaved('live');
		folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dacpac live '));
		posted = [];
		said = [];
		handlers = new DacpacHandlers(message => posted.push(message), {
			connectionManager: manager,
			findTool: () => tool,
			ui: {
				offerInstall: async () => {}, ask: async () => IMPORTED, confirm: async () => true,
				openFile: async () => path.join(folder, 'data.bacpac'), saveFile: async () => answer,
				progress: (title, work) => work(new AbortController().signal, () => {}),
				done: async message => said.push(message), error: message => said.push(`error: ${message}`)
			}
		});
		for (const name of [SOURCE, TARGET, IMPORTED]) await drop(name);
		await run('master', `CREATE DATABASE ${quote(SOURCE)}; CREATE DATABASE ${quote(TARGET)};`);
		await run(SOURCE, `CREATE TABLE dbo.Customer (Id int NOT NULL CONSTRAINT PK_Customer PRIMARY KEY, Name nvarchar(50) NOT NULL);
			EXEC('CREATE VIEW dbo.CustomerNames AS SELECT Name FROM dbo.Customer'); INSERT dbo.Customer VALUES (1, N'Ann'), (2, N'Élodie');`);
		await run(TARGET, `CREATE TABLE dbo.Customer (Id int NOT NULL CONSTRAINT PK_Customer PRIMARY KEY, Name nvarchar(50) NOT NULL, Old int NULL);
			INSERT dbo.Customer VALUES (1, N'Ann', 5); CREATE TABLE dbo.Extra (Id int); CREATE USER WayfarerDacUser WITHOUT LOGIN; CREATE ROLE WayfarerDacRole;
			ALTER ROLE WayfarerDacRole ADD MEMBER WayfarerDacUser; GRANT SELECT ON dbo.Customer TO WayfarerDacRole;`);
	});

	suiteTeardown(async () => {
		if (!folder) return;
		for (const name of [SOURCE, TARGET, IMPORTED]) await drop(name);
		await manager.dispose();
		fs.rmSync(folder, { recursive: true, force: true });
	});

	test('extract a DACPAC', async () => {
		answer = path.join(folder, 'schema.dacpac');
		await handlers.handleExtract(SOURCE);
		assert.deepStrictEqual(said, ['schema.dacpac was written.']);
		assert.ok(fs.statSync(answer).size > 0);
	});

	test('compared: nothing of the database is dropped unless it is asked', async () => {
		const careful = await compare(false, false);
		assert.ok(names(careful, 'Create').includes('[dbo].[CustomerNames]'), JSON.stringify(careful.operations));
		assert.ok(!names(careful, 'Drop').includes('[dbo].[Extra]'), JSON.stringify(careful.operations));
		const bold = await compare(true, false);
		assert.ok(names(bold, 'Drop').includes('[dbo].[Extra]'), JSON.stringify(bold.operations));
		assert.ok(!/WayfarerDac(User|Role)/.test(bold.script), bold.script);
		assert.ok(bold.operations.some(op => op.items.some(item => item.issues.length > 0)), 'the column that goes is said');
	});

	test('the script stops before it loses rows', async () => {
		const { script } = await compare(true, false);
		assert.match(String(await runScript(script)), /data loss/i);
		assert.strictEqual(await value(TARGET, 'SELECT Old FROM dbo.Customer'), 5);
	});

	test('the script makes the database like the file, and leaves its accounts alone', async () => {
		const { script } = await compare(true, true);
		assert.strictEqual(await runScript(script), null);
		assert.strictEqual(await value(TARGET, "SELECT COUNT(*) FROM sys.columns WHERE object_id = OBJECT_ID('dbo.Customer')"), 2);
		assert.strictEqual(await value(TARGET, 'SELECT Name FROM dbo.Customer'), 'Ann');
		assert.strictEqual(await value(TARGET, "SELECT COUNT(*) FROM sys.database_permissions WHERE grantee_principal_id = USER_ID('WayfarerDacRole')"), 1);
		assert.strictEqual(await value(TARGET, "SELECT IS_ROLEMEMBER('WayfarerDacRole', 'WayfarerDacUser')"), 1);
		assert.deepStrictEqual((await compare(true, true)).operations, []);
	});

	test('export a BACPAC, and import it in a new database', async () => {
		said.length = 0;
		answer = path.join(folder, 'data.bacpac');
		await handlers.handleExport(SOURCE);
		await handlers.handleImport();
		assert.deepStrictEqual(said, ['data.bacpac was written.', `The database ${IMPORTED} was created.`]);
		assert.strictEqual(await value(IMPORTED, "SELECT COUNT(*) FROM dbo.Customer WHERE Name = N'Élodie'"), 1);
	});

	test('an error of the server is told', async () => {
		await handlers.handleCompare('WayfarerDacNone', path.join(folder, 'missing.dacpac'));
		const message = posted[posted.length - 1];
		assert.ok(message.command === 'dacpacFailed' && message.message.length > 10, JSON.stringify(message));
	});
});
