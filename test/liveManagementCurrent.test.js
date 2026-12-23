const assert = require('assert');
const { MANAGEMENT_CURRENT } = require('../webview/managementActions');
const { listFolder, listDrives, recentBackups } = require('../database/serverFiles');
const { liveSuite } = require('./support/liveManagement');

// === Live: the forms start from the current settings ========================
// What is read is written back as it is: the server accepts it, so the form holds a valid value.
// The availability groups are in their own suite.

const batches = [
	'CREATE TABLE dbo.Orders (Id int IDENTITY(7, 1) CONSTRAINT PK_Orders PRIMARY KEY, Email nvarchar(100), Note varchar(max))',
	'INSERT dbo.Orders (Email) VALUES (N\'a\')',
	'CREATE INDEX IX_Email ON dbo.Orders (Email) WITH (FILLFACTOR = 80, ALLOW_PAGE_LOCKS = OFF, DATA_COMPRESSION = PAGE)',
	'CREATE TRIGGER dbo.tr_Orders ON dbo.Orders AFTER INSERT AS RETURN',
	'CREATE VIEW dbo.vOrders AS SELECT Id FROM dbo.Orders',
	'CREATE PROCEDURE dbo.usp_Read AS SELECT 1',
	'CREATE SEQUENCE dbo.Numbers AS int START WITH 5 CACHE 20',
	'CREATE SCHEMA Sales',
	'CREATE USER app WITHOUT LOGIN WITH DEFAULT_SCHEMA = Sales',
	"ALTER TABLE dbo.Orders ALTER COLUMN Email ADD MASKED WITH (FUNCTION = 'partial(2, \"xxxx\", 3)')",
	'ALTER TABLE dbo.Orders SET (LOCK_ESCALATION = DISABLE)'
];
const LOGIN = 'WayfarerCurrentLogin';
const LINKED = 'WayfarerCurrentLink';
const cleanup = [`IF SUSER_ID('${LOGIN}') IS NOT NULL DROP LOGIN ${LOGIN}; IF EXISTS (SELECT 1 FROM sys.servers WHERE name = '${LINKED}') EXEC sp_dropserver '${LINKED}', 'droplogins'`];

