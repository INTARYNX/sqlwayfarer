const assert = require('assert');
const indexes = require('../database/management/indexes');
const { liveSuite } = require('./support/liveManagement');

// === Live: the indexes, the statistics and the full-text ====================

liveSuite('the indexes', indexes, {
	db: 'WayfarerIx',
	batches: [
		"DECLARE @sql nvarchar(max) = N'ALTER DATABASE WayfarerIx ADD FILEGROUP Mem CONTAINS MEMORY_OPTIMIZED_DATA; ALTER DATABASE WayfarerIx ADD FILE (NAME = Mem1, FILENAME = ''' + CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(260)) + N'WayfarerIx_mem'') TO FILEGROUP Mem'; EXEC (@sql)",
		'CREATE TABLE dbo.Orders (Id int NOT NULL CONSTRAINT PK_Orders PRIMARY KEY, Day date, Total money, Status tinyint, Doc xml, Place geography, Shape geometry, Body nvarchar(max))',
		'INSERT dbo.Orders (Id, Day, Total, Status) SELECT TOP (2000) ROW_NUMBER() OVER (ORDER BY (SELECT 1)), SYSDATETIME(), 1, 1 FROM sys.all_columns',
		'CREATE TABLE dbo.Facts (Id int, Day date, Total money)',
		'INSERT dbo.Facts SELECT Id, Day, Total FROM dbo.Orders',
		'CREATE TABLE dbo.Mem (Id int NOT NULL PRIMARY KEY NONCLUSTERED, CustomerId int NOT NULL) WITH (MEMORY_OPTIMIZED = ON)'
	]
}, live => {
	const TABLE = 'dbo.Orders';

	test('indexes are created, changed and renamed', async () => {
		const { tab, db } = live;
		await tab.run('I13', { tableName: TABLE, columns: 'Day DESC, [Status]', include: 'Total', filter: 'Status = 1', compression: 'PAGE', fillFactor: '90', online: 'YES', fileGroup: 'PRIMARY' }, db);
		await tab.run('I13', { tableName: 'dbo.Facts', columns: 'Id', kind: 'CLUSTERED', unique: 'YES', newIndex: 'CIX_Facts' }, db);
		if (live.tab.engine.version >= 15) await tab.run('I13', { tableName: TABLE, columns: 'Total', online: 'YES', resumable: 'YES' }, db);
		const index = { tableName: TABLE, indexName: 'IX_Orders_Day_Status' };
		const known = tab.engine.version >= 15 ? ['OPTIMIZE_FOR_SEQUENTIAL_KEY'] : [];
		for (const option of ['ALLOW_ROW_LOCKS', 'ALLOW_PAGE_LOCKS', 'STATISTICS_NORECOMPUTE', ...known]) await tab.run('I19', { ...index, option, value: 'ON' }, db);
		await tab.run('I19', { ...index, option: 'FILLFACTOR' }, db);
		await tab.run('I19', { ...index, option: 'NAME', value: 'IX_Orders_Day' }, db);
		assert.strictEqual(await live.one("SELECT COUNT(*) FROM sys.indexes WHERE name = 'IX_Orders_Day'", db), 1);
		await tab.check('I19', { tableName: TABLE, indexName: 'PK_Orders', option: 'IGNORE_DUP_KEY' }, db);
	});

	test('columnstore indexes are created, measured and reorganized', async () => {
		const { tab, db } = live;
		await tab.run('I14', { tableName: TABLE, kind: 'NONCLUSTERED', columns: 'Id, Total', filter: 'Status = 1', delay: '10' }, db);
		await tab.query(`USE [${db}]; DROP INDEX CIX_Facts ON dbo.Facts; USE [master]`);
		await tab.run('I14', { tableName: 'dbo.Facts', archive: 'YES', ...(tab.engine.version >= 16 ? { order: 'Day' } : {}) }, db);
		assert.strictEqual((await tab.report('I15', {}, db)).sections[0].rows.length, 2);
		await tab.run('I16', { tableName: 'dbo.Facts', indexName: 'CCI_Facts' }, db);
		await tab.run('I16', { tableName: 'dbo.Facts', indexName: 'CCI_Facts', compressAll: 'YES' }, db);
		await tab.check('I16', { tableName: 'dbo.Facts', indexName: 'CCI_Facts', partition: '1' }, db);
		await tab.run('I19', { tableName: 'dbo.Facts', indexName: 'CCI_Facts', option: 'COMPRESSION_DELAY', value: '5' }, db);
	});

	test('a resumable operation', async () => {
		const { tab, db } = live;
		await tab.report('I17', {}, db);
		// Nothing is paused here: parsed only.
		for (const given of [{}, { mode: 'RESUME' }, { mode: 'RESUME', minutes: '10', maxdop: '2' }, { mode: 'ABORT' }]) await tab.checkFree('I18', { operation: 'dbo.Orders | IX_Orders_Day', ...given }, db);
	});

	test('statistics', async () => {
		const { tab, db } = live;
		await tab.run('I20', { tableName: TABLE, columns: 'Status, Total', filter: 'Status = 1', norecompute: 'YES' }, db);
		const statistic = { tableName: TABLE, statisticName: 'ST_Orders_Status_Total' };
		for (const mode of ['AUTO_UPDATE_ON', 'AUTO_UPDATE_OFF', 'DROP']) await tab.run('I20', { mode, ...statistic }, db);
		await tab.run('I20', { tableName: TABLE, columns: 'Status', scan: 'DEFAULT', newStatistic: 'ST_Status' }, db);
	});

	test('XML, spatial and in-memory indexes', async () => {
		const { tab, db } = live;
		for (const kind of ['PRIMARY', 'PATH', 'VALUE', 'PROPERTY']) await tab.run('I23', { tableName: TABLE, columnName: 'Doc', kind }, db);
		await tab.run('I24', { tableName: TABLE, columnName: 'Place' }, db);
		await tab.run('I24', { tableName: TABLE, columnName: 'Shape', kind: 'geometry', box: '0, 0, 500, 500.5' }, db);
		const memory = { tableName: 'dbo.Mem' };
		await tab.run('I25', { ...memory, newIndex: 'IXH_Mem', columns: 'CustomerId', buckets: '1024' }, db);
		await tab.run('I25', { ...memory, mode: 'BUCKETS', indexName: 'IXH_Mem', buckets: '2048' }, db);
		await tab.run('I25', { ...memory, mode: 'ADD_RANGE', newIndex: 'IX_Mem', columns: 'CustomerId DESC' }, db);
		await tab.run('I25', { ...memory, mode: 'DROP', indexName: 'IX_Mem' }, db);
	});

	test('full-text', async () => {
		const { tab, db } = live;
		const installed = await live.one("SELECT SERVERPROPERTY('IsFullTextInstalled')") === 1;
		const drive = installed ? 'run' : 'checkFree';
		if (installed) await tab.execute(`CREATE FULLTEXT CATALOG FT\nGO\nCREATE FULLTEXT INDEX ON ${TABLE} (Body) KEY INDEX PK_Orders ON FT WITH CHANGE_TRACKING OFF`, db);
		for (const mode of ['START_FULL', 'STOP', 'START_INCREMENTAL', 'STOP', 'TRACKING', 'START_UPDATE']) await tab[drive]('I21', { mode, tableName: TABLE, ...(mode === 'TRACKING' ? { tracking: 'MANUAL' } : {}) }, db);
		// Without the full-text the server does not even parse some of them.
		const verb = installed ? 'check' : 'script';
		for (const mode of ['PAUSE', 'RESUME']) await tab[verb]('I21', { mode, tableName: TABLE }, db);
		await tab[verb]('I21', { mode: 'ADD_COLUMN', tableName: TABLE, columnName: 'Doc', language: '1033' }, db);
		await tab[verb]('I21', { mode: 'DROP_COLUMN', tableName: TABLE, columnName: 'Doc' }, db);
		for (const mode of ['CATALOG_REORGANIZE', 'CATALOG_REBUILD', 'CATALOG_DEFAULT']) await tab[drive]('I21', { mode, catalog: 'FT' }, db);
		await tab.checkFree('I21', { mode: 'CATALOG_DROP', catalog: 'FT' }, db);
		const list = { stoplist: 'Common' };
		const words = installed ? 'run' : 'script';
		await tab[words]('I22', list, db);
		await tab[words]('I22', { mode: 'ADD_WORD', word: 'wayfarer', ...list }, db);
		await tab[words]('I22', { mode: 'DROP_WORD', word: 'wayfarer', ...list }, db);
		for (const mode of ['USE', 'USE_NONE', 'USE_SYSTEM']) await tab[words]('I22', { mode, tableName: TABLE, ...(mode === 'USE' ? list : {}) }, db);
		await tab[words]('I22', { mode: 'DROP', ...list }, db);
	});
});
