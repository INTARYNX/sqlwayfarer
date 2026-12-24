const assert = require('assert');
const {
	buildManagementScript,
	buildCreateIndex,
	buildCreateDatabase,
	splitObjectName,
	qualifiedObject,
	qualified,
	literal
} = require('../database/managementScripts');

const rejects = (fn, text) => {
	let message = null;
	try { fn(); } catch (error) { message = error.message; }
	assert.ok(message !== null, 'expected an error: ' + text);
	assert.ok(message.includes(text), 'got: ' + message);
};

suite('Management scripts: helpers and server actions', () => {
	test('identifiers are bracketed, closing brackets doubled, literals escaped', () => {
		assert.strictEqual(qualified('dbo', 'Orders'), '[dbo].[Orders]');
		assert.strictEqual(qualified('dbo', 'a]b'), '[dbo].[a]]b]');
		assert.strictEqual(qualifiedObject('sales.Orders'), '[sales].[Orders]');
		assert.strictEqual(literal("O'Reilly"), "N'O''Reilly'");
	});

	test('object names default to dbo and reject an empty value', () => {
		assert.deepStrictEqual(splitObjectName('Orders'), { schema: 'dbo', name: 'Orders' });
		assert.deepStrictEqual(splitObjectName('[sales].[Orders]'), { schema: 'sales', name: 'Orders' });
		rejects(() => splitObjectName(''), 'is required');
		rejects(() => splitObjectName('dbo.'), 'is required');
	});

	test('S6 changes a server option through sp_configure and RECONFIGURE', () => {
		const script = buildManagementScript('S6', null, { option: 'max degree of parallelism', value: '4' });
		assert.strictEqual(script,
			'-- Warning: changes a server-wide setting.\nEXEC sp_configure N\'show advanced options\', 1;\nRECONFIGURE;\n' +
			"EXEC sp_configure N'max degree of parallelism', 4;\nRECONFIGURE;");
		rejects(() => buildManagementScript('S6', null, { option: 'max degree of parallelism', value: '-' }), 'whole number');
		assert.ok(buildManagementScript('S6', null, { option: "max server memory (MB)'; --", value: '-1' }).includes("N'max server memory (MB)''; --', -1;"), 'the name is a literal, whatever it holds');
		rejects(() => buildManagementScript('S6', null, { option: 'max degree of parallelism', value: '4; DROP' }), 'whole number');
		rejects(() => buildManagementScript('S6', null, { option: '', value: '4' }), 'Option is required');
	});

	test('S11 KILL validates the SPID', () => {
		assert.strictEqual(buildManagementScript('S11', null, { spid: '55' }),
			'-- Warning: ends the session and rolls back its open transaction.\nKILL 55;');
		rejects(() => buildManagementScript('S11', null, { spid: '0' }), 'SPID must be between 1 and 32767');
		rejects(() => buildManagementScript('S11', null, { spid: 'abc' }), 'SPID must be a whole number');
	});

	test('B2 ALTER DATABASE SET checks the option and value, with common options in comments', () => {
		const script = buildManagementScript('B2', 'Demo', { option: 'read_committed_snapshot', value: 'on' });
		assert.ok(script.includes('ALTER DATABASE [Demo] SET READ_COMMITTED_SNAPSHOT ON;'));
		assert.ok(script.includes('--   SET RECOVERY SIMPLE | FULL | BULK_LOGGED'));
		assert.ok(script.startsWith('-- Common options:'));
		const level = buildManagementScript('B2', 'Demo', { option: 'compatibility_level', value: '160' });
		assert.ok(level.includes('ALTER DATABASE [Demo] SET COMPATIBILITY_LEVEL = 160;'));
		rejects(() => buildManagementScript('B2', null, { option: 'RECOVERY', value: 'FULL' }), 'Database is required');
		rejects(() => buildManagementScript('B2', 'Demo', { option: 'RECOVERY; DROP', value: 'FULL' }), 'database option');
	});

	test('B4/B5/B6 backups name the database and the file, B6 warns on SIMPLE', () => {
		const full = buildManagementScript('B4', 'Demo', { path: 'C:\\Backups\\Demo.bak' });
		assert.ok(full.startsWith('BACKUP DATABASE [Demo] TO DISK = N\'C:\\Backups\\Demo.bak\'\nWITH INIT, COMPRESSION, CHECKSUM, STATS = 10'));
		assert.ok(!full.includes('COPY_ONLY'));
		assert.ok(buildManagementScript('B4', 'Demo', { path: 'C:\\Demo.bak', copyOnly: 'YES' }).includes('WITH COPY_ONLY, INIT'));
		assert.ok(buildManagementScript('B4', 'Demo', { path: 'C:\\a.b\\Demo.bak', files: '2' }).includes("DISK = N'C:\\a.b\\Demo_1of2.bak',\n   DISK = N'C:\\a.b\\Demo_2of2.bak'"));
		assert.ok(buildManagementScript('B6', 'Demo', { path: 'C:\\Demo.trn' }).includes('WITH NOINIT,'), 'a log backup never replaces another');
		assert.ok(full.trimEnd().endsWith(';'));
		const diff = buildManagementScript('B5', 'Demo', { path: 'C:\\Backups\\Demo.bak' });
		assert.ok(diff.includes('WITH DIFFERENTIAL, INIT, COMPRESSION, CHECKSUM, STATS = 10;'));
		const logSimple = buildManagementScript('B6', 'Demo', { path: 'C:\\Backups\\Demo.trn' }, { recoveryModel: 'SIMPLE' });
		assert.ok(logSimple.includes('uses the SIMPLE recovery model'));
		assert.ok(logSimple.includes('BACKUP LOG [Demo] TO DISK = N\'C:\\Backups\\Demo.trn\''));
		const logFull = buildManagementScript('B6', 'Demo', { path: 'C:\\Backups\\Demo.trn' }, { recoveryModel: 'FULL' });
		assert.ok(!logFull.includes('Warning'));
		rejects(() => buildManagementScript('B4', 'Demo', { path: '' }), 'Backup file is required');
	});

	test('B7/B8/B10 restores run from master, carry MOVE and STOPAT, and REPLACE only when asked', () => {
		const restore = buildManagementScript('B7', null, { target: 'Restored', path: 'C:\\b\\Demo.bak' });
		assert.strictEqual(restore, "USE [master];\nGO\nRESTORE DATABASE [Restored] FROM DISK = N'C:\\b\\Demo.bak'\nWITH RECOVERY, STATS = 10;");
		const noRecovery = buildManagementScript('B7', null, { target: 'Restored', path: 'C:\\b\\Demo.bak', recovery: 'NORECOVERY' });
		assert.ok(noRecovery.includes('WITH NORECOVERY, STATS = 10'));
		const replace = buildManagementScript('B7', null, { target: 'Restored', path: 'C:\\b\\Demo.bak', replace: 'YES' });
		assert.ok(replace.startsWith('USE [master];\nGO\n-- Warning: REPLACE overwrites the existing database of the same name.\n'));
		assert.ok(replace.includes('WITH REPLACE, RECOVERY, STATS = 10;'));
		rejects(() => buildManagementScript('B7', null, { target: 'Restored', path: 'C:\\b\\Demo.bak', replace: 'MAYBE' }), 'Replace must be one of');
		rejects(() => buildManagementScript('B7', null, { target: 'Restored', path: 'C:\\b\\Demo.bak', recovery: 'BOGUS' }), 'Recovery option');

		const moved = buildManagementScript('B8', null, {
			target: 'Restored', path: 'C:\\b\\Demo.bak', logicalData: 'Demo', dataPath: 'C:\\Data\\Demo.mdf',
			logicalLog: 'Demo_log', logPath: 'C:\\Data\\Demo_log.ldf'
		});
		assert.strictEqual(moved,
			"USE [master];\nGO\n" +
			"RESTORE DATABASE [Restored] FROM DISK = N'C:\\b\\Demo.bak'\n" +
			"WITH MOVE N'Demo' TO N'C:\\Data\\Demo.mdf',\n     MOVE N'Demo_log' TO N'C:\\Data\\Demo_log.ldf',\n" +
			'     RECOVERY, STATS = 10;');
		assert.ok(buildManagementScript('B8', null, {
			target: 'Restored', path: 'C:\\b\\Demo.bak', logicalData: 'Demo', dataPath: 'C:\\Data\\Demo.mdf', replace: 'YES'
		}).includes('     REPLACE, RECOVERY, STATS = 10;'));
		const dataOnly = buildManagementScript('B8', null, {
			target: 'Restored', path: 'C:\\b\\Demo.bak', logicalData: 'Demo', dataPath: 'C:\\Data\\Demo.mdf'
		});
		assert.ok(dataOnly.includes("MOVE N'Demo' TO N'C:\\Data\\Demo.mdf'"));
		assert.ok(!dataOnly.includes('Demo_log'));
		rejects(() => buildManagementScript('B8', null, {
			target: 'Restored', path: 'C:\\b\\Demo.bak', logicalData: 'Demo', dataPath: 'C:\\Data\\Demo.mdf', logicalLog: 'Demo_log'
		}), 'go together');

		const pointInTime = buildManagementScript('B10', null, {
			target: 'Restored', path: 'C:\\b\\Demo.trn', stopAt: '2026-12-17T10:00:00'
		});
		assert.ok(pointInTime.startsWith('USE [master];\nGO\n'));
		assert.ok(pointInTime.includes("RESTORE LOG [Restored] FROM DISK = N'C:\\b\\Demo.trn'"));
		assert.ok(pointInTime.includes("STOPAT = N'2026-12-17T10:00:00', RECOVERY, STATS = 10;"));
		rejects(() => buildManagementScript('B10', null, {
			target: 'Restored', path: 'C:\\b\\Demo.trn', stopAt: '2026-12-17T10:00:00', recovery: 'STANDBY'
		}), 'Standby file is required');
		const standby = buildManagementScript('B10', null, {
			target: 'Restored', path: 'C:\\b\\Demo.trn', stopAt: '2026-12-17T10:00:00', recovery: 'STANDBY', standbyFile: 'C:\\Data\\s.standby'
		});
		assert.ok(standby.includes("STANDBY = N'C:\\Data\\s.standby'"));
	});

	test('B12/B13 restrict access, take offline and bring online', () => {
		const restricted = buildManagementScript('B12', 'Demo', { mode: 'SINGLE_USER' });
		assert.ok(restricted.startsWith('USE [master];\nGO\n-- Warning: disconnects the current users of the database.'));
		assert.ok(restricted.includes('ALTER DATABASE [Demo] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;'));
		assert.ok(restricted.includes('-- To restore normal access: ALTER DATABASE [Demo] SET MULTI_USER;'));
		assert.ok(buildManagementScript('B12', 'Demo', { mode: 'RESTRICTED_USER' }).includes('SET RESTRICTED_USER WITH ROLLBACK IMMEDIATE'));
		const offline = buildManagementScript('B13', 'Demo', { mode: 'OFFLINE' });
		assert.ok(offline.includes('-- Warning: takes the database offline; its connections are rolled back.'));
		assert.ok(offline.includes('ALTER DATABASE [Demo] SET OFFLINE WITH ROLLBACK IMMEDIATE;'));
		assert.strictEqual(buildManagementScript('B13', 'Demo', { mode: 'ONLINE' }), 'USE [master];\nGO\nALTER DATABASE [Demo] SET ONLINE;');
	});

	test('B14 detach, B15 attach, B17 rename, B18 owner, B19 drop', () => {
		const detach = buildManagementScript('B14', 'Demo', { skipChecks: 'false' });
		assert.ok(detach.includes('--   ALTER DATABASE [Demo] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;'));
		assert.ok(detach.startsWith('USE [master];\nGO\n'));
		assert.ok(detach.includes("EXEC sp_detach_db N'Demo';"));
		assert.ok(buildManagementScript('B14', 'Demo', { skipChecks: 'true' }).includes("EXEC sp_detach_db N'Demo', N'true';"));

		const attach = buildManagementScript('B15', null, { databaseName: 'Attached', mdfPath: 'C:\\Data\\A.mdf', ldfPath: 'C:\\Data\\A_log.ldf' });
		assert.ok(attach.includes('CREATE DATABASE [Attached]\nON (FILENAME = N\'C:\\Data\\A.mdf\'),\n   (FILENAME = N\'C:\\Data\\A_log.ldf\')\nFOR ATTACH;'));
		rejects(() => buildManagementScript('B15', null, { databaseName: 'Attached', mdfPath: 'C:\\Data\\A.mdf' }), 'LDF file is required');
		const rebuild = buildManagementScript('B15', null, { databaseName: 'Attached', mdfPath: 'C:\\Data\\A.mdf', mode: 'ATTACH_REBUILD_LOG' });
		assert.ok(rebuild.includes('FOR ATTACH_REBUILD_LOG;'));

		assert.strictEqual(buildManagementScript('B17', 'Demo', { newName: 'Demo2' }), 'USE [master];\nGO\nALTER DATABASE [Demo] MODIFY NAME = [Demo2];');
		rejects(() => buildManagementScript('B17', 'Demo', { newName: 'Demo' }), 'already the name');
		assert.strictEqual(buildManagementScript('B18', 'Demo', { login: 'app_login' }), 'ALTER AUTHORIZATION ON DATABASE::[Demo] TO [app_login];');
		const drop = buildManagementScript('B19', 'Demo', {});
		// A session that sits in the database cannot drop it: the script leaves it first.
		assert.ok(drop.startsWith('USE [master];\nGO\n'));
		assert.ok(drop.includes('-- Warning: drops the database and all its data.'));
		assert.ok(drop.includes('ALTER DATABASE [Demo] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\nGO\nDROP DATABASE [Demo];'));
	});

	test('B20 scripts CREATE DATABASE from the files and options of the database', () => {
		const files = [
			{ name: 'Demo', physical_name: 'C:\\Data\\Demo.mdf', type_desc: 'ROWS', size: 1024, max_size: -1, growth: 8192, is_percent_growth: 0 },
			{ name: 'Demo_log', physical_name: 'C:\\Data\\Demo_log.ldf', type_desc: 'LOG', size: 512, max_size: 2048, growth: 10, is_percent_growth: 1 }
		];
		const options = { collation_name: 'Latin1_General_CI_AS', compatibility_level: 160, recovery_model_desc: 'FULL' };
		const script = buildCreateDatabase('Demo', { files, options });
		assert.ok(script.startsWith('-- Generated from the current files and options; no data is copied.\nCREATE DATABASE [Demo]\nON PRIMARY\n'));
		assert.ok(script.includes("    (NAME = N'Demo', FILENAME = N'C:\\Data\\Demo.mdf', SIZE = 8192KB, MAXSIZE = UNLIMITED, FILEGROWTH = 65536KB)"));
		assert.ok(script.includes("LOG ON\n    (NAME = N'Demo_log', FILENAME = N'C:\\Data\\Demo_log.ldf', SIZE = 4096KB, MAXSIZE = 16384KB, FILEGROWTH = 10%)"));
		assert.ok(script.includes('COLLATE Latin1_General_CI_AS;'));
		assert.ok(script.includes('GO\nALTER DATABASE [Demo] SET COMPATIBILITY_LEVEL = 160;\nALTER DATABASE [Demo] SET RECOVERY FULL;'));
		rejects(() => buildCreateDatabase('Demo', { files: [] }), 'No database file');
		rejects(() => buildCreateDatabase('Demo', { files: [files[1]] }), 'No data file');
		rejects(() => buildCreateDatabase('', { files }), 'Database is required');
		assert.strictEqual(buildManagementScript('B20', 'Demo', {}, { files, options }), script);
	});
});

