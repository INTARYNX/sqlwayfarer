const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const AgentHandlers = require('../panels/handlers/AgentHandlers');
const { AGENT_GROUPS } = require('../webview/agentCatalog');
const { validateAgentParams } = require('../webview/agentManager');
const { draftFrom, draftToDesign, changeSteps, moveStep } = require('../webview/agentJobEditor');
const { LiveTab, liveStorage } = require('./support/liveTabs');

// === Live: the job editor writes what is on its screen ======================
// Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md). A job is read, changed like the page does it,
// its script is run, and the job read again is the one that was on screen.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const P = 'WayfarerEditor';

// Always the same edits: a failure can be looked at again.
function randomFrom(seed) {
	let state = seed;
	return count => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return Math.floor(state / 65536) % count;
	};
}

suite('live SQL Server: the job editor', function () {
	this.timeout(120000);
	let manager;
	let tab;

	const cleanup = () => tab.query(`DECLARE @j uniqueidentifier, @s int;
		WHILE EXISTS (SELECT 1 FROM msdb.dbo.sysjobs WHERE name LIKE '${P}%') BEGIN SELECT TOP (1) @j = job_id FROM msdb.dbo.sysjobs WHERE name LIKE '${P}%'; EXEC msdb.dbo.sp_delete_job @job_id = @j; END;
		WHILE EXISTS (SELECT 1 FROM msdb.dbo.sysschedules WHERE name LIKE '${P}%') BEGIN SELECT TOP (1) @s = schedule_id FROM msdb.dbo.sysschedules WHERE name LIKE '${P}%'; EXEC msdb.dbo.sp_delete_schedule @schedule_id = @s, @force_delete = 1; END;`);

	const read = async name => {
		tab.posts.length = 0;
		await tab.handlers.handleOptions(null, [{ key: 'k', kind: 'jobDefinition', tableName: name }], 1);
		const answer = tab.posts[0].results.k;
		assert.ok(!answer.error, answer.error);
		return draftFrom(answer.definition);
	};
	const scriptOf = async draft => {
		tab.posts.length = 0;
		await tab.handlers.handleScript('JOB22', null, { jobName: draft.original, design: draftToDesign(draft) });
		return tab.posts[0];
	};
	const save = async draft => {
		const answer = await scriptOf(draft);
		assert.strictEqual(answer.command, 'scriptGenerated', answer.message);
		await tab.execute(answer.script);
		return answer.script;
	};
	// What a user sees of a job, whatever the keys of its steps.
	const picture = draft => {
		const design = draftToDesign(draft);
		return {
			job: design.job, startStep: design.startStep,
			steps: design.steps.map(({ key: _key, originalId: _id, ...step }) => step), // eslint-disable-line no-unused-vars
			schedules: draft.schedules.map(item => item.values.scheduleName).sort()
		};
	};
	const step = (key, name, extra) => ({ key, originalId: null, stepName: name, subsystem: 'TSQL', databaseName: 'master', command: `SELECT '${name}';`, onSuccessAction: '3', onSuccessStep: '', onFailAction: '2', onFailStep: '', retryAttempts: '0', retryInterval: '0', outputFile: '', proxyName: '', ...extra });
	const schedule = (name, extra) => ({ scheduleName: name, enabled: '1', freqType: '4', freqInterval: '1', freqSubdayType: '1', activeStart: '2026-01-01 02:00:00', activeEnd: '', ...extra });

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager(liveStorage(live));
		await manager.connectWithSaved('live');
		tab = new LiveTab({
			prefix: 'agent', catalog: AGENT_GROUPS, live, validate: validateAgentParams,
			createHandlers: post => new AgentHandlers(post, { connectionManager: manager, databaseService: new DatabaseService(manager) })
		});
		await tab.open();
		await cleanup();
	});
	suiteTeardown(async () => {
		if (tab) { try { await cleanup(); } finally { await tab.close(); } }
		if (manager) await manager.dispose();
	});

	test('a new job, with its steps and its schedules', async () => {
		const draft = draftFrom(null);
		draft.job = { jobName: `${P} it's new`, enabled: '1', description: 'two\nlines' };
		draft.steps = [step('a', "Step o'ne"), step('b', 'Check', { onSuccessAction: '4', onSuccessStep: 'd', onFailAction: '4', onFailStep: 'c' }), step('c', 'Repair', { command: "PRINT N'x';\n\n  SELECT 1;\n", onSuccessAction: '4', onSuccessStep: 'b' }), step('d', 'End', { onSuccessAction: '1', retryAttempts: '3', retryInterval: '5' })];
		draft.startKey = 'b';
		draft.schedules = [{ key: 'x', values: schedule(`${P} nightly`) }, { key: 'y', values: schedule(`${P} day`, { freqType: '8', freqInterval: '62', freqRecurrenceFactor: '1', freqSubdayType: '4', freqSubdayInterval: '15', activeStart: '2026-01-01 08:00:00', dayEnd: '18:00' }) }];
		await save(draft);
		const saved = await read(draft.job.jobName);
		const expected = picture(draft);
		const got = picture(saved);
		assert.deepStrictEqual(got.steps, expected.steps);
		assert.strictEqual(got.startStep, 2);
		assert.deepStrictEqual(got.schedules, expected.schedules);
		assert.strictEqual(got.job.description, 'two\nlines');
		const day = saved.schedules.find(item => item.values.scheduleName === `${P} day`).values;
		assert.deepStrictEqual([day.activeEnd, day.dayEnd, day.freqSubdayInterval], ['', '18:00:00', '15']);
		assert.match((await scriptOf(saved)).message, /Nothing was changed/);
	});

	test('the copy of a job starts at the same step', async () => {
		await tab.run('JOB6', { jobName: `${P} it's new`, newJobName: `${P} copy` });
		assert.strictEqual(draftToDesign(await read(`${P} copy`)).startStep, 2);
	});

	test('only what changed is in the script', async () => {
		const draft = await read(`${P} it's new`);
		draft.steps[0].command = 'SELECT 42;';
		const script = await save(draft);
		assert.match(script, /sp_update_jobstep\n {4}@job_name = [^\n]+\n {4}@step_id = 1,\n {4}@command = N'SELECT 42;';/);
		assert.strictEqual((script.match(/^EXEC /gm) || []).length, 1);
	});

	test('a value is emptied, the job renamed, a schedule changed, detached and attached', async () => {
		let draft = await read(`${P} it's new`);
		Object.assign(draft.steps[0], { outputFile: 'C:\\Logs\\out.txt' });
		await save(draft);
		draft = await read(`${P} it's new`);
		assert.strictEqual(draft.steps[0].outputFile, 'C:\\Logs\\out.txt');
		Object.assign(draft.steps[0], { outputFile: '', databaseName: 'msdb' });
		Object.assign(draft.job, { jobName: `${P} renamed`, description: '', enabled: '0', categoryName: 'Data Collector' });
		draft.schedules = draft.schedules.filter(item => item.values.scheduleName !== `${P} nightly`);
		Object.assign(draft.schedules[0].values, { scheduleName: `${P} morning`, dayEnd: '12:30' });
		await save(draft);
		draft = await read(`${P} renamed`);
		assert.deepStrictEqual([draft.steps[0].outputFile, draft.steps[0].databaseName, draft.job.description, draft.job.enabled, draft.job.categoryName], ['', 'msdb', '', '0', 'Data Collector']);
		assert.deepStrictEqual(draft.schedules.map(item => [item.values.scheduleName, item.values.dayEnd]), [[`${P} morning`, '12:30:00']]);
		draft.schedules.push({ key: 'z', attach: true, values: { scheduleName: `${P} nightly` } });
		await save(draft);
		assert.strictEqual((await read(`${P} renamed`)).schedules.length, 2);
	});

	test('steps are added, moved, changed and deleted in any order', async () => {
		const name = `${P} random`;
		const draft = draftFrom(null);
		draft.job = { jobName: name, enabled: '1' };
		draft.steps = ['a', 'b', 'c', 'd', 'e'].map(key => step(key, key));
		draft.steps[4].onSuccessAction = '1';
		draft.startKey = 'a';
		await save(draft);
		// A property the page does not show follows its step.
		await tab.query(`EXEC msdb.dbo.sp_update_jobstep @job_name = '${name}', @step_id = 3, @flags = 4`);
		const random = randomFrom(7);
		for (let round = 0; round < 25; round++) {
			const next = await read(name);
			for (let edit = 0; edit < 1 + random(4); edit++) {
				const { steps } = next;
				const at = random(steps.length);
				const kind = random(5);
				if (kind === 0) next.steps = changeSteps(steps, list => { list.splice(random(list.length + 1), 0, step(`n${round}${edit}`, `new ${round}.${edit}`)); return list; });
				if (kind === 1 && steps.length > 2 && steps[at].stepName !== 'c') next.steps = changeSteps(steps, list => list.filter((_step, index) => index !== at));
				if (kind === 2) next.steps = moveStep(steps, at, random(steps.length));
				if (kind === 3 && steps.length > 1) Object.assign(steps[at], { onFailAction: '4', onFailStep: steps[(at + 1 + random(steps.length - 1)) % steps.length].key });
				if (kind === 4) Object.assign(steps[at], { command: `SELECT ${round};`, retryAttempts: String(random(3)) });
			}
			// The page asks for the step to go to when the one that was chosen is gone.
			for (const item of next.steps) for (const side of ['Success', 'Fail']) if (item[`on${side}Action`] === '4' && !item[`on${side}Step`]) item[`on${side}Action`] = '2';
			next.startKey = next.steps[random(next.steps.length)].key;
			const wanted = picture(next);
			const answer = await scriptOf(next);
			if (answer.command === 'agentError') {
				assert.match(answer.message, /Nothing was changed/, `round ${round}`);
				continue;
			}
			await tab.execute(answer.script);
			assert.deepStrictEqual(picture(await read(name)), wanted, `round ${round}\n${answer.script}`);
		}
		const [flags] = await tab.query(`SELECT s.flags FROM msdb.dbo.sysjobsteps s JOIN msdb.dbo.sysjobs j ON j.job_id = s.job_id WHERE j.name = '${name}' AND s.step_name = 'c'`);
		assert.strictEqual(flags.flags, 4);
	});

	test('a script that fails leaves the job as it was', async () => {
		const name = `${P} random`;
		const draft = await read(name);
		const before = picture(draft);
		draft.steps = changeSteps(draft.steps, list => list.slice(1));
		for (const item of draft.steps) Object.assign(item, { onSuccessAction: '1', onFailAction: '2' });
		draft.startKey = draft.steps[0].key;
		draft.job.jobName = `${P} renamed`; // already taken
		const answer = await scriptOf(draft);
		await assert.rejects(tab.execute(answer.script));
		assert.deepStrictEqual(picture(await read(name)), before);
	});
});
