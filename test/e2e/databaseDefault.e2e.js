const { loadPlaywright, openPage, post, sent, checker } = require('./harness');

const playwright = loadPlaywright();

suite('e2e: the database of a fresh connection', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	test('master is the database when nothing was selected', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, {
			command: 'databasesLoaded',
			databases: ['master', 'model', 'msdb', 'tempdb', 'Sales'],
			systemDatabases: ['master', 'model', 'msdb', 'tempdb']
		});

		check((await p.inputValue('#databaseSelect')) === 'master',
			'master is selected when nothing was: ' + await p.inputValue('#databaseSelect'));
		check((await sent(p)).some(m => m.command === 'setCurrentDatabase' && m.database === 'master'),
			'the extension is told about the database that was chosen');
		check((await sent(p)).some(m => m.command === 'getObjects' && m.database === 'master'),
			'the objects of master are asked for');

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});

	test('a database without a master keeps the selector empty', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['Sales'], systemDatabases: [] });

		check((await p.inputValue('#databaseSelect')) === '',
			'nothing is selected when the server has no master: ' + await p.inputValue('#databaseSelect'));

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});
});
