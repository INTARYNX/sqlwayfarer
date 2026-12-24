const assert = require('assert');
const { scripts } = require('../database/management');
const { buildManagementScript } = require('../database/managementScripts');

// The scripts of database/management are pure once their context is read: what they write is
// checked here, and that a server accepts them in the live suites (test/liveManagement*.test.js).
const build = (id, params, context) => scripts[id].build(params, 'Demo', context || {});
const INDEXES = [
	{ index_id: 1, name: 'PK_Orders', type: 1, type_desc: 'CLUSTERED', is_unique: true, is_primary_key: true, compression: 'PAGE', columns_json: '[{"name":"Id","key_ordinal":1,"is_descending_key":false,"is_included_column":false}]' },
	{ index_id: 2, name: 'IX_Day', type: 2, type_desc: 'NONCLUSTERED', columns_json: '[{"name":"Day","key_ordinal":1,"is_descending_key":true,"is_included_column":false},{"name":"Total","key_ordinal":0,"is_descending_key":false,"is_included_column":true}]' },
	{ index_id: 3, name: 'NCCI', type: 6, type_desc: 'NONCLUSTERED COLUMNSTORE', columns_json: '[{"name":"Total","is_included_column":true}]' }
];

suite('Management scripts by subject', () => {
	test('Always On is enabled outside of T-SQL, and the whole setup follows the order of its steps', () => {
		assert.ok(build('HA27', {}, { server: "PC'1*/" }).includes("'PC''1' | ForEach-Object { Enable-SqlAlwaysOn"), 'a name cannot leave its string nor the comment');
		assert.ok(build('HA27', { mode: 'DISABLE' }).includes('Disable-SqlAlwaysOn'));
		assert.ok(build('HA27', { method: 'LINUX' }).includes('hadr.hadrenabled 1'));
		const sql = build('HA29', { groupName: 'AG1', replicas: 'SQL1\nSQL2', databases: 'Shop', account: 'D\\sql', port: '5023', listener: 'shop', ip: '10.0.0.5', mask: '255.255.255.0' }, { version: 16 });
		const steps = ["'SQL1', 'SQL2' | ForEach-Object { Enable-SqlAlwaysOn", 'CREATE ENDPOINT', 'BACKUP DATABASE [Shop]', 'CREATE AVAILABILITY GROUP [AG1]', 'ALTER AVAILABILITY GROUP [AG1] JOIN', 'ADD LISTENER'].map(text => sql.lastIndexOf(text));
		assert.ok(steps.every((at, index) => at > 0 && (!index || at > steps[index - 1])), steps.join());
		assert.ok(sql.includes('TCP://SQL2:5023') && sql.includes('-- 7.'));
	});

	test('a compression keeps the columnstore and the rows apart, and follows a heap', () => {
		const rows = build('T12', { tableName: 'dbo.Orders', compression: 'ROW' }, { indexes: INDEXES });
		assert.ok(rows.includes('[PK_Orders]') && rows.includes('[IX_Day]') && !rows.includes('[NCCI]'));
		assert.ok(build('T12', { tableName: 'dbo.Orders', compression: 'COLUMNSTORE_ARCHIVE' }, { indexes: INDEXES }).includes('ALTER INDEX [NCCI] ON [dbo].[Orders] REBUILD WITH (DATA_COMPRESSION = COLUMNSTORE_ARCHIVE)'));
		assert.ok(build('T12', { tableName: 'dbo.Orders' }, { indexes: [{ type: 0, name: null }] }).includes('ALTER TABLE [dbo].[Orders] REBUILD PARTITION = ALL WITH (DATA_COMPRESSION = PAGE);'));
		assert.throws(() => build('T12', { tableName: 'dbo.Orders', compression: 'COLUMNSTORE' }, { indexes: [] }), /no columnstore/);
	});

	test('a table is moved with each of its indexes as they are', () => {
		const sql = build('T20', { tableName: 'dbo.Orders', kind: 'PARTITION_SCHEME', schemeName: 'ps', columnName: 'Day' }, { indexes: INDEXES });
		assert.ok(sql.includes('CREATE UNIQUE CLUSTERED INDEX [PK_Orders] ON [dbo].[Orders] ([Id])\nWITH (DROP_EXISTING = ON, DATA_COMPRESSION = PAGE)\nON [ps] ([Day]);'));
		assert.ok(sql.includes('([Day] DESC)\nINCLUDE ([Total])\nWITH (DROP_EXISTING = ON)\nON [ps] ([Day]);'));
		assert.ok(sql.includes('NONCLUSTERED COLUMNSTORE INDEX [NCCI] ON [dbo].[Orders] ([Total])'));
		const heap = build('T20', { tableName: 'dbo.Heap', fileGroup: 'Second' }, { indexes: [{ type: 0, any_column: 'Code' }] });
		assert.ok(heap.includes('([Code])\nON [Second];\nDROP INDEX'));
	});

	test('partitions are numbers, boundaries are quoted', () => {
		assert.ok(build('T17', { tableName: 'dbo.Orders', partitions: '1, 3 to 5' }).includes('PARTITIONS (1, 3 TO 5)'));
		assert.throws(() => build('T17', { tableName: 'dbo.Orders', partitions: '1); DROP TABLE x' }), /numbers or ranges/);
		assert.ok(build('T15', { functionName: 'pf', boundary: "a'b" }, { schemes: ['s1', 's2'] }).includes("NEXT USED [PRIMARY];\nALTER PARTITION FUNCTION [pf]() SPLIT RANGE (N'a''b');"));
	});

	test('a module keeps its text, but CREATE', () => {
		assert.strictEqual(build('P24', {}, { module: { schemaName: 'dbo', objectName: 'a', definition: '-- CREATE\nCREATE   PROC dbo.a AS SELECT 1' } }), '-- CREATE\nCREATE OR ALTER   PROC dbo.a AS SELECT 1');
		assert.throws(() => build('P24', {}, {}), /encrypted/);
	});

	test('an index is named after its columns, a resumable one is online', () => {
		assert.strictEqual(build('I13', { tableName: 'dbo.Orders', columns: 'Day DESC, [Order Id]' }), 'CREATE NONCLUSTERED INDEX [IX_Orders_Day_Order Id]\nON [dbo].[Orders] ([Day] DESC, [Order Id]);');
		assert.throws(() => build('I13', { tableName: 'dbo.Orders', columns: 'Id', resumable: 'YES' }), /ONLINE/);
		assert.ok(build('I18', { operation: 'dbo.Orders | IX_a', mode: 'RESUME' }).endsWith('ALTER INDEX [IX_a] ON [dbo].[Orders] RESUME;'));
	});

	test('the logins are transferred with their SID, their hash, their roles and their permissions', () => {
		const login = { name: "o'app", type: 'S', sid: '0x01AB', password_hash: '0x0200FF', default_database_name: 'Demo', is_policy_checked: true, is_disabled: true, roles: '[{"name":"dbcreator"}]', permissions: '[{"state_desc":"GRANT_WITH_GRANT_OPTION","permission_name":"VIEW ANY DATABASE"}]' };
		const sql = build('SEC25', {}, { logins: [login, { name: 'D\\u', type: 'U', default_database_name: 'master' }, { name: 'x', type: 'S' }] });
		assert.ok(sql.includes("IF SUSER_ID(N'o''app') IS NULL"));
		assert.ok(sql.includes('PASSWORD = 0x0200FF HASHED, SID = 0x01AB'));
		assert.ok(sql.includes("ALTER LOGIN [o'app] DISABLE;\nALTER SERVER ROLE [dbcreator] ADD MEMBER [o'app];\nGRANT VIEW ANY DATABASE TO [o'app] WITH GRANT OPTION;"));
		assert.ok(sql.includes('CREATE LOGIN [D\\u] FROM WINDOWS'));
		assert.ok(sql.includes('-- x: the hash of its password cannot be read'));
	});

	test('what an audit writes is a group, or an action on an object of a database', () => {
		const given = { audit: 'A', specification: 'S' };
		assert.ok(build('SEC29', { ...given, level: 'DATABASE', actions: 'SELECT ON dbo.Orders BY public' }).includes('ADD (SELECT ON dbo.Orders BY public)'));
		assert.throws(() => build('SEC29', { ...given, actions: 'SELECT ON dbo.Orders BY public' }), /must be a group/);
	});

	test('the log grows by steps of 8 GB to its size', () => {
		const sql = build('M13', { sizeMb: '20000' }, { name: 'Demo_log', vlfs: 900, recovery: 'FULL' });
		assert.deepStrictEqual([...sql.matchAll(/ SIZE = (\d+)MB/g)].map(match => match[1]), ['8192', '16384', '20000']);
		assert.ok(sql.includes('900 parts') && sql.includes('Back up the log first'));
	});

	test('a permission is given on an object, columns, a schema, the database or the server', () => {
		const sql = params => buildManagementScript('SEC10', 'Demo', { permission: 'SELECT', target: 'dbo.Orders', principal: 'u', ...params });
		assert.strictEqual(sql({ level: 'COLUMN', columns: 'Id, Total' }), 'GRANT SELECT ([Id], [Total]) ON [dbo].[Orders] TO [u];');
		assert.strictEqual(sql({ level: 'SCHEMA', target: 'sales', grantOption: 'YES' }), 'GRANT SELECT ON SCHEMA::[sales] TO [u] WITH GRANT OPTION;');
		assert.strictEqual(sql({ level: 'DATABASE', state: 'REVOKE', grantOption: 'YES' }), 'REVOKE GRANT OPTION FOR SELECT FROM [u] CASCADE;');
		assert.ok(sql({ level: 'SERVER', permission: 'VIEW SERVER STATE' }).startsWith('USE [master];'));
	});
});
