const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const { QuerySession } = require('../database/QuerySession');
const { liveStorage } = require('./support/liveTabs');

// === Live: a transaction that goes with its connection ===
//
// The server ends the session of a query tab: the next run opens another one, and what was open is
// said to be lost. Opt-in through SQLWAYFARER_TEST_SQL.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;

suite('live SQL Server: a transaction that is lost', function () {
	this.timeout(30000);
	let manager;
	let other;

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const open = async () => { const one = new ConnectionManager(liveStorage(JSON.parse(LIVE_CONFIG))); await one.connectWithSaved('live'); return one; };
		[manager, other] = [await open(), await open()];
	});
	suiteTeardown(async () => { for (const one of [manager, other]) if (one) await one.dispose(); });

	test('the session is ended by the server', async () => {
		const session = new QuerySession(manager);
		const run = async text => (await session.get()).createRequest().batch(text);
		const id = (await run('BEGIN TRANSACTION; SELECT @@SPID AS id')).recordset[0].id;
		assert.strictEqual(await session.transactionCount(), 1);
		await other.executeQuery(`KILL ${Number(id)}`);
		await assert.rejects(run('SELECT 1 AS one'));
		assert.strictEqual(await session.transactionCount(), 0);
		assert.strictEqual(session.takeLost(), true);
		assert.strictEqual((await run('SELECT 1 AS one')).recordset[0].one, 1);
		await session.transactionCount();
		assert.strictEqual(session.takeLost(), false);
		await session.dispose();
	});
});
