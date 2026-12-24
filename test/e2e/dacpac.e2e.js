const { loadPlaywright, openPage, checker } = require('./harness');

const playwright = loadPlaywright();
const SCRIPT = [':setvar DatabaseName "Sales"', ':on error exit', 'GO', "PRINT N'Creating Table [dbo].[Invoice]...';", 'GO', 'CREATE TABLE [dbo].[Invoice] ([Id] INT);', 'GO', "PRINT N'Altering Table [dbo].[Customer]...';", 'GO', ...Array.from({ length: 80 }, (_, i) => `-- line ${i}`)].join('\n');
const RESULT = {
	command: 'dacpacResult', database: 'Sales', path: 'C:\\builds\\sales.dacpac', durationMs: 5200, script: SCRIPT,
	alerts: ['The column [dbo].[Customer].[Old] is being dropped, data loss could occur.'],
	operations: [
		{ name: 'Create', items: [{ name: '[dbo].[Invoice]', type: 'table', issues: [] }] },
		{ name: 'Alter', items: [{ name: '[dbo].[Customer]', type: 'table', issues: ['The column [dbo].[Customer].[Old] is being dropped, data loss could occur.'] }] }
	]
};

suite('e2e: the DACPAC view of the Compare tab', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	for (const theme of ['dark', 'light']) {
		test(`${theme}: the tool, the comparison, the script in the editor`, async () => {
			const check = checker();
			const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1100, height: 720 });
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const sent = command => p.evaluate(c => window.__sent.filter(m => m.command === c).pop(), command);
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Sales', 'Other'], currentDatabase: 'Sales' });
			await p.click('[data-tab=compare]');
			await p.click('#compareModeDacpac');
			check(!!(await sent('getSqlPackage')), 'the view asks for the tool');

			await post({ command: 'dacpacTool', path: null });
			check(await p.isVisible('#dacpacMissing') && !(await p.isVisible('#dacpacEmpty')) && await p.isDisabled('#dacpacExtractBtn') && await p.isDisabled('#dacpacImportBtn'), 'without the tool, the view says how to get it');
			await p.click('#dacpacInstallBtn');
			check(!!(await sent('installSqlPackage')), 'the install is asked');
			await post({ command: 'dacpacTool', path: 'C:\\dac\\sqlpackage.exe' });
			check(!(await p.isVisible('#dacpacMissing')) && await p.isVisible('#dacpacEmpty') && await p.isDisabled('#dacpacRunBtn'), 'with the tool, a file is waited for');
			await p.click('#dacpacExtractBtn');
			check((await sent('extractDacpac')).database === 'Sales', 'extract is about the database of the tab');

			await p.click('#dacpacPickBtn');
			check(!!(await sent('pickDacpac')), 'the file is picked by the extension');
			await post({ command: 'dacpacPicked', path: RESULT.path });
			check(await p.textContent('#dacpacFile') === 'sales.dacpac', 'the name of the file');
			await p.click('#dacpacRunBtn');
			const asked = await sent('compareDacpac');
			check(asked.database === 'Sales' && asked.path === RESULT.path && asked.dropExtra === false && asked.allowDataLoss === false, 'careful by default');
			check(await p.isVisible('#dacpacCancelBtn') && !(await p.isVisible('#dacpacRunBtn')), 'it can be stopped');
			await post({ command: 'dacpacProgress', text: 'Analyzing deployment plan' });
			check(await p.textContent('#dacpacNote') === 'Analyzing deployment plan', 'it says where it is');

			await post(RESULT);
			check((await p.$$eval('#dacpacList .compare-row .compare-name', els => els.map(e => e.textContent))).join() === '[dbo].[Invoice],[dbo].[Customer]', 'the objects');
			check((await p.textContent('#dacpacSummary')).includes('1 to create · 1 to change') && (await p.textContent('#dacpacSummary')).includes('1 warning'), 'the summary');
			check(await p.locator('#dacpacList .compare-risk').count() === 1, 'the object that loses data is marked');
			await p.click('#dacpacList .compare-row >> nth=0');
			check((await p.textContent('.dacpac-line.current')).includes('Creating Table [dbo].[Invoice]'), 'a click goes to its lines');
			await p.keyboard.press('ArrowDown');
			check((await p.textContent('.dacpac-line.current')).includes('Altering Table [dbo].[Customer]'), 'the arrows too');
			if (process.env.DACPAC_SHOT) await p.screenshot({ path: `${process.env.DACPAC_SHOT}/dacpac-${theme}.png` });
			await p.fill('#dacpacFilter', 'invo');
			check(await p.locator('#dacpacList .compare-row').count() === 1, 'the filter');
			const overflow = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
			check(!overflow, 'nothing goes out of the page');

			await p.click('#dacpacScriptBtn');
			await p.waitForTimeout(150);
			check(await p.isVisible('#queryTab') && await p.evaluate(s => window.queryManager.input.value.replace(/\r/g, '') === s, `-- Sales made like sales.dacpac\n${SCRIPT}`), 'the script is in the editor, whole');
			check(await p.evaluate(() => window.queryManager.sqlcmdMode) && (await p.getAttribute('#sqlcmdModeToggle', 'class')).includes('active'), 'in SQLCMD mode');
			check(!(await sent('executeQuery')), 'and it was not run');

			await p.click('[data-tab=compare]');
			await p.check('#dacpacDropExtra');
			check(!(await p.isVisible('#dacpacResult')), 'another choice: the script that was shown is gone');
			await p.click('#dacpacRunBtn');
			await p.selectOption('#compareDatabase', 'Other');
			check(!!(await sent('cancelDacpac')), 'another database stops the comparison');
			await post(RESULT);
			check(!(await p.isVisible('#dacpacResult')), 'and a late answer is not shown');
			await p.click('#dacpacRunBtn');
			await post({ command: 'dacpacFailed', database: 'Other', path: RESULT.path, message: 'Login failed.' });
			check(await p.textContent('#dacpacNote') === 'Login failed.' && await p.isVisible('#dacpacRunBtn'), 'an error is told');
			await post({ ...RESULT, database: 'Other', operations: [], alerts: [] });
			check((await p.textContent('#dacpacSummary')).includes('already like the file') && !(await p.isVisible('#dacpacFooter')), 'nothing to do');
			await p.close();
			check.done();
		});
	}
});
