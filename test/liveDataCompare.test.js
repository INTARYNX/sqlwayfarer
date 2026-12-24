const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const { readSchemaModel } = require('../database/schemaCatalog');
const { planDataTables, compareTableData, hiddenMaskedColumns } = require('../database/dataDiff');
const { buildDataScript } = require('../database/dataScript');
const { applyScript } = require('../database/migrationApply');
const { dropDatabase, runScript } = require('./support/schemaFixture');

// === Live: the rows of two databases, to the last digit ===
//
// Each case is a schema, the rows of each side, and how many differ. The script of the comparison
// is applied to the reference: the two sides must then have the same rows, read again by the
// comparison and by EXCEPT. Opt-in through SQLWAYFARER_TEST_SQL.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;

// A table `t (id, v)` with one row on each side, that only differ by what the type can lose.
const pair = (type, before, after) => ({
	name: `${type}: ${before} is not ${after}`,
	schema: `CREATE TABLE t (id int PRIMARY KEY, v ${type} NULL);`,
	reference: `INSERT t VALUES (1, ${before}), (2, NULL), (3, ${after});`,
	current: `INSERT t VALUES (1, ${after}), (2, NULL), (3, ${after});`,
	counts: { added: 0, modified: 1, removed: 0, same: 2 }
});

const CASES = [
	pair('datetime', "'20240101 10:00:05'", "'20240101 10:00:55.997'"),
	pair('smalldatetime', "'20240101 10:00'", "'20240101 10:01'"),
	pair('datetime2(7)', "'2024-01-01T10:00:05.1234567'", "'2024-01-01T10:00:05.1234568'"),
	pair('datetimeoffset(7)', "'2024-01-01T10:00:05.1234567+05:30'", "'2024-01-01T04:30:05.1234567+00:00'"),
	pair('date', "'0001-01-01'", "'0001-01-02'"),
	pair('time(7)', "'10:00:05.1234567'", "'10:00:05.1234568'"),
	pair('money', '922337203685477.5806', '922337203685477.5807'),
	pair('smallmoney', '1.2345', '1.2344'),
	pair('decimal(38,10)', '12345678901234567890.1234567891', '12345678901234567890.1234567892'),
	pair('bigint', '9007199254740992', '9007199254740993'),
	pair('float', '0.12345678901234567e0', '0.12345678901234568e0'),
	pair('float', '1.7976931348623157e308', '-2.2250738585072014e-308'),
	pair('real', '3.4028235e38', '1.17549435e-38'),
	pair('varbinary(10)', '0x01', '0x0100'),
	pair('image', '0x01', '0x0100'),
	pair('ntext', "N'é'", "N'e'"),
	pair('nvarchar(20)', "N'Dupont'", "N'DUPONT'"),
	pair('nvarchar(20)', "N'a'", "N'a '"),
	pair('nvarchar(max)', "N'a'", "N'a' + NCHAR(13) + NCHAR(10) + N'GO' + NCHAR(13) + NCHAR(10) + N'DROP TABLE t' + REPLICATE(CAST(N'x' AS nvarchar(max)), 9000)"),
	pair('uniqueidentifier', "'3F2504E0-4F89-11D3-9A0C-0305E82C3301'", "'3F2504E0-4F89-11D3-9A0C-0305E82C3302'"),
	{
		name: 'a column of nothing but NULL, of every type',
		schema: 'CREATE TABLE t (id int PRIMARY KEY, a date, b datetimeoffset, c varbinary(max), d image, e text, f uniqueidentifier, g money, h ntext, i time);',
		reference: '', current: 'INSERT t (id) VALUES (1), (2);',
		counts: { added: 2, modified: 0, removed: 0, same: 0 }
	},
	{
		name: 'a text key written in another case or with a space at its end is one row, not two',
		schema: 'CREATE TABLE t (code varchar(10) COLLATE French_CI_AS PRIMARY KEY, n int);',
		reference: "INSERT t VALUES ('abc', 1), ('x', 2), ('old', 3);", current: "INSERT t VALUES ('ABC', 1), ('x ', 2), ('new', 3);",
		counts: { added: 1, modified: 2, removed: 1, same: 0 }
	},
	{
		name: '"ss" and "ß" are one key or two, as the collation of the reference says',
		schema: 'CREATE TABLE t (code varchar(10) COLLATE SQL_Latin1_General_CP1_CI_AS PRIMARY KEY, n int); CREATE TABLE u (code nvarchar(10) COLLATE Latin1_General_CI_AS PRIMARY KEY, n int);',
		reference: "INSERT t VALUES (N'stra' + NCHAR(223) + N'e', 1); INSERT u VALUES (N'stra' + NCHAR(223) + N'e', 1);", current: "INSERT t VALUES ('strasse', 2); INSERT u VALUES ('strasse', 2);",
		counts: { added: 1, modified: 1, removed: 1, same: 0 }
	},
	{
		name: 'keys that JavaScript would round',
		schema: 'CREATE TABLE t (a datetime2(7), b decimal(30,0), c varbinary(8), n int, PRIMARY KEY (a, b, c));',
		reference: "INSERT t VALUES ('2024-01-01T00:00:00.0000001', 123456789012345678901234567890, 0x01, 1), ('2024-01-01T00:00:00.0000002', 123456789012345678901234567890, 0x01, 1);",
		current: "INSERT t VALUES ('2024-01-01T00:00:00.0000001', 123456789012345678901234567891, 0x01, 1), ('2024-01-01T00:00:00.0000002', 123456789012345678901234567890, 0x01, 2);",
		counts: { added: 1, modified: 1, removed: 1, same: 0 }
	},
	{
		name: 'a link table that is nothing but its key',
		schema: 'CREATE TABLE t (a int, b int, PRIMARY KEY (a, b));',
		reference: 'INSERT t VALUES (1, 1), (1, 2);', current: 'INSERT t VALUES (1, 1), (1, 3);',
		counts: { added: 1, modified: 0, removed: 1, same: 1 }
	},
	{
		name: 'a tree, and two tables that point to each other',
		schema: `CREATE TABLE tree (id int IDENTITY PRIMARY KEY, parent int NULL CONSTRAINT FK_tree REFERENCES tree (id), n int);
			CREATE TABLE a (id int PRIMARY KEY, b int NULL); CREATE TABLE b (id int PRIMARY KEY, a int NOT NULL CONSTRAINT FK_b REFERENCES a (id));
			ALTER TABLE a ADD CONSTRAINT FK_a FOREIGN KEY (b) REFERENCES b (id);`,
		reference: 'INSERT a VALUES (1, NULL); INSERT b VALUES (1, 1); UPDATE a SET b = 1;',
		current: `WITH n AS (SELECT TOP (450) ROW_NUMBER() OVER (ORDER BY (SELECT 1)) AS i FROM sys.all_columns)
			INSERT tree (parent, n) SELECT NULL, i FROM n;
			UPDATE tree SET parent = 451 - id WHERE id < 200; INSERT a VALUES (2, NULL); INSERT b VALUES (2, 2); UPDATE a SET b = 2;`,
		counts: { added: 452, modified: 0, removed: 2, same: 0 },
		check: "SELECT COUNT(*) AS n FROM sys.foreign_keys WHERE is_disabled = 1 OR is_not_trusted = 1"
	},
	{
		name: 'a trigger of the reference is said',
		schema: 'CREATE TABLE t (id int PRIMARY KEY, n int);\nGO\nCREATE TRIGGER trg_t ON t AFTER INSERT AS SET NOCOUNT ON;',
		reference: '', current: 'INSERT t VALUES (1, 1);',
		counts: { added: 1, modified: 0, removed: 0, same: 0 }, warning: /trg_t/
	}
];

