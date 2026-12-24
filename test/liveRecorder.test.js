// What an application sends, recorded on a real server. Opt-in: SQLWAYFARER_TEST_SQL (see AGENTS.md).
const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
const ConnectionManager = require('../database/ConnectionManager');
const Recorder = require('../database/Recorder');
const { liveStorage } = require('./support/liveTabs');

const APP = "Wayfarer]Recorded' App";

// The application runs in a process of its own: the recorder leaves out what comes from its own.
const APPLICATION = `
	const sql = require(process.argv[1]);
	(async () => {
		const pool = await new sql.ConnectionPool({ ...JSON.parse(process.env.SQLWAYFARER_TEST_SQL), pool: { max: 1 } , options: { encrypt: false, trustServerCertificate: true, appName: process.argv[2] } }).connect();
		await pool.request().batch('CREATE PROC #get @id int AS SELECT @id AS id; IF @id = 3 SELECT 1 / 0;');
		for (const id of [1, 2, 3]) await pool.request().input('id', id).execute('#get').catch(() => {});
		await pool.request().input('name', "l'été").query('SELECT @name AS name');
		const prepared = new sql.PreparedStatement(pool); prepared.input('n', sql.Int);
		await prepared.prepare('SELECT @n AS n'); await prepared.execute({ n: 4 }); await prepared.execute({ n: 5 }); await prepared.unprepare();
		await pool.request().batch("SELECT N'日本 ]]> <&' AS x");
		if (process.argv[3]) { const until = Date.now() + Number(process.argv[3]); let i = 0; while (Date.now() < until) await pool.request().input('i', i++).query('SELECT @i AS i'); }
		await pool.close();
	})().catch(e => { console.error(e.message); process.exit(1); });`;
const application = (ms = '') => new Promise((resolve, reject) => {
	const child = spawn(process.execPath, ['-e', APPLICATION, require.resolve('mssql'), APP, String(ms)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'pipe'] });
	let errors = '';
	child.stderr.on('data', data => { errors += data; });
	child.on('error', reject);
	child.on('close', code => (code ? reject(new Error(errors)) : resolve()));
});

