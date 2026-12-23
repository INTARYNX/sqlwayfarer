const assert = require('assert');
const maintenance = require('../database/management/maintenance');
const { liveSuite } = require('./support/liveManagement');

// === Live: log, pages, statistics, versions, checks =========================

liveSuite('the maintenance', maintenance, {
	db: 'WayfarerMt',
	batches: [
		'ALTER DATABASE WayfarerMt SET RECOVERY SIMPLE',
		'CREATE TABLE dbo.Orders (Id int PRIMARY KEY, Label nvarchar(100))',
		'CREATE STATISTICS ST_Label ON dbo.Orders (Label)',
		'CREATE TABLE dbo.Heap (Id int, Label nvarchar(100))',
		"INSERT dbo.Orders SELECT TOP (1000) ROW_NUMBER() OVER (ORDER BY (SELECT 1)), 'a' FROM sys.all_columns",
		'UPDATE STATISTICS dbo.Orders',
		"UPDATE dbo.Orders SET Label = 'b'"
	]
}, live => {
	test('the reports', async () => {
		const { tab, db } = live;
		assert.ok((await tab.report('M12', {}, db)).sections[1].rows[0].vlfs > 0);
		assert.ok((await tab.report('M14')).sections[1].rows.length > 0);
		await tab.report('M15');
		await tab.report('M18');
	});

	test('the log is made of fewer parts, at the size wanted', async () => {
		const { tab, db } = live;
		await tab.run('M13', { sizeMb: '64' }, db);
		assert.strictEqual(await live.one('SELECT size / 128 FROM sys.database_files WHERE type = 1', db), 64);
		await tab.run('M13', {}, db);
	});

	test('only the stale statistics are updated', async () => {
		const { tab, db } = live;
		assert.deepStrictEqual((await tab.report('M16', {}, db)).sections[0].rows.map(row => row.statistic_name), ['ST_Label']);
		await tab.run('M17', {}, db);
		assert.strictEqual((await tab.report('M16', {}, db)).sections[0].rows.length, 0);
		await tab.run('M17', { scan: 'RESAMPLE' }, db);
	});

	test('the partial checks and the cleaning', async () => {
		const { tab, db } = live;
		for (const check of ['ALLOC', 'CATALOG', 'FILEGROUP', 'CONSTRAINTS']) await tab.run('M20', { check }, db);
		await tab.run('M20', { check: 'CONSTRAINTS', tableName: 'dbo.Orders' }, db);
		await tab.run('M21', { tableName: 'dbo.Orders' }, db);
		await tab.run('M21', { mode: 'CHECKPOINT' }, db);
		for (const mode of ['DROP_BUFFERS', 'SYSTEM_CACHE']) await tab.check('M21', { mode }, db);
		await tab.run('M22', { maxdop: '1' }, db);
		await tab.run('M22', { tableName: 'dbo.Heap' }, db);
		await tab.run('M19', {}, db);
		if (tab.engine.version >= 15) await tab.run('M19', { mode: 'VERSIONS' }, db);
	});
});