const WORKERS = 5;

suite('Live: data compare', function () {
	this.timeout(180000);
	let manager;
	const names = Array.from({ length: WORKERS }, (_, i) => [`WayfarerDataRef${i}`, `WayfarerDataCur${i}`]);
	const outcome = new Map();

	const compare = async (reference, database) => {
		const plan = planDataTables(await readSchemaModel(manager, reference), await readSchemaModel(manager, database));
		const results = [];
		for (const table of plan.comparable) results.push({ ...table, ...await compareTableData(manager, { reference, database, table }) });
		return results;
	};
	const totals = results => results.reduce((sum, t) => Object.fromEntries(Object.keys(sum).map(k => [k, sum[k] + t.counts[k]])), { added: 0, modified: 0, removed: 0, same: 0 });

	async function drive(item, [reference, database]) {
		for (const name of [reference, database]) {
			await dropDatabase(manager, name);
			await manager.executeQuery(`CREATE DATABASE [${name}]`);
			await runScript(manager, name, item.schema);
		}
		if (item.reference) await runScript(manager, reference, item.reference);
		if (item.current) await runScript(manager, database, item.current);
		const results = await compare(reference, database);
		assert.deepStrictEqual(totals(results), item.counts);
		const built = buildDataScript(results, { includeDeletes: true, reference, current: database });
		if (item.warning) assert.match(built.script, item.warning);
		for (let round = 0; round < 2; round++) {
			const run = await applyScript(manager, reference, built.script);
			assert.deepStrictEqual(run.errors.map(e => e.message), [], built.script.slice(0, 3000));
		}
		const after = totals(await compare(reference, database));
		assert.deepStrictEqual(after, { added: 0, modified: 0, removed: 0, same: item.counts.added + item.counts.modified + item.counts.same });
		if (item.check) assert.strictEqual((await manager.executeQueryInDatabase(reference, item.check)).recordset[0].n, 0);
	}

	suiteSetup(async function () {
		if (!LIVE_CONFIG) this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager({
			getConnection: () => ({ name: 'live', server: live.server, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
			getConnectionPassword: async () => live.password
		});
		await manager.connectWithSaved('live');
		const queue = [...CASES];
		await Promise.all(names.map(async pairOfNames => {
			for (let item = queue.shift(); item; item = queue.shift()) {
				try { await drive(item, pairOfNames); outcome.set(item, null); }
				catch (error) { outcome.set(item, error); }
			}
		}));
	});

	suiteTeardown(async () => {
		if (!manager) return;
		for (const name of names.flat()) await dropDatabase(manager, name).catch(() => {});
		await manager.dispose();
	});

	for (const item of CASES) test(item.name, () => { if (outcome.get(item)) throw outcome.get(item); });

	test('a versioned table is named among those that are not compared', async () => {
		const name = names[1][0];
		await dropDatabase(manager, name);
		await manager.executeQuery(`CREATE DATABASE [${name}]`);
		await runScript(manager, name, `CREATE TABLE t (id int PRIMARY KEY, a datetime2 GENERATED ALWAYS AS ROW START NOT NULL, b datetime2 GENERATED ALWAYS AS ROW END NOT NULL, PERIOD FOR SYSTEM_TIME (a, b))
			WITH (SYSTEM_VERSIONING = ON (HISTORY_TABLE = dbo.t_history));`);
		const model = await readSchemaModel(manager, name);
		const { notComparable } = planDataTables(model, model);
		assert.deepStrictEqual(notComparable.map(t => t.name), ['t', 't_history']);
		assert.match(notComparable[0].reason, /temporal table/);
	});

	test('a masked column is only left out for an account that does not see it', async () => {
		const name = names[0][0];
		await dropDatabase(manager, name);
		await manager.executeQuery(`CREATE DATABASE [${name}]`);
		await runScript(manager, name, "CREATE TABLE t (id int PRIMARY KEY, mail varchar(50) MASKED WITH (FUNCTION = 'email()'));\nGO\nCREATE USER low WITHOUT LOGIN; ALTER ROLE db_datareader ADD MEMBER low; GRANT VIEW DEFINITION TO low;");
		assert.deepStrictEqual([...await hiddenMaskedColumns(manager, name)], []);
		const asLow = { executeQueryInDatabase: (database, sql) => manager.executeQueryInDatabase(database, `EXECUTE AS USER = 'low'; ${sql}; REVERT;`) };
		assert.deepStrictEqual([...await hiddenMaskedColumns(asLow, name)], ['dbo.t.mail']);
	});
});
