const assert = require('assert');
const ManagementHandlers = require('../panels/handlers/ManagementHandlers');
const management = require('../database/management');
const { MANAGEMENT_GROUPS, resolveParam } = require('../webview/managementManager');

const ACTIONS = MANAGEMENT_GROUPS.flatMap(group => group.actions);
const BY_ID = new Map(ACTIONS.map(action => [action.id, action]));

// The welcome values of every parameter of the inventory. Selects take their
// default option, server-fed selects a representative value; the few colliding
// names are resolved per action.
// What a name says in one action and not in the others.
const OWN_VALUES = {
	HA13: { ip: '10.0.0.50', mask: '255.255.255.0' }, HA14: { url: 'TCP://sql2:1433' }, HA17: { firstUrl: 'TCP://a:5022', secondUrl: 'TCP://b:5022' }, HA26: { address: 'TCP://a:5022' },
	S44: { flags: '1222' }, S36: { option: 'rpc out' }, S34: { rules: 'LOGIN app = Reports' },
	T14: { boundaries: '20260101' }, T17: { partitions: '1, 3 TO 5' }, P19: { hints: 'MAXDOP 1' }, I18: { operation: 'dbo.Orders | IX_Orders_Date' },
	SEC43: { certificate: 'Cert' },
	B37: { recovery: 'FULL' }, B41: { dataFolder: 'C:\\Data' },
	B36: { option: 'MAXDOP', value: '4' }, B30: { url: 'https://a.blob.core.windows.net/c/a.bak' }, B38: { pages: '1:57' }, B55: { collation: 'French_CI_AS' }
};

function paramsFor(action) {
	const values = {
		objectName: 'dbo.Orders',
		tableName: 'dbo.Orders',
		triggerName: 'trgOrders',
		newName: 'Orders2',
		path: 'C:\\Backups\\Demo.bak',
		target: action.id === 'SEC10' ? 'dbo.Orders' : 'DemoRestored',
		recovery: 'RECOVERY',
		logicalData: 'Demo',
		dataPath: 'C:\\Data\\Demo.mdf',
		logicalLog: 'Demo_log',
		logPath: 'C:\\Data\\Demo_log.ldf',
		stopAt: '2026-12-17T10:00:00',
		folder: 'C:\\Backups',
		databaseFilter: 'Demo',
		name: 'REMOTE01',
		dataSource: 'remote-host',
		queryId: '12',
		planId: '34',
		standbyFile: 'C:\\Data\\Demo.standby',
		option: 'max degree of parallelism',
		value: '4',
		spid: '55',
		skipChecks: 'false',
		databaseName: 'AttachDemo',
		mdfPath: 'C:\\Data\\A.mdf',
		ldfPath: 'C:\\Data\\A_log.ldf',
		login: 'app_login',
		loginName: 'app_login',
		userName: 'app_user',
		defaultSchema: 'dbo',
		roleName: 'app_role',
		memberName: 'app_user',
		permission: 'SELECT',
		principal: 'app_user',
		principalName: 'app_user',
		columnName: 'Email',
		catalogName: 'FT_Orders',
		indexName: 'IX_Orders_Date',
		statisticName: 'IX_Orders_Date',
		samplePercent: '25',
		profileName: 'Default Profile',
		accountName: 'MailAccount',
		emailAddress: 'sql@example.com',
		displayName: 'SQL Server',
		mailServer: 'smtp.example.com',
		username: '',
		logicalName: 'Demo_log',
		targetSizeMb: '100',
		targetPercent: '25',
		minutes: '60',
		top: '10',
		sort: 'CPU'
	};
	Object.assign(values, OWN_VALUES[action.id]);
	const params = {};
	for (const param of action.params || []) {
		const resolved = resolveParam(param, params);
		if (!resolved.visible) {
			params[param.name] = '';
			continue;
		}
		const def = resolved.def;
		if (def.type === 'select') {
			if (def.source) {
				if (values[param.name] !== undefined) params[param.name] = values[param.name];
				else if (def.value !== undefined) params[param.name] = String(def.value);
				else params[param.name] = def.required ? 'value' : '';
			} else {
				const options = (def.options || []).map(option => String(option.value || option));
				if (values[param.name] !== undefined && !['option', 'value'].includes(param.name)) params[param.name] = values[param.name];
				else if (def.value !== undefined && options.includes(String(def.value))) params[param.name] = String(def.value);
				else params[param.name] = options[0] || '';
			}
		} else if (values[param.name] !== undefined) {
			params[param.name] = values[param.name];
		} else if (def.value !== undefined) {
			params[param.name] = String(def.value);
		} else if (def.required) {
			params[param.name] = 'value';
		} else {
			params[param.name] = '';
		}
	}
	return params;
}

// Nothing the Management tab reads may modify the server. RESTORE is allowed
// only in its four metadata forms; EXEC only for xp_dirtree (the listing of a folder) and sp_readerrorlog (reading the log), and the
// estimate of a compression (a sample in tempdb); DECLARE and IF are the header of the
// "Modified since" query.
const FORBIDDEN = /\bEXEC(?:UTE)?\b(?!\s+(?:master\.(?:sys\.xp_dirtree|dbo\.sp_readerrorlog)|sys\.sp_estimate_data_compression_savings)\b)|\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|MERGE|KILL|BACKUP|RECONFIGURE|GRANT|REVOKE|DENY)\b|\bRESTORE\b(?!\s+(HEADERONLY|LABELONLY|FILELISTONLY|VERIFYONLY))/i;

function assertReadOnly(text, label) {
	const withoutStrings = String(text).replace(/'(?:[^']|'')*'/g, "''");
	const match = FORBIDDEN.exec(withoutStrings);
	assert.ok(!match, label + ': a write statement was sent: ' + (match ? match[0] : ''));
}

