const assert = require('assert');
const availability = require('../database/management/availability');
const logShipping = require('../database/management/logShipping');
const { liveSuite } = require('./support/liveManagement');

// === Live: availability groups, log shipping, replication, mirroring ========
// Where Always On is enabled (the CI), a group without a cluster is really created on the one
// server; elsewhere the scripts are parsed. What needs a second server is always parsed.

liveSuite('availability groups', availability, { db: 'WayfarerHa' }, live => {
	const group = 'WayfarerAg';
	const url = 'TCP://sql2.example.com:5022';

	test('the endpoint, the groups and what the other replicas run are valid T-SQL', async () => {
		const { tab, db } = live;
		await tab.check('HA5', { account: 'DOMAIN\\sql' });
		await tab.check('HA5', { auth: 'CERTIFICATE', account: 'other_replica' });
		for (const kind of ['STANDARD', ...(tab.engine.engineEdition === 2 ? ['BASIC'] : []), ...(tab.engine.version >= 16 ? ['CONTAINED'] : [])]) await tab.check('HA6', { groupName: group, replicas: `SQL1\nSQL2\\B, ${url}`, databases: db, kind });
		for (const clusterType of ['EXTERNAL', 'NONE']) await tab.check('HA6', { groupName: group, replicas: 'SQL1', clusterType, dtc: 'YES', readable: 'ALL' });
		for (const clusterType of ['WSFC', 'EXTERNAL', 'NONE']) await tab.check('HA7', { groupName: group, clusterType });
		await tab.check('HA8', { groupName: group }, db);
		await tab.check('HA8', { groupName: group, manual: 'YES', folder: '\\\\SQL1\\share' }, db);
		await tab.check('HA8', { mode: 'JOIN', groupName: group, folder: '\\\\SQL1\\share' }, db);
		await tab.check('HA8', { mode: 'REMOVE', groupName: group }, db);
		await tab.check('HA8', { mode: 'LEAVE' }, db);
		await tab.checkFree('HA9', { groupName: group, replica: 'SQL3' });
		await tab.checkFree('HA9', { groupName: group, replica: 'SQL3', availabilityMode: 'CONFIGURATION_ONLY' });
		await tab.checkFree('HA9', { mode: 'REMOVE', groupName: group, replica: 'SQL3' });
		await tab.checkFree('HA17', { groupName: 'D', firstGroup: 'A', firstUrl: url, secondGroup: 'B', secondUrl: url });
		await tab.checkFree('HA17', { mode: 'JOIN', groupName: 'D', firstGroup: 'A', firstUrl: url, secondGroup: 'B', secondUrl: url });
	});

	test('Always On is set for the service, and the whole setup is valid T-SQL', async () => {
		const { tab, db } = live;
		for (const mode of ['ENABLE', 'DISABLE']) for (const method of ['POWERSHELL', 'LINUX']) await tab.check('HA27', { mode, method });
		const values = { groupName: group, replicas: 'SQL1\nSQL2', databases: db, account: 'DOMAIN\\sql', port: '5023' };
		await tab.check('HA29', values);
		await tab.check('HA29', { ...values, clusterType: 'NONE', listener: 'l', ip: '10.0.0.50', mask: '255.255.255.0' });
		const report = await tab.report('HA28');
		assert.strictEqual(report.sections[0].rows[0].always_on_enabled, await live.one("SELECT CAST(SERVERPROPERTY('IsHadrEnabled') AS int)") === 1 ? 'YES' : 'NO');
		const server = await live.one("SELECT CAST(SERVERPROPERTY('ServerName') AS nvarchar(256))");
		assert.ok((await tab.script('HA27', {})).text.includes(`'${server}' | ForEach-Object { Enable-SqlAlwaysOn`), 'the command names the server');
	});

	test('every property, option, failover and listener is valid T-SQL', async () => {
		const { tab, db } = live;
		const cases = (id, by) => Object.entries(tab.actions.get(id).params.find(p => p.name === 'value').variants.cases)
			.flatMap(([name, def]) => (def.options || [def.value || url]).map(value => ({ [by]: name, value })));
		for (const values of cases('HA10', 'property')) await tab.checkFree('HA10', { groupName: group, replica: 'SQL2', ...values });
		for (const values of cases('HA15', 'option')) await tab.checkFree('HA15', { groupName: group, ...values });
		for (const mode of ['PLANNED', 'FORCED', 'READ_SCALE']) await tab.checkFree('HA11', { groupName: group, mode });
		for (const mode of ['SUSPEND', 'RESUME']) await tab.checkFree('HA12', { mode }, db);
		await tab.checkFree('HA13', { groupName: group, listener: 'l', ip: '10.0.0.50', mask: '255.255.255.0' });
		await tab.checkFree('HA13', { groupName: group, listener: 'l', address: 'DHCP' });
		await tab.checkFree('HA13', { groupName: group, mode: 'ADD_IP', listener: 'l', ip: 'fe80::1' });
		for (const mode of ['PORT', 'RESTART', 'REMOVE']) await tab.checkFree('HA13', { groupName: group, mode, listener: 'l' });
		await tab.checkFree('HA14', { groupName: group, replica: 'SQL2', url: 'TCP://sql2.example.com:1433', routing: 'SQL2\nSQL3', balance: 'YES' });
		await tab.checkFree('HA14', { groupName: group, replica: 'SQL2', routing: 'SQL2' });
		for (const mode of ['OFFLINE', 'DROP']) await tab.checkFree('HA16', { groupName: group, mode });
		for (const mode of ['PARTNER', 'WITNESS']) await tab.check('HA26', { mode, address: url }, db);
		for (const mode of ['SAFETY_FULL', 'SAFETY_OFF', 'SUSPEND', 'RESUME', 'FAILOVER', 'FORCE_SERVICE', 'REMOVE_WITNESS', 'REMOVE']) await tab.check('HA26', { mode }, db);
	});

	test('the reports read a server with or without a group', async () => {
		for (const id of ['HA3', 'HA4', 'HA25']) await live.tab.report(id);
	});

	test('a group without a cluster is created, changed and dropped', async function () {
		const { tab, db } = live;
		if (await live.one("SELECT CAST(SERVERPROPERTY('IsHadrEnabled') AS int)") !== 1 || await live.one('SELECT COUNT(*) FROM sys.database_mirroring_endpoints') > 0) return this.skip();
		const server = await live.one("SELECT CAST(SERVERPROPERTY('ServerName') AS sysname)");
		try {
			await tab.run('HA5', { auth: 'CERTIFICATE', endpointName: 'WayfarerEndpoint', certificate: 'WayfarerAgCertificate' }, null, live.withPassword);
			await tab.query(`BACKUP DATABASE [${db}] TO DISK = N'NUL'`);
			await tab.run('HA6', { groupName: group, clusterType: 'NONE', failoverMode: 'MANUAL', replicas: server, databases: db });
			assert.strictEqual(await live.one(`SELECT role_desc FROM sys.dm_hadr_availability_replica_states`), 'PRIMARY');
			await tab.run('HA10', { groupName: group, replica: server, property: 'SECONDARY_CONNECTIONS', value: 'READ_ONLY' });
			await tab.run('HA15', { groupName: group, option: 'HEALTH_CHECK_TIMEOUT', value: '40000' });
			for (const property of ['AVAILABILITY_MODE', 'FAILOVER_MODE', 'SEEDING_MODE', 'SECONDARY_CONNECTIONS', 'PRIMARY_CONNECTIONS', 'BACKUP_PRIORITY', 'SESSION_TIMEOUT', 'ENDPOINT_URL']) await tab.writeBack('HA10', { groupName: group, replica: server, property });
			for (const option of ['AUTOMATED_BACKUP_PREFERENCE', 'DB_FAILOVER', 'REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT']) await tab.writeBack('HA15', { groupName: group, option });
			// Without a cluster the server keeps 0 for these two: nothing to fill in.
			for (const option of ['HEALTH_CHECK_TIMEOUT', 'FAILURE_CONDITION_LEVEL']) {
				const kept = await live.one(`SELECT ${option.toLowerCase()} FROM sys.availability_groups WHERE name = '${group}'`);
				assert.strictEqual((await tab.current('HA15', { groupName: group, option })).value, kept ? String(kept) : undefined);
			}
			await tab.current('HA14', { groupName: group, replica: server });
			await tab.run('HA9', { groupName: group, replica: 'SQL2' });
			await tab.run('HA9', { mode: 'REMOVE', groupName: group, replica: 'SQL2' });
			for (const mode of ['SUSPEND', 'RESUME']) await tab.run('HA12', { mode, groupName: group });
			for (const id of ['HA3', 'HA4', 'HA1']) await tab.report(id);
			await tab.run('HA8', { mode: 'REMOVE', groupName: group }, db);
			await tab.run('HA8', { groupName: group }, db);
		} finally {
			await tab.query(`IF EXISTS (SELECT 1 FROM sys.availability_groups WHERE name = '${group}') DROP AVAILABILITY GROUP [${group}]`);
			await tab.query("IF EXISTS (SELECT 1 FROM sys.endpoints WHERE name = 'WayfarerEndpoint') DROP ENDPOINT WayfarerEndpoint; IF CERT_ID('WayfarerAgCertificate') IS NOT NULL DROP CERTIFICATE WayfarerAgCertificate");
		}
	});
});

