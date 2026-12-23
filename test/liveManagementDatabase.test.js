const assert = require('assert');
const backup = require('../database/management/backup');
const database = require('../database/management/database');
const { liveSuite } = require('./support/liveManagement');

// === Live: backups, filegroups, snapshots, change capture ... ===============

liveSuite('backups and restores', backup, { db: 'WayfarerBk', batches: ['CREATE TABLE dbo.T (Id int PRIMARY KEY)', 'INSERT dbo.T VALUES (1)'], cleanup: ["IF DB_ID('WayfarerBk_part') IS NOT NULL DROP DATABASE WayfarerBk_part"] }, live => {
	test('a backup is verified, a marked transaction and a damaged page are restored', async () => {
		const { tab, db } = live;
		const full = live.path('backup', `${db}.bak`);
		const log = live.path('backup', `${db}.trn`);
		const tail = live.path('backup', `${db}_tail.trn`);
		await tab.run('B4', { path: full }, db);
		await tab.run('B31', { path: full });
		await tab.run('B40', { mode: 'MARK', target: db, mark: 'Release' }, null, text => text.replace('-- At least one change: INSERT, UPDATE...', 'INSERT dbo.T VALUES (2);'));
		await tab.run('B6', { path: log, existing: 'OVERWRITE' }, db);
		await tab.query(`RESTORE DATABASE [${db}] FROM DISK = N'${full}' WITH REPLACE, NORECOVERY`);
		await tab.run('B40', { target: db, mark: 'Release', path: log });
		assert.strictEqual(await live.one('SELECT COUNT(*) FROM dbo.T', db), 2);

		await tab.run('B4', { path: full }, db);
		const page = await live.one(`SELECT CAST(allocated_page_file_id AS varchar(10)) + ':' + CAST(allocated_page_page_id AS varchar(10)) FROM sys.dm_db_database_page_allocations(DB_ID(), OBJECT_ID('dbo.T'), 1, NULL, 'DETAILED') WHERE page_type = 1`, db);
		await tab.run('B38', { pages: page, path: full, tailPath: tail }, db);
		assert.strictEqual(await live.one('SELECT COUNT(*) FROM dbo.T', db), 2);

		await tab.query(`RESTORE DATABASE [${db}] FROM DISK = N'${full}' WITH REPLACE, NORECOVERY`);
		await tab.run('B32', { mode: 'STANDBY', standbyFile: live.path('backup', `${db}.tuf`) }, db);
		await tab.run('B32', {}, db);
		await tab.check('B39', { target: db, path: full });
		await tab.check('B39', { mode: 'FILEGROUP', target: db, fileGroups: 'PRIMARY, Second', path: full, recovery: 'RECOVERY' });
		await tab.run('B52', { mode: 'DATABASE' }, db);
		await tab.check('B52', {});
		for (const file of [full, log, tail]) await live.deleteFile(file);
	});

	test('the file dialog lists the folders of the server, and finds a backup in them', async () => {
		const { tab, db } = live;
		const { browse, splitPath } = require('../database/serverFiles');
		const rows = (database, sql, params) => tab.handlers.rows(database, sql, params);
		const file = live.path('backup', 'WayfarerBrowse.bak');
		await tab.query(`BACKUP DATABASE [${db}] TO DISK = N'${file}' WITH INIT, COPY_ONLY`);
		const found = await browse(rows, { path: file, file: true, places: true, backups: true });
		assert.strictEqual(found.name, 'WayfarerBrowse.bak');
		assert.strictEqual(found.problem, '');
		const entry = found.entries.find(item => item.name === found.name);
		assert.ok(entry && !entry.folder && entry.size > 0 && /^\d{4}-/.test(entry.date), JSON.stringify(entry));
		assert.ok(found.drives.length > 0 && found.recent.some(item => splitPath(item.path).name === found.name));
		const above = await browse(rows, { path: found.parent });
		assert.ok(above.entries.some(item => item.folder && item.name === splitPath(found.folder).name), 'the folder above holds it');
		assert.match((await browse(rows, { path: `${found.folder}${found.folder.startsWith('/') ? '/' : '\\'}nowhere` })).problem, /does not exist/);
		await live.deleteFile(file);
	});

	test('the backups to a URL are valid T-SQL', async () => {
		const { tab, db } = live;
		for (const mode of ['FULL', 'DIFFERENTIAL', 'LOG', 'COPY_ONLY', 'RESTORE']) await tab.check('B30', { mode, url: 'https://account.blob.core.windows.net/backups/a.bak', credential: 'YES' }, db);
		await tab.check('B30', { url: 's3://minio:9000/bucket/a.bak' }, db);
	});
});

