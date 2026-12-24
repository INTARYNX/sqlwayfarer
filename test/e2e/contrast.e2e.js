const { loadPlaywright, openPage, checker } = require('./harness');

// The words of the page can be read in every kind of theme (WCAG asks 4.5 for a text; 3 is what
// VS Code itself keeps to).
const playwright = loadPlaywright();

suite('e2e: contrasts, and a small window', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	const contrast = (p, selector) => p.evaluate(css => {
		const element = document.querySelector(css);
		if (!element) return 0;
		const numbers = color => (color.match(/[\d.]+/g) || []).map(Number);
		const light = ([r, g, b]) => [r, g, b].map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
		const text = light(numbers(getComputedStyle(element).color));
		const back = light(numbers(getComputedStyle(document.body).backgroundColor));
		return (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05);
	}, selector);

	for (const theme of ['dark', 'light', 'high-contrast']) {
		test(`${theme}: the keywords, and what says good, take care or bad`, async () => {
			const check = checker();
			const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1100, height: 760 });
			await p.evaluate(() => {
				window.queryManager.setValue ? window.queryManager.setValue('SELECT 1') : (window.queryManager.input.value = 'SELECT 1');
				const words = document.createElement('div');
				words.innerHTML = ['query-status success', 'mgmt-kind-live', 'mgmt-kind-script', 'agent-badge-good', 'agent-badge-warn', 'agent-badge-bad'].map(name => `<span class="${name}">x</span>`).join('');
				document.body.append(words);
			});
			await p.waitForTimeout(150);
			for (const selector of ['.cm-line span', '.query-status.success', '.mgmt-kind-live', '.mgmt-kind-script', '.agent-badge-good', '.agent-badge-warn', '.agent-badge-bad']) {
				const ratio = await contrast(p, selector);
				check(ratio >= 3, `${selector}: ${ratio.toFixed(2)}`);
			}
			await p.close();
			check.done();
		});
	}

	test('in a small window the buttons of the object do not cover its tabs, and the results keep a height', async () => {
		const check = checker();
		for (const [width, height] of [[460, 600], [540, 500], [760, 500], [1000, 400]]) {
			const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width, height });
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(80); };
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Db'], currentDatabase: 'Db' });
			await p.click('.tab-button[data-tab=explorer]');
			await post({ command: 'objectsLoaded', database: 'Db', objects: [{ name: 'ALongNameOfATable', object_name: 'ALongNameOfATable', schema_name: 'dbo', qualified_name: 'dbo.ALongNameOfATable', object_type: 'Table' }] });
			await p.evaluate(() => document.querySelector('.object-item').click());
			await post({ command: 'tableDetailsLoaded', database: 'Db', tableName: 'dbo.ALongNameOfATable', columns: [], indexes: [], foreignKeys: [], dependencies: { dependsOn: [], referencedBy: [] }, stats: { rowCount: 12345, dataKb: 80000, indexKb: 1600, reservedKb: 90000 } });
			const seen = await p.evaluate(() => ({ buttons: document.querySelector('.object-header-actions').getBoundingClientRect().bottom, tabs: document.querySelector('.details-nav').getBoundingClientRect().top, wide: document.documentElement.scrollWidth - innerWidth }));
			check(seen.buttons <= seen.tabs && seen.wide <= 0, `${width}x${height}: ${JSON.stringify(seen)}`);
			await p.click('.tab-button[data-tab=query]');
			const results = await p.$eval('.query-results-wrap', element => element.getBoundingClientRect().height);
			check(results >= 80, `${width}x${height}: the results have ${results}px`);
			await p.close();
		}
		check.done();
	});
});