suite('Management scripts: objects', () => {
	test('T6/T7/T8 table templates, drop and rename', () => {
		const del = buildManagementScript('T6', 'Demo', { objectName: 'dbo.Orders' });
		assert.strictEqual(del, '-- Warning: template only: fill in the WHERE condition. A DELETE without one removes every row.\nDELETE FROM [dbo].[Orders]\nWHERE /* condition */;');
		const drop = buildManagementScript('T7', 'Demo', { objectName: 'dbo.Orders' });
		assert.ok(drop.includes('DROP TABLE IF EXISTS [dbo].[Orders];'));
		assert.ok(drop.includes("-- IF OBJECT_ID(N'[dbo].[Orders]', N'U') IS NOT NULL DROP TABLE [dbo].[Orders];"));
		const rename = buildManagementScript('T8', 'Demo', { objectName: 'sales.Orders', newName: 'Orders2' });
		assert.ok(rename.endsWith("EXEC sp_rename N'[sales].[Orders]', N'Orders2', N'OBJECT';"));
		rejects(() => buildManagementScript('T8', 'Demo', { objectName: 'dbo.Orders', newName: 'Orders' }), 'already the name');
		rejects(() => buildManagementScript('T8', 'Demo', { objectName: 'dbo.Orders', newName: 'a.b' }), 'cannot contain a dot');
		rejects(() => buildManagementScript('T8', 'Demo', { objectName: 'dbo.Orders', newName: '' }), 'New name is required');
	});

	test('V5/V6/V7 view drop, refresh and rename', () => {
		assert.strictEqual(buildManagementScript('V5', 'Demo', { objectName: 'dbo.vOrders' }),
			'-- Warning: drops the view.\nDROP VIEW IF EXISTS [dbo].[vOrders];');
		assert.strictEqual(buildManagementScript('V6', 'Demo', { objectName: 'dbo.vOrders' }), "EXEC sp_refreshview N'[dbo].[vOrders]';");
		const rename = buildManagementScript('V7', 'Demo', { objectName: 'dbo.vOrders', newName: 'vSales' });
		assert.ok(rename.endsWith("EXEC sp_rename N'[dbo].[vOrders]', N'vSales', N'OBJECT';"));
	});

	test('P6/P7/P8 procedure and function drop, refresh and rename', () => {
		assert.strictEqual(buildManagementScript('P6', 'Demo', { objectName: 'dbo.usp_Load' }, { objectType: 'Procedure' }),
			'-- Warning: drops the procedure.\nDROP PROCEDURE IF EXISTS [dbo].[usp_Load];');
		assert.strictEqual(buildManagementScript('P6', 'Demo', { objectName: 'dbo.fnTotal' }, { objectType: 'Function' }),
			'-- Warning: drops the function.\nDROP FUNCTION IF EXISTS [dbo].[fnTotal];');
		rejects(() => buildManagementScript('P6', 'Demo', { objectName: 'dbo.x' }, {}), 'Object type');
		assert.strictEqual(buildManagementScript('P7', 'Demo', { objectName: 'dbo.usp_Load' }), "EXEC sp_refreshsqlmodule N'[dbo].[usp_Load]';");
		const rename = buildManagementScript('P8', 'Demo', { objectName: 'dbo.usp_Load', newName: 'usp_Load2' }, { objectType: 'Procedure' });
		assert.ok(rename.startsWith('-- Objects that refer to the procedure keep the old name until they are changed.'));
		assert.ok(rename.endsWith("EXEC sp_rename N'[dbo].[usp_Load]', N'usp_Load2', N'OBJECT';"));
		rejects(() => buildManagementScript('P8', 'Demo', { objectName: 'dbo.usp_Load', newName: 'x' }, { objectType: 'Table' }), 'must be Procedure or Function');
	});

	test('P10 trigger definition or drop, P11 enable and disable', () => {
		const definition = 'CREATE TRIGGER dbo.trgOrders ON dbo.Orders AFTER INSERT AS BEGIN SET NOCOUNT ON; END';
		assert.strictEqual(buildManagementScript('P10', 'Demo', { objectName: 'dbo.trgOrders', mode: 'CREATE' }, { definition }), definition);
		rejects(() => buildManagementScript('P10', 'Demo', { objectName: 'dbo.trgOrders', mode: 'CREATE' }, {}), 'No definition is available');
		assert.strictEqual(buildManagementScript('P10', 'Demo', { objectName: 'dbo.trgOrders', mode: 'DROP' }),
			'-- Warning: drops the trigger.\nDROP TRIGGER IF EXISTS [dbo].[trgOrders];');
		const disable = buildManagementScript('P11', 'Demo', { tableName: 'dbo.Orders', triggerName: 'trgAudit', mode: 'DISABLE' });
		assert.strictEqual(disable, '-- Warning: disables the trigger until it is enabled again.\nDISABLE TRIGGER [dbo].[trgAudit] ON [dbo].[Orders];');
		assert.strictEqual(buildManagementScript('P11', 'Demo', { tableName: 'dbo.Orders', triggerName: 'sales.trgAudit', mode: 'ENABLE' }),
			'ENABLE TRIGGER [sales].[trgAudit] ON [dbo].[Orders];');
	});

	test('I5 CREATE INDEX from metadata, I6 drop, I7 disable and rebuild', () => {
		const script = buildCreateIndex({ indexMeta: {
			schema: 'dbo', table: 'Orders', name: 'IX_Orders_Date', type_desc: 'NONCLUSTERED', is_unique: true,
			is_primary_key: false, is_unique_constraint: false, has_filter: true, filter_definition: '[status] <> 0',
			fill_factor: 80, keyColumns: ['OrderDate', 'CustomerId'], includedColumns: ['Total']
		} });
		assert.strictEqual(script,
			'CREATE UNIQUE NONCLUSTERED INDEX [IX_Orders_Date] ON [dbo].[Orders] ([OrderDate], [CustomerId])\n' +
			'INCLUDE ([Total])\nWHERE [status] <> 0\nWITH (FILLFACTOR = 80);');
		const pk = buildCreateIndex({ indexMeta: {
			schema: 'dbo', table: 'Orders', name: 'PK_Orders', type_desc: 'CLUSTERED', is_unique: true,
			is_primary_key: true, is_unique_constraint: false, has_filter: false, fill_factor: 0, keyColumns: ['Id'], includedColumns: []
		} });
		assert.ok(pk.startsWith('-- Note: this index backs a PRIMARY KEY or UNIQUE constraint;'));
		assert.ok(pk.endsWith('CREATE UNIQUE CLUSTERED INDEX [PK_Orders] ON [dbo].[Orders] ([Id]);'));
		rejects(() => buildCreateIndex({}), 'metadata is missing');
		rejects(() => buildCreateIndex({ indexMeta: { schema: 'dbo', table: 'Orders', name: 'X', type_desc: 'HEAP', keyColumns: ['Id'] } }), 'rowstore');
		rejects(() => buildCreateIndex({ indexMeta: { schema: 'dbo', table: 'Orders', name: 'X', type_desc: 'NONCLUSTERED', keyColumns: [] } }), 'no key column');

		assert.strictEqual(buildManagementScript('I6', 'Demo', { tableName: 'dbo.Orders', indexName: 'IX_Orders_Date' }),
			'-- Warning: drops the index.\nDROP INDEX IF EXISTS [IX_Orders_Date] ON [dbo].[Orders];');
		assert.strictEqual(buildManagementScript('I7', 'Demo', { tableName: 'dbo.Orders', indexName: 'IX_Orders_Date', mode: 'DISABLE' }),
			'-- Warning: disables the index until it is rebuilt.\nALTER INDEX [IX_Orders_Date] ON [dbo].[Orders] DISABLE;');
		assert.strictEqual(buildManagementScript('I7', 'Demo', { tableName: 'dbo.Orders', indexName: 'IX_Orders_Date', mode: 'ENABLE' }),
			'-- Rebuilds the disabled index to enable it again.\nALTER INDEX [IX_Orders_Date] ON [dbo].[Orders] REBUILD;');
	});

	test('I5 keeps the sort direction, the index options, the compression and the filegroup', () => {
		const script = buildCreateIndex({ indexMeta: {
			schema: 'dbo', table: 'Orders', name: 'IX_Orders_Date', type_desc: 'NONCLUSTERED', is_unique: false,
			keyColumns: [{ name: 'OrderDate', descending: true }, { name: 'CustomerId', descending: false }],
			includedColumns: [], fill_factor: 90, is_padded: true, ignore_dup_key: true,
			allow_row_locks: false, allow_page_locks: false, compression: 'PAGE', fileGroup: 'Archive'
		} });
		assert.strictEqual(script,
			'CREATE NONCLUSTERED INDEX [IX_Orders_Date] ON [dbo].[Orders] ([OrderDate] DESC, [CustomerId])\n' +
			'WITH (FILLFACTOR = 90, PAD_INDEX = ON, IGNORE_DUP_KEY = ON, ALLOW_ROW_LOCKS = OFF, ALLOW_PAGE_LOCKS = OFF, DATA_COMPRESSION = PAGE)\n' +
			'ON [Archive];');
		const partitioned = buildCreateIndex({ indexMeta: {
			schema: 'dbo', table: 'Orders', name: 'IX_P', type_desc: 'CLUSTERED', keyColumns: ['Id'], partitioned: true, compression: 'NONE'
		} });
		assert.ok(partitioned.startsWith('-- Note: the index is partitioned;'));
		assert.ok(!partitioned.includes('WITH ('));
	});
});

