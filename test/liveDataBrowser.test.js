const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const DataBrowserHandlers = require('../panels/handlers/DataBrowserHandlers');
const { dropDatabase, runScript } = require('./support/schemaFixture');

// === Live: a cell of the Data tab, read, changed and changed back ===
//
// Each value is shown by the tab, written into another row through the script of the tab, and
// must then be the same for the server, byte for byte. Opt-in through SQLWAYFARER_TEST_SQL.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'WayfarerDataTab';

const VALUES = [
	['money', '33.2299'], ['money', '922337203685477.5807'], ['smallmoney', '-1.2345'],
	['decimal(38,10)', '1234567890123456789012345678.1234567891'], ['bigint', '9007199254740993'],
	['date', "'0001-01-01'"], ['datetime', "'20240131 10:54:37.997'"], ['smalldatetime', "'20240131 10:54'"], ['datetime2(7)', "'2024-01-31T10:54:37.1234567'"],
	['datetimeoffset(7)', "'2024-01-31T10:54:37.1234567+05:30'"], ['datetimeoffset(0)', "'2024-01-31T10:54:37-03:00'"], ['time(7)', "'10:54:37.1234567'"],
	['varbinary(10)', '0x0100'], ['bit', '1'], ['uniqueidentifier', "'3F2504E0-4F89-11D3-9A0C-0305E82C3301'"],
	['nvarchar(max)', "N'line 1' + NCHAR(13) + NCHAR(10) + N'  line 2' + NCHAR(13) + NCHAR(10) + N'GO' + NCHAR(13) + NCHAR(10)"],
	['nvarchar(max)', "REPLICATE(CAST(N'0123456789' + NCHAR(13) + NCHAR(10) AS nvarchar(max)), 900)"],
	['varchar(200)', "'a' + CHAR(10) + 'b' + CHAR(10) + CHAR(10) + 'it''s'"], ['nvarchar(50)', "N'Łódź €'"], ['text', "'x' + CHAR(13) + CHAR(10) + 'y'"], ['xml', "'<a>1</a>'"]
];

