const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const { readSchemaModel } = require('../database/schemaCatalog');
const { diffModels } = require('../database/schemaDiff');
const { buildMigrationScript } = require('../database/migrationScript');
const { applyScript } = require('../database/migrationApply');
const { dropDatabase, runScript } = require('./support/schemaFixture');

// === Live: one small database per hard case of a migration ===
//
// Each case is the schema a database is in, the schema it has to reach, and what
// is looked at afterwards. The script of the comparison is applied to a database in the
// first state: it must run without an error, reach the second, and change
// nothing when it is run again. Opt-in through SQLWAYFARER_TEST_SQL.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const WORKERS = 4;

// { name, from, to, data (run on the first after its schema), check (a query of one row), expect, left (what stays different), skipped }
const CASES = [
	{
		name: 'a sequence whose START changed keeps its counter when it is already past it',
		from: 'CREATE SEQUENCE s AS int START WITH 1;\nGO\nDECLARE @i int = 0, @n int; WHILE @i < 1500 BEGIN SET @n = NEXT VALUE FOR s; SET @i += 1 END',
		to: 'CREATE SEQUENCE s AS int START WITH 1000;',
		left: ['sequence:dbo.s'],
		check: 'SELECT NEXT VALUE FOR dbo.s AS v', expect: { v: 1501 }
	},
	{
		name: 'a sequence whose START is ahead of its counter moves to it',
		from: 'CREATE SEQUENCE s AS int START WITH 1;', to: 'CREATE SEQUENCE s AS int START WITH 1000;',
		check: 'SELECT NEXT VALUE FOR dbo.s AS v', expect: { v: 1000 }
	},
	{
		name: 'a sequence of another type goes on after its last number',
		from: 'CREATE SEQUENCE s AS int START WITH 1;\nGO\nDECLARE @i int = 0, @n int; WHILE @i < 20 BEGIN SET @n = NEXT VALUE FOR s; SET @i += 1 END',
		to: 'CREATE SEQUENCE s AS bigint START WITH 1;',
		left: ['sequence:dbo.s'],
		check: 'SELECT CONVERT(int, NEXT VALUE FOR dbo.s) AS v', expect: { v: 21 }
	},
	{
		name: 'a sequence that counts down does not go back up',
		from: 'CREATE SEQUENCE s AS int START WITH -1 INCREMENT BY -1;\nGO\nDECLARE @i int = 0, @n int; WHILE @i < 20 BEGIN SET @n = NEXT VALUE FOR s; SET @i += 1 END',
		to: 'CREATE SEQUENCE s AS int START WITH -10 INCREMENT BY -1;',
		left: ['sequence:dbo.s'],
		check: 'SELECT NEXT VALUE FOR dbo.s AS v', expect: { v: -21 }
	},
	{
		name: 'modules renamed by sp_rename are created under the name they have, and leave the others alone',
		from: 'CREATE PROC Price AS SELECT 1 AS v;\nGO\nCREATE TABLE T(a int);\nGO\nCREATE TRIGGER tr ON T AFTER INSERT AS RETURN',
		to: "CREATE PROC Price AS SELECT 1 AS v;\nGO\nEXEC sp_rename 'Price', 'Price_OLD';\nGO\nCREATE PROC Price AS SELECT 2 AS v;\nGO\nCREATE TABLE T(a int);\nGO\nCREATE TABLE T2(a int);\nGO\nCREATE TRIGGER tr2 ON T2 AFTER INSERT AS RETURN;\nGO\nEXEC sp_rename 'T2', 'T3';\nGO\nCREATE TRIGGER tr ON T AFTER INSERT AS RETURN",
		check: "SELECT CASE WHEN OBJECT_DEFINITION(OBJECT_ID('Price')) LIKE '%SELECT 2%' THEN 2 END AS price, CASE WHEN OBJECT_DEFINITION(OBJECT_ID('Price_OLD')) LIKE '%SELECT 1%' THEN 1 END AS old", expect: { price: 2, old: 1 }
	}
];

suite('live SQL Server: the hard cases of a migration', function () {
	this.timeout(300000);
	let manager;
	const results = new Map();
	const databases = Array.from({ length: WORKERS }, (_, i) => [`WayfarerMigCase${i}A`, `WayfarerMigCase${i}B`]);

	async function fresh(database, script) {
		await dropDatabase(manager, database);
		await manager.executeQuery(`CREATE DATABASE [${database}]`);
		if (script) await runScript(manager, database, script);
	}

	async function play({ from, to, data, check }, [target, wanted]) {
		await Promise.all([fresh(target, from), fresh(wanted, to)]);
		if (data) await runScript(manager, target, data);
		const [before, after] = [await readSchemaModel(manager, target), await readSchemaModel(manager, wanted)];
		const diff = diffModels(before, after);
		const built = buildMigrationScript(diff, { allowDestructive: true, models: { reference: before, current: after } });
		const run = await applyScript(manager, target, built.script);
		const reached = await readSchemaModel(manager, target);
		const again = await applyScript(manager, target, built.script);
		return {
			script: built.script, warnings: built.warnings, skipped: built.skipped.map(s => s.op),
			errors: run.errors.map(e => e.message), left: diffModels(reached, after).changes.map(c => `${c.kind}:${c.name}`),
			errorsAgain: again.errors.map(e => e.message), stable: diffModels(reached, await readSchemaModel(manager, target)).identical,
			row: check ? (await manager.executeQueryInDatabase(target, check)).recordset[0] : null
		};
	}

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager({
			getConnection: () => ({ name: 'live', server: live.server, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
			getConnectionPassword: async () => live.password
		});
		await manager.connectWithSaved('live');
		const wanted = process.env.MIGRATION_CASE ? CASES.filter(c => c.name.includes(process.env.MIGRATION_CASE)) : CASES;
		const waiting = [...wanted];
		await Promise.all(databases.map(async pair => {
			while (waiting.length > 0) {
				const next = waiting.shift();
				results.set(next.name, await play(next, pair).catch(error => ({ failed: error })));
			}
		}));
	});
	suiteTeardown(async () => {
		if (!manager) return;
		for (const db of databases.flat()) { try { await dropDatabase(manager, db); } catch { /* ignore */ } }
		await manager.dispose();
	});

	for (const item of CASES) {
		test(item.name, function () {
			const result = results.get(item.name);
			if (!result) return this.skip();
			if (result.failed) throw result.failed;
			const said = `\n${result.script}`;
			assert.deepStrictEqual(result.errors, [], said);
			assert.deepStrictEqual(result.errorsAgain, [], `run again${said}`);
			assert.deepStrictEqual(result.left, item.left || [], said);
			assert.strictEqual(result.stable, true, `the second run changed something${said}`);
			assert.deepStrictEqual(result.skipped, item.skipped || [], said);
			if (item.expect) for (const [key, value] of Object.entries(item.expect)) assert.strictEqual(result.row[key], value, `${key}${said}`);
			if (item.warns) assert.ok(result.warnings.some(w => item.warns.test(w)), result.warnings.join('\n'));
		});
	}
});
