const assert = require('assert');
const availability = require('../database/managementAvailability');

// A stand-in for ManagementReports: answers from a list of [text to find, rows].
function fakeReports(answers) {
	const queries = [];
	let instanceChecks = 0;
	return {
		queries,
		instanceChecks: () => instanceChecks,
		requireInstance: async () => { instanceChecks += 1; },
		rows: async (db, sql, params) => {
			queries.push({ db, sql, params });
			for (const [needle, rows] of answers) {
				if (String(sql).includes(needle)) {
					if (rows instanceof Error) throw rows;
					return rows;
				}
			}
			return [];
		}
	};
}

suite('Availability reports', () => {
	test('HA1 reads the availability groups, replicas, databases and listeners of the instance', async () => {
		const reports = fakeReports([
			['FROM sys.availability_groups ag', [{ group_name: 'AG1', synchronization_health_desc: 'HEALTHY', primary_replica: 'NODE1' }]],
			['FROM sys.availability_replicas ar', [{ group_name: 'AG1', replica_server_name: 'NODE1', role_desc: 'PRIMARY' }]],
			['FROM sys.availability_databases_cluster adc', [{ group_name: 'AG1', database_name: 'Sales', replica_server_name: 'NODE1' }]],
			['FROM sys.availability_group_listeners agl', [{ group_name: 'AG1', dns_name: 'ag1-listener', port: 1433 }]]
		]);
		const report = await availability.run(reports, 'HA1', null, {});
		assert.strictEqual(reports.instanceChecks(), 1);
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Availability groups', 'Replicas', 'Databases', 'Listeners']);
		assert.strictEqual(report.sections[0].rows[0].group_name, 'AG1');
		assert.ok(report.note.includes('1 availability group') && report.note.includes('1 replica') && report.note.includes('1 database replica'));
		assert.ok(report.sql.includes('sys.dm_hadr_availability_group_states'));
		assert.ok(report.sql.includes('sys.dm_hadr_database_replica_states'));
		assert.ok(reports.queries.every(query => query.db === null));
	});

	test('HA1 says when no group exists and names the groups that are not healthy', async () => {
		const none = await availability.run(fakeReports([]), 'HA1', null, {});
		assert.strictEqual(none.note, 'No Always On availability group is configured on this instance.');
		const unhealthy = await availability.run(fakeReports([
			['FROM sys.availability_groups ag', [{ group_name: 'AG1', synchronization_health_desc: 'PARTIALLY_HEALTHY' }, { group_name: 'AG2', synchronization_health_desc: 'NOT_HEALTHY' }]]
		]), 'HA1', null, {});
		assert.ok(unhealthy.note.includes('Not healthy: AG1, AG2.'));
	});

	test('HA2 reads the log shipping monitor primary, secondary and errors', async () => {
		const reports = fakeReports([
			['FROM msdb.dbo.log_shipping_monitor_primary', [{ primary_server: 'SRV1', primary_database: 'Sales', last_backup_file: 'Sales_20261218.trn' }]],
			['FROM msdb.dbo.log_shipping_monitor_secondary', [{ primary_server: 'SRV1', primary_database: 'Sales', secondary_server: 'SRV2', secondary_database: 'Sales_copy' }]],
			['FROM msdb.dbo.log_shipping_monitor_error_detail', [{ log_time: '2026-12-18 09:00:00', message: 'Copy failed' }]]
		]);
		const report = await availability.run(reports, 'HA2', null, {});
		assert.strictEqual(reports.instanceChecks(), 1);
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Primary databases', 'Secondary databases', 'Recent errors']);
		assert.strictEqual(report.sections[1].rows[0].secondary_database, 'Sales_copy');
		assert.ok(report.note.includes('1 primary database and 1 secondary database'));
		assert.ok(report.note.includes('1 recent error'));
		assert.ok(report.sql.includes('FROM msdb.dbo.log_shipping_monitor_error_detail'));
	});

	test('HA2 says when no log shipping configuration exists, and refuses an unknown action', async () => {
		const none = await availability.run(fakeReports([]), 'HA2', null, {});
		assert.strictEqual(none.note, 'No log shipping configuration is reported on this instance.');
		await assert.rejects(() => availability.run(fakeReports([]), 'HA9', null, {}), /Unknown availability report/);
	});
});