suite('Live: the Data tab', function () {
	this.timeout(60000);
	let manager;
	let handlers;
	const posts = [];
	const last = command => posts.filter(p => p.command === command).pop();
	const query = async sql => (await manager.executeQueryInDatabase(DB, sql)).recordset;
	// The script the way the editor holds it: with "\n" only.
	const run = script => runScript(manager, DB, script.replace(/\r\n/g, '\n'));
	const failure = () => { const error = posts.find(p => /Error|Failed/.test(p.command)); return error ? JSON.stringify(error) : ''; };

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager({
			getConnection: () => ({ name: 'live', server: live.server, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
			getConnectionPassword: async () => live.password
		});
		await manager.connectWithSaved('live');
		await dropDatabase(manager, DB);
		await manager.executeQuery(`CREATE DATABASE [${DB}]`);
		await runScript(manager, DB, VALUES.map(([type, value], i) => `CREATE TABLE t${i} (id int PRIMARY KEY, v ${type} NULL); INSERT t${i} VALUES (1, ${value}), (2, NULL);`).join('\n'));
	});

	setup(() => {
		posts.length = 0;
		handlers = new DataBrowserHandlers(m => posts.push(m), { connectionManager: manager });
	});

	suiteTeardown(async () => {
		if (!manager) return;
		await dropDatabase(manager, DB);
		await manager.dispose();
	});

	const open = async name => {
		posts.length = 0;
		await handlers.handleOpen(DB, 'dbo', name, 'r');
		assert.ok(last('dataBrowserTable'), failure());
		return last('dataBrowserTable').rows;
	};
	const scriptOf = async (name, updates) => {
		await handlers.handlePreview(DB, 'dbo', name, { updates }, 'p');
		assert.ok(last('dataBrowserPreview'), failure());
		return last('dataBrowserPreview').script;
	};

	VALUES.forEach(([type, value], i) => test(`${type}: ${value.slice(0, 60)}`, async () => {
		const rows = await open(`t${i}`);
		const shown = rows[0].cells[1];
		await run(await scriptOf(`t${i}`, [{ rowId: rows[1].id, cells: [{ column: 'v', value: shown }] }]));
		const bytes = ['xml', 'text'].includes(type) ? 'CONVERT(varbinary(max), CONVERT(nvarchar(max), v))' : 'CONVERT(varbinary(max), v)';
		const [row] = await query(`SELECT (SELECT ${bytes} FROM t${i} WHERE id = 1) AS a, (SELECT ${bytes} FROM t${i} WHERE id = 2) AS b`);
		assert.ok(row.b && row.a.equals(row.b), `${shown}: ${row.a.toString('hex').slice(0, 200)} / ${row.b && row.b.toString('hex').slice(0, 200)}`);
	}));

	test('what the grid shows of a date is found by the search', async () => {
		await runScript(manager, DB, "CREATE TABLE found (id int PRIMARY KEY, d datetime, m money); INSERT found VALUES (1, '20130106 22:54:05', 33.2299);");
		await open('found');
		for (const text of ['2013-01-06', '2013-01-06T22:54', '2013-01-06 22:54', '33.2299']) {
			posts.length = 0;
			await handlers.handlePage(DB, 'dbo', 'found', { search: text, offset: 0 }, 'r');
			assert.strictEqual(last('dataBrowserPage').rows.length, 1, text);
		}
	});

	test('a cell a colleague changed meanwhile is not written over', async () => {
		await runScript(manager, DB, "CREATE TABLE shared (id int PRIMARY KEY, v nvarchar(20)); INSERT shared VALUES (1, N'old');");
		const rows = await open('shared');
		const script = await scriptOf('shared', [{ rowId: rows[0].id, cells: [{ column: 'v', value: 'mine' }] }]);
		await runScript(manager, DB, "UPDATE shared SET v = N'theirs'");
		await assert.rejects(run(script), /changed or deleted by someone else/);
		assert.strictEqual((await query('SELECT v FROM shared'))[0].v, 'theirs');
	});

	test('the period of a versioned table is read-only', async () => {
		await runScript(manager, DB, `CREATE TABLE v (id int PRIMARY KEY, a datetime2 GENERATED ALWAYS AS ROW START NOT NULL, b datetime2 GENERATED ALWAYS AS ROW END NOT NULL, PERIOD FOR SYSTEM_TIME (a, b));`);
		await open('v');
		const columns = JSON.stringify(posts);
		assert.match(columns, /Period of a versioned table/);
	});

	test('a trigger that runs instead of the change is said in the script', async () => {
		await runScript(manager, DB, 'CREATE TABLE guarded (id int PRIMARY KEY, v int NULL);\nINSERT guarded VALUES (1, 1);\nGO\nCREATE TRIGGER [no change] ON guarded INSTEAD OF UPDATE, DELETE AS SELECT @@ROWCOUNT;\nGO\nCREATE TRIGGER off_now ON guarded INSTEAD OF INSERT AS RETURN;\nGO\nDISABLE TRIGGER off_now ON guarded;');
		const rows = await open('guarded');
		const script = await scriptOf('guarded', [{ rowId: rows[0].id, cells: [{ column: 'v', value: '2' }] }]);
		assert.match(script, /-- The trigger no change runs INSTEAD OF the UPDATE: it decides/);
		assert.doesNotMatch(script, /INSTEAD OF the DELETE|off_now/);
		assert.doesNotMatch(await scriptOf('t0', [{ rowId: (await open('t0'))[0].id, cells: [{ column: 'v', value: '1' }] }]), /INSTEAD OF/);
	});

	test('a time zone written as Z is taken', async () => {
		const rows = await open('t9');
		await run(await scriptOf('t9', [{ rowId: rows[0].id, cells: [{ column: 'v', value: '2024-01-31T10:54:37Z' }] }]));
		assert.match((await open('t9'))[0].cells[1], /^2024-01-31T10:54:37(\.0+)?\+00:00$/);
	});
});
