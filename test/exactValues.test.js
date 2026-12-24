const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { exactNumber, parseExactDate, cellValue } = require('../database/exactValues');
const { describeColumn } = require('../database/columnTypes');
const ConnectionManager = require('../database/ConnectionManager');
const TempTableScript = require('../webview/tempTableScript');
const QueryManager = require('../webview/queryManager');

suite('exactValues', () => {
	test('a number up to 15 digits, its text beyond', () => {
		assert.strictEqual(exactNumber('123456789012.345'), 123456789012.345);
		assert.strictEqual(exactNumber('-0.000012'), -0.000012);
		assert.strictEqual(exactNumber('1234567890123456'), '1234567890123456');
		assert.strictEqual(exactNumber('0.1234567890123456'), '0.1234567890123456');
		assert.strictEqual(exactNumber('0.00'), 0);
	});

	test('dates, by type', () => {
		const date = parseExactDate('2024-01-01T10:20:30.1234567Z');
		assert.strictEqual(cellValue(date, 'datetime2(7)'), '2024-01-01 10:20:30.1234567');
		assert.strictEqual(cellValue(date, 'datetime2(4)'), '2024-01-01 10:20:30.1234');
		assert.strictEqual(cellValue(date, 'datetime2(0)'), '2024-01-01 10:20:30');
		assert.strictEqual(cellValue(date, 'datetime'), '2024-01-01 10:20:30.123');
		assert.strictEqual(cellValue(date, 'smalldatetime'), '2024-01-01 10:20:30');
		assert.strictEqual(cellValue(date, 'date'), '2024-01-01');
		assert.strictEqual(cellValue(date, 'time(5)'), '10:20:30.12345');
		assert.strictEqual(cellValue(parseExactDate('2024-01-01T01:20:30.0000001+05:30'), 'datetimeoffset(7)'), '2024-01-01 01:20:30.0000001 +05:30');
		assert.strictEqual(cellValue(parseExactDate('2024-01-01T01:20:30.0000000-00:30'), 'datetimeoffset(0)'), '2024-01-01 01:20:30 -00:30');
		assert.strictEqual(cellValue(new Date('0001-01-01T00:00:00.000Z'), 'datetime2(0)'), '0001-01-01 00:00:00');
	});

	test('a binary is hexadecimal, the rest is left', () => {
		assert.strictEqual(cellValue(Buffer.from([1, 171]), 'varbinary(2)'), '0x01AB');
		assert.deepStrictEqual([cellValue(null, 'int'), cellValue(1.5, 'float'), cellValue('x', 'text'), cellValue(true, 'bit')], [null, 1.5, 'x', true]);
	});
});

// === Live: what is read is what is there, and the temp table script gives it back ===
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md); with the Windows account too when the helper is built.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const HELPER = path.join(__dirname, '..', 'helper', 'SqlWayfarerSspi.exe');
const VALUES = [
	['decimal(38,10)', "'-12345678901234567890.1234567891'", '-12345678901234567890.1234567891'],
	['decimal(38,29)', "'1.00000000000000000000000000001'", '1.00000000000000000000000000001'],
	['decimal(38,0)', "'99999999999999999999999999999999999999'", '99999999999999999999999999999999999999'],
	['numeric(9,2)', "'-4.30'", -4.3], ['decimal(19,4)', "'0'", 0], ['decimal(5,5)', "'-0.00001'", -0.00001],
	['money', "'922337203685477.5807'", '922337203685477.5807'], ['money', "'-922337203685477.5808'", '-922337203685477.5808'], ['money', "'-1.2345'", -1.2345],
	['smallmoney', "'-214748.3648'", -214748.3648],
	['datetime2(7)', "'0001-01-01T00:00:00.0000001'", '0001-01-01 00:00:00.0000001'], ['datetime2(3)', "'9999-12-31T23:59:59.999'", '9999-12-31 23:59:59.999'],
	['datetime', "'1753-01-01T10:20:30.997'", '1753-01-01 10:20:30.997'], ['date', "'0001-01-01'", '0001-01-01'], ['time(7)', "'23:59:59.9999999'", '23:59:59.9999999'],
	['datetimeoffset(7)', "'2024-01-01T01:20:30.1234567+05:30'", '2024-01-01 01:20:30.1234567 +05:30'], ['datetimeoffset(0)', "'2024-01-01T01:20:30-11:00'", '2024-01-01 01:20:30 -11:00'],
	['varbinary(max)', '0x00FF10', '0x00FF10'], ['bigint', '9007199254740993', '9007199254740993']
];

