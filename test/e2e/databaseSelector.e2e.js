const { loadPlaywright, openPage, post, sent, checker } = require('./harness');

const playwright = loadPlaywright();

// The databases of an instance: the four system ones and two of the user.
const DATABASES = {
	command: 'databasesLoaded',
	databases: ['master', 'model', 'msdb', 'tempdb', 'AdventureWorks', 'Sales'],
	systemDatabases: ['master', 'model', 'msdb', 'tempdb']
};

suite('e2e: the database selector', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	test('the system databases are listed apart from the databases of the user', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, DATABASES);

		const groups = await p.$$eval('#databaseSelect optgroup', els => els.map(e => ({
			label: e.label,
			options: [...e.querySelectorAll('option')].map(o => o.value)
		})));
		check(JSON.stringify(groups) === JSON.stringify([
			{ label: 'System databases', options: ['master', 'model', 'msdb', 'tempdb'] },
			{ label: 'Databases', options: ['AdventureWorks', 'Sales'] }
		]), 'the system databases are listed apart from the databases of the user: ' + JSON.stringify(groups));

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});

	test('a database that was already selected keeps the selection', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { ...DATABASES, currentDatabase: 'Sales' });

		check((await p.inputValue('#databaseSelect')) === 'Sales',
			'the database of the tab is kept: ' + await p.inputValue('#databaseSelect'));

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});
});