function fakeConnection() {
	const executed = [];
	const batches = [];
	let writes = 0;
	let releases = 0;
	const trap = () => {
		writes += 1;
		throw new Error('The Management tab must never write to the database.');
	};
	const respond = (sql) => {
		const text = String(sql);
		if (text.includes("SERVERPROPERTY('ServerName')")) {
			return { recordset: [{ server_name: 'srv', product_version: '16.0.1000.6', edition: 'Developer Edition', version_text: 'Microsoft SQL Server 2022' }] };
		}
		if (text.includes('xp_dirtree')) {
			return { recordset: [{ subdirectory: 'Demo_full.bak', depth: 1, file: 1 }, { subdirectory: 'notes.txt', depth: 1, file: 1 }] };
		}
		if (text.includes('RESTORE HEADERONLY')) {
			return { recordset: [{
				BackupName: 'Demo full', DatabaseName: 'Demo', BackupType: 1,
				BackupStartDate: new Date('2026-12-17T09:00:00Z'), BackupFinishDate: new Date('2026-12-17T09:01:00Z'),
				BackupSize: 1048576, Compressed: 1, Position: 1, ServerName: 'srv', CompatibilityLevel: 160
			}] };
		}
		if (text.includes('RESTORE FILELISTONLY')) {
			return { recordset: [
				{ LogicalName: 'Demo', PhysicalName: 'C:\\Data\\Demo.mdf', Type: 'D', FileGroupName: 'PRIMARY', Size: 8388608 },
				{ LogicalName: 'Demo_log', PhysicalName: 'C:\\Data\\Demo_log.ldf', Type: 'L', FileGroupName: 'PRIMARY', Size: 4194304 }
			] };
		}
		if (text.includes('RESTORE VERIFYONLY')) return { recordset: [] };
		if (/\bm\.(?:definition|uses_ansi_nulls)\b/.test(text) && text.includes('ansiNulls')) return { recordset: [{ schemaName: 'dbo', objectName: 'Orders2', definition: 'CREATE VIEW dbo.Orders2 AS SELECT 1 AS n' }] };
		if (text.includes('sys.server_file_audits')) return { recordset: [{ folder: 'C:\\Audits\\', guid: '0A' }] };
		if (text.includes("'PasswordHash'")) return { recordset: [{ name: 'app', type: 'S', sid: '0x01AB', password_hash: '0x0200AB', default_database_name: 'master' }] };
		if (text.includes('AS key_index')) {
			return { recordset: [{ key_index: 'PK_Orders' }] };
		}
		if (text.includes('AS type_name') && text.includes('c.is_computed = 0')) {
			return { recordset: [{ column_name: 'name', type_name: 'nvarchar' }, { column_name: 'notes', type_name: 'nvarchar' }] };
		}
		if (text.includes('AS sid_hex')) {
			return { recordset: [{ sid_hex: '0x0105000000000005150000001122', type: 'S' }] };
		}
		if (text.includes('SUSER_SID(@login)') && text.includes('AS principal_id')) {
			return { recordset: [{ sid: '0x0105', principal_id: 270 }] };
		}
		if (text.includes('AS PhysicalDeviceName')) {
			const row = (type, first, last, finish, file, extra) => Object.assign({
				DatabaseName: 'Demo', BackupType: type, Position: 1, FirstLSN: first, LastLSN: last, CheckpointLSN: first,
				DifferentialBaseLSN: null, BackupStartDate: new Date(finish), BackupFinishDate: new Date(finish),
				BackupSize: 1048576, IsCopyOnly: false, PhysicalDeviceName: file
			}, extra || {});
			return { recordset: [
				row(1, 100, 200, '2026-12-17T01:00:00Z', 'D:\\Backups\\Demo.bak'),
				row(2, 150, 300, '2026-12-17T02:00:00Z', 'D:\\Backups\\Demo_1.trn'),
				row(2, 300, 400, '2026-12-17T03:00:00Z', 'D:\\Backups\\Demo_2.trn')
			] };
		}
		if (text.includes('FROM msdb.dbo.backupset')) {
			return { recordset: [{
				database_name: 'Demo', backup_type_code: 'D', backup_type: 'Full',
				backup_start: new Date('2026-12-17T09:00:00Z'), backup_finish: new Date('2026-12-17T09:01:00Z'),
				backup_size_mb: 1.5, compressed_size_mb: 1, is_copy_only: 0, media: 'C:\\Backups\\Demo.bak', position: 1
			}] };
		}
		if (text.startsWith('DBCC SHOW_STATISTICS')) {
			return { recordsets: [
				[{ Name: 'IX_Orders_Date', Rows: 42 }],
				[{ 'All Density': 0.02, 'Average Length': 4, Columns: 'OrderDate' }],
				[{ RANGE_HI_KEY: 20261217, RANGE_ROWS: 1, EQ_ROWS: 2, DISTINCT_RANGE_ROWS: 0, AVG_RANGE_ROWS: 1 }]
			] };
		}
		if (text.includes('WHERE s.name = @schema AND t.name = @table AND i.name = @index AND i.type > 0')) {
			return { recordset: [{ index_name: 'IX_Orders_Date', type_desc: 'NONCLUSTERED', is_unique: 0, is_primary_key: 0, is_unique_constraint: 0, has_filter: 0, filter_definition: null, fill_factor: 0 }] };
		}
		if (text.includes('ORDER BY ic.is_included_column')) {
			return { recordset: [
				{ column_name: 'id', is_included_column: 0, key_ordinal: 1, index_column_id: 1 },
				{ column_name: 'name', is_included_column: 1, key_ordinal: 0, index_column_id: 2 }
			] };
		}
		if (text.includes('FROM sys.server_event_session_fields') || text.includes('JOIN sys.server_event_session_fields')) return { recordset: [{ file_name: 'Slow.xel' }] };
		if (text.includes('FROM sys.availability_databases_cluster adc')) return { recordset: [{ database_name: 'Demo' }] };
		if (text.includes('f.type_desc, f.size, f.max_size, f.growth, f.is_percent_growth')) {
			return { recordset: [
				{ name: 'Demo', physical_name: 'C:\\Data\\Demo.mdf', type_desc: 'ROWS', size: 1024, max_size: -1, growth: 8192, is_percent_growth: 0 },
				{ name: 'Demo_log', physical_name: 'C:\\Data\\Demo_log.ldf', type_desc: 'LOG', size: 512, max_size: 2048, growth: 10, is_percent_growth: 1 }
			] };
		}
		if (text.includes('SELECT collation_name, compatibility_level, recovery_model_desc')) {
			return { recordset: [{ collation_name: 'Latin1_General_CI_AS', compatibility_level: 160, recovery_model_desc: 'FULL' }] };
		}
		if (text.includes('FROM sys.database_files')) {
			return { recordset: [{ logical_name: 'Demo', type_desc: 'ROWS', physical_name: 'C:\\Data\\Demo.mdf', size_mb: 8, used_mb: 2, free_mb: 6, free_pct: 75, max_size_mb: 'UNLIMITED', growth: '64 MB' }] };
		}
		if (text.includes('SELECT recovery_model_desc FROM sys.databases WHERE name = @database')) {
			return { recordset: [{ recovery_model_desc: 'FULL' }] };
		}
		if (text.includes('FROM sys.databases d WHERE d.name = DB_NAME()')) {
			return { recordset: [{ name: 'Demo', owner_name: 'sa', state_desc: 'ONLINE', collation_name: 'Latin1_General_CI_AS', compatibility_level: 160, recovery_model_desc: 'FULL' }] };
		}
		if (text.includes('FROM sys.tables WHERE is_ms_shipped = 0')) {
			return { recordset: [{ schema_name: 'dbo', table_name: 'Orders' }, { schema_name: 'dbo', table_name: 'Customers' }] };
		}
		if (text.includes('AS reserved_mb') && text.includes('WHERE s.name = @schema AND t.name = @table')) {
			return { recordset: [{ schema_name: 'dbo', table_name: 'Orders', owner: 'dbo', created: '2026-12-17 08:00:00', modified: '2026-12-17 08:30:00', data_mb: 1.5, index_mb: 0.5, reserved_mb: 2.5 }] };
		}
		return { recordset: [] };
	};
	const connection = {
		executed,
		batches,
		get writes() { return writes; },
		get releases() { return releases; },
		executeQuery: async (sql, params) => { executed.push({ database: null, sql, params }); return respond(sql, params, null); },
		executeQueryInDatabase: async (database, sql, params) => { executed.push({ database, sql, params }); return respond(sql, params, database); },
		acquireConnection: async () => ({
			createRequest: () => ({
				batch: async text => {
					batches.push(text);
					if (String(text).includes("CAST(SERVERPROPERTY('ProductVersion') AS varchar(32)) AS version")) {
						return { recordsets: [
							[{ version: '16.0.1000.6', collation: 'Latin1_General_CI_AS' }],
							[], [], [], [], [], [], [], [], [], []
						] };
					}
					if (String(text).includes('FROM sys.sequences sq')) {
						return { recordsets: [[], []] };
					}
					if (String(text).includes('DECLARE @since')) {
						return { recordsets: [
							[{ schema_name: 'dbo', object_name: 'Orders', type_code: 'U', created: '2026-12-17 09:30:00', modified: '2026-12-17 09:31:00', created_age: 1800, modified_age: 1740, is_altered: 1, created_in_period: 1, parent_schema: null, parent_name: null }],
							[{ server_time: '2026-12-17 10:00:00', since: '2026-12-17 09:00:00' }]
						] };
					}
					return { recordsets: [[]] };
				}
			}),
			release: () => { releases += 1; }
		}),
		executeNonQuery: trap,
		executeStatement: trap,
		runStatement: trap
	};
	return connection;
}

function fakeDatabaseService() {
	const calls = [];
	return {
		calls,
		getTableDetails: async (database, tableName) => {
			calls.push(['getTableDetails', database, tableName]);
			return {
				columns: [
					{ COLUMN_NAME: 'id', DATA_TYPE: 'int', IS_NULLABLE: 'NO', IS_IDENTITY: 1, IS_COMPUTED: 0, COLUMN_DEFAULT: null, COMPUTED_DEFINITION: null },
					{ COLUMN_NAME: 'name', DATA_TYPE: 'nvarchar', CHARACTER_MAXIMUM_LENGTH: 50, IS_NULLABLE: 'YES', IS_IDENTITY: 0, IS_COMPUTED: 0, COLUMN_DEFAULT: "('')", COMPUTED_DEFINITION: null }
				],
				indexes: [{ index_name: 'PK_Orders', type_desc: 'CLUSTERED', is_unique: 1, is_primary_key: 1, columns: 'id', included_columns: null, filter_definition: null, fill_factor: 0 }],
				checkConstraints: [{ check_name: 'CK_Orders', definition: '([id]>(0))' }],
				foreignKeys: [{ fk_name: 'FK_Orders', column_name: 'id', referenced_table: 'Customers', referenced_column: 'id', delete_referential_action_desc: 'NO_ACTION', update_referential_action_desc: 'NO_ACTION' }]
			};
		},
		getTableRowCount: async (database, tableName) => { calls.push(['getTableRowCount', database, tableName]); return 42; },
		getObjectColumns: async (database, objectName) => {
			calls.push(['getObjectColumns', database, objectName]);
			return [{ name: 'id', type: 'int', nullable: false, isIdentity: true }];
		},
		getObjectParameters: async (database, objectName) => {
			calls.push(['getObjectParameters', database, objectName]);
			return [{ name: '@id', type: 'int', default: null, isOutput: false }];
		},
		getObjectDefinition: async (database, objectName) => {
			calls.push(['getObjectDefinition', database, objectName]);
			return 'CREATE PROCEDURE dbo.Orders AS\nSELECT 1;';
		},
		getObjectModule: async (database, objectName) => {
			calls.push(['getObjectModule', database, objectName]);
			return { schemaName: 'dbo', objectName: 'Orders', definition: 'CREATE PROCEDURE dbo.Orders AS\nSELECT 1;' };
		},
		getObjectTypes: async (database, names) => {
			calls.push(['getObjectTypes', database, names]);
			const types = {};
			for (const name of names) types[name.toLowerCase()] = 'Procedure';
			return types;
		}
	};
}

