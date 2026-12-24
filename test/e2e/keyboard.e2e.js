const { loadPlaywright, openPage, checker, post, sent, clearSent } = require('./harness');
const manifest = require('../../package.json');
const { effectiveKeys, pageCommands, readKeyboardSettings } = require('../../panels/keyboardSettings');

const playwright = loadPlaywright();

const settingsMessage = (profile = 'ssms', rules = [], queryShortcuts = {}) => ({
	command: 'keyboardSettings',
	profile,
	mac: false,
	keys: effectiveKeys(manifest, { profile, rules }),
	titles: Object.fromEntries(pageCommands(manifest).map(c => [c.command.replace('sqlwayfarer.', ''), c.title])),
	queryShortcuts: readKeyboardSettings({ get: (key, fallback) => (key === 'queryShortcuts' ? queryShortcuts : fallback) }, manifest).queryShortcuts
});

suite('e2e: keyboard shortcuts', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	const open = async (theme = 'dark', message = settingsMessage()) => {
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1100, height: 760 });
		await post(p, message);
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master', 'Shop'], currentDatabase: 'Shop' });
		await p.click('.tab-button[data-tab="query"]');
		p.run = async (id, wait) => post(p, { command: 'runShortcut', id }, wait);
		p.text = value => p.evaluate(v => { if (v !== undefined) window.queryManager.input.value = v; return window.queryManager.input.value; }, value);
		p.select = (from, to) => p.evaluate(([a, b]) => { window.queryManager.input.focus(); window.queryManager.input.setSelectionRange(a, b); }, [from, to]);
		p.last = async command => (await sent(p)).filter(m => m.command === command).pop();
		return p;
	};

	test('the undo VS Code asks of the page is the one of the editor', async () => {
		const check = checker();
		const p = await open();
		const text = 'select a from dbo.T_VENTE where b = 1';
		await p.text(text);
		await p.select(0, text.length);
		await p.run('query.uppercase');
		await p.click('.cm-content');
		await p.keyboard.press('End');
		await p.keyboard.type(' AND C = 2');
		const undo = command => p.evaluate(c => document.execCommand(c), command);
		await undo('undo');
		check(await p.text() === text.toUpperCase(), `the typing goes: ${await p.text()}`);
		await undo('undo');
		check(await p.text() === text, `then the change of case, whole: ${await p.text()}`);
		await undo('redo');
		await undo('redo');
		check(await p.text() === `${text.toUpperCase()} AND C = 2`, `and both come back: ${await p.text()}`);

		// A plain field keeps the undo of the browser.
		await p.click('#queryFilesFilter, .query-files-filter input, input[type="text"]:visible').catch(() => {});
		check(p.errors.length === 0, `no page error: ${p.errors.join(' | ')}`);
		await p.close();
		check.done();
	});

	test('the commands run, comment, change the case, hide the results and open queries', async () => {
		const check = checker();
		const p = await open();
		await p.text('SELECT a\nFROM t');
		await p.run('query.run');
		check((await p.last('executeQuery')).query === 'SELECT a\nFROM t', 'run');
		await post(p, { command: 'queryResult', tabId: await p.evaluate(() => window.queryFileManager.activeTabId), durationMs: 5, timeline: [], resultSets: [], rowsAffected: [7] });

		await p.select(0, 15);
		await p.run('query.comment');
		check(await p.text() === '-- SELECT a\n-- FROM t', `comment: ${JSON.stringify(await p.text())}`);
		await p.run('query.uncomment');
		check(await p.text() === 'SELECT a\nFROM t', 'uncomment');
		await p.select(0, 8);
		await p.run('query.lowercase');
		check(await p.text() === 'select a\nFROM t', 'lowercase, the selection only');
		await p.select(2, 2);
		await p.run('query.uppercase');
		check(await p.text() === 'SELECT a\nFROM t', 'uppercase, the word at the caret');

		const heights = () => p.evaluate(() => [document.querySelector('.query-input-wrap').offsetHeight, document.getElementById('queryResultsContainer').offsetHeight]);
		const before = await heights();
		await p.run('query.toggleResults');
		const hidden = await heights();
		check(hidden[1] === 0 && hidden[0] > before[0] + 100, `the editor takes the room (${before} -> ${hidden})`);
		check(await p.isVisible('#queryStatus'), 'the status line stays');
		await p.run('query.toggleResults');
		check(String(await heights()) === String(before), 'and gives it back');
		await p.run('query.toggleResults');
		await p.run('query.run');
		check((await heights())[1] > 0, 'a run shows the results');

		await p.run('query.new');
		check(await p.evaluate(() => window.queryFileManager.tabs.length) === 2, 'new query');
		await p.run('query.previous');
		check(await p.text() === 'SELECT a\nFROM t', 'previous query');
		await p.run('query.switchPane');
		check(await p.evaluate(() => window.queryManager.resultsContainer.contains(document.activeElement)), 'to the results');
		await p.run('query.switchPane');
		check(await p.evaluate(() => window.queryManager.input.isFocused()), 'and back');
		await p.run('query.goToLine');
		check(await p.isVisible('.cm-panel.cm-gotoLine, .cm-panel input[name=line]'), 'go to line');
		check(p.errors.length === 0, p.errors.join());
		check.done();
	});

	test('a query shortcut takes the selection or the object under the caret, and leaves the text alone', async () => {
		const check = checker();
		const p = await open('light', settingsMessage('ssms', [], { 'Ctrl+3': 'SELECT TOP (3) * FROM' }));
		const text = 'SELECT * FROM dbo.Orders o\nWHERE o.Id = 1';
		await p.text(text);
		await p.evaluate(() => { window.queryManager.toggleIncludeActualPlan(); });
		const done = async () => { await post(p, { command: 'queryError', tabId: await p.evaluate(() => window.queryFileManager.activeTabId), message: 'Line 3: no' }); };
		await p.select(20, 20);
		await p.run('query.shortcutAltF1');
		let run = await p.last('executeQuery');
		check(run && run.query === 'EXEC sp_help N\'dbo.Orders\'' && run.database === 'Shop', `under the caret: ${run && run.query}`);
		await done();
		await p.click('.error-line-link', { timeout: 500 }).catch(() => {});
		check(p.errors.length === 0, 'a line of the shortcut leads nowhere');
		await p.select(14, 24);
		await p.run('query.shortcutCtrl3');
		run = await p.last('executeQuery');
		check(run.query === 'SELECT TOP (3) * FROM dbo.Orders', run.query);
		await done();
		check(await p.text() === text, 'the text is as it was');
		check(!(await sent(p)).some(m => m.command === 'getActualPlan'), 'no plan with it');
		check.done();
	});

	test('the syntax on request, even with the check while typing off', async () => {
		const check = checker();
		const p = await open();
		await p.text('SELEC 1');
		await p.run('query.parse');
		const asked = await p.last('checkSyntax');
		check(asked && asked.asked === true, 'asked for');
		await post(p, { command: 'syntaxResult', requestId: asked.requestId, diagnostics: [{ line: 1, message: 'Incorrect syntax', near: 'SELEC' }] });
		check(/1 syntax error - line 1: Incorrect syntax/.test(await p.textContent('#queryStatus')), await p.textContent('#queryStatus'));
		check(await p.locator('.cm-lintRange-error').count() === 1, 'underlined');
		await p.click('#queryInput .cm-content');
		await p.keyboard.type('T');
		await p.waitForTimeout(100);
		check(await p.locator('.cm-lintRange-error').count() === 0, 'the mark goes with the next change');
		check.done();
	});

	test('the database and the snippets are picked in a list of VS Code', async () => {
		const check = checker();
		const p = await open();
		await post(p, { command: 'snippetsLoaded', snippets: [] });
		await p.run('query.changeDatabase');
		let pick = await p.last('quickPick');
		check(pick.items.map(i => i.value).join() === 'master,Shop' && pick.items[1].description === 'current', JSON.stringify(pick.items));
		await post(p, { command: 'quickPicked', id: pick.id, value: 'master' });
		check(await p.evaluate(() => window.queryManager.targetDatabase()) === 'master', 'the query is on master');
		await p.run('query.insertSnippet');
		pick = await p.last('quickPick');
		await post(p, { command: 'quickPicked', id: pick.id, value: null });
		check(await p.text() === '', 'nothing picked, nothing inserted');
		await p.run('query.insertSnippet');
		pick = await p.last('quickPick');
		await post(p, { command: 'quickPicked', id: pick.id, value: pick.items[0].value });
		check((await p.text()).length > 5, 'inserted');
		check.done();
	});

	test('the page says where the focus is, and keeps the editor off the keys of VS Code', async () => {
		const check = checker();
		const p = await open();
		await post(p, { command: 'instanceDatabases', databases: ['master'], server: { name: 'S' } });
		await p.run('instance.show', 200);
		let context = await p.last('keyboardContext');
		check(context.tab === 'query' && context.inInstance === true, JSON.stringify(context));
		await clearSent(p);
		await p.run('instance.refresh');
		check(!!(await p.last('getInstanceDatabases')), 'refreshed');
		await p.click('#queryInput .cm-content');
		context = await p.last('keyboardContext');
		check(context && context.inInstance === false, 'out of the panel');
		await clearSent(p);
		await p.run('instance.refresh');
		check(!(await p.last('getInstanceDatabases')), 'not from the editor');

		// Ctrl+U would undo the selection, Ctrl+M change what Tab does.
		await p.keyboard.type('a b');
		await p.keyboard.press('Shift+ArrowLeft');
		const selection = () => p.evaluate(() => [window.queryManager.input.selectionStart, window.queryManager.input.selectionEnd].join());
		const kept = await selection();
		await p.keyboard.press('Control+u');
		await p.keyboard.press('Control+k');
		await p.keyboard.press('Control+u');
		check(await selection() === kept, 'the selection stays');
		// The page itself runs nothing: the key belongs to VS Code.
		await p.keyboard.press('F5');
		await p.keyboard.press('Control+Enter');
		check(!(await p.last('executeQuery')) && await p.text() === 'a b', 'no key is handled twice');
		// With the keys of VS Code, Ctrl+U is the editor's again.
		await post(p, settingsMessage('vscode'));
		await p.keyboard.press('Control+u');
		check(await selection() !== kept, 'the editor has its key back');
		check.done();
	});

	test('the tooltips and the help show the keys in use', async () => {
		const check = checker();
		for (const theme of ['dark', 'light']) {
			const p = await open(theme);
			check(/^Run Query \(F5 \/ Ctrl\+Enter \/ Ctrl\+E\)/.test(await p.getAttribute('#runQueryBtn', 'title')), 'tooltip');
			await p.click('#shortcutsBtn');
			const text = await p.innerText('#shortcutsDialog');
			for (const expected of ['Ctrl+K Ctrl+C', 'sp_help', 'Alt+F1', 'Ctrl+Space']) check(text.includes(expected), `${theme}: ${expected}`);
			await clearSent(p);
			await p.run('query.new');
			check(await p.evaluate(() => window.queryFileManager.tabs.length) === 1, 'nothing happens under the dialog');
			await p.selectOption('#shortcutsProfile', 'vscode');
			check((await p.last('setKeyboardProfile')).profile === 'vscode', 'profile');
			await p.click('[data-shortcuts=keys]');
			await p.click('[data-shortcuts=queries]');
			check(!!(await p.last('openKeybindings')) && !!(await p.last('openQueryShortcuts')), 'the buttons');
			await post(p, settingsMessage('vscode', [{ command: 'sqlwayfarer.query.new', key: 'f2' }]));
			const after = await p.innerText('#shortcutsDialog');
			check(!after.includes('Ctrl+K Ctrl+C') && after.includes('F2'), 'the list follows the settings');
			check(!(await p.getAttribute('#runQueryBtn', 'title')).includes('Ctrl+E)'), 'so do the tooltips');
			await p.keyboard.press('Escape');
			check(!(await p.isVisible('#shortcutsDialog')), 'closed');
			check(p.errors.length === 0, p.errors.join());
			await p.close();
		}
		check.done();
	});
});