suite('Management scripts: security', () => {
	test('SEC2 creates a SQL or Windows login without ever holding a password', () => {
		const sql = buildManagementScript('SEC2', null, { loginName: 'app_user', authType: 'SQL', defaultDatabase: 'Demo' });
		assert.ok(sql.startsWith('-- Replace <password> with the password of your choice: this tool never asks for or stores it.'));
		assert.ok(sql.includes("CREATE LOGIN [app_user] WITH PASSWORD = N'<password>', DEFAULT_DATABASE = [Demo], CHECK_POLICY = ON, CHECK_EXPIRATION = OFF;"));
		const windows = buildManagementScript('SEC2', null, { loginName: 'DOMAIN\\app', authType: 'WINDOWS' });
		assert.ok(windows.includes('CREATE LOGIN [DOMAIN\\app] FROM WINDOWS;'));
		rejects(() => buildManagementScript('SEC2', null, { loginName: '', authType: 'SQL' }), 'Login name is required');
	});

	test('SEC3 alters a login, SEC4 drops it with a portable IF EXISTS guard', () => {
		assert.strictEqual(buildManagementScript('SEC3', null, { loginName: 'app_user', mode: 'ENABLE' }), 'ALTER LOGIN [app_user] ENABLE;');
		assert.strictEqual(buildManagementScript('SEC3', null, { loginName: 'app_user', mode: 'DISABLE' }), 'ALTER LOGIN [app_user] DISABLE;');
		assert.strictEqual(buildManagementScript('SEC3', null, { loginName: 'app_user', mode: 'DEFAULT_DATABASE', value: 'Demo' }),
			'ALTER LOGIN [app_user] WITH DEFAULT_DATABASE = [Demo];');
		rejects(() => buildManagementScript('SEC3', null, { loginName: 'app_user', mode: 'DEFAULT_DATABASE', value: '' }), 'Database is required');
		assert.strictEqual(buildManagementScript('SEC3', null, { loginName: 'app_user', mode: 'CHECK_POLICY_OFF' }),
			'ALTER LOGIN [app_user] WITH CHECK_POLICY = OFF;');
		const change = buildManagementScript('SEC3', null, { loginName: 'app_user', mode: 'CHANGE_PASSWORD' });
		assert.ok(change.includes("ALTER LOGIN [app_user] WITH PASSWORD = N'<new_password>';"));

		const drop = buildManagementScript('SEC4', null, { loginName: 'app_user' });
		assert.strictEqual(drop,
			'-- Warning: drops the login; its users in databases are left unmapped.\n' +
			"IF EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'app_user')\n    DROP LOGIN [app_user];");
		assert.ok(!drop.includes('DROP LOGIN IF EXISTS'));
	});

	test('SEC8 user, SEC9 role and member, SEC10 permission, SEC12 server role, SEC13 drop', () => {
		assert.strictEqual(buildManagementScript('SEC8', 'Demo', { userName: 'app_user', loginName: 'app_login' }),
			'CREATE USER [app_user] FOR LOGIN [app_login] WITH DEFAULT_SCHEMA = [dbo];');
		assert.strictEqual(buildManagementScript('SEC8', 'Demo', { userName: 'app_user', loginName: 'app_login', defaultSchema: 'sales' }),
			'CREATE USER [app_user] FOR LOGIN [app_login] WITH DEFAULT_SCHEMA = [sales];');
		assert.strictEqual(buildManagementScript('SEC9', 'Demo', { mode: 'CREATE_ROLE', roleName: 'app_role' }), 'CREATE ROLE [app_role];');
		assert.strictEqual(buildManagementScript('SEC9', 'Demo', { mode: 'ADD_MEMBER', roleName: 'app_role', memberName: 'app_user' }),
			'ALTER ROLE [app_role] ADD MEMBER [app_user];');
		rejects(() => buildManagementScript('SEC9', 'Demo', { mode: 'ADD_MEMBER', roleName: 'app_role' }), 'Member name is required');
		assert.strictEqual(buildManagementScript('SEC10', 'Demo', { state: 'GRANT', permission: 'select', target: 'dbo.Orders', principal: 'app_user' }),
			'GRANT SELECT ON [dbo].[Orders] TO [app_user];');
		assert.strictEqual(buildManagementScript('SEC10', 'Demo', { state: 'REVOKE', permission: 'EXECUTE', target: 'dbo.usp_Load', principal: 'app_user' }),
			'REVOKE EXECUTE ON [dbo].[usp_Load] FROM [app_user];');
		rejects(() => buildManagementScript('SEC10', 'Demo', { state: 'GRANT', permission: 'SELECT; DROP TABLE x', target: 'dbo.Orders', principal: 'app_user' }), 'permission name');
		assert.strictEqual(buildManagementScript('SEC12', null, { mode: 'ADD', roleName: 'sysadmin', loginName: 'app_login' }),
			'ALTER SERVER ROLE [sysadmin] ADD MEMBER [app_login];');
		assert.strictEqual(buildManagementScript('SEC12', null, { mode: 'DROP', roleName: 'sysadmin', loginName: 'app_login' }),
			'ALTER SERVER ROLE [sysadmin] DROP MEMBER [app_login];');
		assert.strictEqual(buildManagementScript('SEC13', 'Demo', { kind: 'USER', principalName: 'app_user' }),
			'-- Warning: drops the database user.\nDROP USER IF EXISTS [app_user];');
		assert.strictEqual(buildManagementScript('SEC13', 'Demo', { kind: 'ROLE', principalName: 'app_role' }),
			'-- Warning: drops the database role.\nDROP ROLE IF EXISTS [app_role];');
	});
});