function fakeScriptGenerator() {
	const calls = [];
	return {
		calls,
		generateScript: async (database, objectName, objectType, scriptType) => {
			calls.push([database, objectName, objectType, scriptType]);
			return '-- ' + scriptType + ' ' + objectType + ' ' + objectName + '\nSELECT 1;';
		}
	};
}

function setup() {
	const posts = [];
	const connection = fakeConnection();
	const databaseService = fakeDatabaseService();
	const scriptGenerator = fakeScriptGenerator();
	const handlers = new ManagementHandlers(message => posts.push(message), {
		connectionManager: connection,
		databaseService,
		scriptGeneratorService: scriptGenerator
	});
	const last = () => posts[posts.length - 1];
	return { posts, connection, databaseService, scriptGenerator, handlers, last };
}

suite('Management reports', () => {
	test('every report of the catalogue answers with sections and only sends read-only SQL', async () => {
		const reports = ACTIONS.filter(action => action.kind === 'report');
		assert.ok(reports.length > 20);
		for (const action of reports) {
			const { handlers, last, connection } = setup();
			const before = connection.executed.length;
			await handlers.handleReport(action.id, 'Demo', paramsFor(action), 7);
			const message = last();
			assert.strictEqual(message.command, 'managementReportResult', action.id);
			assert.strictEqual(message.action, action.id, action.id);
			assert.strictEqual(message.requestId, 7, action.id);
			assert.ok(!message.error, action.id + ': ' + message.error);
			assert.ok(Array.isArray(message.report.sections) && message.report.sections.length > 0, action.id + ' has sections');
			assert.ok(typeof message.report.sql === 'string' && message.report.sql.length > 0, action.id + ' has sql');
			for (const part of message.report.sections) {
				assert.ok(Array.isArray(part.columns) && Array.isArray(part.rows), action.id + ' section shape');
			}
			for (const query of connection.executed.slice(before)) assertReadOnly(query.sql, action.id);
			for (const batch of connection.batches) assertReadOnly(batch, action.id);
			assert.strictEqual(connection.writes, 0, action.id + ' attempted a write');
		}
	});

	test('B21 lists the backup files of a folder, reads their headers and opens a script per restore path', async () => {
		const { handlers, last, connection } = setup();
		await handlers.handleReport('B21', null, { folder: 'C:\\Backups', recursive: 'YES' }, 3);
		const report = last().report;
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Restore paths', 'Backups found', 'Files skipped']);
		const plans = report.sections[0].rows;
		assert.strictEqual(plans.length, 1);
		assert.strictEqual(plans[0].plan, 'Plan 1');
		assert.strictEqual(plans[0].database, 'Demo');
		assert.strictEqual(report.rowLink.kind, 'openScript');
		assert.strictEqual(report.rowLink.column, 'plan');
		assert.ok(report.rowLink.scripts['Plan 1'].includes("FROM DISK = N'C:\\Backups\\Demo_full.bak'"));
		// notes.txt is not a backup file: its header is never read.
		const headerReads = connection.executed.filter(query => String(query.sql).includes('RESTORE HEADERONLY'));
		assert.deepStrictEqual(headerReads.map(query => query.params.path), ['C:\\Backups\\Demo_full.bak']);
		assert.strictEqual(report.sections[2].rows.length, 0);
	});

	test('B25 reads the backup history of the selected database and offers the chain up to the last log', async () => {
		const { handlers, last, connection } = setup();
		await handlers.handleReport('B25', 'Demo', { days: '14', target: 'DemoCopy', stopAt: '2026-12-17T02:30:00' }, 4);
		const report = last().report;
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Restore paths', 'Backups in the history']);
		assert.deepStrictEqual(report.sections[0].rows.map(row => row.chain), ['Full', 'Full + 2 logs']);
		const script = report.rowLink.scripts['Plan 2'];
		assert.ok(script.includes('RESTORE LOG [DemoCopy]'));
		assert.ok(script.includes("STOPAT = N'2026-12-17T02:30:00'"));
		assert.ok(script.includes('Demo_2.trn'), 'the second log holds the instant');
		const query = connection.executed.find(item => String(item.sql).includes('AS PhysicalDeviceName'));
		assert.deepStrictEqual(query.params, { database: 'Demo' });
		assert.ok(query.sql.includes('DATEADD(DAY, -14, GETDATE())'));
	});

	test('SEC15 creates the login with the SID of the orphaned user, read from the database', async () => {
		const { handlers, last, connection } = setup();
		await handlers.handleScript('SEC15', 'Demo', { mode: 'CREATE_LOGIN', userName: 'app_user' });
		const message = last();
		assert.strictEqual(message.command, 'scriptGenerated');
		assert.ok(message.script.includes('CREATE LOGIN [app_user] WITH PASSWORD = N\'<replace with a strong password>\', SID = 0x0105000000000005150000001122'));
		assert.strictEqual(message.database, 'Demo');
		assert.deepStrictEqual(connection.executed.find(item => String(item.sql).includes('AS sid_hex')).params, { user: 'app_user' });
		await handlers.handleScript('SEC15', 'Demo', { mode: 'MAP', userName: 'app_user', loginName: 'app_login' });
		assert.ok(last().script.includes('ALTER USER [app_user] WITH LOGIN = [app_login];'));
	});

	test('B25 needs a selected database', async () => {
		const { handlers, last } = setup();
		await handlers.handleReport('B25', null, {}, 1);
		assert.ok(/Select a database/.test(last().error));
	});

	test('B21 needs a folder, and only accepts a stop-at instant in the date and time form', async () => {
		const { handlers, last } = setup();
		await handlers.handleReport('B21', null, { folder: '' }, 1);
		assert.ok(/Backup folder is required/.test(last().error));
		await handlers.handleReport('B21', null, { folder: 'C:\\Backups', stopAt: 'yesterday' }, 2);
		assert.ok(/Stop at must be/.test(last().error));
	});

	test('S1 maps the server properties and the DMV row', async () => {
		const { handlers, last, connection } = setup();
		await handlers.handleReport('S1', null, {}, 1);
		const report = last().report;
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Server', 'System', 'Version']);
		const properties = report.sections[0].rows;
		assert.strictEqual(properties.find(row => row.property === 'Server name').value, 'srv');
		assert.strictEqual(report.sections[2].rows[0].version, 'Microsoft SQL Server 2022');
		assert.ok(connection.executed.every(query => query.database === null));
	});

	test('S2 marks the database name as a link to the toolbar selector', async () => {
		const { handlers, last } = setup();
		await handlers.handleReport('S2', null, {}, 1);
		assert.deepStrictEqual(last().report.rowLink, { kind: 'selectDatabase', column: 'name' });
	});

	test('the reports of the instance catalog and msdb say so on Azure SQL Database, and run elsewhere', async () => {
		for (const id of ['S2', 'S3', 'B9', 'B11', 'S22', 'HA1', 'HA2']) {
			const azure = setup();
			const original = azure.connection.executeQuery;
			azure.connection.executeQuery = async (sql, params) => sql.includes("SERVERPROPERTY('EngineEdition')")
				? { recordset: [{ engine_edition: 5 }] }
				: original(sql, params);
			await azure.handlers.handleReport(id, 'Demo', paramsFor(BY_ID.get(id)), 1);
			assert.ok(azure.last().error.includes('not available on Azure SQL Database'), id);
			assert.ok(azure.connection.executed.every(query => !/master_files|msdb|RESTORE/.test(query.sql)), id);
		}
		const onPremise = setup();
		await onPremise.handlers.handleReport('S2', null, {}, 2);
		assert.ok(!onPremise.last().error);
	});

	test('a section is capped at 2000 rows, with the total said', async () => {
		const { handlers, last, connection } = setup();
		connection.executeQuery = async () => ({ recordset: Array.from({ length: 2500 }, (_, index) => ({ name: 'option' + index, value: index })) });
		await handlers.handleReport('S5', null, {}, 1);
		const section = last().report.sections[0];
		assert.strictEqual(section.rows.length, 2000);
		assert.strictEqual(section.truncated, true);
		assert.strictEqual(section.total, 2500);

		const small = setup();
		await small.handlers.handleReport('S9', null, {}, 2);
		assert.ok(!('truncated' in small.last().report.sections[0]));
	});

	test('S22 reads the Database Mail profiles, accounts, configuration and log from msdb', async () => {
		const { handlers, last, connection } = setup();
		const original = connection.executeQuery;
		connection.executeQuery = async (sql, params) => {
			if (sql.includes("name = 'Database Mail XPs'")) return { recordset: [{ xps_enabled: 1 }] };
			if (sql.includes('FROM msdb.dbo.sysmail_profile p')) return { recordset: [{ profile_name: 'Default Profile', description: '', accounts: 'MailAccount' }] };
			if (sql.includes('FROM msdb.dbo.sysmail_account a')) return { recordset: [{ account_name: 'MailAccount', email_address: 'sql@example.com', mail_server: 'smtp.example.com', port: 25 }] };
			if (sql.includes('FROM msdb.dbo.sysmail_configuration')) return { recordset: [{ paramname: 'AccountRetryAttempts', paramvalue: '5' }] };
			if (sql.includes('FROM msdb.dbo.sysmail_log l')) return { recordset: [{ event_type: 1, description: 'Started' }] };
			return original(sql, params);
		};
		await handlers.handleReport('S22', null, {}, 1);
		const report = last().report;
		assert.ok(!last().error, last().error);
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Profiles', 'Accounts and mail servers', 'Configuration', 'Recent log']);
		assert.strictEqual(report.sections[0].rows[0].profile_name, 'Default Profile');
		assert.ok(report.note.includes('Database Mail XPs is enabled'));
		assert.ok(report.note.includes('1 profile and 1 account'));
		assert.ok(report.sql.includes('FROM msdb.dbo.sysmail_account a'));
		assert.ok(connection.executed.every(query => query.database === null));
	});

	test('B9 reads backup metadata with bound parameters and formats the rows', async () => {
		const { handlers, last, connection } = setup();
		const path = "C:\\b\\it's.bak";
		await handlers.handleReport('B9', null, { path }, 1);
		const message = last();
		assert.ok(!message.error, message.error);
		const report = message.report;
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Headers', 'Files']);
		const header = report.sections[0].rows[0];
		assert.strictEqual(header.database_name, 'Demo');
		assert.strictEqual(header.backup_start, '2026-12-17 09:00:00');
		assert.strictEqual(header.backup_size_mb, 1);
		assert.strictEqual(report.sections[1].rows.length, 2);
		assert.strictEqual(report.sections[1].rows[0].logical_name, 'Demo');
		assert.strictEqual(report.sections[1].rows[1].type, 'L');
		assert.ok(report.note.includes('only read the backup file'));
		assert.ok(report.note.includes('Verify reads the whole backup'));
		const calls = connection.executed.filter(query => query.sql.startsWith('RESTORE '));
		assert.strictEqual(calls.length, 2);
		assert.ok(calls.every(query => query.database === null && query.params.path === path));
		assert.strictEqual(calls[0].sql, 'RESTORE HEADERONLY FROM DISK = @path');
		assert.ok(report.sql.includes("RESTORE HEADERONLY FROM DISK = N'C:\\b\\it''s.bak';"));
		assert.ok(report.sql.includes("RESTORE FILELISTONLY FROM DISK = N'C:\\b\\it''s.bak';"));
		assert.ok(!report.sql.includes('VERIFYONLY'));
	});

	test('B9 verifies the whole backup only when asked, and a failed verification is a finding of the report', async () => {
		const valid = setup();
		await valid.handlers.handleReport('B9', null, { path: 'C:\\b\\Demo.bak', verify: 'YES' }, 1);
		const report = valid.last().report;
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Headers', 'Files', 'Verification']);
		assert.strictEqual(report.sections[2].rows[0].verification, 'Backup set is valid.');
		assert.ok(report.sql.includes("RESTORE VERIFYONLY FROM DISK = N'C:\\b\\Demo.bak';"));

		const broken = setup();
		const original = broken.connection.executeQuery;
		broken.connection.executeQuery = async (sql, params) => {
			if (sql.includes('RESTORE VERIFYONLY')) throw new Error('The media family is incorrectly formed.');
			return original(sql, params);
		};
		await broken.handlers.handleReport('B9', null, { path: 'C:\\b\\Demo.bak', verify: 'YES' }, 2);
		const failed = broken.last();
		assert.ok(!failed.error, failed.error);
		assert.strictEqual(failed.report.sections.length, 3);
		assert.strictEqual(failed.report.sections[0].rows.length, 1);
		assert.ok(failed.report.sections[2].rows[0].verification.includes('The media family is incorrectly formed.'));
	});

	test('B11 converts dates to text, B16 reads recent changes and links to Compare', async () => {
		const first = setup();
		await first.handlers.handleReport('B11', 'Demo', {}, 1);
		const backups = first.last().report;
		assert.strictEqual(backups.sections[0].rows[0].backup_start, '2026-12-17 09:00:00');
		assert.ok(backups.sql.includes("DECLARE @database nvarchar(4000) = N'Demo';"));
		assert.ok(backups.sql.includes('FROM msdb.dbo.backupset bs'));

		const second = setup();
		await second.handlers.handleReport('B16', 'Demo', { minutes: '60' }, 2);
		const changes = second.last().report;
		assert.strictEqual(changes.compareLink, true);
		assert.ok(changes.note.includes('Since 2026-12-17 09:00:00'));
		assert.ok(changes.note.includes('server time 2026-12-17 10:00:00'));
		assert.deepStrictEqual(changes.sections[0].rows, [{
			kind: 'table', schema: 'dbo', name: 'Orders', status: 'altered',
			created: '2026-12-17 09:30:00', modified: '2026-12-17 09:31:00', parent: null
		}]);
		assert.ok(changes.sql.includes('DECLARE @since datetime'));
		assert.strictEqual(second.connection.releases, 1);
		assert.ok(second.connection.batches.some(batch => batch.startsWith('USE [Demo];')));
	});

	test('T1/V1/P1 combine the object services and the metadata queries', async () => {
		const table = setup();
		await table.handlers.handleReport('T1', 'Demo', { objectName: 'dbo.Orders' }, 1);
		const tableReport = table.last().report;
		assert.ok(!table.last().error, table.last().error);
		assert.deepStrictEqual(tableReport.sections.map(part => part.title), ['Table', 'Columns', 'Indexes', 'Check constraints', 'Foreign keys']);
		assert.strictEqual(tableReport.sections[0].rows.find(row => row.property === 'Rows').value, 42);
		assert.strictEqual(tableReport.sections[0].rows.find(row => row.property === 'Data MB').value, 1.5);
		assert.deepStrictEqual(tableReport.sections[1].rows[0], { column: 'id', type: 'int', nullable: 'NO', identity: 'YES', default: '', computed: '' });
		assert.strictEqual(tableReport.sections[1].rows[1].type, 'nvarchar(50)');
		assert.strictEqual(tableReport.sections[2].rows[0].primary_key, 'YES');
		assert.strictEqual(tableReport.sections[3].rows[0].name, 'CK_Orders');
		assert.strictEqual(tableReport.sections[4].rows[0].referenced_table, 'Customers');
		assert.ok(tableReport.sql.includes("DECLARE @schema nvarchar(4000) = N'dbo';"));
		assert.ok(tableReport.sql.includes("DECLARE @table nvarchar(4000) = N'Orders';"));
		assert.ok(tableReport.sql.includes('SELECT COUNT_BIG(*) AS row_count FROM [dbo].[Orders];'));
		assert.ok(table.databaseService.calls.some(call => call[0] === 'getTableDetails' && call[2] === 'dbo.Orders'));
		assert.ok(table.databaseService.calls.some(call => call[0] === 'getTableRowCount' && call[2] === 'dbo.Orders'));

		const view = setup();
		await view.handlers.handleReport('V1', 'Demo', { objectName: 'dbo.vOrders' }, 1);
		const viewReport = view.last().report;
		assert.ok(!view.last().error, view.last().error);
		assert.deepStrictEqual(viewReport.sections.map(part => part.title), ['View', 'Columns', 'Indexes', 'Triggers', 'Definition']);
		assert.deepStrictEqual(viewReport.sections[1].rows[0], { column: 'id', type: 'int', nullable: 'NO', identity: 'YES' });
		assert.ok(viewReport.sections[4].rows[0].definition.startsWith('CREATE PROCEDURE dbo.Orders'));
		assert.ok(viewReport.sql.includes("DECLARE @schema nvarchar(4000) = N'dbo';"));
		assert.ok(viewReport.sql.includes("DECLARE @name nvarchar(4000) = N'vOrders';"));

		const proc = setup();
		await proc.handlers.handleReport('P1', 'Demo', { objectName: 'dbo.Orders' }, 1);
		const procReport = proc.last().report;
		assert.ok(!proc.last().error, proc.last().error);
		assert.deepStrictEqual(procReport.sections.map(part => part.title), ['Object', 'Parameters', 'Definition']);
		assert.deepStrictEqual(procReport.sections[1].rows[0], { name: '@id', type: 'int', default: '', output: '' });
		assert.ok(procReport.sql.includes("DECLARE @objectName nvarchar(4000) = N'Orders';"));
		assert.ok(proc.databaseService.calls.some(call => call[0] === 'getObjectParameters'));
	});

	test('I1/I3 bind the table filter and show the DECLARE header in the SQL', async () => {
		const { handlers, last, connection } = setup();
		await handlers.handleReport('I1', 'Demo', { tableName: 'dbo.Orders' }, 1);
		const report = last().report;
		const query = connection.executed[0];
		assert.deepStrictEqual(query.params, { schema: 'dbo', tableName: 'Orders' });
		assert.strictEqual(query.database, 'Demo');
		assert.ok(report.sql.startsWith("DECLARE @schema nvarchar(4000) = N'dbo';\nDECLARE @tableName nvarchar(4000) = N'Orders';"));
		assert.ok(report.sql.includes('(s.name = @schema AND t.name = @tableName)'));

		const fragmentation = setup();
		await fragmentation.handlers.handleReport('I3', 'Demo', { tableName: '', mode: 'LIMITED' }, 1);
		assert.ok(!fragmentation.last().error, fragmentation.last().error);
		assert.ok(fragmentation.connection.executed[0].sql.includes("NULL, 'LIMITED')"));
	});

	test('SEC1 lists the logins of the server, SEC5-SEC7/SEC11 the database and server principals', async () => {
		const { handlers, posts } = setup();
		await handlers.handleReport('SEC1', null, {}, 1);
		await handlers.handleReport('SEC5', 'Demo', {}, 2);
		await handlers.handleReport('SEC6', 'Demo', {}, 3);
		await handlers.handleReport('SEC7', 'Demo', {}, 4);
		await handlers.handleReport('SEC11', null, {}, 5);
		for (const message of posts) assert.ok(!message.error, message.action + ': ' + message.error);
		assert.deepStrictEqual(posts[0].report.sections.map(part => part.title), ['Logins']);
		assert.deepStrictEqual(posts[1].report.sections.map(part => part.title), ['Users']);
		assert.deepStrictEqual(posts[2].report.sections.map(part => part.title), ['Roles', 'Members']);
		assert.deepStrictEqual(posts[3].report.sections.map(part => part.title), ['Permissions']);
		assert.deepStrictEqual(posts[4].report.sections.map(part => part.title), ['Server roles', 'Members']);
	});

	test('M10 returns the three recordsets of DBCC SHOW_STATISTICS', async () => {
		const { handlers, last, connection } = setup();
		await handlers.handleReport('M10', 'Demo', { tableName: 'dbo.Orders', statisticName: 'IX_Orders_Date' }, 1);
		const report = last().report;
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Header', 'Density', 'Histogram']);
		assert.strictEqual(report.sections[0].rows[0].Name, 'IX_Orders_Date');
		assert.strictEqual(report.sections[1].rows[0]['All Density'], 0.02);
		assert.strictEqual(report.sections[2].rows[0].RANGE_HI_KEY, 20261217);
		assert.strictEqual(connection.executed[0].sql, "DBCC SHOW_STATISTICS (N'[dbo].[Orders]', N'IX_Orders_Date');");
		assert.strictEqual(report.sql, connection.executed[0].sql);
	});

	test('parameter errors and unknown or database-less reports come back as error answers', async () => {
		const { handlers, last, connection } = setup();
		await handlers.handleReport('S4', null, { top: '10', sort: 'CPU; DROP TABLE x' }, 11);
		assert.strictEqual(last().command, 'managementReportResult');
		assert.strictEqual(last().requestId, 11);
		assert.ok(last().error.includes('Sort must be one of: CPU, DURATION, READS, EXECUTIONS'));
		assert.strictEqual(connection.executed.length, 0);

		await handlers.handleReport('S4', null, { top: '9999', sort: 'CPU' }, 12);
		assert.ok(last().error.includes('Top must be between 1 and 100'));

		await handlers.handleReport('B1', null, {}, 13);
		assert.ok(last().error.includes('Select a database in the toolbar first'));
		assert.strictEqual(connection.executed.length, 0);

		await handlers.handleReport('ZZ', 'Demo', {}, 14);
		assert.ok(last().error.includes("Unknown management report 'ZZ'"));

		await handlers.handleReport('T1', 'Demo', { objectName: '' }, 15);
		assert.ok(last().error.includes('Table name is required'));
	});
});

