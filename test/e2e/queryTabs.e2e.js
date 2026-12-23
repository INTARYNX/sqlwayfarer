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

	test('the list of the open queries: New Query, extracts, filter, keyboard, close unchanged', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1200, height: 700 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master', 'AppDb'], currentDatabase: 'AppDb' });
		const count = () => p.evaluate(() => window.queryFileManager.tabs.length);
		const editor = () => p.evaluate(() => window.queryManager.input.value);
		const names = () => p.$$eval('.query-tabs-dropdown-item:not([hidden]) .qtab-name', els => els.map(e => e.textContent));
		const open = () => p.evaluate(() => document.getElementById('queryTabsDropdown').classList.contains('visible'));
		await p.evaluate(() => {
			window.queryManager.input.value = 'SELECT * FROM dbo.Customers\nWHERE Id = 1';
			window.queryFileManager.addDraftTabWithContent('SELECT * FROM dbo.Orders');
			window.queryFileManager.addDraftTab();
			window.queryFileManager.addDraftTab();
		});

		await p.click('#queryTabsBtn');
		check(await p.locator('.qtab-filter').count() === 0, 'a short list has no filter');
		check((await p.textContent('#queryTabsDropdown > :first-child')).replace(/\s+/g, '') === 'NewQueryAppDb', 'New Query comes first, with its database');
		check((await names()).includes('SELECT * FROM dbo.Customers'), 'the first line is not cut at 20 letters: ' + await names());
		check((await p.textContent('.qtab-list')).includes('WHERE Id = 1'), 'the next lines are the extract');

		check(await p.locator('.query-tabs-dropdown-item').count() === 4 && await p.locator('.query-tabs-dropdown-item').first().getAttribute('aria-checked') === 'true', 'the query on screen is in the list, first and marked');
		const lefts = await p.$$eval('#queryTabsDropdown .qtab-db', els => [...new Set(els.map(e => Math.round(e.getBoundingClientRect().left)))]);
		check(lefts.length === 1, 'the databases are one column: ' + lefts);

		// The arrows, Enter, Escape and Delete. The keyboard starts on the query used just before.
		await p.keyboard.press('ArrowDown');
		const target = await p.evaluate(() => document.activeElement.querySelector('.qtab-name').textContent);
		await p.keyboard.press('Enter');
		check(target.includes('dbo.Orders') && await editor() === 'SELECT * FROM dbo.Orders' && !(await open()), 'Enter goes to the query: ' + target);
		await p.click('#queryTabsBtn');
		await p.keyboard.press('Escape');
		check(!(await open()), 'Escape closes the list');
		await p.click('#queryTabsBtn');
		check((await p.textContent('.query-tabs-dropdown-clean')).includes('(2)'), 'the two empty drafts can go');
		await p.keyboard.press('Delete');
		check(await count() === 3 && await open(), 'Delete closes an empty draft, the list stays');
		await p.click('.query-tabs-dropdown-clean');
		check(await count() === 2 && await p.locator('.query-tabs-dropdown-clean').count() === 0, 'Close unchanged keeps what holds text');
		await p.keyboard.press('Escape');

		// A long list has a filter, and the keyboard starts in it.
		await p.evaluate(() => { for (let i = 0; i < 6; i++) window.queryFileManager.addDraftTabWithContent(`SELECT ${i}`); });
		await p.click('.tab-button[data-tab="management"]');
		await p.click('#queryTabsBtn');
		await p.keyboard.type('customers');
		check((await names()).join() === 'SELECT * FROM dbo.Customers', 'the filter keeps the match: ' + await names());
		await p.keyboard.press('Enter');
		check((await editor()).includes('dbo.Customers') && await p.evaluate(() => appState.activeTab) === 'query', 'Enter opens it, back in the Query tab');
		await p.click('#queryTabsBtn');
		await p.locator('.query-tabs-dropdown-item', { hasText: 'SELECT 3' }).click({ button: 'middle' });
		check((await sent(p)).some(m => m.command === 'confirmDiscardChanges' && m.name.startsWith('Query')), 'a middle click closes, asking when there is text');
		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('the list of the open objects works the same way', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1300, height: 700 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['AppDb', 'Archive'], currentDatabase: 'AppDb' });
		await p.click('.tab-button[data-tab="explorer"]');
		await p.evaluate(() => {
			for (const [database, object, objectType] of [['AppDb', 'Orders', 'Table'], ['Archive', 'vOld', 'View'], ['AppDb', 'usp_Load', 'Procedure']]) {
				window.explorerManager._trackObjectTab({ database, schema: 'dbo', object, label: object, objectType }, { newTab: true });
			}
		});
		const names = () => p.$$eval('#explorerTabsDropdown .qtab-name', els => els.map(e => e.textContent));
		await p.click('#explorerTabsBtn');
		check((await names()).join() === 'dbo.usp_Load,dbo.vOld,dbo.Orders', 'the last used first: ' + await names());
		check(await p.locator('#explorerTabsDropdown .query-tabs-dropdown-item').first().getAttribute('aria-checked') === 'true', 'the object on screen is marked');
		check((await p.textContent('#explorerTabsDropdown .qtab-list')).includes('View'), 'with the type of each');
		await p.keyboard.press('Enter');
		check(await p.evaluate(() => window.explorerManager._objectTabs.find(t => t.id === window.explorerManager._activeObjectTabId).object) === 'vOld', 'Enter goes back to the one before');
		check(await p.inputValue('#databaseSelect') === 'Archive', 'and to its database');
		await p.click('#explorerTabsBtn');
		await p.click('#explorerTabsDropdown .query-tabs-dropdown-clean');
		check((await names()).join() === 'dbo.vOld', 'Close the others: ' + await names());
		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});
});
