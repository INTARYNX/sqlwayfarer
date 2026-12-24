const assert = require('assert');
const diagnostics = require('../database/managementDiagnostics');
const { buildManagementScript } = require('../database/managementScripts');

const NOW = '2026-12-17 12:00:00';

function database(name, extra) {
	return Object.assign({
		database_name: name,
		state_desc: 'ONLINE',
		recovery_model_desc: 'SIMPLE',
		last_good_checkdb: '2026-12-15 03:00:00',
		last_full_backup: '2026-12-17 01:00:00',
		last_diff_backup: null,
		last_log_backup: null,
		is_auto_close_on: false,
		is_auto_shrink_on: false,
		page_verify_option_desc: 'CHECKSUM',
		vlf_count: 20
	}, extra || {});
}

// A stand-in for ManagementReports: it answers from a list of [text to find, rows] and records the queries.
function fakeReports(answers) {
	const queries = [];
	return {
		queries,
		requireDatabase: name => { if (!name) throw new Error('Select a database in the toolbar first.'); return name; },
		requireInstance: async () => {},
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

suite('Health check findings', () => {
	test('a healthy database has no finding', () => {
		assert.deepStrictEqual(diagnostics.healthFindings([database('Sales')], [], NOW), []);
	});

	test('a missing or old full backup is high, a missing CHECKDB medium', () => {
		const findings = diagnostics.healthFindings([
			database('NoBackup', { last_full_backup: null }),
			database('OldBackup', { last_full_backup: '2026-12-01 01:00:00' }),
			database('NoCheck', { last_good_checkdb: '1900-01-01 00:00:00' })
		], [], NOW);
		const text = findings.map(item => `${item.severity} ${item.database_name} ${item.finding}`);
		assert.ok(text.includes('High NoBackup No full backup in the msdb history.'));
		assert.ok(text.some(line => line.startsWith('High OldBackup') && line.includes('16 days old')), text.join('\n'));
		assert.ok(text.some(line => line.startsWith('Medium NoCheck') && line.includes('CHECKDB')));
		assert.strictEqual(findings[0].severity, 'High', 'the worst come first');
	});

	test('FULL recovery wants a recent log backup', () => {
		const never = diagnostics.healthFindings([database('A', { recovery_model_desc: 'FULL' })], [], NOW);
		assert.ok(never[0].finding.includes('no log backup was ever taken'));
		const stale = diagnostics.healthFindings([database('B', { recovery_model_desc: 'FULL', last_log_backup: '2026-12-16 09:00:00' })], [], NOW);
		assert.ok(stale[0].finding.includes('27 hours old'), stale[0].finding);
		const fresh = diagnostics.healthFindings([database('C', { recovery_model_desc: 'FULL', last_log_backup: '2026-12-17 11:30:00' })], [], NOW);
		assert.deepStrictEqual(fresh, []);
	});

	test('AUTO_CLOSE, AUTO_SHRINK, PAGE_VERIFY and many log files are named', () => {
		const findings = diagnostics.healthFindings([
			database('Odd', { is_auto_close_on: true, is_auto_shrink_on: 1, page_verify_option_desc: 'NONE', vlf_count: 4000 })
		], [], NOW).map(item => item.finding).join('\n');
		for (const word of ['AUTO_CLOSE', 'AUTO_SHRINK', 'PAGE_VERIFY is NONE', '4000 virtual log files']) assert.ok(findings.includes(word), word);
	});

	test('tempdb is not judged, an offline database is said, and the instance defaults are low or medium', () => {
		const findings = diagnostics.healthFindings([
			database('tempdb', { last_full_backup: null }),
			database('Gone', { state_desc: 'OFFLINE' })
		], [
			{ name: 'max server memory (MB)', value_in_use: 2147483647 },
			{ name: 'cost threshold for parallelism', value_in_use: 5 }
		], NOW);
		assert.deepStrictEqual(findings.map(item => `${item.severity}:${item.database_name}`), ['High:Gone', 'Medium:(instance)', 'Low:(instance)']);
	});
});

suite('Diagnostic reports', () => {
	test('S12 puts the findings first, and survives a server without the log info', async () => {
		const reports = fakeReports([
			['FROM sys.databases d\nOUTER APPLY', [database('Sales', { last_full_backup: null })]],
			['dm_db_log_info', new Error('Invalid object name sys.dm_db_log_info')],
			['SYSDATETIME', [{ server_time: NOW }]]
		]);
		const report = await diagnostics.run(reports, 'S12', null, {});
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Findings', 'Databases']);
		assert.strictEqual(report.sections[0].rows[0].finding, 'No full backup in the msdb history.');
		assert.strictEqual(report.sections[1].rows[0].vlf_count, null);
		assert.ok(report.note.includes('virtual log files is not available'));
	});

	test('S13 keeps the lines of the last hours, newest first, and quotes the search in the query to open', async () => {
		const now = new Date('2026-12-17T12:00:00Z');
		const reports = fakeReports([
			['SYSDATETIME', [{ server_time: now }]],
			['sp_readerrorlog', [
				{ LogDate: new Date('2026-12-17T08:00:00Z'), ProcessInfo: 'spid1', Text: 'old' },
				{ LogDate: new Date('2026-12-17T11:00:00Z'), ProcessInfo: 'spid2', Text: 'recent' },
				{ LogDate: new Date('2026-12-17T11:30:00Z'), ProcessInfo: 'spid3', Text: 'newest' }
			]]
		]);
		const report = await diagnostics.run(reports, 'S13', null, { hours: '2', log: '0', search: "it's" });
		assert.deepStrictEqual(report.sections[0].rows.map(row => row.text), ['newest', 'recent']);
		assert.strictEqual(report.sql, "EXEC master.dbo.sp_readerrorlog 0, 1, N'it''s';");
		assert.deepStrictEqual(reports.queries.find(query => query.sql.includes('sp_readerrorlog')).params, { log: 0, search: "it's" });
		const all = await diagnostics.run(reports, 'S13', null, { hours: '0' });
		assert.strictEqual(all.sections[0].rows.length, 3);
	});

	test('S13 refuses a log number or a number of hours that is not a number', async () => {
		await assert.rejects(() => diagnostics.run(fakeReports([]), 'S13', null, { log: 'x' }), /whole number/);
		await assert.rejects(() => diagnostics.run(fakeReports([]), 'S13', null, { hours: '99999' }), /between 0 and 8760/);
	});

	test('S14 leaves the idle waits out and reads the usual ones', async () => {
		const reports = fakeReports([]);
		const report = await diagnostics.run(reports, 'S14', null, { top: '5' });
		const sql = reports.queries[0].sql;
		assert.ok(sql.includes('SELECT TOP (5)'));
		assert.ok(sql.includes("N'SLEEP_TASK'") && sql.includes("N'PVS_PREALLOCATE'") && sql.includes("N'LAZYWRITER_SLEEP'"));
		assert.ok(sql.includes('Flushing the transaction log to disk'));
		assert.strictEqual(report.sections[0].title, 'Waits');
	});

	test('S10 explains itself when the system_health files cannot be read', async () => {
		const reports = fakeReports([['fn_xe_file_target_read_file', new Error('Cannot open file\nmore')]]);
		await assert.rejects(() => diagnostics.run(reports, 'S10', null, {}), /system_health session cannot be read: Cannot open file$/);
	});

	test('S10 limits the rows and reads the victim of each deadlock', async () => {
		const reports = fakeReports([]);
		await diagnostics.run(reports, 'S10', null, { top: '50' });
		const sql = reports.queries[0].sql;
		assert.ok(sql.includes('SELECT TOP (50)'));
		assert.ok(sql.includes("object_name = N'xml_deadlock_report'") && sql.includes('victimProcess'));
	});

	test('S17 reads tempdb itself', async () => {
		const reports = fakeReports([]);
		await diagnostics.run(reports, 'S17', null, {});
		assert.ok(reports.queries.every(query => query.db === 'tempdb'));
	});

	test('B22 says when Query Store is off, or missing on an old server', async () => {
		const off = fakeReports([['database_query_store_options', [{ actual_state_desc: 'OFF', desired_state_desc: 'OFF' }]]]);
		const report = await diagnostics.run(off, 'B22', 'Sales', {});
		assert.ok(report.note.includes('OFF'));
		assert.strictEqual(off.queries.length, 1, 'no query of the store is run when it is off');
		const old = fakeReports([['database_query_store_options', new Error("Invalid object name 'sys.database_query_store_options'.")]]);
		await assert.rejects(() => diagnostics.run(old, 'B22', 'Sales', {}), /Query Store needs SQL Server 2016/);
		await assert.rejects(() => diagnostics.run(fakeReports([]), 'B22', null, {}), /Select a database/);
	});

	test('B22 lists the top queries then the plans of the ones that have several', async () => {
		const reports = fakeReports([
			['database_query_store_options', [{ actual_state_desc: 'READ_WRITE', desired_state_desc: 'READ_WRITE' }]],
			['GROUP BY q.query_id', [{ query_id: 7, plans: 2 }, { query_id: 9, plans: 1 }]],
			['FROM sys.query_store_plan p', [{ query_id: 7, plan_id: 70, avg_duration_ms: 1 }, { query_id: 7, plan_id: 71, avg_duration_ms: 50 }]]
		]);
		const report = await diagnostics.run(reports, 'B22', 'Sales', { hours: '6', sort: 'CPU', top: '2' });
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Query Store', 'Top queries (last 6 hours, by cpu)', 'Plans of the queries that have several']);
		assert.ok(reports.queries.find(query => query.sql.includes('GROUP BY q.query_id')).sql.includes('ORDER BY total_cpu_ms DESC'));
		assert.ok(reports.queries.find(query => query.sql.includes('FROM sys.query_store_plan p')).sql.includes('IN (7, 9)'));
		assert.strictEqual(report.sections[2].rows.length, 2);
	});

	test('I10 writes the CREATE INDEX of each foreign key, quoted, and opens them as the query', async () => {
		const reports = fakeReports([['FROM sys.foreign_keys fk', [
			{ schema_name: 'Sales', table_name: 'Order]s', foreign_key: 'FK_1', referenced_table: 'dbo.C', fk_columns: '[CustomerID],[Region]' }
		]]]);
		const report = await diagnostics.run(reports, 'I10', 'Sales', {});
		assert.strictEqual(report.sections[0].rows[0].suggested_index, 'CREATE NONCLUSTERED INDEX [IX_Order]]s_CustomerID_Region] ON [Sales].[Order]]s] ([CustomerID],[Region]);');
		assert.ok(report.sql.includes('CREATE NONCLUSTERED INDEX'));
		assert.strictEqual(diagnostics.foreignKeyIndexName('T', '[a],[b]'), 'IX_T_a_b');
		assert.strictEqual(diagnostics.foreignKeyIndexName('T'.repeat(200), '[a]').length, 128);
	});

	test('M11 picks reorganize or rebuild from the thresholds and writes the statements', async () => {
		const reports = fakeReports([['dm_db_index_physical_stats', [
			{ schema_name: 'dbo', table_name: 'A', index_name: 'IX_A', type_desc: 'NONCLUSTERED', partition_number: 1, partition_count: 1, avg_fragmentation_in_percent: 12.5, page_count: 2000 },
			{ schema_name: 'dbo', table_name: 'B', index_name: 'PK_B', type_desc: 'CLUSTERED', partition_number: 3, partition_count: 4, avg_fragmentation_in_percent: 60, page_count: 9000 }
		]]]);
		const report = await diagnostics.run(reports, 'M11', 'Sales', { reorganizeAbove: '10', rebuildAbove: '40', minPages: '500', online: 'YES' });
		assert.deepStrictEqual(report.sections[0].rows.map(row => row.statement), [
			'ALTER INDEX [IX_A] ON [dbo].[A] REORGANIZE;',
			'ALTER INDEX [PK_B] ON [dbo].[B] REBUILD PARTITION = 3 WITH (ONLINE = ON);'
		]);
		const query = reports.queries[0].sql;
		assert.ok(query.includes('>= 10') && query.includes('>= 500'));
		assert.ok(report.sql.includes('reorganize from 10% of fragmentation, rebuild from 40%'));
		await assert.rejects(() => diagnostics.run(reports, 'M11', 'Sales', { reorganizeAbove: '50', rebuildAbove: '10' }), /must not be lower/);
	});
});

suite('Management scripts: an index as it is', () => {
	test('I5 keeps an index disabled, and the statistics that are not recomputed', () => {
		const indexMeta = { schema: 'dbo', table: 'T', name: 'IX', type_desc: 'NONCLUSTERED', keyColumns: [{ name: 'a' }], is_disabled: true, no_recompute: true };
		const script = buildManagementScript('I5', 'Sales', {}, { indexMeta });
		assert.ok(script.includes('WITH (STATISTICS_NORECOMPUTE = ON);\nALTER INDEX [IX] ON [dbo].[T] DISABLE;'), script);
	});
});

suite('Management scripts: Query Store', () => {
	test('B23 enables Query Store with its limits, disables it, or clears it with a warning', () => {
		const on = buildManagementScript('B23', 'Sales', { mode: 'ENABLE', captureMode: 'ALL', maxStorageMb: '2048', staleDays: '14' });
		assert.ok(on.startsWith('ALTER DATABASE [Sales] SET QUERY_STORE = ON ('));
		for (const text of ['QUERY_CAPTURE_MODE = ALL', 'MAX_STORAGE_SIZE_MB = 2048', 'STALE_QUERY_THRESHOLD_DAYS = 14', 'OPERATION_MODE = READ_WRITE']) assert.ok(on.includes(text), text);
		assert.ok(buildManagementScript('B23', 'Sales', {}).includes('MAX_STORAGE_SIZE_MB = 1000'));
		assert.strictEqual(buildManagementScript('B23', 'Sales', { mode: 'DISABLE' }), 'ALTER DATABASE [Sales] SET QUERY_STORE = OFF;');
		const clear = buildManagementScript('B23', 'Sa]les', { mode: 'CLEAR' });
		assert.ok(clear.includes('-- Warning:') && clear.includes('ALTER DATABASE [Sa]]les] SET QUERY_STORE CLEAR;'));
		assert.throws(() => buildManagementScript('B23', 'Sales', { mode: 'ENABLE', maxStorageMb: '1' }), /between 10 and/);
	});

	test('B24 forces or unforces a plan with whole numbers only', () => {
		const force = buildManagementScript('B24', 'Sales', { mode: 'FORCE', queryId: '12', planId: '34' });
		assert.ok(force.includes('-- Warning:'));
		assert.ok(force.includes('EXEC sys.sp_query_store_force_plan @query_id = 12, @plan_id = 34;'));
		assert.strictEqual(buildManagementScript('B24', 'Sales', { mode: 'UNFORCE', queryId: '12', planId: '34' }), 'EXEC sys.sp_query_store_unforce_plan @query_id = 12, @plan_id = 34;');
		assert.throws(() => buildManagementScript('B24', 'Sales', { mode: 'FORCE', queryId: '1; DROP', planId: '2' }), /whole number/);
		assert.throws(() => buildManagementScript('B24', 'Sales', { mode: 'FORCE', queryId: '1', planId: '' }), /whole number/);
	});
});
