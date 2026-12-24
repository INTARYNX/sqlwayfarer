const { loadPlaywright, openPage, checker } = require('./harness');

// The Recorder tab: who is connected, a recording that comes in, and what is done with it.

const playwright = loadPlaywright();
const PEOPLE = [
	{ application: 'Web Shop', login: 'shop_app', computer: 'WEB01', database: 'Shop', sessions: 12, session: 61, idleSeconds: 1 },
	{ application: '', login: 'report', computer: 'BI02', database: 'master', sessions: 1, session: 70, idleSeconds: 9000 }
];
const row = (sequence, group, at, ms, text, extra) => ({ sequence, type: 'call', group, at, ms, cpu: ms / 2, reads: 4, writes: 0, rows: 1, session: 61, database: 'Shop', application: 'Web Shop', computer: 'WEB01', login: 'shop_app', chatter: false, result: 'ok', errors: [], text, ...extra });
const GROUPS = [
	{ id: 1, kind: 'proc', name: 'dbo.GetCustomer', label: 'dbo.GetCustomer', database: 'Shop' },
	{ id: 2, kind: 'query', name: null, label: 'SELECT * FROM dbo.Orders WHERE Year = @y', database: 'Shop' },
	{ id: 3, kind: 'proc', name: 'dbo.PlaceOrder', label: 'dbo.PlaceOrder', database: 'Shop' },
	{ id: 4, kind: 'query', name: null, label: 'set ansi_nulls on', database: 'Shop' },
	{ id: 5, kind: 'statement', name: 'PlaceOrder', line: 8, label: 'INSERT dbo.Orders VALUES (?)', database: 'Shop' }
];
const ROWS = [
	row(1, 4, 0, 0.1, 'set ansi_nulls on', { chatter: true }),
	...Array.from({ length: 240 }, (_, i) => row(2 + i, 1, 100 + i * 8, 5 + (i % 7), `exec dbo.GetCustomer @id=${i}`)),
	row(300, 2, 2100, 850, 'DECLARE @y int = 2026;\n\nSELECT * FROM dbo.Orders WHERE Year = @y', { sent: "exec sp_executesql N'SELECT * FROM dbo.Orders WHERE Year = @y',N'@y int',@y=2026", reads: 12345, rows: 900 }),
	row(301, 5, 3000, 2, 'INSERT dbo.Orders VALUES (1)', { type: 'statement' }),
	row(302, 3, 3000, 12, 'exec dbo.PlaceOrder @customer=99', { result: 'error', errors: [{ number: 8134, severity: 16, message: 'Divide by zero error encountered.', caught: false }] })
];