for (const auth of ['sql', 'windows']) {
	suite(`live SQL Server: exact values (${auth})`, function () {
		this.timeout(30000);
		let manager;
		suiteSetup(async function () {
			if (!LIVE_CONFIG || (auth === 'windows' && !fs.existsSync(HELPER))) return this.skip();
			const live = JSON.parse(LIVE_CONFIG);
			manager = new ConnectionManager({
				getConnection: () => ({ name: 'live', server: live.server, authType: auth, username: auth === 'sql' ? live.user : '', database: 'master', encrypt: false, trustServerCertificate: true }),
				getConnectionPassword: async () => (auth === 'sql' ? live.password : '')
			}, null, HELPER);
			try { await manager.connectWithSaved('live'); } catch (error) {
				manager = null;
				if (auth === 'windows') return this.skip(); // this account has no access to the server
				throw error;
			}
		});
		suiteTeardown(async () => { if (manager) await manager.dispose(); });

		test('every value is read as it is, and its temp table has the same', async () => {
			const names = VALUES.map((v, i) => `c${i}`);
			const connection = await manager.acquireConnection();
			try {
				const select = `SELECT ${VALUES.map(([type, literal], i) => `CONVERT(${type}, ${literal}) AS c${i}`).join(', ')}`;
				const read = async sql => {
					const { recordset } = await connection.createRequest().batch(sql);
					const types = names.map((name, i) => ({ ...describeColumn({ ...recordset.columns[name], type: VALUES[i][0].replace(/\(.*/, '') }), sql: VALUES[i][0] }));
					return { types, values: names.map((name, i) => cellValue(recordset[0][name], types[i].sql)) };
				};
				const { types, values } = await read(select);
				assert.deepStrictEqual(values, VALUES.map(v => v[2]));
				const row = Object.fromEntries(names.map((name, i) => [name, values[i]]));
				const script = TempTableScript.build({ columns: names, types, rows: [row], totalRows: 1 }).split('\nGO\n');
				for (const batch of script.slice(0, 2)) await connection.createRequest().batch(batch);
				assert.deepStrictEqual((await read('SELECT * FROM #Results')).values, values);
				const { recordset } = await connection.createRequest().batch(`${select} EXCEPT SELECT * FROM #Results`);
				assert.strictEqual(recordset.length, 0);
			} finally {
				connection.release();
			}
		});

		test('geography and hierarchyid do not stop the reading', async () => {
			const { recordset } = await manager.executeQuery("SELECT CAST('/1/2/' AS hierarchyid) AS h, geography::Point(46, 7, 4326) AS g, 1 AS last");
			assert.strictEqual(recordset[0].last, 1);
			if (auth === 'windows') assert.ok(Buffer.isBuffer(recordset[0].h) && Buffer.isBuffer(recordset[0].g));
		});
	});
}

suite('the values of the grid, in the formats of the exports', () => {
	const types = [{ sql: 'decimal(9,2)', kind: 'number' }, { sql: 'datetime', kind: 'datetime' }, { sql: 'datetimeoffset(0)', kind: 'datetimeoffset' }, { sql: 'date', kind: 'date' }, { sql: 'nvarchar(max)', kind: 'string' }];
	const set = { columns: ['n', 'd', 'o', 'day', '__proto__'], types, rows: [Object.fromEntries([['n', -4.3], ['d', '2006-08-11 10:54:00.000'], ['o', '2024-01-01 01:20:30 +05:30'], ['day', '2006-08-11'], ['__proto__', '=1+1']])] };

	test('CSV: a negative number is a number, a formula is text', () => {
		assert.strictEqual(QueryManager.toDelimited(set, ';').split('\r\n')[1], "-4.3;2006-08-11 10:54:00.000;2024-01-01 01:20:30 +05:30;2006-08-11;'=1+1");
		for (const value of ['-3', '-1e5', '-1,5']) assert.ok(!QueryManager.toDelimited({ columns: ['a'], rows: [{ a: value }] }, ';').includes("'"), value);
		for (const value of ['-1+cmd', '=2', '@x', '+a', '-']) assert.ok(QueryManager.toDelimited({ columns: ['a'], rows: [{ a: value }] }, ';').includes("'"), value);
	});

	test('JSON and XML have ISO 8601, without a time zone that nobody said', () => {
		const json = QueryManager.toJson(set);
		assert.ok(json.includes('"d": "2006-08-11T10:54:00.000"') && json.includes('"o": "2024-01-01T01:20:30+05:30"') && json.includes('"__proto__": "=1+1"'), json);
		assert.ok(QueryManager.toXml(set).includes('>2006-08-11T10:54:00.000<'));
	});

	test('Excel: a date is a date', () => {
		const xml = QueryManager.toExcelXml(set);
		assert.ok(xml.includes('<Cell ss:StyleID="datetime"><Data ss:Type="DateTime">2006-08-11T10:54:00.000</Data></Cell>'), xml);
		assert.ok(xml.includes('<Cell ss:StyleID="date"><Data ss:Type="DateTime">2006-08-11T00:00:00.000</Data></Cell>'), xml);
		assert.ok(xml.includes('ss:Format="yyyy\\-mm\\-dd\\ hh:mm:ss"'));
		const old = QueryManager.toExcelXml({ columns: ['d'], types: [types[3]], rows: [{ d: '1753-01-01' }] });
		assert.ok(old.includes('<Data ss:Type="String">1753-01-01</Data>'), old);
	});

	test('sorting: words in the order of the language, instants whatever their offset', () => {
		const words = ['zoo', 'Été', 'Zoo', 'eta', 'école'].sort((a, b) => QueryManager.compareValues(a, b, types[4]));
		assert.deepStrictEqual(words, ['école', 'eta', 'Été', 'zoo', 'Zoo']);
		assert.strictEqual(QueryManager.compareValues('2024-01-01 10:00:00 +05:30', '2024-01-01 06:00:00 +00:00', types[2]), -1);
	});

	test('the JSON of a cell keeps its numbers', () => {
		const text = '{"a":12345678901234567890,"b":[1.10,{"c":"x, \\"y\\": {"}],"d":{},"e":[ ]}';
		assert.strictEqual(QueryManager.prettifyCellValue(text), '{\n  "a": 12345678901234567890,\n  "b": [\n    1.10,\n    {\n      "c": "x, \\"y\\": {"\n    }\n  ],\n  "d": {},\n  "e": []\n}');
		assert.strictEqual(QueryManager.prettifyCellValue('{not json'), '{not json');
	});
});
