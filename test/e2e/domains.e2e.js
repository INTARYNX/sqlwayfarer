const fs = require('fs');
const path = require('path');
const { loadPlaywright, openPage, post, sent, clearSent, checker, root } = require('./harness');

const playwright = loadPlaywright();
const example = { ...JSON.parse(fs.readFileSync(path.join(root, 'examples', 'adventureworks-sales.domain.json'), 'utf8')), example: true };
const rule = title => example.rules.findIndex(entry => entry.title.startsWith(title));

async function open(browser, theme, viewport = { width: 1400, height: 850 }) {
	const page = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, viewport);
	await post(page, { command: 'connectionStatus', success: true, message: 'ok' });
	await post(page, { command: 'databasesLoaded', databases: ['master', 'AdventureWorks'], currentDatabase: 'AdventureWorks', activeTab: 'query' });
	return page;
}

(playwright ? suite : suite.skip)('Business domains in the page', () => {
	let browser;
	suiteSetup(async () => { browser = await playwright.chromium.launch(); });
	suiteTeardown(async () => { if (browser) await browser.close(); });

	test('nothing of it shows unless the setting is on', async () => {
		const page = await open(browser, 'dark');
		const check = checker();
		check(await page.isHidden('#domainsTabBtn'), 'the tab is hidden');
		await post(page, { command: 'databasesLoaded', databases: ['AdventureWorks'], currentDatabase: 'AdventureWorks', activeTab: 'domains' });
		check(await page.isVisible('#queryTab'), 'a panel left on the tab comes back on Query');
		await post(page, { command: 'domainsSettings', enabled: true });
		check(await page.isVisible('#domainsTabBtn'), 'the setting shows it at once');
		check((await sent(page)).some(m => m.command === 'getDomains'), 'the domains are asked for');
		await page.close();
		check.done();
	});

	for (const theme of ['dark', 'light']) {
		test(`the query is underlined and the tooltip leads somewhere (${theme})`, async () => {
			const page = await open(browser, theme);
			const check = checker();
			await post(page, { command: 'domainsSettings', enabled: true });
			await post(page, { command: 'domainsList', domains: [example], unreadable: [] });
			await page.click('#queryInput .cm-content');
			await page.keyboard.type('SELECT p.SalesYTD FROM Sales.SalesPerson AS p');
			await page.keyboard.press('Escape');
			await page.waitForSelector('.cm-domain-hint');
			check(await page.textContent('.cm-domain-hint') === 'SalesYTD', 'the column is underlined');
			check(await page.textContent('#queryHintsCount') === '1', 'the count is beside the status');
			await page.hover('.cm-domain-hint');
			await page.waitForSelector('.domain-tip');
			check((await page.textContent('.domain-tip')).includes('frozen'), 'the tooltip says why');
			await clearSent(page);
			await page.click('.domain-tip [data-tip-action=reject]');
			check((await sent(page)).some(m => m.command === 'setDomainRuleStatus' && m.status === 'rejected' && m.index === rule('The year-to-date')), 'not true is sent');
			const refused = structuredClone(example);
			refused.rules[rule('The year-to-date')].status = 'rejected';
			await post(page, { command: 'domainsList', domains: [refused], unreadable: [] }, 500);
			check(await page.locator('.cm-domain-hint').count() === 0 && await page.isHidden('#queryHintsBtn'), 'a rejected rule is silent');
			await post(page, { command: 'domainsList', domains: [example], unreadable: [] }, 500);
			await page.mouse.move(5, 5);
			await page.hover('.cm-domain-hint');
			await page.click('.domain-tip [data-tip-action=use]');
			const text = await page.evaluate(() => window.queryManager.input.value);
			check(text.includes('DECLARE @from date = NULL') && text.includes('h.Status = 5'), 'the right query opens with its parameters');
			check(!(await sent(page)).some(m => m.command === 'executeQuery'), 'nothing is run');
			check(page.errors.length === 0, `errors: ${page.errors.join('; ')}`);
			await page.close();
			check.done();
		});

		test(`the map, a table and its rules (${theme})`, async () => {
			const page = await open(browser, theme);
			const check = checker();
			await post(page, { command: 'domainsSettings', enabled: true });
			await post(page, { command: 'domainsList', domains: [example], unreadable: ['x.json: broken <b>'] });
			await page.click('#domainsTabBtn');
			await page.waitForSelector('.domain-node');
			check(await page.locator('.domain-node').count() === example.tables.length, 'a node for each table');
			const boxes = await page.$$eval('.domain-node', nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
			check(!boxes.some((a, i) => boxes.some((b, j) => j > i && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)), 'no two nodes overlap');
			check(await page.locator('.domain-edge.deduced').count() === 1, 'the deduced link is dashed');
			await page.click('[data-table="Sales.SalesOrderDetail"]');
			check(await page.locator('.domain-rule').count() === example.rules.filter(r => r.about.some(a => a.object === 'Sales.SalesOrderDetail')).length, 'only the rules of the table');
			await clearSent(page);
			const first = page.locator('.domain-rule').first();
			await first.locator('summary').click();
			await first.locator('[data-status=accepted]').click();
			check((await sent(page)).some(m => m.command === 'setDomainRuleStatus' && m.status === 'accepted'), 'the answer is sent');
			await page.click('[data-action=check]');
			check((await sent(page)).some(m => m.command === 'checkDomain' && m.target === 'AdventureWorks'), 'the check is asked for');
			const none = list => example[list].map(() => null);
			const result = { tables: none('tables'), links: none('links'), rules: none('rules'), snippets: none('snippets'), problems: 1 };
			result.rules[rule('Entering')] = 'the quote is not there';
			await post(page, { command: 'domainChecked', database: 'AdventureWorks', id: 'sales', target: 'AdventureWorks', result });
			check((await page.textContent('#domainHead')).includes('1 entry does not match'), 'the result is told');
			check((await page.textContent('#domainSide')).includes('the quote is not there'), 'and where');
			check(page.errors.length === 0, `errors: ${page.errors.join('; ')}`);
			await page.close();
			check.done();
		});
	}
});