suite('e2e: the Recorder tab', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	const open = async (theme, viewport) => {
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, viewport);
		p.say = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(120); };
		p.last = command => p.evaluate(c => window.__sent.filter(m => m.command === c).pop(), command);
		p.shot = async name => { if (process.env.REC_SHOT) await p.screenshot({ path: `${process.env.REC_SHOT}/${name}-${theme}.png` }); };
		p.cells = n => p.$$eval('#recTable .rec-space .rec-row', (rows, i) => rows.map(r => r.children[i].textContent), n);
		await p.say({ command: 'connectionStatus', success: true, message: 'ok' });
		await p.say({ command: 'databasesLoaded', databases: ['Shop', 'master'], currentDatabase: 'master' });
		await p.click('.tab-button[data-tab=recorder]');
		return p;
	};
	const state = extra => ({ command: 'recorderState', success: true, supported: true, allowed: true, grant: null, people: PEOPLE, leftovers: [], ...extra });

	for (const theme of ['dark', 'light']) {
		test(`${theme}: from who is connected to what it sent`, async () => {
			const check = checker();
			const p = await open(theme, { width: 1300, height: 780 });
			check(!!(await p.last('getRecorderState')), 'who is connected is read when the tab opens');
			await p.say(state());
			check((await p.cells(0)).join() === 'Web Shop,(no name)' && (await p.cells(5)).join() === 'now,3 h ago', 'who is connected');
			await p.click('#recStartBtn');
			check(!(await p.last('startRecording')) && (await p.textContent('#recNote')).includes('who to listen to'), 'never the whole server');
			await p.click('#recTable .rec-space .rec-row >> nth=0');
			check(await p.inputValue('#recApplication') === 'Web Shop' && await p.inputValue('#recDatabase') === 'Shop', 'a line fills in the form');
			await p.shot('rec-people');
			await p.fill('#recComputer', '');
			await p.check('#recStatements');
			await p.click('#recStartBtn');
			const start = await p.last('startRecording');
			check(start.statements && start.filters.application === 'Web Shop' && start.filters.computer === '', 'what is asked');
			await p.say({ command: 'recorderStarted', minutes: 15 });
			check(await p.isVisible('#recStopBtn') && !(await p.isVisible('#recStartBtn')) && await p.isDisabled('#recApplication'), 'it records');
			await p.say({ command: 'recorderEvents', groups: GROUPS.slice(0, 1).concat(GROUPS[3]), rows: ROWS.slice(0, 101), lost: 0 });
			check((await p.textContent('#recNote')).includes('100 calls') && (await p.cells(1)).join() === '×100', 'the calls come in, put together');
			await p.say({ command: 'recorderEvents', groups: [GROUPS[1], GROUPS[2], GROUPS[4]], rows: ROWS.slice(101), lost: 0 });
			await p.click('#recStopBtn');
			check(!!(await p.last('stopRecording')), 'stop');
			await p.say({ command: 'recorderStopped', reason: 'user', lost: 2, message: '' });
			check(/242 calls, .*1 failure.*2 events came too fast/.test(await p.textContent('#recNote')), await p.textContent('#recNote'));
			check((await p.cells(0)).join() === 'dbo.GetCustomer,SELECT * FROM dbo.Orders WHERE Year = @y,dbo.PlaceOrder', `the costly ones first: ${await p.cells(0)}`);

			await p.click('#recTable .rec-row >> text=dbo.GetCustomer');
			check((await p.textContent('.rec-insight')).includes('240 calls, each with other values'), 'the loop is said');
			await p.shot('rec-calls');
			await p.click('.rec-actions >> text=Show each call');
			check((await p.textContent('#recTabs .active')).startsWith('In order') && await p.isVisible('#recOnly'), 'its calls, one by one');
			check(await p.locator('#recTable .rec-space .rec-row').count() < 60, 'only the rows on screen are in the page');
			await p.click('#recOnly');
			await p.focus('#recTable');
			await p.keyboard.press('End');
			check((await p.textContent('#recDetail')).includes('Divide by zero') && await p.isVisible('#recTable .rec-row.active'), 'the last one, with its error');
			await p.shot('rec-order');
			await p.fill('#recSearch', '2026');
			check((await p.cells(6)).join() === 'SELECT * FROM dbo.Orders WHERE Year = @y', 'the filter');
			await p.click('#recTable .rec-space .rec-row');
			check((await p.textContent('.rec-code')).startsWith('DECLARE @y int = 2026;'), 'the query as a developer writes it');
			await p.click('#recExportBtn');
			const csv = await p.last('exportCsv');
			check(csv.csv.split('\r\n')[0].startsWith('At,Duration') && csv.csv.includes('2026'), 'the rows shown are exported');
			await p.say({ command: 'resultsExported', success: true, path: 'C:/x.csv' });
			check((await p.textContent('#recNote')).includes('C:/x.csv'), 'the export is said here');
			await p.fill('#recSearch', '');
			await p.click('#recTabs >> text=Statements');
			check((await p.cells(0)).join() === 'PlaceOrder, line 8', 'the statements, with their place');
			await p.click('#recTabs >> text=Calls');
			await p.check('#recChatter');
			check((await p.cells(0)).includes('set ansi_nulls on'), 'the calls of the driver, on demand');

			await p.click('#recTable .rec-row >> text=dbo.PlaceOrder');
			await p.click('.rec-actions >> text=Footprint and proof');
			const asked = await p.last('getWriteFootprint');
			check(asked && asked.database === 'Shop' && asked.objectName === 'dbo.PlaceOrder', `the footprint of the procedure (${JSON.stringify(asked)})`);
			await p.say({ command: 'writeFootprintResult', success: true, objectName: 'dbo.PlaceOrder', footprint: { found: true, target: { qualifiedName: 'dbo.PlaceOrder', type: 'P' }, triggersFired: [], unresolved: [], parseIssues: [], relationships: [], missingIndexes: [], tables: [] } });
			check(await p.isVisible('#proofCall') && await p.inputValue('#proofCall') === 'exec dbo.PlaceOrder @customer=99', 'its Proof tab, with the recorded call');
			await p.click('.tab-button[data-tab=recorder]');
			await p.dblclick('#recTable .rec-row >> text=SELECT * FROM dbo.Orders');
			check(await p.evaluate(() => appState.activeTab === 'query' && window.queryManager.input.value.includes('DECLARE @y int = 2026;')), 'a double click opens the query');
			check(p.errors.length === 0, p.errors.join(' | '));
			await p.close();
			check.done();
		});
	}

	test('a new recording shows nothing of the one before', async () => {
		const check = checker();
		const p = await open('dark', { width: 1300, height: 780 });
		await p.say(state());
		await p.fill('#recLogin', 'me');
		await p.click('#recStartBtn');
		await p.say({ command: 'recorderStarted', minutes: 15 });
		await p.say({ command: 'recorderEvents', groups: [GROUPS[0]], rows: [ROWS[1]], lost: 0 });
		await p.click('#recTable .rec-space .rec-row >> nth=0');
		check(await p.isVisible('#recDetail'), 'the detail of a call');
		await p.say({ command: 'recorderStopped', reason: 'user', lost: 0 });
		await p.say({ command: 'recorderStarted', minutes: 15 });
		await p.say({ command: 'recorderEvents', groups: [GROUPS[0]], rows: [ROWS[1]], lost: 0 });
		check(!(await p.isVisible('#recDetail')) && await p.locator('#recTable .rec-row.active').count() === 0, 'nothing is picked, even with the same numbers');
		await p.close();
		check.done();
	});

	test('the columns of every row stand under their header, whatever the text', async () => {
		const check = checker();
		const p = await open('dark', { width: 1000, height: 700 });
		const long = 'SELECT ' + 'SomeLongColumnName, '.repeat(60);
		const edges = () => p.evaluate(() => {
			const lefts = row => [...row.children].map(cell => Math.round(cell.getBoundingClientRect().left)).join();
			const table = document.getElementById('recTable');
			return { head: lefts(table.querySelector('.rec-head')), rows: [...new Set([...table.querySelectorAll('.rec-space .rec-row')].map(lefts))], count: Math.round(table.querySelector('.rec-head [data-column=count], .rec-head [data-column=sessions]').getBoundingClientRect().right - table.getBoundingClientRect().right) };
		});
		await p.say(state({ people: [...PEOPLE, { application: 'A very long name of an application '.repeat(6), login: 'x', computer: 'y', database: 'z', sessions: 1, session: 71, idleSeconds: 3 }] }));
		let seen = await edges();
		check(seen.rows.length === 1 && seen.rows[0] === seen.head, `who is connected: ${JSON.stringify(seen)}`);
		await p.fill('#recLogin', 'me');
		await p.click('#recStartBtn');
		await p.say({ command: 'recorderStarted', minutes: 15 });
		await p.say({ command: 'recorderEvents', groups: [GROUPS[0], { ...GROUPS[1], label: long }], rows: [ROWS[1], ROWS[2], row(9, 2, 50, 4, long)], lost: 0 });
		seen = await edges();
		check(seen.rows.length === 1 && seen.rows[0] === seen.head, `the calls: ${JSON.stringify(seen)}`);
		check(seen.count < 0, 'the counts are on screen, not after a text of 1200 characters');
		await p.click('#recTabs >> text=In order');
		seen = await edges().catch(() => p.evaluate(() => {
			const lefts = r => [...r.children].map(c => Math.round(c.getBoundingClientRect().left)).join();
			const table = document.getElementById('recTable');
			return { head: lefts(table.querySelector('.rec-head')), rows: [...new Set([...table.querySelectorAll('.rec-space .rec-row')].map(lefts))] };
		}));
		check(seen.rows.length === 1 && seen.rows[0] === seen.head, `one by one: ${JSON.stringify(seen)}`);
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('no permission, a session left behind, Azure, a refusal; nothing goes out of a narrow page', async () => {
		const check = checker();
		const p = await open('dark', { width: 620, height: 700 });
		await p.say(state({ allowed: false, grant: 'GRANT ALTER ANY EVENT SESSION TO [me];' }));
		check(await p.isDisabled('#recStartBtn') && (await p.textContent('#recNote')).includes('two permissions'), 'said at once');
		check(await p.isVisible('#recLeftovers button'), 'with the script for the administrator');
		await p.say(state({ leftovers: [{ name: 'SQL Wayfarer Recorder ab', minutes: 300 }] }));
		check((await p.textContent('#recLeftovers')).includes('running for 5 h'), 'the one left behind');
		await p.click('#recLeftovers button');
		check((await p.last('removeRecording')).name === 'SQL Wayfarer Recorder ab', 'can be removed');
		await p.shot('rec-narrow');
		check(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'nothing goes out of the page');
		await p.fill('#recLogin', 'me');
		await p.click('#recStartBtn');
		await p.say({ command: 'recorderFailed', message: '', cancelled: true });
		check(await p.textContent('#recNote') === 'Not recorded.' && await p.isEnabled('#recStartBtn'), 'a "no" leaves everything as it was');
		await p.say(state({ supported: false }));
		check((await p.textContent('#recNote')).includes('Azure') && await p.isDisabled('#recStartBtn'), 'not on Azure SQL Database');
		await p.say({ command: 'connectionStatus', success: true, message: 'ok' });
		check(await p.inputValue('#recLogin') === '', 'another connection starts afresh');
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});
});
