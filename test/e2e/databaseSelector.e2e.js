const { loadPlaywright, openPage, post, checker } = require('./harness');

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

	test('a database created or dropped since is seen when the selector is opened, and the selection stays', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { ...DATABASES, currentDatabase: 'Sales' });
		await p.evaluate(() => { window.__sent.length = 0; });
		const asked = () => p.evaluate(() => window.__sent.filter(m => m.command === 'refreshDatabases').length);
		await p.focus('#databaseSelect');
		check((await asked()) === 1, 'opening the selector asks for the list');
		await post(p, { command: 'instanceChanged', database: 'Sales', elsewhere: true });
		check((await asked()) === 2, 'a CREATE DATABASE too');
		await p.evaluate(() => { window.__sent.length = 0; });
		await post(p, { command: 'databasesRefreshed', databases: ['master', 'AdventureWorks', 'Brand New'], systemDatabases: ['master'] });
		const names = await p.$$eval('#databaseSelect option', els => els.map(e => e.value).filter(Boolean));
		check(names.join() === 'master,AdventureWorks,Brand New,Sales', 'the list follows: ' + names);
		check((await p.inputValue('#databaseSelect')) === 'Sales' && !(await p.evaluate(() => window.__sent.some(m => m.command === 'setCurrentDatabase'))), 'the selection does not move');
		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});
});