suite('Management scripts: maintenance', () => {
	test('a list of columns keeps a name in brackets whole, its comma included', () => {
		const script = buildManagementScript('SEC10', 'Db', { level: 'COLUMN', permission: 'SELECT', target: 'dbo.T', columns: '[Full name, odd], Id, [a]]b]', principal: 'p' });
		assert.ok(script.includes('SELECT ([Full name, odd], [Id], [a]]b]) ON'), script);
	});

	test('a columnstore index is rebuilt without SORT_IN_TEMPDB, the others with it', () => {
		const context = { columnstores: [{ schema_name: 'dbo', table_name: 'Facts', index_name: 'CCI' }], tables: [{ schema: 'dbo', name: 'Facts' }, { schema: 'dbo', name: 'T' }] };
		const all = buildManagementScript('M1', 'Db', {}, context).split('GO');
		assert.deepStrictEqual(all.map(part => part.includes('SORT_IN_TEMPDB')), [false, true]);
		assert.ok(!buildManagementScript('M1', 'Db', { tableName: 'DBO.facts', indexName: 'cci' }, context).includes('SORT_IN_TEMPDB'));
		assert.ok(buildManagementScript('M1', 'Db', { tableName: 'dbo.Facts', indexName: 'IX' }, context).includes('SORT_IN_TEMPDB'));
	});

	const suffix = 'REBUILD WITH (ONLINE = OFF, SORT_IN_TEMPDB = ON)';

	test('M1 rebuilds one index, one table or every user table', () => {
		assert.strictEqual(buildManagementScript('M1', 'Demo', { tableName: 'dbo.Orders', indexName: 'IX_Orders_Date' }),
			'ALTER INDEX [IX_Orders_Date] ON [dbo].[Orders] ' + suffix + ';');
		const allNote = '-- Note: ALTER INDEX ALL ... REBUILD also enables again any disabled index, and ONLINE = OFF locks the table during the rebuild.\n';
		assert.strictEqual(buildManagementScript('M1', 'Demo', { tableName: 'dbo.Orders' }), allNote + 'ALTER INDEX ALL ON [dbo].[Orders] ' + suffix + ';');
		rejects(() => buildManagementScript('M1', 'Demo', { indexName: 'IX_Orders_Date' }), 'needs a table name');
		const all = buildManagementScript('M1', 'Demo', {}, { tables: [{ schema: 'dbo', name: 'Orders' }, { schema: 'sales', name: 'Lines' }] });
		assert.ok(all.startsWith('-- Rebuilds every index of every user table in the database.'));
		assert.ok(all.includes(allNote));
		assert.ok(all.includes('ALTER INDEX ALL ON [dbo].[Orders] ' + suffix + ';\nGO\nALTER INDEX ALL ON [sales].[Lines] ' + suffix + ';'));
		rejects(() => buildManagementScript('M1', 'Demo', {}, { tables: [] }), 'No user table was found');
	});

	test('M2 reorganizes and M3 updates statistics', () => {
		assert.strictEqual(buildManagementScript('M2', 'Demo', { tableName: 'dbo.Orders' }), 'ALTER INDEX ALL ON [dbo].[Orders] REORGANIZE;');
		assert.strictEqual(buildManagementScript('M2', 'Demo', { tableName: 'dbo.Orders', indexName: 'IX_Orders_Date' }),
			'ALTER INDEX [IX_Orders_Date] ON [dbo].[Orders] REORGANIZE;');
		assert.strictEqual(buildManagementScript('M3', 'Demo', { tableName: 'dbo.Orders', statisticName: 'IX_Orders_Date', mode: 'FULLSCAN' }),
			'UPDATE STATISTICS [dbo].[Orders] [IX_Orders_Date] WITH FULLSCAN;');
		assert.strictEqual(buildManagementScript('M3', 'Demo', { tableName: 'dbo.Orders', mode: 'SAMPLE', samplePercent: '25' }),
			'UPDATE STATISTICS [dbo].[Orders] WITH SAMPLE 25 PERCENT;');
		rejects(() => buildManagementScript('M3', 'Demo', { tableName: 'dbo.Orders', mode: 'SAMPLE', samplePercent: '200' }), 'Sample percent');
		rejects(() => buildManagementScript('M3', 'Demo', { statisticName: 's' }), 'needs a table name');
		const all = buildManagementScript('M3', 'Demo', {}, { tables: [{ schema: 'dbo', name: 'Orders' }] });
		assert.ok(all.includes('UPDATE STATISTICS [dbo].[Orders] WITH FULLSCAN;'));
	});

	test('M4/M5/M6 DBCC and M7 cache, M8/M9 shrink', () => {
		assert.strictEqual(buildManagementScript('M4', 'Demo', {}), "DBCC CHECKDB (N'Demo') WITH NO_INFOMSGS, ALL_ERRORMSGS;");
		assert.strictEqual(buildManagementScript('M5', 'Demo', { tableName: 'dbo.Orders' }), "DBCC CHECKTABLE (N'[dbo].[Orders]') WITH NO_INFOMSGS;");
		assert.strictEqual(buildManagementScript('M6', 'Demo', {}), "DBCC UPDATEUSAGE (N'Demo') WITH COUNT_ROWS, NO_INFOMSGS;");
		rejects(() => buildManagementScript('M4', null, {}), 'Database is required');
		assert.strictEqual(buildManagementScript('M7', null, {}),
			'-- Warning: clears the plan cache of the whole server; queries will recompile.\nDBCC FREEPROCCACHE;');
		assert.strictEqual(buildManagementScript('M8', 'Demo', {}),
			"-- Warning: shrinking causes index fragmentation; rebuild or reorganize afterwards.\nDBCC SHRINKDATABASE (N'Demo');");
		assert.strictEqual(buildManagementScript('M8', 'Demo', { targetPercent: '25' }),
			"-- Warning: shrinking causes index fragmentation; rebuild or reorganize afterwards.\nDBCC SHRINKDATABASE (N'Demo', 25);");
		assert.strictEqual(buildManagementScript('M9', 'Demo', { logicalName: 'Demo_log' }),
			"-- Warning: shrinking causes index fragmentation; rebuild or reorganize afterwards.\nDBCC SHRINKFILE (N'Demo_log');");
		assert.strictEqual(buildManagementScript('M9', 'Demo', { logicalName: 'Demo_log', targetSizeMb: '100' }),
			"-- Warning: shrinking causes index fragmentation; rebuild or reorganize afterwards.\nDBCC SHRINKFILE (N'Demo_log', 100);");
		rejects(() => buildManagementScript('M9', 'Demo', {}), 'Logical file name is required');
		rejects(() => buildManagementScript('NOPE', 'Demo', {}), 'No script generator');
	});
});

