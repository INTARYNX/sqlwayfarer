const assert = require('assert');
const server = require('../database/management/server');
const events = require('../database/management/events');
const { liveSuite } = require('./support/liveManagement');
const { rowsOf } = require('./support/liveTabs');

// === Live: the server, Extended Events and Database Mail ====================
// What changes the server for everybody (its memory, its processors, tempdb...) is only parsed;
// the objects of the suite (WayfarerSrv*) are really created and removed.

const optionsOf = (tab, id, name) => tab.actions.get(id).params.find(p => p.name === name).options.map(o => o.value === undefined ? o : o.value);

liveSuite('the server', server, {
	db: 'WayfarerSrv',
	cleanup: [
		"IF EXISTS (SELECT 1 FROM sys.server_triggers WHERE name = 'WayfarerSrvTrigger') DROP TRIGGER WayfarerSrvTrigger ON ALL SERVER",
		"IF EXISTS (SELECT 1 FROM sys.servers WHERE name = 'WayfarerSrvLink') EXEC sp_dropserver 'WayfarerSrvLink', 'droplogins'",
		"IF EXISTS (SELECT 1 FROM sys.backup_devices WHERE name = 'WayfarerSrvDevice') EXEC sp_dropdevice 'WayfarerSrvDevice'",
		"IF EXISTS (SELECT 1 FROM sys.messages WHERE message_id = 2000000001) EXEC sp_dropmessage 2000000001, 'all'"
	]
}, live => {
	test('the reports of the server, and settings that suit its machine', async () => {
		const { tab } = live;
		for (const id of ['S31', 'S43', 'S45', 'S52']) await tab.report(id);
		const settings = rowsOf(await tab.report('S28'), 'Settings');
		assert.ok(settings.length >= 7);
		for (const row of settings) assert.ok(Number(row.recommended) > 0 && row.why, row.setting);
		for (const setting of optionsOf(tab, 'S29', 'setting')) await tab.check('S29', { setting });
	});

	test('what changes the server is valid T-SQL', async () => {
		const { tab } = live;
		await tab.check('S30', { count: '16', folder: live.paths.data });
		await tab.check('S30', { mode: 'RESIZE', sizeMb: '64', growthMb: '64' });
		await tab.check('S30', { mode: 'MOVE', folder: live.paths.data });
		await tab.checkFree('S30', { mode: 'REMOVE', fileName: 'tempdev2' });
		for (const mode of ['CREATE', 'ALTER']) await tab.checkFree('S32', { mode, pool: 'P', minCpu: '10', maxCpu: '50', capCpu: '60', minMemory: '5', maxMemory: '40', maxIops: '1000' });
		await tab.checkFree('S32', { mode: 'DROP', pool: 'P' });
		for (const mode of ['CREATE', 'ALTER']) await tab.checkFree('S33', { mode, group: 'G', importance: 'LOW', maxGrant: '20', maxCpuSeconds: '60', maxdop: '2', maxRequests: '10' });
		await tab.checkFree('S33', { group: 'G', pool: 'P' });
		await tab.checkFree('S33', { mode: 'DROP', group: 'G' });
		await tab.check('S34', { rules: 'LOGIN report_user = Reports\nAPP Power BI% = Reports' });
		for (const mode of optionsOf(tab, 'S35', 'mode')) await tab.check('S35', { mode });
		await tab.check('S42', {});
		await tab.check('S42', { mode: 'RETAIN' });
		await tab.check('S44', { flags: '1222, 3226' });
		for (const mode of ['ON', 'OFF']) await tab.run('S44', { mode, flags: '3604', reach: 'SESSION' });
		await tab.check('S47', {});
		await tab.check('S47', { cpus: '0 to 3, 8 TO 11' });
		await tab.check('S47', { option: 'BUFFER_POOL_EXTENSION', file: live.path('data', 'x.bpe') });
		for (const option of ['BUFFER_POOL_EXTENSION', 'SOFTNUMA', 'DIAGNOSTICS_LOG', ...(tab.engine.version >= 15 ? ['TEMPDB_METADATA'] : [])]) await tab.check('S47', { option, state: 'OFF' });
		await tab.checkFree('S48', { procedure: 'dbo.usp_Start' });
		await tab.check('S51');
		for (const mode of ['STARTED', 'STOPPED', 'DROP']) await tab.checkFree('S53', { endpoint: 'Hadr_endpoint', mode });
		for (const mode of ['WAIT', 'NOWAIT']) await tab.check('S54', { mode });
	});

	test('a linked server is changed, its logins too', async () => {
		const { tab } = live;
		const name = 'WayfarerSrvLink';
		const [provider] = await tab.options('oledbProviders');
		await tab.run('S18', { name, provider: provider.value, dataSource: 'localhost' });
		// SQL Server 2017 on Linux has no distributed transaction.
		const linux = await live.one("SELECT host_platform FROM sys.dm_os_host_info") === 'Linux';
		for (const option of optionsOf(tab, 'S36', 'option')) {
			const verb = option.endsWith('promotion') && linux && tab.engine.version < 15 ? 'check' : 'run';
			await tab[verb]('S36', { name, option });
		}
		await tab.run('S37', { name, remoteUser: 'nobody' }, null, live.withPassword);
		await tab.run('S37', { name, mode: 'DROP' });
		await tab.run('S37', { name, mode: 'SELF', localLogin: 'sa' });
	});

	test('a server trigger, a device and a message are created and removed', async () => {
		const { tab, db } = live;
		await tab.query(`CREATE TRIGGER WayfarerSrvTrigger ON ALL SERVER FOR DROP_ENDPOINT AS PRINT 'x'`);
		const trigger = 'WayfarerSrvTrigger';
		for (const mode of ['DISABLE', 'ENABLE']) await tab.run('S46', { trigger, mode });
		const create = (await tab.script('S46', { trigger })).text;
		await tab.run('S46', { trigger, mode: 'DROP' });
		await tab.execute(create);
		await tab.run('S50', { device: 'WayfarerSrvDevice', path: live.path('backup', `${db}.bak`) });
		await tab.run('S50', { mode: 'DROP', device: 'WayfarerSrvDevice' });
		await tab.run('S49', { number: '2000000001', message: 'Order %d', log: 'YES' });
		await tab.run('S49', { mode: 'DROP', number: '2000000001' });
	});
});