suite('Management report regressions', () => {
	test('S2, B1 and T9 use columns that exist on SQL Server', async () => {
		const s2 = setup();
		await s2.handlers.handleReport('S2', null, {}, 1);
		const s2Sql = s2.connection.executed.find(query => query.sql.includes('FROM sys.databases d')).sql;
		assert.ok(s2Sql.includes('GROUP BY d.database_id'));
		assert.ok(s2Sql.includes('ORDER BY CASE WHEN d.database_id <= 4'));

		const b1 = setup();
		await b1.handlers.handleReport('B1', 'Demo', {}, 1);
		const b1Sql = b1.connection.executed.map(query => query.sql).join('\n');
		assert.ok(b1Sql.includes('d.is_auto_update_stats_on'));
		assert.ok(!b1Sql.includes('is_auto_update_statistics_on'));

		const t9 = setup();
		await t9.handlers.handleReport('T9', 'Demo', {}, 1);
		const t9Sql = t9.connection.executed[0].sql;
		assert.ok(t9Sql.includes('p.row_count'));
		assert.ok(!t9Sql.includes('p.rows'));
	});
});

suite('Management option lists', () => {
	const respondOptions = sql => {
		const text = String(sql);
		if (text.includes('FROM sys.databases')) return { recordset: [{ name: 'master' }, { name: 'Demo' }] };
		if (text.includes('FROM sys.servers WHERE is_linked = 1')) return { recordset: [{ name: 'REMOTE01' }] };
		if (text.includes('FROM sys.configurations')) return { recordset: [{ name: 'max degree of parallelism', current_value: 0 }] };
		if (text.includes("SERVERPROPERTY('InstanceDefaultBackupPath')")) return { recordset: [{ backup_path: 'C:\\Backups', data_path: 'C:\\Data', log_path: 'C:\\Logs' }] };
		if (text.includes('sys.fn_builtin_permissions')) return { recordset: [{ name: 'SELECT' }, { name: 'EXECUTE' }] };
		if (text.includes("type IN ('S', 'U', 'G')") && text.includes('sys.server_principals')) return { recordset: [{ name: 'sa' }, { name: 'app' }] };
		if (text.includes("WHERE type = 'R' AND name <> 'public'")) return { recordset: [{ name: 'sysadmin' }] };
		if (text.includes('SELECT SCHEMA_NAME(schema_id)') && text.includes('FROM sys.tables')) return { recordset: [{ name: 'dbo.Orders' }] };
		if (text.includes('FROM sys.views')) return { recordset: [{ name: 'dbo.vOrders' }] };
		if (text.includes('FROM sys.procedures')) return { recordset: [{ name: 'dbo.usp_Load' }] };
		if (text.includes('CASE WHEN o.type IN')) return { recordset: [{ name: 'dbo.usp_Load', kind: 'procedure' }] };
		if (text.includes("o.type IN ('FN', 'IF', 'TF', 'FS', 'FT')")) return { recordset: [{ name: 'dbo.fnTotal' }] };
		if (text.includes('tr.parent_id')) return { recordset: [{ name: 'trgOrders' }] };
		if (text.includes('parent_class_desc')) return { recordset: [{ name: 'dbo.trgOrders' }] };
		if (text.includes('FROM sys.schemas')) return { recordset: [{ name: 'dbo' }] };
		if (text.includes('FROM sys.database_files')) return { recordset: [{ name: 'Demo' }] };
		if (text.includes('is_fixed_role = 0')) return { recordset: [{ name: 'app_role' }] };
		if (text.includes("type = 'R' AND name <> 'public'")) return { recordset: [{ name: 'db_datareader' }] };
		if (text.includes("type IN ('S', 'U', 'G')")) return { recordset: [{ name: 'app_user' }] };
		if (text.includes("type IN ('S', 'U', 'G', 'R')")) return { recordset: [{ name: 'app_user' }, { name: 'db_datareader' }] };
		if (text.includes('FROM sys.indexes i')) return { recordset: [{ name: 'IX_Orders_Date' }] };
		if (text.includes('FROM sys.stats st')) return { recordset: [{ name: 'IX_Orders_Date' }] };
		if (text.includes('DISTINCT SCHEMA_NAME')) return { recordset: [{ name: 'dbo.Orders' }] };
		return { recordset: [] };
	};
	// The lists are posted one by one, as they are read: the answer of a batch is their sum.
	const answered = posts => ({ ...posts[posts.length - 1], results: Object.assign({}, ...posts.map(message => message.results)) });
	const optionSetup = () => {
		const { handlers, posts, connection } = setup();
		connection.executeQuery = async (sql, params) => { connection.executed.push({ database: null, sql, params }); return respondOptions(sql); };
		connection.executeQueryInDatabase = async (database, sql, params) => { connection.executed.push({ database, sql, params }); return respondOptions(sql); };
		return { handlers, posts, connection };
	};

	test('every server-fed list returns options or a clear error without writing', async () => {
		const { handlers, posts, connection } = optionSetup();
		const requests = [
			['databases', null], ['serverOptions', null], ['paths', null], ['logins', null], ['linkedServers', null], ['serverRoles', null],
			['objectPermissions', null], ['tables', null], ['views', null], ['procedures', null], ['functions', null],
			['modules', null], ['triggers', null], ['schemas', null], ['databaseFiles', null], ['objects', null],
			['databaseRoles', null], ['userDefinedRoles', null], ['databaseUsers', null], ['databasePrincipals', null],
			['indexes', 'dbo.Orders'], ['statistics', 'dbo.Orders'], ['tableTriggers', 'dbo.Orders']
		].map(([kind, tableName]) => ({ key: kind + '|Demo|' + (tableName || ''), kind, tableName }));
		await handlers.handleOptions('Demo', requests, 9);
		assert.strictEqual(posts.length, requests.length);
		const message = answered(posts);
		assert.strictEqual(message.command, 'managementOptionsResult');
		assert.strictEqual(message.requestId, 9);
		assert.strictEqual(message.database, 'Demo');
		for (const request of requests) {
			const result = message.results[request.key];
			assert.ok(result, request.kind);
			assert.ok(!result.error, request.kind + ': ' + result.error);
			if (request.kind === 'paths') assert.deepStrictEqual(result.paths, { backup: 'C:\\Backups', data: 'C:\\Data', log: 'C:\\Logs' });
			else assert.ok(Array.isArray(result.options) && result.options.length > 0, request.kind);
		}
		assert.ok(message.results['serverOptions|Demo|'].options[0].label.includes('current: 0'));
		assert.ok(message.results['modules|Demo|'].options[0].label.includes('procedure'));
		assert.ok(connection.executed.some(query => /tr\.parent_id/.test(query.sql)));
		assert.ok(connection.executed.some(query => /class_desc = @level/.test(query.sql) && query.params.level === 'OBJECT'));
		assert.strictEqual(connection.writes, 0);
		for (const query of connection.executed) assertReadOnly(query.sql, 'options');
	});

	test('the engine edition is a server-level list', async () => {
		const { handlers, posts, connection } = optionSetup();
		connection.executeQuery = async sql => sql.includes("SERVERPROPERTY('EngineEdition')") ? { recordset: [{ engine_edition: 5 }] } : { recordset: [] };
		await handlers.handleOptions('Demo', [{ key: 'engine||', kind: 'engine', tableName: null }], 11);
		assert.deepStrictEqual(posts[posts.length - 1].results['engine||'], { engineEdition: 5, version: null, edition: null });
	});

	test('the engine list says the version and the edition', async () => {
		const { handlers, posts, connection } = optionSetup();
		connection.executeQuery = async () => ({ recordset: [{ engine_edition: 2, product_version: '15.0.4123.1', edition: 'Standard Edition (64-bit)' }] });
		await handlers.handleOptions(null, [{ key: 'engine||', kind: 'engine', tableName: null }], 11);
		assert.deepStrictEqual(posts[0].results['engine||'], { engineEdition: 2, version: 15, edition: 'Standard Edition (64-bit)' });
	});

	test('the backup folder comes from the registry when it is not a server property', async () => {
		const { handlers, posts, connection } = optionSetup();
		connection.executeQuery = async sql => {
			if (!/xp_instance_regread/.test(sql)) return { recordset: [{ backup_path: null, data_path: 'C:\\Data\\', log_path: 'C:\\Log\\' }] };
			assert.ok(sql.includes("N'Software\\Microsoft\\MSSQLServer\\MSSQLServer'"), sql);
			return { recordset: [{ Value: 'BackupDirectory', Data: 'D:\\Backup' }] };
		};
		await handlers.handleOptions(null, [{ key: 'k', kind: 'paths' }], 1);
		assert.strictEqual(posts[0].results.k.paths.backup, 'D:\\Backup');
		const original = connection.executeQuery;
		connection.executeQuery = async sql => { if (/regread/.test(sql)) throw new Error('denied'); return original(sql); };
		await handlers.handleOptions(null, [{ key: 'k', kind: 'paths' }], 2);
		assert.deepStrictEqual(posts[1].results.k.paths, { backup: null, data: 'C:\\Data\\', log: 'C:\\Log\\' });
	});

	test('the providers of a linked server are those of the server, the SQL Server ones first', async () => {
		const { handlers, posts, connection } = optionSetup();
		connection.executeQuery = async () => ({ recordset: [{ 'Provider Name': 'MSDASQL' }, { 'Provider Name': 'SQLNCLI11' }, { 'Provider Name': 'MSOLEDBSQL' }] }); // the version is not known
		await handlers.handleOptions(null, [{ key: 'k', kind: 'oledbProviders' }], 1);
		assert.deepStrictEqual(posts[0].results.k.options.map(option => option.value), ['MSOLEDBSQL', 'SQLNCLI11', 'MSDASQL']);
		connection.executeQuery = async sql => { if (/enum_oledb/.test(sql)) throw new Error('denied'); return { recordset: [{ engine_edition: 3, product_version: '14.0.1' }] }; };
		await handlers.handleOptions(null, [{ key: 'k', kind: 'oledbProviders' }], 2);
		assert.strictEqual(posts[1].results.k.options[0].value, 'SQLNCLI11', 'SQL Server 2017 comes with the Native Client');
	});

	test('a backup is not compressed on an edition that cannot', async () => {
		for (const [row, compressed] of [[{ engine_edition: 4, edition: 'Express Edition (64-bit)' }, false], [{ engine_edition: 2, edition: 'Web Edition (64-bit)' }, false], [{ engine_edition: 2, edition: 'Standard Edition (64-bit)' }, true]]) {
			for (const id of ['B4', 'B5', 'B6']) {
				const { handlers, posts, connection } = optionSetup();
				connection.executeQuery = async sql => ({ recordset: sql.includes("SERVERPROPERTY('EngineEdition')") ? [row] : [] });
				await handlers.handleScript(id, 'Demo', { path: 'C:\\b.bak' });
				assert.strictEqual(/COMPRESSION/.test(posts[0].script), compressed, id + ' ' + row.edition);
				assert.ok(posts[0].script.includes('INIT') && posts[0].script.includes('CHECKSUM'));
			}
		}
	});

	test('option errors stay per list and database lists need a selected database', async () => {
		const { handlers, posts, connection } = optionSetup();
		await handlers.handleOptions(null, [
			{ key: 'tables||', kind: 'tables', tableName: null },
			{ key: 'unknown||', kind: 'nope', tableName: null },
			{ key: 'databases||', kind: 'databases', tableName: null }
		], 10);
		assert.strictEqual(posts.length, 3);
		const message = answered(posts);
		assert.ok(message.results['tables||'].error.includes('Select a database in the toolbar first'));
		assert.ok(message.results['unknown||'].error.includes("Unknown option list 'nope'"));
		assert.deepStrictEqual(message.results['databases||'].options.map(option => option.value), ['master', 'Demo']);
		assert.strictEqual(connection.writes, 0);
	});
});