suite('Management scripts: linked servers', () => {
	test('S18 adds the linked server and maps the logins, quoted, with the password left as a placeholder', () => {
		const current = buildManagementScript('S18', null, { name: "RE'MOTE", dataSource: 'host\\inst', provider: 'MSOLEDBSQL' });
		assert.ok(current.includes("sp_addlinkedserver @server = N'RE''MOTE', @srvproduct = N'', @provider = N'MSOLEDBSQL', @datasrc = N'host\\inst';"));
		assert.ok(current.includes("sp_addlinkedsrvlogin @rmtsrvname = N'RE''MOTE', @useself = N'True';"));
		assert.ok(!current.includes("rpc out"));
		const sql = buildManagementScript('S18', null, { name: 'R', dataSource: 'h', auth: 'SQL', remoteUser: 'u', rpcOut: 'YES' });
		assert.ok(sql.includes("@useself = N'False', @locallogin = NULL, @rmtuser = N'u', @rmtpassword = N'<replace with the password>'"));
		assert.ok(sql.includes("@optname = N'rpc out', @optvalue = N'true'"));
		assert.ok(sql.endsWith("-- Then test it: EXEC sp_testlinkedserver N'R';"));
		rejects(() => buildManagementScript('S18', null, { name: 'R', dataSource: 'h', auth: 'SQL' }), 'Remote login is required');
		rejects(() => buildManagementScript('S18', null, { name: 'R', dataSource: '' }), 'Data source is required');
		rejects(() => buildManagementScript('S18', null, { name: 'R', dataSource: 'h', provider: "EVIL'; --" }), 'Provider must be the name');
	});

	test('S19 tests the linked server and answers one row, S20 drops it with a warning', () => {
		const test = buildManagementScript('S19', null, { name: 'R' });
		assert.ok(test.includes("EXEC sp_testlinkedserver N'R';") && test.includes('BEGIN CATCH') && test.includes('ERROR_MESSAGE()'));
		const drop = buildManagementScript('S20', null, { name: 'R' });
		assert.ok(drop.startsWith('-- Warning:'));
		assert.ok(drop.endsWith("EXEC master.dbo.sp_dropserver @server = N'R', @droplogins = N'droplogins';"));
		rejects(() => buildManagementScript('S20', null, {}), 'Linked server is required');
	});
});

