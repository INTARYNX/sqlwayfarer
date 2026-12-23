const assert = require('assert');
const { buildJobScript, jobDefinition, stepsThatStay } = require('../database/agentJobEditor');
const { draftFrom, draftToDesign, changeSteps, moveStep, stepWarnings, stepFlow } = require('../webview/agentJobEditor');
const { buildAgentScript } = require('../database/agentScripts');
const { readers } = require('../database/agentCurrent');

// What the scripts do on a server is checked in test/liveAgentJobEditor.test.js.
const step = (key, onSuccessAction, extra) => ({ key, stepName: key, subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', onSuccessAction, onSuccessStep: '', onFailAction: '2', onFailStep: '', retryAttempts: '0', retryInterval: '0', outputFile: '', proxyName: '', ...extra });
const line = () => [step('a', '3'), step('b', '3'), step('c', '1')];
const context = () => ({
	job: { job_name: 'Load', enabled: 1, description: ' as it is ', start_step_id: 1, category_name: 'C', owner_login_name: 'sa', notify_level_eventlog: 0, notify_level_email: 0, notify_level_netsend: 0, notify_level_page: 0, delete_level: 0 },
	steps: ['a', 'b', 'c'].map((name, index) => ({
		step_id: index + 1, step_name: name, subsystem: 'TSQL', command: 'SELECT 1;  \n', flags: index === 1 ? 4 : 0, cmdexec_success_code: 0, os_run_priority: 0, database_user_name: null,
		on_success_action: index === 2 ? 1 : 3, on_success_step_id: 0, on_fail_action: 2, on_fail_step_id: 0, database_name: 'master', retry_attempts: 0, retry_interval: 0, output_file_name: null, proxy_name: null
	})),
	schedules: [{
		schedule_id: 9, schedule_name: 'Day', enabled: 1, freq_type: 4, freq_interval: 1, freq_subday_type: 4, freq_subday_interval: 15, freq_relative_interval: 0, freq_recurrence_factor: 0,
		active_start_date: 20260101, active_end_date: 99991231, active_start_time: 80000, active_end_time: 180000, owner_login_name: 'sa', job_count: 3, next_run_date: 20261224, next_run_time: 80000
	}]
});
const read = () => draftFrom(jobDefinition(context()));
const scriptOf = draft => buildJobScript(draftToDesign(draft), context());

suite('the steps of the job editor', () => {
	test('steps that follow each other still do when one is added, moved or deleted', () => {
		const actions = steps => steps.map(item => item.key + item.onSuccessAction).join(' ');
		assert.strictEqual(actions(changeSteps(line(), list => [...list, step('d', '1')])), 'a3 b3 c3 d1');
		assert.strictEqual(actions(moveStep(line(), 2, 0)), 'c3 a3 b1');
		assert.strictEqual(actions(changeSteps(line(), list => list.slice(0, 2))), 'a3 b1');
		assert.strictEqual(moveStep(line(), 0, -1).length, 3);
		// A job with a flow of its own keeps it.
		assert.strictEqual(actions(moveStep([step('a', '1'), step('b', '1')], 0, 1)), 'b1 a1');
	});

	test('"go to step" follows its step, and is asked again when that step is deleted', () => {
		const steps = [step('a', '4', { onSuccessStep: 'c' }), step('b', '1'), step('c', '1')];
		assert.strictEqual(stepFlow(steps, 0), 'then step 3, on failure the job fails');
		assert.strictEqual(stepFlow(moveStep(steps, 2, 1), 0), 'then step 2, on failure the job fails');
		assert.strictEqual(stepFlow(changeSteps(steps, list => list.slice(0, 2)), 0), 'then a step to choose, on failure the job fails');
	});

	test('it says which steps are never reached and which one goes nowhere', () => {
		assert.strictEqual(stepWarnings(line(), 'a').size, 0);
		assert.deepStrictEqual([...stepWarnings([step('a', '1'), step('b', '3')], 'a').keys()], ['b']);
		assert.match(stepWarnings([step('a', '3'), step('b', '3')], 'a').get('b'), /last one/);
		assert.deepStrictEqual([...stepWarnings(line(), 'b').keys()], ['a']);
		assert.strictEqual(stepWarnings([step('a', '1', { onFailAction: '4', onFailStep: 'c' }), step('b', '1'), step('c', '4', { onSuccessStep: 'a' })], 'a').size, 1);
	});

	test('the steps that keep their place are the longest run still in order', () => {
		assert.deepStrictEqual([...stepsThatStay([3, 1, 2])], [1, 2]);
		assert.deepStrictEqual([...stepsThatStay([1, null, 2])], [0, 2]);
		assert.deepStrictEqual([...stepsThatStay([null, null])], []);
	});
});

suite('the script of the job editor', () => {
	test('a job that was not changed has no script, spaces and all', () => {
		assert.throws(() => scriptOf(read()), /Nothing was changed/);
	});

	test('the end of the lines, that a page writes its own way, is not a change', () => {
		const server = context();
		server.steps[0].command = 'SELECT 1;\r\nSELECT 2;';
		const draft = draftFrom(jobDefinition(server));
		draft.steps[0].command = 'SELECT 1;\nSELECT 2;';
		draft.steps[0].stepName = 'renamed';
		const script = buildJobScript(draftToDesign(draft), server);
		assert.ok(script.includes("@step_name = N'renamed'") && !script.includes('@command'));
	});

	test('one change is one call', () => {
		const draft = read();
		draft.steps[1].retryAttempts = '2';
		const script = scriptOf(draft);
		assert.match(script, /^-- SQL Wayfarer - SQL Server Agent script \(JOB22\)/);
		assert.strictEqual((script.match(/^EXEC /gm) || []).length, 1);
		assert.match(script, /@step_id = 2,\n {4}@retry_attempts = 2;/);
		assert.match(script, /BEGIN TRANSACTION;[\s\S]+COMMIT TRANSACTION;[\s\S]+ROLLBACK TRANSACTION;\n {4}THROW;/);
	});

	test('a step that moves takes with it what the page does not show', () => {
		const draft = read();
		draft.steps = moveStep(draft.steps, 1, 2);
		const script = scriptOf(draft);
		assert.match(script, /sp_delete_jobstep\n {4}@job_name = N'Load',\n {4}@step_id = 2;/);
		assert.match(script, /sp_add_jobstep[^;]+@step_id = 3,[^;]+/);
		assert.ok(script.includes('@flags = 4'));
	});

	test('the time a schedule stops at each day is kept', () => {
		const draft = read();
		assert.strictEqual(draft.schedules[0].values.dayEnd, '18:00:00');
		draft.schedules[0].values.freqSubdayInterval = '30';
		const script = scriptOf(draft);
		assert.match(script, /-- 2 other jobs use this schedule/);
		assert.match(script, /sp_update_schedule\n {4}@schedule_id = 9,\n {4}@freq_subday_interval = 30;/);
		draft.schedules[0].values.dayEnd = '25:00';
		assert.throws(() => scriptOf(draft), /not a valid date and time/);
	});

	test('SCH4 keeps it too', async () => {
		const values = await readers.SCH4({ rows: async () => [{ ...context().schedules[0], owner: 'sa' }] }, null, { scheduleName: 'Day' });
		assert.deepStrictEqual([values.activeEnd, values.dayEnd], [null, '18:00:00']);
		assert.match(buildAgentScript('SCH4', null, { scheduleName: 'Day', ...values }), /@active_end_date = 99991231,\n {4}@active_start_time = 80000,\n {4}@active_end_time = 180000/);
	});

	test('what is not complete is said, not written', () => {
		const bad = (change, message) => {
			const draft = read();
			change(draft);
			assert.throws(() => scriptOf(draft), message);
		};
		bad(draft => { draft.job.jobName = ''; }, /Job name is required/);
		bad(draft => { draft.steps[0].command = '  '; }, /Step 1: its command is required/);
		bad(draft => { draft.steps[2].onFailAction = '4'; }, /step to go to on failure/);
		bad(draft => { draft.job.notifyLevelEmail = '2'; }, /e-mail operator is required/);
	});

	test('a new job is created, then its steps, its schedules and its server', () => {
		const draft = draftFrom(null);
		draft.job.jobName = "It's new";
		draft.steps = line();
		draft.startKey = 'b';
		draft.schedules = [{ key: 'x', attach: true, values: { scheduleName: 'Day' } }];
		const script = buildJobScript(draftToDesign(draft), null);
		assert.deepStrictEqual(script.match(/sp_\w+/g), ['sp_add_job', 'sp_add_jobstep', 'sp_add_jobstep', 'sp_add_jobstep', 'sp_update_job', 'sp_attach_schedule', 'sp_add_jobserver']);
		assert.ok(script.includes("N'It''s new'"));
	});
});
