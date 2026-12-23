const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const ScriptGeneratorService = require('../database/ScriptGeneratorService');
const ManagementHandlers = require('../panels/handlers/ManagementHandlers');
const { MANAGEMENT_GROUPS } = require('../webview/managementCatalog');
const { buildDefaultPath, optionsFor } = require('../webview/managementManager');
const management = require('../database/management');
const { LiveTab, liveStorage, rowsOf } = require('./support/liveTabs');

// === Live: every action of the Management tab on a real server =============
//
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). The scripts are really run,
// on databases, logins and a linked server of their own (WayfarerMgmt*), removed at
// the end, backup files included. What changes the server itself is only parsed.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'WayfarerMgmt';
const COPY = 'WayfarerMgmt_copy';
const FILES = 'WayfarerMgmtFiles';
const LOGIN = 'WayfarerMgmtLogin';
const TABLE = 'dbo.Orders';
const PASSWORD = 'Wayfarer-2026-xY!';

suite('live SQL Server: the Management tab', function () {
	this.timeout(120000);
	let manager;
	let tab;
	let paths;
	const files = [];

	const one = async (text, db) => { if (db) text = `USE [${db}]; ${text}`; const rows = await tab.query(text); await tab.query('USE [master]'); return rows[0] ? Object.values(rows[0])[0] : undefined; };
	const drop = name => tab.query(`USE [master]; IF DB_ID('${name}') IS NOT NULL BEGIN
		IF DATABASEPROPERTYEX('${name}', 'Status') = 'ONLINE' ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
		DROP DATABASE [${name}]; END; EXEC msdb.dbo.sp_delete_database_backuphistory '${name}'`);
	// The path the form proposes, the way the page fills it in.
	const proposed = (id, name, values, db) => {
		const param = tab.actions.get(id).params.find(p => p.name === name);
		const file = (param.variants && param.variants.cases[values && values.kind] || param).file;
		const result = buildDefaultPath(file, values || {}, paths, db || DB);
		files.push(result);
		return result;
	};
	// The name holds the time it is proposed at: the same one is kept for the whole suite.
	let log = null;
	const logFile = () => (log = log || proposed('B6', 'path'));
	const cleanup = async () => {
		for (const name of [DB, COPY, `${COPY}2`, `${DB}_new`, FILES]) await drop(name);
		await tab.query(`IF EXISTS (SELECT 1 FROM sys.servers WHERE name = '${DB}Link') EXEC sp_dropserver '${DB}Link', 'droplogins';
			IF SUSER_ID('${LOGIN}') IS NOT NULL DROP LOGIN ${LOGIN}`);
	};

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager(liveStorage(live));
		await manager.connectWithSaved('live');
		const databaseService = new DatabaseService(manager);
		tab = new LiveTab({
			prefix: 'management', catalog: MANAGEMENT_GROUPS, live,
			createHandlers: post => new ManagementHandlers(post, { connectionManager: manager, databaseService, scriptGeneratorService: new ScriptGeneratorService(manager, databaseService) })
		});
		await tab.open();
		await cleanup();
		await tab.query(`CREATE DATABASE [${DB}]; ALTER DATABASE [${DB}] SET RECOVERY FULL`);
		const batches = [
			'CREATE TABLE dbo.Customers (Id int NOT NULL CONSTRAINT PK_Customers PRIMARY KEY, Email nvarchar(200) NULL)',
			'CREATE TABLE dbo.Orders (Id int IDENTITY CONSTRAINT PK_Orders PRIMARY KEY, CustomerId int NOT NULL REFERENCES dbo.Customers (Id), Total money NULL, Placed datetime2 NOT NULL DEFAULT SYSDATETIME())',
			'CREATE TABLE dbo.[Order Details] (Id int PRIMARY KEY, [Unit Price] money)',
			"INSERT dbo.Customers VALUES (1, 'a@example.com'); INSERT dbo.Orders (CustomerId, Total) SELECT TOP (500) 1, 10 FROM sys.all_objects",
			'CREATE INDEX IX_Orders_Placed ON dbo.Orders (Placed DESC) INCLUDE (Total) WHERE Total > 0 WITH (FILLFACTOR = 80)',
			'CREATE INDEX IX_Orders_Total ON dbo.Orders (Total)',
			'CREATE VIEW dbo.vOrders AS SELECT Id, Total FROM dbo.Orders',
			"CREATE PROCEDURE dbo.usp_Load @from datetime, @label nvarchar(20) = N'x' AS SELECT COUNT(*) AS n FROM dbo.Orders WHERE Placed > @from",
			'CREATE FUNCTION dbo.fnTotal (@id int) RETURNS money AS BEGIN RETURN (SELECT Total FROM dbo.Orders WHERE Id = @id) END',
			'CREATE TRIGGER dbo.trgOrders ON dbo.Orders AFTER UPDATE AS SET NOCOUNT ON'
		];
		for (const batch of batches) await tab.execute(batch, DB);
		tab.posts.length = 0;
		await tab.handlers.handleOptions(null, [{ key: 'k', kind: 'paths' }], 1);
		paths = tab.posts[0].results.k.paths;
	});
	suiteTeardown(async () => {
		if (tab) {
			try {
				await cleanup();
				for (const file of files.filter(f => f && /WayfarerMgmt/.test(f))) await tab.query(`EXEC master.sys.xp_delete_files N'${file}'`).catch(() => { }); // from SQL Server 2019
			} finally { await tab.close(); }
		}
		if (manager) await manager.dispose();
	});

	test('the backup, data and log folders of the server are known', () => {
		for (const name of ['backup', 'data', 'log']) assert.ok(/^([A-Za-z]:\\|\\\\|\/)/.test(paths[name] || ''), `${name}: ${paths[name]}`);
	});

	test('full, differential and log backups to the proposed paths, then their files are read', async () => {
		const full = proposed('B4', 'path');
		await tab.run('B4', { path: full }, DB);
		await tab.run('B5', { path: proposed('B5', 'path') }, DB);
		await tab.run('B6', { path: logFile() }, DB);
		const report = await tab.report('B9', { path: full, verify: 'YES' });
		assert.strictEqual(rowsOf(report, 'Files').length, 2);
		assert.strictEqual((await tab.report('B11', {}, DB)).sections[0].rows.length, 3);
	});

	test('a second log backup is added to the file of the first, never written over it', async () => {
		await tab.run('B6', { path: logFile(), verify: 'YES' }, DB);
		assert.deepStrictEqual((await tab.query(`RESTORE HEADERONLY FROM DISK = N'${logFile()}'`)).map(row => row.Position), [1, 2]);
	});

	test('a backup is split over several files, copy-only and verified', async () => {
		const path = proposed('B4', 'path').replace('_full', '_split');
		for (const part of [1, 2]) files.push(path.replace('.bak', `_${part}of2.bak`));
		await tab.run('B4', { path, files: '2', copyOnly: 'YES', verify: 'YES' }, DB);
		assert.strictEqual(await one(`SELECT TOP (1) is_copy_only FROM msdb.dbo.backupset WHERE database_name = '${DB}' ORDER BY backup_set_id DESC`), true);
		await tab.query(`EXEC msdb.dbo.sp_delete_database_backuphistory '${DB}'`);
		for (const [id, file] of [['B4', proposed('B4', 'path')], ['B5', proposed('B5', 'path')], ['B6', logFile()]]) await tab.run(id, { path: file, existing: 'OVERWRITE' }, DB);
	});

	test('a database of several filegroups is scripted, backed up, restored beside and attached with all its files', async () => {
		await tab.query(`CREATE DATABASE [${FILES}]; ALTER DATABASE [${FILES}] ADD FILEGROUP [Second]`);
		await tab.run('B26', { logicalName: 'SecondFile', fileGroup: 'Second', path: proposed('B26', 'path', { kind: 'DATA' }, FILES), sizeMb: '8' }, FILES);
		await tab.query(`ALTER DATABASE [${FILES}] MODIFY FILEGROUP [Second] DEFAULT`);
		const path = proposed('B4', 'path', {}, FILES);
		await tab.run('B4', { path }, FILES);
		const values = { target: COPY, path, logicalData: FILES, logicalLog: `${FILES}_log` };
		values.dataPath = proposed('B8', 'dataPath', values);
		values.logPath = proposed('B8', 'logPath', values);
		await tab.run('B8', values);
		const files = async type => (await tab.query(`SELECT physical_name FROM sys.master_files WHERE database_id = DB_ID('${COPY}') AND type = ${type} ORDER BY file_id`)).map(row => row.physical_name);
		const [mdfPath, second] = await files(0);
		const [ldfPath] = await files(1);
		await tab.run('B14', {}, COPY);
		await tab.run('B15', { databaseName: COPY, mdfPath, ldfPath, otherFiles: second });
		assert.strictEqual((await files(0)).length, 2);
		await drop(COPY);
		const create = (await tab.script('B20', {}, FILES)).text;
		await drop(FILES);
		await tab.execute(create);
		assert.strictEqual(await one("SELECT COUNT(*) FROM sys.database_files f JOIN sys.filegroups g ON g.data_space_id = f.data_space_id WHERE g.name = 'Second' AND g.is_default = 1", FILES), 1);
		await drop(FILES);
	});

	test('the restore plans of the folder and of the history are scripts that restore', async () => {
		const plans = await tab.report('B21', { folder: buildDefaultPath({ mode: 'folder', defaultDir: 'backup' }, {}, paths, DB), databaseFilter: DB, target: COPY });
		assert.ok(plans.rowLink && Object.keys(plans.rowLink.scripts).length > 0, 'a plan has a script');
		const history = await tab.report('B25', { target: COPY }, DB);
		const scripts = Object.values(history.rowLink.scripts);
		assert.ok(scripts.length > 0);
		await tab.execute(scripts[0]);
		assert.strictEqual(await one(`SELECT state_desc FROM sys.databases WHERE name = '${COPY}'`), 'ONLINE');
		await drop(COPY);
	});

	test('a database is restored beside the original, its log to a point in time', async () => {
		const full = proposed('B4', 'path');
		const values = { target: COPY, path: full, logicalData: DB, logicalLog: `${DB}_log`, recovery: 'NORECOVERY' };
		values.dataPath = proposed('B8', 'dataPath', values);
		values.logPath = proposed('B8', 'logPath', values);
		await tab.run('B8', values);
		await tab.run('B10', { target: COPY, path: logFile(), stopAt: '2030-01-01T00:00:00', recovery: 'STANDBY', standbyFile: proposed('B10', 'standbyFile') });
		assert.strictEqual(await one(`SELECT is_in_standby FROM sys.databases WHERE name = '${COPY}'`), true);
		await drop(COPY);
		await tab.run('B8', { ...values, recovery: 'RECOVERY' });
		await tab.run('B7', { target: DB, path: full, replace: 'YES' });
		assert.strictEqual(await one(`SELECT COUNT(*) FROM dbo.Orders`, DB), 500);
	});

	test('a database is renamed, detached, attached, taken offline and dropped', async () => {
		await tab.run('B17', { newName: `${COPY}2` }, COPY);
		await tab.run('B17', { newName: COPY }, `${COPY}2`);
		await tab.run('B13', { mode: 'OFFLINE' }, COPY);
		await tab.run('B13', { mode: 'ONLINE' }, COPY);
		await tab.run('B12', { mode: 'RESTRICTED_USER' }, COPY);
		await tab.run('B12', { mode: 'SINGLE_USER' }, COPY);
		await tab.run('B12', { mode: 'MULTI_USER' }, COPY);
		const file = type => one(`SELECT physical_name FROM sys.master_files WHERE database_id = DB_ID('${COPY}') AND type = ${type}`);
		const mdfPath = await file(0);
		const ldfPath = await file(1);
		await tab.run('B14', { skipChecks: 'true' }, COPY);
		await tab.run('B15', { databaseName: COPY, mdfPath, ldfPath });
		await tab.run('B14', {}, COPY);
		await tab.run('B15', { databaseName: COPY, mdfPath, mode: 'ATTACH_REBUILD_LOG' });
		await tab.run('B19', {}, COPY);
		assert.strictEqual(await one(`SELECT DB_ID('${COPY}')`), null);
	});

	test('every option of a database can be set to every value of its list', async () => {
		const { params } = tab.actions.get('B2');
		const plain = options => options.map(option => option.value || option);
		const cases = params.find(p => p.name === 'value').variants.cases;
		const options = params.find(p => p.name === 'option').options;
		assert.deepStrictEqual(Object.keys(cases).sort(), plain(options).sort());
		await tab.query(`ALTER DATABASE [${DB}] SET QUERY_STORE = ON`); // what AUTOMATIC_TUNING needs
		for (const option of plain(optionsFor(options, tab.engine))) {
			// What the form offers on this version is what this version accepts.
			const values = plain(optionsFor(cases[option].options, tab.engine));
			for (const value of [...values, cases[option].value || values[0]]) await tab.run('B2', { option, value }, DB);
		}
		await tab.run('B2', { option: 'AUTO_CLOSE', value: 'OFF', termination: 'ROLLBACK_IMMEDIATE' }, DB);
		assert.strictEqual(await one(`SELECT CAST(compatibility_level AS int) FROM sys.databases WHERE name = '${DB}'`), tab.engine.version * 10, 'the level proposed first is the one of the server');
	});

	test('files are added, changed, shrunk and removed', async () => {
		await tab.run('B26', { logicalName: 'Extra', path: proposed('B26', 'path', { kind: 'DATA' }), sizeMb: '8', growthMb: '8' }, DB);
		await tab.run('B26', { kind: 'LOG', logicalName: 'ExtraLog', path: proposed('B26', 'path', { kind: 'LOG' }), sizeMb: '8', maxSizeMb: '64', growthMb: '8' }, DB);
		await tab.run('B27', { logicalName: 'Extra', property: 'SIZE', value: '16' }, DB);
		await tab.run('B27', { logicalName: 'Extra', property: 'MAXSIZE', value: 'UNLIMITED' }, DB);
		await tab.run('B27', { logicalName: 'Extra', property: 'FILEGROWTH', value: '10%' }, DB);
		await tab.run('B27', { logicalName: 'Extra', property: 'NEWNAME', value: 'Extra2' }, DB);
		await tab.run('M9', { logicalName: 'Extra2', targetSizeMb: '8' }, DB);
		await tab.run('M9', { logicalName: 'Extra2' }, DB);
		await tab.run('M8', { targetPercent: '10' }, DB);
		await tab.run('M8', { mode: 'TRUNCATEONLY' }, DB);
		await tab.run('M8', { mode: 'NOTRUNCATE' }, DB);
		for (const given of [{ mode: 'TRUNCATEONLY' }, { mode: 'STEPS', targetSizeMb: '4', stepMb: '2' }, { mode: 'EMPTYFILE' }]) await tab.run('M9', { logicalName: 'Extra2', ...given }, DB);
		await tab.run('B28', { logicalName: 'Extra2' }, DB, text => text.replace('-- DBCC', 'DBCC'));
		await tab.report('B3', {}, DB);
	});

	test('the scripts of the database and of its tables run', async () => {
		const create = await tab.script('B20', {}, DB);
		await tab.execute(create.text.split(DB).join(`${DB}_new`));
		await tab.execute((await tab.script('B29', {}, DB)).text, `${DB}_new`);
		assert.strictEqual(await one('SELECT COUNT(*) FROM sys.tables', `${DB}_new`), 3);
		await drop(`${DB}_new`);
		await tab.run('B18', { login: 'sa' }, DB);
		await tab.run('B23', {}, DB);
		if (tab.engine.version >= 15) await tab.run('B23', { captureMode: 'CUSTOM' }, DB);
		await tab.run('B23', { mode: 'READ_ONLY' }, DB);
		await tab.report('B22', {}, DB);
		await tab.check('B24', { queryId: '1', planId: '1' }, DB);
		await tab.run('B23', { mode: 'CLEAR' }, DB);
		await tab.run('B23', { mode: 'DISABLE' }, DB);
		for (const id of ['T2', 'T4', 'T5', 'T6']) await tab.script(id, { objectName: TABLE }, DB);
		await tab.run('T3', { objectName: 'dbo.Order Details' }, DB);
		await tab.run('T8', { objectName: 'dbo.Order Details', newName: 'Lines' }, DB);
		await tab.run('T7', { objectName: 'dbo.Lines' }, DB);
	});

	test('views, procedures, functions and triggers', async () => {
		await tab.run('V2', { objectName: 'dbo.vOrders' }, DB);
		await tab.script('V3', { objectName: 'dbo.vOrders' }, DB);
		for (const id of ['V4', 'V6']) await tab.run(id, { objectName: 'dbo.vOrders' }, DB);
		await tab.report('V1', { objectName: 'dbo.vOrders' }, DB);
		await tab.run('V7', { objectName: 'dbo.vOrders', newName: 'vNew' }, DB);
		await tab.run('V5', { objectName: 'dbo.vNew' }, DB);
		await tab.script('P2', { objectName: 'dbo.usp_Load' }, DB);
		await tab.script('P3', { objectName: 'dbo.fnTotal' }, DB);
		await tab.script('P4', { objectName: 'dbo.usp_Load' }, DB);
		for (const objectName of ['dbo.usp_Load', 'dbo.fnTotal']) {
			await tab.report('P1', { objectName }, DB);
			await tab.run('P5', { objectName }, DB);
			await tab.run('P7', { objectName }, DB);
		}
		await tab.run('P8', { objectName: 'dbo.usp_Load', newName: 'usp_New' }, DB);
		await tab.run('P6', { objectName: 'dbo.usp_New' }, DB);
		await tab.report('P9', { tableName: TABLE }, DB);
		await tab.report('P9', {}, DB);
		for (const mode of ['DISABLE', 'ENABLE']) await tab.run('P11', { tableName: TABLE, triggerName: 'trgOrders', mode }, DB);
		const trigger = await tab.script('P10', { objectName: 'dbo.trgOrders' }, DB);
		await tab.run('P10', { objectName: 'dbo.trgOrders', mode: 'DROP' }, DB);
		await tab.execute(trigger.text, DB);
		await tab.report('P12', {}, DB);
	});

	test('indexes, statistics and maintenance', async () => {
		const index = { tableName: TABLE, indexName: 'IX_Orders_Placed' };
		for (const [id, given] of [['I1', {}], ['I1', { tableName: TABLE }], ['I2'], ['I3', { tableName: TABLE, mode: 'SAMPLED' }], ['I3', {}], ['I4'], ['I8'], ['I9'], ['I10'], ['I11'],
			['M11', { minPages: '1', reorganizeAbove: '1' }], ['M10', { tableName: TABLE, statisticName: 'PK_Orders' }], ['T1', { objectName: TABLE }], ['T9'], ['T10', { objectName: TABLE }]]) await tab.report(id, given, DB);
		const create = await tab.script('I5', index, DB);
		await tab.run('I6', index, DB);
		await tab.execute(create.text, DB);
		await tab.query(`USE [${DB}]; CREATE TABLE dbo.Keyed (Id int CONSTRAINT PK_Keyed PRIMARY KEY, Code int CONSTRAINT UQ_Keyed UNIQUE); USE [master]`);
		for (const indexName of ['PK_Keyed', 'UQ_Keyed']) await tab.run('I6', { tableName: 'dbo.Keyed', indexName }, DB);
		await tab.query(`DROP TABLE [${DB}].dbo.Keyed`);
		for (const mode of ['DISABLE', 'ENABLE']) await tab.run('I7', { ...index, mode }, DB);
		for (const given of [{}, { tableName: TABLE }, index]) await tab.run('M1', given, DB);
		for (const given of [{ tableName: TABLE }, index]) await tab.run('M2', given, DB);
		for (const given of [{}, { tableName: TABLE, mode: 'SAMPLE', samplePercent: '20' }, { tableName: TABLE, statisticName: 'PK_Orders' }]) await tab.run('M3', given, DB);
		await tab.run('M1', { ...index, online: 'YES', waitMinutes: '1', maxdop: '2' }, DB);
		if (tab.engine.version >= 14) await tab.run('M1', { ...index, online: 'YES', resumable: 'YES' }, DB);
		await tab.check('M1', { ...index, partition: '1' }, DB);
		await tab.run('M3', { tableName: TABLE, mode: 'RESAMPLE' }, DB);
		await tab.run('M3', { tableName: TABLE, mode: 'SAMPLE', persist: 'YES' }, DB);
		for (const check of ['FULL', 'PHYSICAL_ONLY', 'DATA_PURITY', 'EXTENDED_LOGICAL_CHECKS', 'NOINDEX', 'ESTIMATEONLY']) await tab.run('M4', { check, maxdop: '2' }, DB);
		await tab.check('M4', { tablock: 'YES' }, DB);
		await tab.run('M5', { tableName: TABLE }, DB);
		await tab.run('M6', {}, DB);
		await tab.check('M7');
		await tab.check('M7', { scope: 'PLAN', handle: '0x06000100' });
		if (await one("SELECT SERVERPROPERTY('IsFullTextInstalled')") === 1) {
			await tab.run('I12', { tableName: 'dbo.Customers', catalogName: 'FT' }, DB);
			await tab.run('I12', { tableName: 'dbo.Customers', mode: 'DROP' }, DB);
		} else await tab.check('I12', { tableName: 'dbo.Customers', catalogName: 'FT' }, DB);
	});

	test('logins, users, roles and permissions', async () => {
		const password = text => text.replace(/<password>|<new_password>|<replace with a strong password>/g, PASSWORD);
		await tab.run('SEC2', { loginName: LOGIN }, null, password);
		await tab.check('SEC2', { loginName: 'DOMAIN\\someone', authType: 'WINDOWS' });
		for (const mode of ['DISABLE', 'ENABLE', 'CHECK_POLICY_OFF', 'CHECK_POLICY_ON', 'CHANGE_PASSWORD']) await tab.run('SEC3', { loginName: LOGIN, mode }, null, password);
		await tab.run('SEC3', { loginName: LOGIN, mode: 'DEFAULT_DATABASE', value: DB });
		for (const mode of ['EXPIRATION_ON', 'EXPIRATION_OFF', 'UNLOCK', 'MUST_CHANGE']) await tab.run('SEC3', { loginName: LOGIN, mode }, null, text => password(text).replace(PASSWORD, PASSWORD + mode));
		await tab.run('SEC3', { loginName: LOGIN, mode: 'LANGUAGE', language: 'us_english' });
		await tab.run('SEC3', { loginName: LOGIN, mode: 'RENAME', newName: `${LOGIN}_2` });
		await tab.run('SEC3', { loginName: `${LOGIN}_2`, mode: 'RENAME', newName: LOGIN });
		await tab.check('SEC2', { loginName: 'WayfarerAny', mustChange: 'YES' });
		await tab.checkFree('SEC2', { loginName: 'WayfarerAny', authType: 'CERTIFICATE', certificate: 'Any' });
		await tab.run('SEC12', { roleName: 'dbcreator', loginName: LOGIN });
		await tab.run('SEC12', { mode: 'DROP', roleName: 'dbcreator', loginName: LOGIN });
		await tab.run('SEC8', { userName: 'app_user', loginName: LOGIN }, DB);
		await tab.run('SEC9', { roleName: 'app_role' }, DB);
		await tab.run('SEC9', { mode: 'ADD_MEMBER', roleName: 'app_role', memberName: 'app_user' }, DB);
		for (const state of ['GRANT', 'DENY', 'REVOKE']) await tab.run('SEC10', { state, target: TABLE, principal: 'app_user' }, DB);
		for (const state of ['GRANT', 'DENY', 'REVOKE']) {
			await tab.run('SEC10', { state, level: 'COLUMN', target: TABLE, columns: 'Id, [Placed]'.replace(/[[\]]/g, ''), principal: 'app_user' }, DB);
			await tab.run('SEC10', { state, level: 'SCHEMA', permission: 'EXECUTE', target: 'dbo', principal: 'app_user' }, DB);
			await tab.run('SEC10', { state, level: 'DATABASE', permission: 'SHOWPLAN', principal: 'app_user' }, DB);
			await tab.run('SEC10', { state, level: 'SERVER', principal: LOGIN }, DB);
		}
		for (const state of ['GRANT', 'REVOKE']) await tab.run('SEC10', { state, target: TABLE, principal: 'app_user', grantOption: 'YES' }, DB);
		await tab.run('SEC9', { mode: 'DROP_MEMBER', roleName: 'app_role', memberName: 'app_user' }, DB);
		await tab.run('SEC8', { userName: 'app_nologin', kind: 'WITHOUT_LOGIN' }, DB);
		await tab.check('SEC8', { userName: 'app_contained', kind: 'CONTAINED' }, DB);
		await tab.run('SEC17', { userName: 'app_user', objectName: TABLE }, DB);
		for (const id of ['SEC1', 'SEC5', 'SEC6', 'SEC7', 'SEC11', 'SEC14', 'SEC18', 'SEC19']) await tab.report(id, {}, DB);
		await tab.report('SEC16', { loginName: LOGIN });
		if (!tab.missing('SEC20')) {
			await tab.run('SEC20', { tableName: 'dbo.Customers', columnName: 'Email', rank: 'HIGH' }, DB);
			await tab.run('SEC20', { mode: 'DROP', tableName: 'dbo.Customers', columnName: 'Email' }, DB);
		}
		await tab.run('SEC4', { loginName: LOGIN });
		assert.ok(rowsOf(await tab.report('SEC14', {}, DB), 'Orphaned users').some(row => Object.values(row).includes('app_user')));
		// The login of an orphaned user takes the name of the user.
		const login = text => password(text).replace('CREATE LOGIN [app_user]', `CREATE LOGIN [${LOGIN}]`);
		await tab.run('SEC15', { mode: 'CREATE_LOGIN', userName: 'app_user' }, DB, login);
		await tab.run('SEC15', { userName: 'app_user', loginName: LOGIN }, DB);
		await tab.query(`USE [${DB}]; ALTER AUTHORIZATION ON SCHEMA::db_datareader TO app_user; ALTER ROLE app_role ADD MEMBER app_user; CREATE USER other WITHOUT LOGIN; ALTER ROLE app_role ADD MEMBER other; USE [master]`);
		await tab.run('SEC13', { principalName: 'app_user' }, DB);
		await tab.run('SEC13', { kind: 'ROLE', principalName: 'app_role' }, DB);
	});

	test('a linked server is created, tested and dropped', async () => {
		const name = `${DB}Link`;
		const [provider] = await tab.options('oledbProviders');
		await tab.run('S18', { name, provider: provider.value, dataSource: 'localhost', auth: 'SQL', remoteUser: 'nobody', rpcOut: 'YES' });
		await tab.report('S9');
		assert.strictEqual((await tab.run('S19', { name })).flat().length, 1, 'one row says how the test went');
		await tab.run('S20', { name });
		await tab.run('S18', { name, provider: provider.value, dataSource: 'localhost' });
		await tab.run('S20', { name });
	});

	test('every server option can be scripted, and setting the current value changes nothing', async () => {
		const options = await tab.query('SELECT name, CAST(value AS bigint) AS value FROM sys.configurations');
		for (const { name, value } of options) await tab.check('S6', { option: name, value: String(value) });
		const maxdop = options.find(option => option.name === 'max server memory (MB)');
		await tab.run('S6', { option: maxdop.name, value: String(maxdop.value) });
	});

	test('the reports of the server', async () => {
		for (const id of ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S7', 'S8', 'S10', 'S12', 'S13', 'S14', 'S15', 'S16', 'S17', 'S22', 'HA1', 'HA2']) await tab.report(id);
		for (const sort of ['CPU', 'DURATION', 'READS', 'EXECUTIONS']) await tab.report('S4', { sort });
		await tab.report('B1', {}, DB);
		assert.ok((await tab.report('B16', {}, DB)).sections[0].rows.length > 0);
		await tab.check('S23', { profileName: 'p', accountName: 'a', emailAddress: 'a@example.com', mailServer: 'smtp', username: 'u', useDefaultProfile: 'YES' });
		await tab.check('S11', { spid: '62' });
	});

	test('the activity monitor samples the server', async () => {
		for (const reset of [true, false]) {
			tab.posts.length = 0;
			await tab.handlers.handleActivitySample(reset, 3);
			assert.ok(!tab.posts[0].error, tab.posts[0].error);
			await new Promise(resolve => setTimeout(resolve, 300));
		}
		const { sample } = tab.posts[0];
		for (const field of ['cpu', 'batchesPerSecond', 'diskMbPerSecond', 'waitingTasks']) assert.strictEqual(typeof sample[field], 'number', field);
	});

	test('every action of the catalogue was driven', () => {
		// The actions of database/management have live suites of their own.
		tab.assertCovered(['report', 'script'], [...Object.keys(management.scripts), ...Object.keys(management.reports)]);
	});
});
