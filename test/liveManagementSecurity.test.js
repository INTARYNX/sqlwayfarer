const assert = require('assert');
const security = require('../database/management/security');
const { liveSuite, PASSWORD } = require('./support/liveManagement');

// === Live: keys, audits, transfer of logins, row and column rules ===========

const LOGIN = 'WayfarerSec';

liveSuite('the security', security, {
	db: 'WayfarerSc',
	batches: [
		'CREATE TABLE dbo.Orders (Id int PRIMARY KEY, Seller sysname NOT NULL, Email nvarchar(100), Card varchar(20), Amount decimal(10, 2))',
		"INSERT dbo.Orders VALUES (1, N'reader', N'a@b.c', '1234567890', 5), (2, N'other', N'd@e.f', '0987654321', 6)",
		'CREATE USER reader WITHOUT LOGIN', 'CREATE USER writer WITHOUT LOGIN',
		'GRANT SELECT ON dbo.Orders TO reader', 'DENY UPDATE ON dbo.Orders (Amount) TO reader', 'GRANT EXECUTE ON SCHEMA::dbo TO reader WITH GRANT OPTION', 'GRANT SHOWPLAN TO reader', 'ALTER ROLE db_datareader ADD MEMBER reader'
	],
	cleanup: [
		`IF SUSER_ID('${LOGIN}') IS NOT NULL DROP LOGIN ${LOGIN}`,
		"IF SUSER_ID('WayfarerRole') IS NOT NULL DROP SERVER ROLE WayfarerRole",
		"IF EXISTS (SELECT 1 FROM sys.server_audit_specifications WHERE name = 'WayfarerSpec') BEGIN ALTER SERVER AUDIT SPECIFICATION WayfarerSpec WITH (STATE = OFF); DROP SERVER AUDIT SPECIFICATION WayfarerSpec; END",
		"IF EXISTS (SELECT 1 FROM sys.server_audits WHERE name = 'WayfarerAudit') BEGIN ALTER SERVER AUDIT WayfarerAudit WITH (STATE = OFF); DROP SERVER AUDIT WayfarerAudit; END",
		"IF EXISTS (SELECT 1 FROM sys.credentials WHERE name = 'WayfarerCredential') DROP CREDENTIAL WayfarerCredential"
	]
}, live => {
	const as = (user, text) => live.tab.query(`USE [${live.db}]; EXECUTE AS USER = '${user}'; ${text}; REVERT; USE [master]`);

	test('the encryption of the database is parsed, not run: it reaches master and tempdb', async () => {
		const { tab, db } = live;
		for (const mode of ['ENABLE', 'NEW_CERTIFICATE']) await tab.check('SEC21', { mode, folder: live.paths.backup }, db);
		for (const mode of ['NEW_KEY', 'DISABLE']) await tab.check('SEC21', { mode }, db);
		if (tab.engine.version >= 15) for (const mode of ['SUSPEND', 'RESUME']) await tab.check('SEC21', { mode }, db);
		await tab.check('SEC24', { mode: 'BACKUP_SERVICE_KEY', folder: live.paths.backup }, db);
	});

	test('keys and certificates are made, saved and made again', async () => {
		const { tab, db } = live;
		const folder = live.paths.backup;
		const files = [`${db}_master.key`, `${db}_cert.cer`, `${db}_cert.pvk`].map(name => live.path('backup', name));
		for (const file of files) await live.deleteFile(file);
		const run = (id, given) => tab.run(id, given, db, text => text.replace('<another password>', `${PASSWORD}2`).replace(/<password>|<secret>/g, PASSWORD));
		await run('SEC24', {});
		await run('SEC24', { mode: 'BACKUP', folder });
		await run('SEC24', { mode: 'REGENERATE' });
		await run('SEC24', { mode: 'OPEN' });
		const certificate = `${db}_cert`;
		await run('SEC23', { certificate, expiry: '20401231' });
		await run('SEC23', { mode: 'BACKUP', certificate, folder });
		assert.ok((await tab.report('SEC22', {}, db)).sections[1].rows[0].last_backup);
		await run('SEC23', { mode: 'DROP', certificate });
		await run('SEC23', { mode: 'RESTORE', certificate, folder });
		await run('SEC43', { name: 'Data', certificate });
		await run('SEC43', { kind: 'ASYMMETRIC', name: 'Pair' });
		assert.ok((await tab.report('SEC22', {}, db)).sections[2].rows.length >= 2);
		for (const [kind, name] of [['SYMMETRIC', 'Data'], ['ASYMMETRIC', 'Pair']]) await run('SEC43', { kind, mode: 'DROP', name });
		for (const mode of ['CREATE', 'ALTER', 'DROP']) {
			await run('SEC42', { mode, name: 'https://account.blob.core.windows.net/x' });
			await run('SEC42', { mode, level: 'SERVER', name: 'WayfarerCredential' });
		}
		for (const file of files) await live.deleteFile(file);
	});

	test('a login is transferred with its SID and its password', async () => {
		const { tab } = live;
		await tab.query(`CREATE LOGIN ${LOGIN} WITH PASSWORD = '${PASSWORD}'; ALTER SERVER ROLE dbcreator ADD MEMBER ${LOGIN}; GRANT VIEW SERVER STATE TO ${LOGIN}`);
		const sid = await live.one(`SELECT CONVERT(varchar(100), SUSER_SID('${LOGIN}'), 1)`);
		const script = await tab.script('SEC25', { loginName: LOGIN });
		await tab.query(`DROP LOGIN ${LOGIN}`);
		await tab.execute(script.text);
		assert.strictEqual(await live.one(`SELECT CONVERT(varchar(100), SUSER_SID('${LOGIN}'), 1)`), sid);
		assert.strictEqual(await live.one(`SELECT PWDCOMPARE('${PASSWORD}', password_hash) FROM sys.sql_logins WHERE name = '${LOGIN}'`), 1);
		assert.strictEqual(await live.one(`SELECT IS_SRVROLEMEMBER('dbcreator', '${LOGIN}')`), 1);
		assert.ok((await tab.report('SEC34')).sections[0].rows.some(row => row.grantee === LOGIN && row.permission_name === 'VIEW SERVER STATE'));
		await tab.check('SEC25', {});
		await tab.report('SEC44');
	});

	test('the permissions of a user are given to another one', async () => {
		const { tab, db } = live;
		await tab.run('SEC26', { principal: 'reader' }, db);
		await tab.run('SEC26', { principal: 'reader', newUser: 'writer' }, db);
		const count = user => live.one(`SELECT COUNT(*) FROM sys.database_permissions WHERE grantee_principal_id = DATABASE_PRINCIPAL_ID('${user}')`, db);
		assert.strictEqual(await count('writer'), await count('reader'));
		assert.strictEqual(await live.one("SELECT IS_ROLEMEMBER('db_datareader', 'writer')", db), 1);
	});

	test('an audit is written and read', async () => {
		const { tab, db } = live;
		const run = (id, given) => tab.run(id, given, db);
		await run('SEC28', { auditName: 'WayfarerAudit', folder: live.paths.backup, maxSizeMb: '2', files: '2' });
		await tab.check('SEC28', { auditName: 'Any', destination: 'APPLICATION_LOG', filter: "server_principal_name <> 'monitor'", onFailure: 'SHUTDOWN' }, db);
		await run('SEC29', { audit: 'WayfarerAudit', specification: 'WayfarerSpec' });
		await run('SEC29', { level: 'DATABASE', audit: 'WayfarerAudit', specification: 'Reads', actions: 'SELECT, UPDATE ON dbo.Orders BY public\nSCHEMA_OBJECT_CHANGE_GROUP' });
		await tab.query(`USE [${db}]; SELECT COUNT(*) FROM dbo.Orders; USE [master]; WAITFOR DELAY '00:00:02'`);
		assert.ok((await tab.report('SEC27', {}, db)).sections[1].rows.length >= 5);
		assert.ok((await tab.report('SEC31', { audit: 'WayfarerAudit', search: 'Orders' })).sections[0].rows.length >= 1);
		const kinds = [['DATABASE_SPECIFICATION', 'Reads'], ['SERVER_SPECIFICATION', 'WayfarerSpec'], ['AUDIT', 'WayfarerAudit']];
		for (const mode of ['DISABLE', 'ENABLE', 'DROP']) for (const [kind, name] of kinds) await run('SEC30', { kind, name, mode });
		await live.deleteFile(live.path('backup', 'WayfarerAudit*.sqlaudit'));
	});

	test('users, roles and schemas', async () => {
		const { tab, db } = live;
		const run = (id, given) => tab.run(id, given, db, live.withPassword);
		await tab.query(`USE [${db}]; CREATE USER linked FOR LOGIN ${LOGIN}; USE [master]`);
		await run('SEC32', { userName: 'linked', value: 'dbo' });
		await run('SEC32', { userName: 'linked', option: 'LOGIN', value: LOGIN });
		await run('SEC32', { userName: 'linked', option: 'NAME', value: 'renamed' });
		await tab.check('SEC32', { userName: 'renamed', option: 'PASSWORD' }, db);
		await run('SEC33', { roleName: 'WayfarerRole' });
		for (const mode of ['GRANT', 'REVOKE', 'DROP']) await run('SEC33', { mode, roleName: 'WayfarerRole' });
		await run('SEC35', { schemaName: 'sales', owner: 'reader' });
		await run('SEC35', { mode: 'OWNER', schemaName: 'sales' });
		await run('SEC35', { mode: 'DROP', schemaName: 'sales' });
		for (const mode of ['CREATE', 'PASSWORD', 'DROP']) await run('SEC41', { mode, roleName: 'app' });
	});

	test('the rows and the columns a user does not see', async () => {
		const { tab, db } = live;
		const table = { tableName: 'dbo.Orders' };
		for (const given of [{ columnName: 'Email', mask: 'EMAIL' }, { columnName: 'Card', mask: 'PARTIAL', first: '0', last: '4' }, { columnName: 'Amount', mask: 'RANDOM', first: '1', last: '9' }, { columnName: 'Seller' }]) await tab.run('SEC38', { ...table, ...given }, db);
		assert.strictEqual((await as('reader', 'SELECT Card FROM dbo.Orders WHERE Id = 1'))[0].Card, 'xxxx7890');
		await tab.run('SEC38', { mode: 'GRANT_UNMASK', principal: 'reader' }, db);
		assert.strictEqual((await as('reader', 'SELECT Card FROM dbo.Orders WHERE Id = 1'))[0].Card, '1234567890');
		assert.strictEqual((await tab.report('SEC36', {}, db)).sections[1].rows.length, 4);
		await tab.run('SEC38', { mode: 'REVOKE_UNMASK', principal: 'reader' }, db);
		for (const columnName of ['Seller', 'Amount']) await tab.run('SEC38', { ...table, mode: 'DROP', columnName }, db);

		await tab.run('SEC37', { ...table, columnName: 'Seller', owners: 'YES' }, db);
		assert.strictEqual((await as('reader', 'SELECT COUNT(*) AS n FROM dbo.Orders'))[0].n, 1);
		const policy = 'dbo.Orders_policy';
		for (const mode of ['DISABLE', 'ENABLE']) await tab.run('SEC37', { mode, policy }, db);
		assert.strictEqual((await tab.report('SEC36', {}, db)).sections[0].rows.length, 2);
		await tab.run('SEC37', { mode: 'DROP', policy }, db);
		await tab.query(`USE [${db}]; DROP FUNCTION dbo.fn_Orders_rows; USE [master]`);
		await tab.run('SEC37', { ...table, columnName: 'Id', compare: 'SESSION_CONTEXT', block: 'NO' }, db);
	});

	test('the keys of Always Encrypted', async () => {
		const { tab, db } = live;
		await tab.run('SEC40', { name: 'Cmk', keyPath: 'CurrentUser/My/0123456789012345678901234567890123456789' }, db);
		await tab.run('SEC40', { mode: 'COLUMN_KEY', name: 'Cek', masterKey: 'Cmk', encryptedValue: '0x0102030405' }, db);
		assert.strictEqual((await tab.report('SEC39', {}, db)).sections[1].rows.length, 1);
		await tab.run('SEC40', { mode: 'DROP_COLUMN_KEY', name: 'Cek' }, db);
		await tab.run('SEC40', { mode: 'DROP_MASTER_KEY', name: 'Cmk' }, db);
	});
});