liveSuite('Extended Events and Database Mail', events, {
	db: 'WayfarerXe',
	cleanup: [
		`DECLARE @sql nvarchar(max) = N''; SELECT @sql += N'DROP EVENT SESSION ' + QUOTENAME(name) + N' ON SERVER;' FROM sys.server_event_sessions WHERE name LIKE 'WayfarerXe%'; EXEC (@sql)`,
		"IF EXISTS (SELECT 1 FROM msdb.dbo.sysmail_profile WHERE name = 'WayfarerProfile') EXEC msdb.dbo.sysmail_delete_profile_sp @profile_name = 'WayfarerProfile'",
		"IF EXISTS (SELECT 1 FROM msdb.dbo.sysmail_account WHERE name = 'WayfarerAccount') EXEC msdb.dbo.sysmail_delete_account_sp @account_name = 'WayfarerAccount'"
	]
}, live => {
	test('every kind of session is created, started and dropped, and its events are read', async () => {
		const { tab, db } = live;
		for (const template of optionsOf(tab, 'S25', 'template')) await tab.run('S25', { name: `WayfarerXe_${template}`, template });
		const session = 'WayfarerXe_filtered';
		await tab.run('S25', { name: session, template: 'ERRORS', databaseName: db, startup: 'YES' });
		await tab.query(`USE [${db}]; BEGIN TRY SELECT 1 / 0 END TRY BEGIN CATCH END CATCH; USE [master]`);
		await tab.query(`USE [${db}]; SELECT * FROM dbo.Nothing`).catch(() => { });
		await tab.query('USE [master]');
		await tab.run('S26', { session, mode: 'STOP' }); // stopping writes what is still in memory
		const report = await tab.report('S27', { session });
		assert.ok(report.sections[0].rows.some(row => row.error_number === 208 && row.database_name === db), 'the error is in the report');
		for (const mode of ['STARTUP_OFF', 'STARTUP_ON', 'START', 'DROP']) await tab.run('S26', { session, mode });
		await tab.report('S24');
	});

	test('a mail account and a profile are changed and removed', async () => {
		const { tab } = live;
		const account = 'WayfarerAccount';
		const profile = 'WayfarerProfile';
		await tab.query(`EXEC msdb.dbo.sysmail_add_account_sp @account_name = '${account}', @email_address = 'a@example.com', @display_name = 'Kept', @mailserver_name = 'smtp.example.com';
			EXEC msdb.dbo.sysmail_add_profile_sp @profile_name = '${profile}'`);
		await tab.run('S38', { account, port: '587', ssl: 'YES', username: 'me' }, null, live.withPassword);
		const row = (await tab.query(`SELECT a.display_name, s.port, s.enable_ssl, s.servername FROM msdb.dbo.sysmail_account a JOIN msdb.dbo.sysmail_server s ON s.account_id = a.account_id WHERE a.name = '${account}'`))[0];
		assert.deepStrictEqual(row, { display_name: 'Kept', port: 587, enable_ssl: true, servername: 'smtp.example.com' });
		await tab.run('S39', { profile, account });
		await tab.run('S39', { mode: 'GRANT', profile });
		await tab.run('S39', { mode: 'REVOKE', profile });
		await tab.run('S39', { mode: 'REMOVE_ACCOUNT', profile, account });
		await tab.check('S40', { profile, recipients: 'you@example.com' });
		for (const mode of ['START', 'STOP', 'PURGE', 'ATTEMPTS', 'MAX_SIZE']) await tab.check('S40', { mode });
		await tab.run('S39', { mode: 'DROP_PROFILE', profile });
		await tab.run('S39', { mode: 'DROP_ACCOUNT', account });
		await tab.report('S41');
	});
});
