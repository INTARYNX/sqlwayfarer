const assert = require('assert');
const table = require('../database/management/table');
const { liveSuite } = require('./support/liveManagement');

// === Live: compression, partitions, history, constraints, types ... =========

const LOG = 'CREATE TABLE dbo.Log (Id int IDENTITY NOT NULL, Day date NOT NULL, Label nvarchar(100), CONSTRAINT PK_Log PRIMARY KEY (Id, Day))';

liveSuite('the tables', table, {
	db: 'WayfarerTb',
	batches: [
		'ALTER DATABASE WayfarerTb ADD FILEGROUP Second',
		"DECLARE @sql nvarchar(max) = N'ALTER DATABASE WayfarerTb ADD FILE (NAME = Second1, FILENAME = ''' + CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(260)) + N'WayfarerTb_2.ndf'', SIZE = 8MB) TO FILEGROUP Second'; EXEC (@sql)",
		LOG,
		'CREATE INDEX IX_Log_Label ON dbo.Log (Label DESC) INCLUDE (Id) WHERE Label IS NOT NULL WITH (FILLFACTOR = 90)',
		"INSERT dbo.Log (Day, Label) VALUES ('20250601', N'a'), ('20260601', N'b'), ('20270601', N'c')",
		'CREATE TABLE dbo.Heap (Id int, Label nvarchar(50))',
		'CREATE TABLE dbo.Facts (Id int, Total money)',
		'CREATE CLUSTERED COLUMNSTORE INDEX CCI_Facts ON dbo.Facts',
		'CREATE TABLE dbo.Child (Id int PRIMARY KEY, ParentId int, Notes nvarchar(max), Old text)',
		'CREATE TABLE dbo.Parent (Id int PRIMARY KEY)',
		'ALTER TABLE dbo.Child WITH NOCHECK ADD CONSTRAINT FK_Child FOREIGN KEY (ParentId) REFERENCES dbo.Parent (Id), CONSTRAINT CK_Child CHECK (Id > 0)',
		'CREATE SCHEMA archive'
	]
}, live => {
	const one = text => live.one(text, live.db);

	test('a table is compressed, partitioned, split, merged, switched and emptied', async () => {
		const { tab, db } = live;
		const compression = name => one(`SELECT MAX(data_compression_desc) FROM sys.partitions WHERE object_id = OBJECT_ID('${name}')`);
		const estimate = await tab.report('T11', { tableName: 'dbo.Log' }, db);
		assert.deepStrictEqual(estimate.sections[0].rows.map(row => row.index_name), ['PK_Log', 'IX_Log_Label']);
		await tab.run('T12', { tableName: 'dbo.Log' }, db);
		assert.strictEqual(await compression('dbo.Log'), 'PAGE');
		await tab.run('T12', { tableName: 'dbo.Heap', compression: 'ROW' }, db);
		assert.strictEqual(await compression('dbo.Heap'), 'ROW');
		await tab.run('T12', { tableName: 'dbo.Facts', compression: 'COLUMNSTORE_ARCHIVE' }, db);

		await tab.run('T14', { name: 'pf_Day', boundaries: '20260101\n20270101' }, db);
		await tab.run('T14', { name: 'pf_Number', dataType: 'int', range: 'LEFT', boundaries: '100, 200', schemeName: 'ps_Number', fileGroup: 'Second' }, db);
		// Every index is moved to the scheme; the filtered one follows the columns of the table.
		await tab.run('T20', { tableName: 'dbo.Log', kind: 'PARTITION_SCHEME', schemeName: 'pf_Day_scheme', columnName: 'Day' }, db);
		assert.strictEqual(await one("SELECT COUNT(*) FROM sys.partitions WHERE object_id = OBJECT_ID('dbo.Log') AND rows = 1"), 6);
		await tab.run('T12', { tableName: 'dbo.Log', indexName: 'IX_Log_Label', compression: 'NONE', partition: '1', online: 'YES' }, db);
		await tab.run('T12', { tableName: 'dbo.Log', indexName: 'IX_Log_Label' }, db);
		await tab.run('T15', { functionName: 'pf_Day', boundary: '20280101', fileGroup: 'Second' }, db);
		await tab.run('T15', { mode: 'MERGE', functionName: 'pf_Day', boundary: '20280101' }, db);
		await tab.run('T15', { functionName: 'pf_Number', boundary: '300' }, db);
		const partitions = await tab.report('T13', { tableName: 'dbo.Log' }, db);
		assert.deepStrictEqual(partitions.sections[2].rows.map(row => row.rows).map(Number), [1, 1, 1]);
		await tab.report('T13', {}, db);

		await tab.query(`USE [${db}]; SELECT TOP (0) * INTO dbo.LogOut FROM (SELECT Id + 0 AS X, Day, Label FROM dbo.Log) s; DROP TABLE dbo.LogOut; USE [master]`);
		await tab.execute(`${LOG.replace('dbo.Log', 'dbo.LogOut').replace('PK_Log', 'PK_LogOut')}\nGO\nCREATE INDEX IX_LogOut_Label ON dbo.LogOut (Label DESC) INCLUDE (Id) WHERE Label IS NOT NULL WITH (DATA_COMPRESSION = PAGE)\nGO\nALTER INDEX PK_LogOut ON dbo.LogOut REBUILD WITH (DATA_COMPRESSION = PAGE)`, db);
		await tab.run('T16', { tableName: 'dbo.Log', partition: '1', targetTable: 'dbo.LogOut', minutes: '1' }, db);
		assert.strictEqual(await one('SELECT COUNT(*) FROM dbo.LogOut'), 1);
		await tab.run('T17', { tableName: 'dbo.Log', partitions: '1, 2 TO 3' }, db);
		assert.strictEqual(await one('SELECT COUNT(*) FROM dbo.Log'), 0);
		await tab.run('T14', { mode: 'DROP', name: 'pf_Number', schemeName: 'ps_Number' }, db);
	});

	test('a table is moved to a filegroup, a heap too', async () => {
		const { tab, db } = live;
		for (const name of ['dbo.LogOut', 'dbo.Heap', 'dbo.Facts']) {
			await tab.run('T20', { tableName: name, fileGroup: 'Second' }, db);
			assert.strictEqual(await one(`SELECT COUNT(*) FROM sys.indexes WHERE object_id = OBJECT_ID('${name}') AND data_space_id = 1`), 0, name);
		}
		assert.strictEqual(await one("SELECT MAX(type_desc) FROM sys.indexes WHERE object_id = OBJECT_ID('dbo.Heap')"), 'HEAP');
	});

	test('a history is kept, limited, cleaned and stopped', async () => {
		const { tab, db } = live;
		await tab.run('T19', { tableName: 'dbo.Parent', length: '6' }, db);
		assert.strictEqual((await tab.report('T18', {}, db)).sections[0].rows[0].retention, '6 MONTH');
		await tab.run('T19', { mode: 'CLEAN', tableName: 'dbo.Parent' }, db);
		await tab.run('T19', { mode: 'RETENTION', tableName: 'dbo.Parent' }, db);
		await tab.run('T19', { mode: 'DISABLE', tableName: 'dbo.Parent' }, db);
		const history = () => one("SELECT OBJECT_SCHEMA_NAME(history_table_id) + '/' + OBJECT_NAME(history_table_id) FROM sys.tables WHERE object_id = OBJECT_ID('dbo.Parent')");
		for (const [historyTable, expected] of [['dbo.Parent_H1', 'dbo/Parent_H1'], ['Parent_H2', 'dbo/Parent_H2'], ['[Parent.H3]', 'dbo/Parent.H3']]) {
			await tab.run('T19', { tableName: 'dbo.Parent', historyTable }, db);
			assert.strictEqual(await history(), expected);
			await tab.run('T19', { mode: 'DISABLE', tableName: 'dbo.Parent' }, db);
		}
	});

	test('constraints, identities, schemas and options', async () => {
		const { tab, db } = live;
		assert.strictEqual((await tab.report('T22', {}, db)).sections[0].rows.length, 2);
		await tab.run('T23', {}, db);
		assert.strictEqual((await tab.report('T22', {}, db)).sections[0].rows.length, 0);
		await tab.run('T23', { mode: 'NOCHECK', tableName: 'dbo.Child' }, db);
		assert.strictEqual((await tab.report('T22', {}, db)).sections[0].rows.length, 2);
		for (const given of [{}, { mode: 'RESEED' }, { mode: 'VALUE', value: '2147483000' }]) await tab.run('T25', { tableName: 'dbo.Log', ...given }, db);
		assert.ok((await tab.report('T24', {}, db)).note);
		await tab.run('T21', { objectName: 'dbo.Heap', schemaName: 'archive' }, db);
		for (const value of ['AUTO', 'TABLE', 'DISABLE']) await tab.run('T31', { tableName: 'dbo.Log', value }, db);
		for (const option of ['large value types out of row', 'text in row', 'table lock on bulk load', 'vardecimal storage format']) await tab.run('T31', { tableName: 'dbo.Child', option, value: 'OFF' }, db);
	});

	test('synonyms, sequences and types', async () => {
		const { tab, db } = live;
		await tab.run('T27', { synonym: 'dbo.Databases', target: 'master.sys.databases' }, db);
		for (const dataType of ['tinyint', 'bigint']) await tab.run('T28', { sequence: `dbo.Seq_${dataType}`, dataType, cycle: 'YES' }, db);
		for (const given of [{ mode: 'RESTART' }, { mode: 'RESTART', start: '10' }, { mode: 'CACHE' }, { mode: 'CACHE', cache: '50' }]) await tab.run('T28', { sequence: 'dbo.Seq_bigint', ...given }, db);
		await tab.run('T29', { typeName: 'dbo.Label', baseType: 'nvarchar(50)' }, db);
		await tab.run('T29', { mode: 'TABLE', typeName: 'dbo.Lines', columns: 'Id int NOT NULL PRIMARY KEY,\nQuantity int' }, db);
		const report = await tab.report('T26', {}, db);
		assert.deepStrictEqual(report.sections.map(part => part.rows.length), [1, 2, 2]);
		await tab.report('T24', {}, db);
		await tab.report('T30', {}, db);
		await tab.run('T27', { mode: 'DROP', synonym: 'dbo.Databases' }, db);
		await tab.run('T28', { mode: 'DROP', sequence: 'dbo.Seq_tinyint' }, db);
		await tab.run('T29', { mode: 'DROP', typeName: 'dbo.Lines' }, db);
	});
});