liveSuite('the current settings', {}, { db: 'WayfarerCurrent', batches, cleanup }, live => {
	const tableName = 'dbo.Orders';

	test('of the database, its files and its Query Store', async () => {
		const { tab, db } = live;
		const cases = tab.actions.get('B2').params.find(param => param.name === 'value').variants.cases;
		await tab.query(`ALTER DATABASE [${db}] SET QUERY_STORE = ON (MAX_STORAGE_SIZE_MB = 77, QUERY_CAPTURE_MODE = ALL)`);
		await tab.query(`ALTER DATABASE [${db}] SET TARGET_RECOVERY_TIME = 45 SECONDS`);
		const read = {};
		const { optionsFor } = require('../webview/managementManager');
		for (const entry of optionsFor(tab.actions.get('B2').params[0].options, tab.engine)) {
			const option = entry.value || entry;
			read[option] = (await tab.current('B2', { option }, db)).value;
			assert.ok(read[option] !== undefined && read[option] !== '', `${option} was read`);
			const values = optionsFor(cases[option].options, tab.engine).map(item => String(item.value || item));
			assert.ok(values.includes(read[option]) || /^\d+$/.test(read[option]), `${option}: ${read[option]} is one of ${values}`);
		}
		assert.strictEqual(read.RECOVERY, 'FULL');
		assert.strictEqual(read.TARGET_RECOVERY_TIME, '45');
		assert.strictEqual(read.COMPATIBILITY_LEVEL, String(tab.engine.version * 10));
		assert.deepStrictEqual({ ...await tab.writeBack('B23', {}, db), staleDays: '' }, { captureMode: 'ALL', maxStorageMb: '77', staleDays: '' });
		for (const property of ['SIZE', 'FILEGROWTH', 'MAXSIZE', 'NEWNAME']) {
			const values = await tab.current('B27', { logicalName: db, property }, db);
			if (property !== 'SIZE' && property !== 'NEWNAME') await tab.run('B27', { logicalName: db, property, ...values }, db);
			assert.ok(values.value, property);
		}
		await tab.writeBack('B18', {}, db);
		assert.ok((await tab.current('B55', {}, db)).collation);
		assert.strictEqual((await tab.current('B17', {}, db)).newName, db);
		assert.ok(Number((await tab.current('M13', {}, db)).sizeMb) > 0);
		for (const { value: option } of await tab.options('scopedConfigurations', db)) {
			const { value } = await tab.current('B36', { option }, db);
			assert.ok(value !== undefined, option);
			if (/^(MAXDOP|LEGACY_CARDINALITY_ESTIMATION|PARAMETER_SNIFFING|QUERY_OPTIMIZER_HOTFIXES)$/.test(option)) await tab.run('B36', { option, value }, db);
		}
	});

	test('of a table, an index, a trigger, a sequence and a view', async () => {
		const { tab, db } = live;
		const index = { tableName, indexName: 'IX_Email' };
		assert.deepStrictEqual(await tab.writeBack('T12', index, db), { compression: 'PAGE' });
		const options = {};
		for (const option of ['ALLOW_ROW_LOCKS', 'ALLOW_PAGE_LOCKS', 'STATISTICS_NORECOMPUTE', 'FILLFACTOR']) options[option] = (await tab.writeBack('I19', { ...index, option }, db)).value;
		assert.deepStrictEqual(options, { ALLOW_ROW_LOCKS: 'ON', ALLOW_PAGE_LOCKS: 'OFF', STATISTICS_NORECOMPUTE: 'OFF', FILLFACTOR: '80' });
		assert.strictEqual((await tab.current('I19', { ...index, option: 'NAME' }, db)).value, 'IX_Email');
		assert.strictEqual((await tab.writeBack('T31', { tableName }, db)).value, 'DISABLE');
		for (const option of ['large value types out of row', 'table lock on bulk load']) await tab.writeBack('T31', { tableName, option }, db);
		assert.strictEqual((await tab.current('T31', { tableName, option: 'text in row' }, db)).value, 'OFF');
		assert.deepStrictEqual(await tab.writeBack('T20', { tableName }, db), { kind: 'FILEGROUP', fileGroup: 'PRIMARY' });
		assert.strictEqual((await tab.current('T21', { objectName: tableName }, db)).schemaName, 'dbo');
		assert.deepStrictEqual(await tab.writeBack('T25', { tableName, mode: 'VALUE' }, db), { value: '7' });
		assert.deepStrictEqual(await tab.writeBack('T28', { mode: 'CACHE', sequence: 'dbo.Numbers' }, db), { cache: '20' });
		assert.deepStrictEqual(await tab.writeBack('T28', { mode: 'RESTART', sequence: 'dbo.Numbers' }, db), { start: '5' });
		assert.deepStrictEqual(await tab.current('P20', { tableName, triggerName: 'tr_Orders', event: 'INSERT' }, db), { order: 'None' });
		for (const [id, objectName, newName] of [['T8', tableName, 'Orders'], ['V7', 'dbo.vOrders', 'vOrders'], ['P8', 'dbo.usp_Read', 'usp_Read']]) assert.deepStrictEqual(await tab.current(id, { objectName }, db), { newName });
		assert.deepStrictEqual(await tab.current('T19', { tableName }, db), {});
		await tab.run('T19', { tableName, length: '6' }, db);
		assert.deepStrictEqual(await tab.writeBack('T19', { mode: 'RETENTION', tableName }, db), { historyTable: 'Orders_History', length: '6', unit: 'MONTHS' });
		await tab.run('T19', { mode: 'DISABLE', tableName }, db);
	});

	test('of the security and of the server', async () => {
		const { tab, db } = live;
		assert.deepStrictEqual(await tab.writeBack('SEC38', { tableName, columnName: 'Email' }, db), { mask: 'PARTIAL', first: '2', last: '3' });
		assert.strictEqual((await tab.writeBack('SEC32', { userName: 'app' }, db)).value, 'Sales');
		assert.strictEqual((await tab.writeBack('SEC35', { mode: 'OWNER', schemaName: 'Sales' }, db)).owner, 'dbo');
		await tab.query(`CREATE LOGIN ${LOGIN} WITH PASSWORD = '${'Wayfarer-2026-xY!'}', DEFAULT_DATABASE = [${db}]`);
		assert.strictEqual((await tab.writeBack('SEC3', { loginName: LOGIN, mode: 'DEFAULT_DATABASE' })).value, db);
		assert.ok((await tab.writeBack('SEC3', { loginName: LOGIN, mode: 'LANGUAGE' })).language);
		if (tab.engine.version >= 15) {
			await tab.run('SEC20', { tableName, columnName: 'Email', label: 'General', rank: 'LOW' }, db);
			assert.deepStrictEqual(await tab.writeBack('SEC20', { tableName, columnName: 'Email' }, db), { label: 'General', informationType: 'Contact Info', rank: 'LOW' });
		}
		await tab.query(`EXEC sp_addlinkedserver '${LINKED}', 'SQL Server'; EXEC sp_serveroption '${LINKED}', 'query timeout', '33'`);
		for (const option of ['rpc', 'data access', 'use remote collation', 'query timeout']) await tab.writeBack('S36', { name: LINKED, option });
		assert.strictEqual((await tab.current('S36', { name: LINKED, option: 'query timeout' })).value, '33');
		const degree = (await tab.options('serverOptions')).map(item => item.value).find(name => name === 'max degree of parallelism');
		assert.match((await tab.current('S6', { option: degree })).value, /^\d+$/);
		assert.ok(Number((await tab.current('S30')).sizeMb) > 0);
		assert.match((await tab.current('S40', { mode: 'ATTEMPTS' })).value, /^\d+$/);
	});

	// An action whose object this suite has not (a group, a pool, a mail account): its query is valid.
	test('every reader runs on this server', async () => {
		const { tab, db } = live;
		const modes = { S32: 'ALTER', S33: 'ALTER', HA13: 'PORT', HA20: 'PRIMARY_THRESHOLD', S40: 'MAX_SIZE', B57: 'ACTIVATION', P23: 'PERMISSION_SET', I21: 'TRACKING', I25: 'BUCKETS', SEC42: 'ALTER' };
		for (const [id, keys] of Object.entries(MANAGEMENT_CURRENT)) {
			if (id === 'B47' || (id === 'SEC20' && tab.engine.version < 15)) continue; // tables this server may not have
			const given = Object.fromEntries(keys.map(key => key.replace('?', '')).map(name => [name, /table|object|procedure|sequence/i.test(name) ? 'dbo.Nothing' : 'Nothing']));
			const action = tab.actions.get(id);
			for (const param of action.params) if (param.name in given && param.type === 'select' && param.value) given[param.name] = param.value;
			if (modes[id]) given.mode = modes[id];
			await tab.current(id, given, db);
		}
		await tab.current('S47', { option: 'BUFFER_POOL_EXTENSION' });
		if (tab.engine.version >= 15) assert.match((await tab.current('S47', { option: 'TEMPDB_METADATA' })).state, /^(ON|OFF)$/);
		await tab.current('HA20', { mode: 'SECONDARY_THRESHOLD' }, db);
		await tab.current('HA20', { mode: 'REMOVE_PRIMARY' }, db);
	});

	test('the file picker lists the folders and the backups of the server', async () => {
		const { tab, db } = live;
		const rows = (_database, sql, params) => tab.handlers.rows(null, sql, params);
		const path = live.path('backup', 'WayfarerCurrent.bak');
		await tab.query(`BACKUP DATABASE [${db}] TO DISK = N'${path}' WITH INIT`);
		try {
			const { entries } = await listFolder(rows, live.paths.backup.replace(/(.)[\\/]$/, '$1'));
			const file = entries.find(entry => entry.name === 'WayfarerCurrent.bak');
			assert.ok(file && !file.folder && file.size > 0, 'the backup is listed');
			assert.ok((await recentBackups(rows)).some(item => item.path === path && item.database === db && item.kind === 'full'));
			assert.ok(Array.isArray(await listDrives(rows)));
			assert.deepStrictEqual((await listFolder(rows, path + '_nothing')).entries, []);
		} finally { await live.deleteFile(path); }
	});
});