suite('Management reports and the selected database', () => {
	test('the reports said to be of the server run without a database, the others need one', async () => {
		for (const action of ACTIONS.filter(item => item.kind === 'report')) {
			const { handlers, last } = setup();
			await handlers.handleReport(action.id, null, paramsFor(action), 1);
			const needsDatabase = /Select a database/.test(last().error || '');
			assert.strictEqual(needsDatabase, !action.serverLevel, action.id + ': ' + (last().error || 'no error'));
		}
	});
});

suite('Management scripts', () => {
	test('every script of the catalogue posts scriptGenerated and never writes to the server', async () => {
		const scripts = ACTIONS.filter(action => action.kind === 'script');
		assert.ok(scripts.length > 30);
		const refused = [];
		for (const action of scripts) {
			const { handlers, last, connection } = setup();
			await handlers.handleScript(action.id, 'Demo', paramsFor(action));
			const message = last();
			if (message.command !== 'scriptGenerated') {
				refused.push(action.id + ': ' + message.message);
				continue;
			}
			assert.strictEqual(message.objectName, action.id, action.id);
			assert.strictEqual(message.scriptType, 'management', action.id);
			assert.strictEqual(message.preview, false, action.id);
			assert.ok(typeof message.script === 'string' && message.script.trim().length > 0, action.id);
			assert.strictEqual(connection.writes, 0, action.id + ' attempted a write');
			for (const query of connection.executed) assertReadOnly(query.sql, action.id);
		}
		assert.deepStrictEqual(refused, []);
	});

	test('database-naming and server scripts carry no USE database, database-scoped ones do', async () => {
		// The scripts of database/management say it themselves.
		const named = Object.keys(management.scripts).filter(id => management.scripts[id].scope !== 'database');
		const noUse = new Set([...named, 'S6', 'S11', 'S18', 'S19', 'S20', 'S23', 'SEC2', 'SEC3', 'SEC4', 'SEC12', 'B2', 'B4', 'B5', 'B6', 'B7', 'B8', 'B10', 'B12', 'B13', 'B14', 'B15', 'B17', 'B18', 'B19', 'B20', 'B23', 'B26', 'B27', 'M4', 'M6', 'M7', 'M8']);
		for (const action of ACTIONS.filter(item => item.kind === 'script')) {
			const { handlers, last } = setup();
			await handlers.handleScript(action.id, 'Demo', paramsFor(action));
			const message = last();
			assert.ok(!message.error, action.id + ': ' + message.message);
			if (noUse.has(action.id)) assert.ok(!('database' in message), action.id + ' should not ask for USE');
			else assert.strictEqual(message.database, 'Demo', action.id + ' should run in the selected database');
		}
	});

	test('server-wide scripts and the restores do not need a selected database', async () => {
		const withoutDatabase = ['S6', 'S11', 'S23', 'SEC2', 'SEC3', 'SEC4', 'SEC12', 'B7', 'B8', 'B10', 'B15', 'M7'];
		for (const id of withoutDatabase) {
			const { handlers, last } = setup();
			await handlers.handleScript(id, null, paramsFor(BY_ID.get(id)));
			const message = last();
			assert.strictEqual(message.command, 'scriptGenerated', id + ': ' + (message.message || ''));
			assert.ok(message.script.length > 0, id);
		}
		for (const id of ['B2', 'B6', 'B20', 'B23', 'B24', 'T6', 'V5', 'P10', 'I5', 'SEC8', 'M4']) {
			const { handlers, last, connection } = setup();
			await handlers.handleScript(id, null, paramsFor(BY_ID.get(id)));
			assert.strictEqual(last().command, 'managementError', id);
			assert.ok(last().message.includes('Select a database in the toolbar first'), id);
			assert.strictEqual(connection.executed.length, 0, id);
		}
	});

	test('T2-T5, V2-V4 and P2-P5 delegate to the ScriptGeneratorService', async () => {
		const cases = [
			['T2', 'Table', 'create'], ['T3', 'Table', 'select'], ['T4', 'Table', 'insert'], ['T5', 'Table', 'update'],
			['V2', 'View', 'select'], ['V3', 'View', 'create'], ['V4', 'View', 'dropcreate'],
			['P2', 'Procedure', 'exec'], ['P3', 'Function', 'select'],
			['P4', 'Procedure', 'create'], ['P5', 'Procedure', 'dropcreate']
		];
		for (const [id, objectType, scriptType] of cases) {
			const { handlers, last, scriptGenerator, databaseService } = setup();
			await handlers.handleScript(id, 'Demo', { objectName: 'dbo.Orders' });
			const message = last();
			assert.strictEqual(message.command, 'scriptGenerated', id + ': ' + (message.message || ''));
			assert.deepStrictEqual(scriptGenerator.calls[0], ['Demo', 'dbo.Orders', objectType, scriptType], id);
			assert.strictEqual(message.database, 'Demo', id);
			if (id === 'P4' || id === 'P5') assert.ok(databaseService.calls.some(call => call[0] === 'getObjectTypes'), id);
		}
	});

	test('P4/P5/P6/P8 resolve the object type and refuse a table', async () => {
		const functionSetup = setup();
		functionSetup.databaseService.getObjectTypes = async () => ({ 'dbo.fntotal': 'Function' });
		await functionSetup.handlers.handleScript('P6', 'Demo', { objectName: 'dbo.fnTotal' });
		assert.ok(functionSetup.last().script.includes('DROP FUNCTION IF EXISTS [dbo].[fnTotal];'));

		const procSetup = setup();
		await procSetup.handlers.handleScript('P8', 'Demo', { objectName: 'dbo.Orders', newName: 'usp_Orders2' });
		assert.ok(procSetup.last().script.includes("EXEC sp_rename N'[dbo].[Orders]', N'usp_Orders2', N'OBJECT';"));

		const tableSetup = setup();
		tableSetup.databaseService.getObjectTypes = async () => ({ 'dbo.orders': 'Table' });
		await tableSetup.handlers.handleScript('P6', 'Demo', { objectName: 'dbo.Orders' });
		assert.strictEqual(tableSetup.last().command, 'managementError');
		assert.ok(tableSetup.last().message.includes('Only a procedure or a function can be scripted here.'));
	});

	test('P10 reads the trigger definition for CREATE only', async () => {
		const create = setup();
		await create.handlers.handleScript('P10', 'Demo', { objectName: 'dbo.trgOrders', mode: 'CREATE' });
		assert.ok(create.last().script.includes('CREATE PROCEDURE dbo.Orders AS'));
		assert.ok(create.databaseService.calls.some(call => call[0] === 'getObjectModule'));
		const drop = setup();
		await drop.handlers.handleScript('P10', 'Demo', { objectName: 'dbo.trgOrders', mode: 'DROP' });
		assert.ok(drop.last().script.includes('DROP TRIGGER IF EXISTS [dbo].[trgOrders];'));
		assert.ok(!drop.databaseService.calls.some(call => call[0] === 'getObjectModule'));
	});

	test('B6 reads the recovery model and warns on SIMPLE, B20 reads files and options', async () => {
		const log = setup();
		await log.handlers.handleScript('B6', 'Demo', { path: 'C:\\Backups\\Demo.trn' });
		const logMessage = log.last();
		assert.ok(!logMessage.error, logMessage.message);
		assert.ok(logMessage.script.includes('BACKUP LOG [Demo] TO DISK = N\'C:\\Backups\\Demo.trn\''));
		const recoveryQuery = log.connection.executed.find(query => query.sql.includes('recovery_model_desc'));
		assert.strictEqual(recoveryQuery.database, null);
		assert.deepStrictEqual(recoveryQuery.params, { database: 'Demo' });

		const create = setup();
		await create.handlers.handleScript('B20', 'Demo', {});
		const createMessage = create.last();
		assert.ok(!createMessage.error, createMessage.message);
		assert.ok(createMessage.script.includes('CREATE DATABASE [Demo]'));
		assert.ok(createMessage.script.includes("(NAME = N'Demo', FILENAME = N'C:\\Data\\Demo.mdf'"));
		assert.ok(createMessage.script.includes("(NAME = N'Demo_log', FILENAME = N'C:\\Data\\Demo_log.ldf'"));
		assert.ok(createMessage.script.includes('ALTER DATABASE [Demo] SET RECOVERY FULL;'));
		assert.ok(!('database' in createMessage));
	});

	test('B29 scripts the whole database from its schema model, with the objects it read', async () => {
		const { handlers, last, connection } = setup();
		await handlers.handleScript('B29', 'Demo', {});
		const message = last();
		assert.ok(!message.error, message.message);
		assert.strictEqual(message.database, 'Demo');
		assert.ok(message.script.includes('-- SQL Wayfarer: full script of the database Demo'));
		assert.ok(connection.batches.some(batch => String(batch).startsWith('USE [Demo];')));
		assert.strictEqual(connection.releases, 1);
	});

	test('S23 scripts the Database Mail profile, its account and the XPs, without a database context', async () => {
		const { handlers, last } = setup();
		await handlers.handleScript('S23', null, paramsFor(BY_ID.get('S23')));
		const message = last();
		assert.ok(!message.error, message.message);
		assert.ok(!('database' in message));
		assert.ok(message.script.includes("EXEC sp_configure 'Database Mail XPs', 1;"));
		assert.ok(message.script.includes("sysmail_add_profile_sp @profile_name = N'Default Profile'"));
		assert.ok(message.script.includes("sysmail_add_account_sp @account_name = N'MailAccount', @email_address = N'sql@example.com', @display_name = N'SQL Server', @mailserver_name = N'smtp.example.com', @port = 25;"));
		assert.ok(!message.script.includes('@username'));
		assert.ok(!message.script.includes('principalprofile'));
		const withLogin = setup();
		await withLogin.handlers.handleScript('S23', null, { profileName: 'P', accountName: 'A', emailAddress: 'a@b.c', displayName: '', mailServer: 'smtp.x', port: '587', username: 'u', useDefaultProfile: 'YES' });
		assert.ok(withLogin.last().script.includes("@username = N'u', @password = N'<replace with the password>'"));
		assert.ok(withLogin.last().script.includes("sysmail_add_principalprofile_sp @principal_name = N'public', @profile_name = N'P', @is_default = 1;"));
		const bad = setup();
		await bad.handlers.handleScript('S23', null, { profileName: 'P', accountName: 'A', emailAddress: 'not-an-email', mailServer: 'smtp.x' });
		assert.ok(/Email address must look like/.test(bad.last().message));
	});

	test('I11 lists the full-text catalogs and indexes of the selected database', async () => {
		const { handlers, last, connection } = setup();
		const original = connection.executeQueryInDatabase;
		connection.executeQueryInDatabase = async (database, sql, params) => {
			if (sql.includes('FROM sys.fulltext_catalogs fc')) return { recordset: [{ fulltext_catalog_id: 5, catalog_name: 'FT_Docs', is_default: true }] };
			if (sql.includes('FROM sys.fulltext_indexes fi')) return { recordset: [{ schema_name: 'dbo', table_name: 'Documents', catalog_name: 'FT_Docs', columns: 'body' }] };
			return original(database, sql, params);
		};
		await handlers.handleReport('I11', 'Demo', {}, 1);
		const report = last().report;
		assert.ok(!last().error, last().error);
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Full-text catalogs', 'Full-text indexes']);
		assert.strictEqual(report.sections[0].rows[0].catalog_name, 'FT_Docs');
		assert.strictEqual(report.sections[1].rows[0].columns, 'body');
		assert.ok(report.note.includes('1 full-text catalog and 1 full-text index'));
		assert.ok(connection.executed.filter(query => !query.sql.includes('HAS_PERMS_BY_NAME')).every(query => query.database === 'Demo'));
	});

	test('I12 scripts the full-text catalog and index from the key and text columns, or drops it', async () => {
		const { handlers, last, connection } = setup();
		await handlers.handleScript('I12', 'Demo', { mode: 'CREATE', tableName: 'dbo.Orders', catalogName: 'FT_Orders', changeTracking: 'AUTO' });
		const message = last();
		assert.ok(!message.error, message.message);
		assert.strictEqual(message.database, 'Demo');
		assert.ok(message.script.includes('CREATE FULLTEXT CATALOG [FT_Orders];'));
		assert.ok(message.script.includes('CREATE FULLTEXT INDEX ON [dbo].[Orders] ([name], [notes])'));
		assert.ok(message.script.includes('KEY INDEX [PK_Orders] ON [FT_Orders]'));
		assert.ok(message.script.includes('WITH CHANGE_TRACKING AUTO;'));
		const keyQuery = connection.executed.find(query => query.sql.includes('AS key_index'));
		assert.deepStrictEqual(keyQuery.params, { schema: 'dbo', table: 'Orders' });
		const drop = setup();
		await drop.handlers.handleScript('I12', 'Demo', { mode: 'DROP', tableName: 'dbo.Orders' });
		assert.ok(drop.last().script.includes('DROP FULLTEXT INDEX ON [dbo].[Orders];'));
		assert.ok(!drop.last().script.includes('CREATE FULLTEXT'));
		assert.strictEqual(drop.connection.executed.length, 0);
	});

	test('I5 builds the index from the sys.indexes metadata', async () => {
		const { handlers, last, connection } = setup();
		await handlers.handleScript('I5', 'Demo', { tableName: 'dbo.Orders', indexName: 'IX_Orders_Date' });
		const message = last();
		assert.ok(!message.error, message.message);
		assert.strictEqual(message.script, 'CREATE NONCLUSTERED INDEX [IX_Orders_Date] ON [dbo].[Orders] ([id])\nINCLUDE ([name]);');
		const metaQuery = connection.executed.find(query => query.sql.includes('i.type > 0'));
		assert.deepStrictEqual(metaQuery.params, { schema: 'dbo', table: 'Orders', index: 'IX_Orders_Date' });
		assert.strictEqual(message.database, 'Demo');
	});

	test('I5 scripts the sort direction, options, compression and filegroup it reads', async () => {
		const { handlers, last, connection } = setup();
		const original = connection.executeQueryInDatabase;
		connection.executeQueryInDatabase = async (database, sql, params) => {
			if (sql.includes('ORDER BY ic.is_included_column')) {
				return { recordset: [
					{ column_name: 'OrderDate', is_included_column: 0, is_descending_key: 1, key_ordinal: 1, index_column_id: 1 },
					{ column_name: 'Id', is_included_column: 0, is_descending_key: 0, key_ordinal: 2, index_column_id: 2 }
				] };
			}
			if (sql.includes('i.type > 0') && sql.includes('data_space')) {
				return { recordset: [{
					index_name: 'IX_Orders_Date', type_desc: 'NONCLUSTERED', is_unique: 0, is_primary_key: 0, is_unique_constraint: 0,
					has_filter: 0, filter_definition: null, fill_factor: 85, is_padded: 1, ignore_dup_key: 0, allow_row_locks: 1, allow_page_locks: 0,
					data_space: 'Archive', data_space_type: 'FG', data_space_is_default: 0,
					compression_min: 'PAGE', compression_max: 'PAGE', partition_count: 1
				}] };
			}
			return original(database, sql, params);
		};
		await handlers.handleScript('I5', 'Demo', { tableName: 'dbo.Orders', indexName: 'IX_Orders_Date' });
		assert.strictEqual(last().script,
			'CREATE NONCLUSTERED INDEX [IX_Orders_Date] ON [dbo].[Orders] ([OrderDate] DESC, [Id])\n' +
			'WITH (FILLFACTOR = 85, PAD_INDEX = ON, ALLOW_PAGE_LOCKS = OFF, DATA_COMPRESSION = PAGE)\n' +
			'ON [Archive];');
	});

	test('M1 and M3 without a table list every user table of the selected database', async () => {
		const rebuild = setup();
		await rebuild.handlers.handleScript('M1', 'Demo', { tableName: '', indexName: '' });
		const rebuildMessage = rebuild.last();
		assert.ok(!rebuildMessage.error, rebuildMessage.message);
		assert.ok(rebuildMessage.script.includes('ALTER INDEX ALL ON [dbo].[Orders] REBUILD WITH (ONLINE = OFF, SORT_IN_TEMPDB = ON);'));
		assert.ok(rebuildMessage.script.includes('\nGO\nALTER INDEX ALL ON [dbo].[Customers] REBUILD WITH (ONLINE = OFF, SORT_IN_TEMPDB = ON);'));
		assert.strictEqual(rebuild.connection.executed[0].database, 'Demo');
		assert.strictEqual(rebuildMessage.database, 'Demo');

		const stats = setup();
		await stats.handlers.handleScript('M3', 'Demo', { tableName: '', statisticName: '', mode: 'FULLSCAN', samplePercent: '' });
		const statsMessage = stats.last();
		assert.ok(!statsMessage.error, statsMessage.message);
		assert.ok(statsMessage.script.includes('UPDATE STATISTICS [dbo].[Orders] WITH FULLSCAN;'));
		assert.ok(statsMessage.script.includes('UPDATE STATISTICS [dbo].[Customers] WITH FULLSCAN;'));
	});

	test('implemented functions of the inventory answer with their script', async () => {
		const expected = {
			S6: "EXEC sp_configure N'max degree of parallelism', 4;",
			S11: 'KILL 55;',
			B2: 'ALTER DATABASE [Demo] SET RECOVERY FULL;',
			B4: 'BACKUP DATABASE [Demo] TO DISK',
			B5: 'WITH DIFFERENTIAL',
			B14: "EXEC sp_detach_db N'Demo';",
			B19: 'DROP DATABASE [Demo];',
			T7: 'DROP TABLE IF EXISTS [dbo].[Orders];',
			V5: 'DROP VIEW IF EXISTS [dbo].[Orders];',
			V6: "EXEC sp_refreshview N'[dbo].[Orders]';",
			P7: "EXEC sp_refreshsqlmodule N'[dbo].[Orders]';",
			I6: 'DROP INDEX IF EXISTS [IX_Orders_Date] ON [dbo].[Orders];',
			SEC4: 'DROP LOGIN [app_login];',
			SEC8: 'CREATE USER [app_user] FOR LOGIN [app_login]',
			SEC9: 'CREATE ROLE [app_role];',
			SEC10: 'GRANT SELECT ON [dbo].[Orders] TO [app_user];',
			SEC12: 'ALTER SERVER ROLE [app_role] ADD MEMBER [app_login];',
			SEC13: 'DROP USER IF EXISTS [app_user];',
			M2: 'ALTER INDEX [IX_Orders_Date] ON [dbo].[Orders] REORGANIZE;',
			M5: "DBCC CHECKTABLE (N'[dbo].[Orders]') WITH NO_INFOMSGS;",
			M7: 'DBCC FREEPROCCACHE;',
			M8: "DBCC SHRINKDATABASE (N'Demo', 25);",
			M9: "DBCC SHRINKFILE (N'Demo_log', 100);"
		};
		for (const [id, fragment] of Object.entries(expected)) {
			const { handlers, last } = setup();
			await handlers.handleScript(id, 'Demo', paramsFor(BY_ID.get(id)));
			const message = last();
			assert.strictEqual(message.command, 'scriptGenerated', id + ': ' + (message.message || ''));
			assert.ok(message.script.includes(fragment), id + ' should contain ' + fragment + ', got: ' + message.script);
		}
	});

	test('errors of scripts come back as managementError', async () => {
		const missing = setup();
		await missing.handlers.handleScript('B4', 'Demo', { path: '' });
		assert.deepStrictEqual(missing.last(), { command: 'managementError', action: 'B4', message: 'Backup file is required.' });
		assert.strictEqual(missing.connection.executed.length, 0);

		const unknown = setup();
		await unknown.handlers.handleScript('ZZ', 'Demo', {});
		assert.strictEqual(unknown.last().command, 'managementError');
		assert.ok(unknown.last().message.includes("No script generator for action 'ZZ'."));

		const rename = setup();
		await rename.handlers.handleScript('T8', 'Demo', { objectName: 'dbo.Orders', newName: 'Orders' });
		assert.ok(rename.last().message.includes('This is already the name.'));

		const trigger = setup();
		await trigger.handlers.handleScript('P11', 'Demo', { tableName: 'dbo.Orders', triggerName: '', mode: 'DISABLE' });
		assert.ok(trigger.last().message.includes('Trigger name is required'));
	});
});
