const assert = require('assert');
const path = require('path');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const ManagementReports = require('../database/managementReports');
const { splitBatches } = require('../database/sqlBatches');

// === Live: reports whose answer is acted upon (restore this, drop that) are checked against what is really there ===
//
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). It creates two scratch databases, and a folder of
// backups in the backup directory of the instance; all of it is removed at the end.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'SqlWayfarerLiveTruth';
const BACK = `${DB}Back`;

suite('live SQL Server: reports that are acted upon', function () {
	this.timeout(90000);
	let manager;
	let reports;
	let folder;
	const run = (sql, database) => (database ? manager.executeQueryInDatabase(database, sql) : manager.executeQuery(`USE master; ${sql}`));
	const script = async text => { for (const batch of splitBatches(text)) await run(`EXEC(N'${batch.sql.replace(/'/g, "''")}')`); };
	const rowsOf = report => report.sections[0].rows;

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager({
			getConnection: () => ({ name: 'live', server: live.server, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
			getConnectionPassword: async () => live.password
		});
		await manager.connectWithSaved('live');
		for (const name of [DB, BACK]) await run(`IF DB_ID('${name}') IS NOT NULL BEGIN ALTER DATABASE ${name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${name}; END`);
		await run(`CREATE DATABASE ${DB}; ALTER DATABASE ${DB} SET RECOVERY FULL`);
		await run('CREATE TABLE dbo.Parent (a int, b int, PRIMARY KEY (a, b)); CREATE TABLE dbo.T (id int PRIMARY KEY, a int, b int, c int, d int, e int, f int, CONSTRAINT FK_AB FOREIGN KEY (a, b) REFERENCES dbo.Parent (a, b), CONSTRAINT FK_C FOREIGN KEY (c) REFERENCES dbo.T (id), CONSTRAINT FK_D FOREIGN KEY (d) REFERENCES dbo.T (id))', DB);
		reports = new ManagementReports({ connectionManager: manager, databaseService: new DatabaseService(manager) });
		const directory = (await run("SELECT CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS nvarchar(260)) AS d")).recordset[0].d;
		if (directory) {
			folder = `${directory.replace(/[\\/]$/, '')}${directory.includes('/') ? '/' : '\\'}${DB}`;
			await run(`EXEC master.sys.xp_create_subdir N'${folder}'`);
		}
	});
	suiteTeardown(async () => {
		if (!manager) return;
		for (const name of [DB, BACK]) try { await run(`IF DB_ID('${name}') IS NOT NULL BEGIN IF DATABASEPROPERTYEX('${name}', 'Status') = 'ONLINE' ALTER DATABASE ${name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${name}; END`); } catch { /* ignore */ }
		try { await run(`EXEC msdb.dbo.sp_delete_database_backuphistory N'${DB}'; EXEC msdb.dbo.sp_delete_database_backuphistory N'${BACK}'`); } catch { /* ignore */ }
		await manager.dispose();
		if (folder) try { require('fs').rmSync(path.normalize(folder), { recursive: true, force: true }); } catch { /* the folder of the server is not on this computer */ }
	});

	test('I9: the index that has more is the one to keep, and what would be lost is said', async () => {
		await run(`CREATE INDEX IX_Poor ON dbo.T (c); CREATE INDEX IX_Rich ON dbo.T (c) INCLUDE (d, e);
			CREATE INDEX IX_Start ON dbo.T (e) INCLUDE (d); CREATE INDEX IX_Long ON dbo.T (e, f);
			CREATE INDEX IX_X ON dbo.T (f) INCLUDE (a); CREATE INDEX IX_Y ON dbo.T (f) INCLUDE (b);
			CREATE INDEX IX_Twin1 ON dbo.T (d); CREATE INDEX IX_Twin2 ON dbo.T (d)`, DB);
		const found = rowsOf(await reports.run('I9', DB, {})).map(r => [r.index_name, r.made_redundant_by, r.lost_includes]);
		assert.deepStrictEqual(found, [['IX_Poor', 'IX_Rich', ''], ['IX_Start', 'IX_Long', 'd'], ['IX_Twin2', 'IX_Twin1', ''], ['IX_Y', 'IX_X', 'b']]);
		await run('DROP INDEX IX_Poor ON dbo.T; DROP INDEX IX_Rich ON dbo.T; DROP INDEX IX_Twin1 ON dbo.T; DROP INDEX IX_Twin2 ON dbo.T', DB);
	});

	test('I10: the order of the columns does not matter, a filter does', async () => {
		await run('CREATE INDEX IX_BA ON dbo.T (b, a, c); CREATE INDEX IX_NotNull ON dbo.T (c) WHERE c IS NOT NULL; CREATE INDEX IX_Some ON dbo.T (d) WHERE e = 1', DB);
		assert.deepStrictEqual(rowsOf(await reports.run('I10', DB, {})).map(r => r.foreign_key), ['FK_D']);
	});

	test('B21 and B25: a backup on two files, then a restore in the past: the plans restore', async function () {
		if (!folder) return this.skip();
		const file = name => `N'${folder}${folder.includes('/') ? '/' : '\\'}${name}'`;
		await run('CREATE TABLE dbo.Steps (n int); INSERT dbo.Steps VALUES (1)', DB);
		await run(`BACKUP DATABASE ${DB} TO DISK = ${file('full_1.bak')}, DISK = ${file('full_2.bak')} WITH FORMAT`);
		await run('INSERT dbo.Steps VALUES (2)', DB);
		await run(`BACKUP LOG ${DB} TO DISK = ${file('log1.trn')}`);
		await run('INSERT dbo.Steps VALUES (3)', DB);
		await run(`BACKUP LOG ${DB} TO DISK = ${file('abandoned.trn')}`);
		await run(`ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; RESTORE DATABASE ${DB} FROM DISK = ${file('full_1.bak')}, DISK = ${file('full_2.bak')} WITH REPLACE, NORECOVERY; RESTORE LOG ${DB} FROM DISK = ${file('log1.trn')} WITH RECOVERY; ALTER DATABASE ${DB} SET MULTI_USER`);
		await run('INSERT dbo.Steps VALUES (40)', DB);
		// The new log goes further than the abandoned one: its LSNs alone would put it after.
		await run('SELECT a.* INTO dbo.Filler FROM sys.all_columns a; DROP TABLE dbo.Filler', DB);
		await run(`BACKUP LOG ${DB} TO DISK = ${file('after.trn')}`);

		for (const [id, database, given] of [['B21', null, { folder, databaseFilter: DB, target: BACK, replace: 'YES' }], ['B25', DB, { target: BACK, replace: 'YES' }]]) {
			const report = await reports.run(id, database, given);
			const longest = rowsOf(report).find(row => row.chain === 'Full + 2 logs');
			assert.ok(longest, JSON.stringify(rowsOf(report)));
			const text = report.rowLink.scripts[longest.plan];
			assert.ok(text.includes('full_1.bak') && text.includes('full_2.bak') && !text.includes('abandoned'), text);
			await script(text);
			assert.deepStrictEqual((await run('SELECT n FROM dbo.Steps ORDER BY n', BACK)).recordset.map(r => r.n), [1, 2, 40], id);
			assert.ok(report.sections[1].rows.some(row => row.part === '2 of 2'));
		}
	});
});