liveSuite('log shipping and replication', logShipping, { db: 'WayfarerLs', batches: ['CREATE TABLE dbo.Orders (Id int PRIMARY KEY)'] }, live => {
	test('log shipping is configured on both sides, changed and removed', async function () {
		const { tab, db } = live;
		const server = await live.one('SELECT @@SERVERNAME');
		const directory = live.paths.backup;
		const values = { directory, share: directory, secondary: server, secondaryDatabase: `${db}_copy` };
		const other = { primary: server, primaryDatabase: db, secondaryDatabase: `${db}_copy`, share: directory, directory };
		await tab.check('HA18', values, db);
		await tab.check('HA19', { ...other, restoreMode: 'STANDBY' });
		await tab.check('HA20', { mode: 'REMOVE_PRIMARY', secondary: server, secondaryDatabase: `${db}_copy` }, db);
		for (const mode of ['PRIMARY_THRESHOLD', 'SECONDARY_THRESHOLD', 'REMOVE_SECONDARY']) await tab.check('HA20', { mode }, db);
		// The Agent and the edition decide of what follows.
		if (!await live.one("SELECT CASE WHEN SERVERPROPERTY('EngineEdition') = 4 THEN 0 ELSE 1 END")) return;
		await tab.run('HA18', { ...values, minutes: '1440' }, db);
		try {
			assert.strictEqual(await live.one(`SELECT COUNT(*) FROM msdb.dbo.log_shipping_primary_databases WHERE primary_database = '${db}'`), 1);
			await tab.run('HA20', { mode: 'PRIMARY_THRESHOLD', threshold: '90' }, db);
		} finally { await tab.run('HA20', { mode: 'REMOVE_PRIMARY', secondary: server, secondaryDatabase: `${db}_copy` }, db); }
	});

	test('the scripts of the replication call procedures and parameters that exist', async () => {
		const { tab, db } = live;
		await tab.check('HA22', { directory: live.paths.backup });
		await tab.check('HA22', { mode: 'REMOVE' });
		for (const kind of ['TRANSACTIONAL', 'SNAPSHOT']) await tab.check('HA23', { publication: 'P', kind, tables: 'dbo.Orders' }, db);
		await tab.check('HA23', { mode: 'DROP', publication: 'P' }, db);
		await tab.check('HA24', { publication: 'P', subscriber: 'SQL2' }, db);
		await tab.check('HA24', { publication: 'P', subscriber: 'SQL2', sync: 'NONE' }, db);
		await tab.check('HA24', { mode: 'DROP', publication: 'P', subscriber: 'SQL2' }, db);
		await tab.report('HA21');
	});
});
