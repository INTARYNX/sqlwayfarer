const { loadPlaywright, openPage, checker, post, sent, clearSent } = require('./harness');

const playwright = loadPlaywright();

suite('e2e: one session per query tab', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	test('a tab runs while another one does, and the transaction bar follows the tab', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 900, height: 600 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master' });
		await p.click('.tab-button[data-tab="query"]');

		const run = async text => {
			await p.evaluate(sql => { window.queryManager.input.value = sql; window.queryManager.runQuery(); }, text);
			return (await sent(p)).filter(m => m.command === 'executeQuery').pop();
		};
		const view = () => p.evaluate(() => ({
			running: window.queryManager.runBtn.disabled,
			cancel: window.queryManager.cancelBtn.style.display !== 'none',
			bar: !document.getElementById('queryTransaction').hidden,
			results: document.getElementById('queryResultsContainer').textContent
		}));
		const switchTo = id => p.evaluate(x => window.queryFileManager.switchTab(x), id);

		const first = (await run('WAITFOR DELAY \'00:10\'')).tabId;
		check(typeof first === 'number', 'the run names its tab');
		await p.evaluate(() => window.queryFileManager.addDraftTab());
		const second = await p.evaluate(() => window.queryFileManager.activeTabId);
		check(!(await view()).running, 'a new tab can run while the first one does');
		check((await run('BEGIN TRAN')).tabId === second, 'the second run names the second tab');

		await post(p, { command: 'queryResult', tabId: second, durationMs: 5, timeline: [], resultSets: [], rowsAffected: [7] });
		await post(p, { command: 'transactionState', tabId: second, count: 1 });
		check((await view()).bar && !(await view()).running, 'the second tab is done and holds a transaction');

		await switchTo(first);
		let state = await view();
		check(state.running && state.cancel, 'the first tab is still running');
		check(!state.bar, 'and has no transaction');
		await clearSent(p);
		await p.click('#cancelQueryBtn');
		check((await sent(p)).some(m => m.command === 'cancelQuery' && m.tabId === first), 'Cancel names the tab on screen');

		await switchTo(second);
		// The answer of the first tab arrives while it is off screen.
		await post(p, { command: 'queryError', tabId: first, message: 'Query cancelled.', cancelled: true });
		state = await view();
		check(state.results.includes('7 row(s) affected') && state.bar, 'the tab on screen is left as it was');
		await clearSent(p);
		await p.click('#queryRollbackBtn');
		check((await sent(p)).some(m => m.command === 'endTransaction' && m.tabId === second), 'Roll back names the tab on screen');
		await switchTo(first);
		state = await view();
		check(!state.running && state.results.includes('Query cancelled'), 'the first tab shows its own answer');

		// Closing the tab that holds the transaction is left to the extension.
		await clearSent(p);
		await p.evaluate(x => window.queryFileManager.closeTab(x), second);
		await post(p, { command: 'discardConfirmed', discard: true });
		check((await sent(p)).some(m => m.command === 'confirmCloseQueryTab' && m.tabId === second), 'the extension is asked before the tab closes');
		const count = () => p.evaluate(() => window.queryFileManager.tabs.length);
		check(await count() === 2, 'and the tab stays until it answers');
		check(await p.evaluate(() => document.getElementById('queryTabsCount').classList.contains('has-transaction')), 'a transaction in another tab is marked');
		await post(p, { command: 'closeQueryTabConfirmed', tabId: second });
		check(await count() === 1, 'then it closes');
		check((await sent(p)).some(m => m.command === 'closeQueryTab' && m.tabId === second), 'and its session is given up');
		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});
});