suite(`live SQL Server: a recording (${path.basename(__filename)})`, function () {
	this.timeout(60000);
	let manager, recorder;
	const sessions = async () => (await manager.executeQuery("SELECT name FROM sys.server_event_sessions WHERE name LIKE 'SQL Wayfarer Recorder %'")).recordset.map(r => r.name);

	suiteSetup(async function () {
		if (!process.env.SQLWAYFARER_TEST_SQL) return this.skip();
		manager = new ConnectionManager(liveStorage(JSON.parse(process.env.SQLWAYFARER_TEST_SQL)));
		await manager.connectWithSaved('live');
		recorder = new Recorder(manager);
	});
	suiteTeardown(async () => {
		if (!manager) return;
		if (recorder.recording) await recorder.stop({ last: false });
		await manager.dispose();
	});

	test('the calls of the application, with their values, their errors and nothing of ours', async () => {
		const before = await sessions();
		await recorder.start({ application: APP });
		const [name] = (await sessions()).filter(n => !before.includes(n));
		assert.ok(name);
		assert.ok(!(await recorder.state()).leftovers.some(l => l.name === name), 'ours is not a leftover');
		await application();
		const { rows, groups, lost } = await recorder.stop();
		assert.ok(!(await sessions()).includes(name), 'nothing is left on the server');
		assert.strictEqual(lost, 0);
		assert.ok(rows.every(r => r.application === APP && r.type === 'call' && r.at >= 0 && r.at < 30000));
		const group = label => groups.find(g => g.label === label);
		const calls = label => rows.filter(r => r.group === group(label).id);
		assert.deepStrictEqual(calls('#get').map(r => [r.text, r.result]), [['exec #get @id=1', 'ok'], ['exec #get @id=2', 'ok'], ['exec #get @id=3', 'error']]);
		assert.strictEqual(calls('#get')[2].errors[0].number, 8134);
		assert.deepStrictEqual(calls('SELECT @name AS name').map(r => r.text), ["DECLARE @name nvarchar(5) = N'l''été';\n\nSELECT @name AS name"]);
		assert.deepStrictEqual(calls('SELECT @n AS n').filter(r => !r.chatter).map(r => r.text), ['DECLARE @n int = 4;\n\nSELECT @n AS n', 'DECLARE @n int = 5;\n\nSELECT @n AS n']);
		assert.deepStrictEqual(calls('SELECT ? AS x').map(r => r.text), ["SELECT N'日本 ]]> <&' AS x"]);
		for (const { text } of rows.filter(r => /^DECLARE/.test(r.text))) await manager.executeQuery(text);
	});

	test('the statements, with their procedure', async () => {
		await recorder.start({ application: '%Recorded%' }, { statements: true });
		await application();
		const { rows, groups } = await recorder.stop();
		const inside = groups.filter(g => g.kind === 'statement' && g.name === '#get');
		// The one that fails (1 / 0) has no end, so no event: its error is on the call.
		assert.deepStrictEqual(inside.map(g => g.label).sort(), ['IF @id = ?', 'SELECT @id AS id']);
		assert.strictEqual(rows.filter(r => r.group === inside.find(g => g.label === 'SELECT @id AS id').id).length, 3);
	});

	test('a flood of statements does not take the errors of the calls with it', async () => {
		const before = await sessions();
		await recorder.start({ application: APP }, { statements: true });
		assert.strictEqual((await sessions()).filter(n => !before.includes(n)).length, 2);
		const run = spawn(process.execPath, ['-e', `const sql = require(process.argv[1]); (async () => {
			const pool = await new sql.ConnectionPool({ ...JSON.parse(process.env.SQLWAYFARER_TEST_SQL), pool: { max: 1 }, options: { encrypt: false, trustServerCertificate: true, appName: process.argv[2] } }).connect();
			await pool.request().batch('DECLARE @x int = 1 / 0;').catch(() => {});
			await pool.request().batch('SET NOCOUNT ON; DECLARE @i int = 0; WHILE @i < 40000 SET @i += 1;');
			await pool.close(); })();`, require.resolve('mssql'), APP], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore' });
		await new Promise(resolve => run.on('close', resolve));
		const { rows, lost, lostStatements } = await recorder.stop();
		const calls = rows.filter(row => row.type === 'call');
		assert.ok(lostStatements > 0 && lost === lostStatements, `${lost} lost, ${lostStatements} of them statements`);
		assert.deepStrictEqual(calls.filter(row => /1 \/ 0/.test(row.text)).map(row => [row.result, row.errors.length && row.errors[0].number]), [['error', 8134]]);
		assert.deepStrictEqual(await sessions(), before);
	});

	test('a flood of calls is followed, and what is lost is counted', async () => {
		await recorder.start({ application: APP });
		const over = application(3000);
		let count = 0, running = true, lost = 0;
		over.finally(() => { running = false; }).catch(() => {});
		while (running) { const read = await recorder.read(); count += read.fresh; lost = read.lost; await new Promise(resolve => setTimeout(resolve, read.fresh > 300 ? 150 : 1000)); }
		await over;
		const rest = await recorder.stop();
		count += rest.fresh; lost = rest.lost;
		console.log(`      ${count} events read, ${lost} lost`);
		assert.ok(count > 500 && lost < count * 0.25);
	});

	test('who is connected; a session left behind is found, and removed', async () => {
		const name = 'SQL Wayfarer Recorder left]over';
		await manager.executeQuery(Recorder.script(name, { application: APP }));
		const state = await recorder.state();
		assert.ok(state.supported && state.allowed && Array.isArray(state.people));
		assert.ok(state.leftovers.some(l => l.name === name));
		await recorder.remove(name);
		assert.ok(!(await sessions()).includes(name));
	});

	test('a session dropped by somebody else ends the recording', async () => {
		const before = await sessions();
		await recorder.start({ application: APP });
		await recorder.remove((await sessions()).find(n => !before.includes(n)));
		assert.strictEqual(await recorder.read(), null);
		await recorder.stop({ last: false });
	});
});