liveSuite('the database', database, {
	db: 'WayfarerDb',
	elsewhere: ['B42', 'B53', 'B54', 'B55'],
	batches: ['CREATE TABLE dbo.Orders (Id int PRIMARY KEY, Total money)', 'INSERT dbo.Orders VALUES (1, 10)', 'CREATE PROCEDURE dbo.usp_Read AS SELECT 1 AS n'],
	cleanup: ["IF DB_ID('WayfarerDb_snap') IS NOT NULL DROP DATABASE WayfarerDb_snap",
		"IF DB_ID('WayfarerDb_new') IS NOT NULL BEGIN ALTER DATABASE WayfarerDb_new SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE WayfarerDb_new; END"]
}, live => {
	test('the reports of the database', async () => {
		for (const id of ['B33', 'B35', 'B45', 'B46', 'B49', 'B56', 'B60']) await live.tab.report(id, {}, live.db);
	});

	test('a database is created, a snapshot taken, reverted and dropped', async () => {
		const { tab, db } = live;
		await tab.run('B37', { newName: `${db}_new` });
		await live.drop(`${db}_new`);
		await tab.run('B37', { newName: `${db}_new`, dataFolder: live.paths.data, logFolder: live.paths.log, owner: 'sa', collation: 'French_CI_AS', recovery: 'SIMPLE' });
		await live.drop(`${db}_new`);
		if (tab.engine.engineEdition === 4) return;
		const snapshot = `${db}_snap`;
		await tab.run('B50', { snapshotName: snapshot }, db);
		await tab.query(`DELETE [${db}].dbo.Orders`);
		assert.strictEqual((await tab.report('B49')).sections[0].rows.some(row => row.snapshot_name === snapshot), true);
		await tab.run('B51', { snapshot }, db);
		assert.strictEqual(await live.one('SELECT COUNT(*) FROM dbo.Orders', db), 1);
		await tab.run('B51', { mode: 'DROP', snapshot }, db);
		await tab.run('B50', { snapshotName: snapshot, folder: live.paths.data }, db);
		await tab.run('B51', { mode: 'DROP', snapshot }, db);
	});

	test('filegroups, scoped configurations and files', async () => {
		const { tab, db } = live;
		await tab.run('B34', { fileGroup: 'Second' }, db);
		await tab.run('B26', { logicalName: 'Second1', fileGroup: 'Second', path: live.path('data', `${db}_2.ndf`), sizeMb: '8' }, db);
		for (const mode of ['DEFAULT', 'AUTOGROW_ALL', 'AUTOGROW_SINGLE']) await tab.run('B34', { mode, fileGroup: 'Second' }, db);
		await tab.run('B34', { mode: 'DEFAULT', fileGroup: 'PRIMARY' }, db);
		for (const mode of ['READ_ONLY', 'READ_WRITE']) await tab.run('B34', { mode, fileGroup: 'Second' }, db);
		await tab.run('B28', { logicalName: 'Second1' }, db);
		await tab.run('B34', { mode: 'REMOVE', fileGroup: 'Second' }, db);
		await tab.run('B34', { fileGroup: 'Memory', kind: 'MEMORY_OPTIMIZED' }, db);
		await tab.run('B34', { mode: 'REMOVE', fileGroup: 'Memory' }, db);
		await tab.check('B41', { dataFolder: live.paths.data, logFolder: live.paths.log }, db);
		await tab.run('B36', { option: 'MAXDOP', value: '4' }, db);
		await tab.run('B36', { option: 'MAXDOP', value: 'PRIMARY', secondary: 'YES' }, db);
		await tab.run('B36', { option: 'PARAMETER_SNIFFING', value: 'off' }, db);
	});

	test('change data capture and change tracking', async () => {
		const { tab, db } = live;
		const tableName = 'dbo.Orders';
		for (const mode of ['ENABLE_DATABASE', 'DISABLE_DATABASE']) await tab.run('B47', { mode }, db);
		// The jobs of the capture are refused by a server whose @@SERVERNAME is not its name (S51 mends it).
		if (await live.one("SELECT CASE WHEN @@SERVERNAME = SERVERPROPERTY('ServerName') THEN 1 ELSE 0 END") && tab.engine.engineEdition !== 4) {
			await tab.run('B47', { tableName, netChanges: 'YES' }, db);
			await tab.run('B47', { mode: 'RETENTION' }, db);
			await tab.report('B46', {}, db);
			await tab.run('B47', { mode: 'DISABLE_TABLE', tableName }, db);
			await tab.run('B47', { mode: 'DISABLE_DATABASE' }, db);
		} else {
			for (const mode of ['ENABLE_TABLE', 'DISABLE_TABLE']) await tab.check('B47', { mode, tableName }, db);
			await tab.check('B47', { mode: 'RETENTION' }, db);
		}
		for (const mode of ['ENABLE_DATABASE', 'ENABLE_TABLE', 'DISABLE_TABLE', 'DISABLE_DATABASE']) await tab.run('B48', { mode, ...(/TABLE$/.test(mode) ? { tableName } : {}) }, db);
	});

	test('Query Store hints and clean-up, Service Broker, ledger, external data', async () => {
		const { tab, db } = live;
		await tab.run('B23', { captureMode: 'ALL' }, db);
		// The Query Store starts, and takes the queries, in the background.
		let queryId;
		for (let attempt = 0; attempt < 40 && !queryId; attempt++) {
			if (attempt) await new Promise(resolve => setTimeout(resolve, 500));
			await tab.query(`USE [${db}]; SELECT COUNT(*) AS wayfarer FROM dbo.Orders a JOIN dbo.Orders b ON b.Id = a.Id; USE [master]`);
			await tab.run('B44', {}, db);
			queryId = await live.one("SELECT TOP (1) q.query_id FROM sys.query_store_query q JOIN sys.query_store_query_text t ON t.query_text_id = q.query_text_id WHERE t.query_sql_text LIKE '%AS wayfarer FROM%' AND t.query_sql_text NOT LIKE '%query_store%'", db);
		}
		assert.ok(queryId, 'Query Store has seen the query');
		const planId = await live.one(`SELECT plan_id FROM sys.query_store_plan WHERE query_id = ${queryId}`, db);
		if (tab.engine.version >= 16) {
			await tab.run('B43', { queryId, hints: 'RECOMPILE, MAXDOP 1' }, db);
			await tab.run('B43', { mode: 'CLEAR', queryId }, db);
			for (const values of [{}, { mode: 'VERIFY', digests: '[]' }]) await tab.check('B59', values, db);
		}
		await tab.run('B44', { mode: 'RESET_STATISTICS', objectId: planId }, db);
		await tab.run('B44', { mode: 'REMOVE_PLAN', objectId: planId }, db);
		await tab.run('B44', { mode: 'REMOVE_QUERY', objectId: queryId }, db);
		await tab.report('B45', {}, db);
		await tab.run('B57', { name: 'Orders' }, db);
		for (const mode of ['QUEUE_OFF', 'QUEUE_ON']) await tab.run('B57', { mode, name: 'Orders' }, db);
		await tab.run('B57', { mode: 'ACTIVATION', name: 'Orders', procedure: 'dbo.usp_Read' }, db);
		await tab.run('B57', { mode: 'ROUTE', name: 'Orders', address: 'TCP://sql2.example.com:4022' }, db);
		assert.strictEqual((await tab.report('B56', {}, db)).sections[0].rows.length, 1);
		await tab.run('B57', { mode: 'DROP', name: 'Orders' }, db);
		await tab.check('B58', { name: 'Lake', location: 'abs://c@a.blob.core.windows.net', credential: 'Key' }, db);
		// Without PolyBase the server does not even parse a file format.
		const verb = await live.one("SELECT SERVERPROPERTY('IsPolyBaseInstalled')") === 1 ? 'check' : 'script';
		for (const format of ['PARQUET', 'CSV']) await tab[verb]('B58', { mode: 'FILE_FORMAT', name: 'F', format }, db);
		for (const mode of ['DROP_DATA_SOURCE', 'DROP_FILE_FORMAT']) await tab[verb]('B58', { mode, name: 'F' }, db);
	});
});