suite('Management scripts: database files', () => {
	test('B26 adds a data file to a filegroup or a log file, with defaults for the sizes', () => {
		const data = buildManagementScript('B26', 'Demo', { kind: 'DATA', logicalName: 'Demo_2', path: 'D:\\Data\\Demo_2.ndf', sizeMb: '512', maxSizeMb: '10240', growthMb: '128', fileGroup: 'SECONDARY' });
		assert.strictEqual(data, "ALTER DATABASE [Demo] ADD FILE (NAME = N'Demo_2', FILENAME = N'D:\\Data\\Demo_2.ndf', SIZE = 512MB, MAXSIZE = 10240MB, FILEGROWTH = 128MB)\nTO FILEGROUP [SECONDARY];");
		const log = buildManagementScript('B26', 'Demo', { kind: 'LOG', logicalName: 'Demo_log2', path: 'E:\\Logs\\Demo_log2.ldf' });
		assert.strictEqual(log, "ALTER DATABASE [Demo] ADD LOG FILE (NAME = N'Demo_log2', FILENAME = N'E:\\Logs\\Demo_log2.ldf', SIZE = 256MB, MAXSIZE = UNLIMITED, FILEGROWTH = 256MB);");
		assert.ok(buildManagementScript('B26', 'Demo', { logicalName: 'x', path: 'D:\\x.ndf' }).includes('TO FILEGROUP [PRIMARY]'));
		rejects(() => buildManagementScript('B26', 'Demo', { logicalName: '', path: 'D:\\x.ndf' }), 'Logical name is required');
		rejects(() => buildManagementScript('B26', 'Demo', { logicalName: 'x', path: '' }), 'File path is required');
		rejects(() => buildManagementScript('B26', 'Demo', { logicalName: 'x', path: 'D:\\x.ndf', sizeMb: 'big' }), 'whole number');
	});

	test('B27 modifies one property of a file, in MB or percent, and warns about the risky ones', () => {
		const modify = (property, value) => buildManagementScript('B27', 'Demo', { logicalName: 'Demo_log', property, value });
		assert.ok(modify('SIZE', '2048').startsWith('-- SIZE can only grow'));
		assert.ok(modify('SIZE', '2048').endsWith("MODIFY FILE (NAME = N'Demo_log', SIZE = 2048MB);"));
		assert.ok(modify('MAXSIZE', 'unlimited').includes('MAXSIZE = UNLIMITED);'));
		assert.ok(modify('MAXSIZE', '4096').includes('MAXSIZE = 4096MB);'));
		assert.ok(modify('FILEGROWTH', '256').includes('FILEGROWTH = 256MB);'));
		assert.ok(modify('FILEGROWTH', '10%').includes('FILEGROWTH = 10%);'));
		assert.ok(modify('FILEGROWTH', '0').startsWith('-- FILEGROWTH = 0 stops the file'));
		assert.ok(modify('NEWNAME', "it's").includes("NEWNAME = N'it''s');"));
		rejects(() => modify('FILEGROWTH', '150%'), 'between 1 and 100');
		rejects(() => modify('SIZE', '1; DROP DATABASE x'), 'whole number');
		rejects(() => modify('SIZE', ''), 'Value is required');
	});

	test('B28 removes a file with the EMPTYFILE step in comments', () => {
		const sql = buildManagementScript('B28', 'Demo', { logicalName: 'Demo_2' });
		assert.ok(sql.startsWith('-- Warning: a file can only be removed when it is empty'));
		assert.ok(sql.includes("-- DBCC SHRINKFILE (N'Demo_2', EMPTYFILE);"));
		assert.ok(sql.endsWith('ALTER DATABASE [Demo] REMOVE FILE [Demo_2];'));
	});
});
