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

	test('write with Claude: each step waits for the one before, and what is typed stays', async () => {
		const page = await open(browser, 'dark');
		const check = checker();
		await post(page, { command: 'domainsSettings', enabled: true });
		await post(page, { command: 'domainsList', domains: [example], unreadable: [] });
		await page.click('#domainsTabBtn');
		await page.click('#domainClaudeBtn');
		check((await sent(page)).some(m => m.command === 'getClaudeState' && m.database === 'AdventureWorks'), 'the state is asked for');
		const state = { command: 'claudeState', installed: false, found: true, manual: 'claude mcp add', server: 'srv', database: 'AdventureWorks', allowed: false, exclude: '', reads: [], canOpen: true };
		await post(page, state);
		check(await page.isVisible('[data-claude=install]') && await page.locator('[data-claude=allow]').count() === 0, 'only the first step');
		await post(page, { ...state, installed: true });
		await page.fill('#claudeExclude', 'hr.*');
		await clearSent(page);
		await page.click('[data-claude=allow]');
		check((await sent(page)).some(m => m.command === 'setClaudeAccess' && m.allowed && m.exclude === 'hr.*'), 'the database is allowed with what is hidden');
		const ready = { ...state, installed: true, allowed: true, exclude: 'hr.*' };
		await post(page, ready);
		await post(page, { ...ready, exclude: 'hr.*, *Salary*' });
		check(await page.inputValue('#claudeExclude') === 'hr.*, *Salary*', 'what is kept is what is shown');
		await page.fill('#claudeSubject', 'les factures');
		await post(page, { ...ready, exclude: 'hr.*, *Salary*', reads: [{ name: 'dbo.<b>', time: '2026-12-23T10:00:00Z' }] });
		check(await page.inputValue('#claudeSubject') === 'les factures', 'an answer of the extension does not empty the field');
		check((await page.textContent('.claude-reads')).includes('dbo.<b>'), 'what was read is listed');
		await page.click('[data-claude=open]');
		check((await sent(page)).some(m => m.command === 'askClaude' && m.how === 'open' && m.subject === 'les factures'), 'the request leaves');
		await post(page, { command: 'domainsList', domains: [example], unreadable: [], select: { database: 'AdventureWorks', id: 'sales' } }, 500);
		check(await page.isVisible('.domain-node') && await page.isHidden('#domainClaude'), 'the domain Claude saved takes the place of the page');
		check(page.errors.length === 0, `errors: ${page.errors.join('; ')}`);
		await page.close();
		check.done();
	});

	test('a small schema: the tables are chosen, the request leaves with them, and the links show with their proof', async () => {
		const page = await open(browser, 'dark');
		const check = checker();
		await post(page, { command: 'domainsSettings', enabled: true });
		const objects = ['Orders', 'OrderLines', 'Customer', 'OldOrders'].map(name => ({ name, schema_name: 'dbo', qualified_name: `dbo.${name}`, object_type: 'Table' }));
		await post(page, { command: 'objectsLoaded', database: 'AdventureWorks', objects: [...objects, { name: 'vOrders', schema_name: 'dbo', qualified_name: 'dbo.vOrders', object_type: 'View' }] });
		await page.click('#domainsTabBtn');
		await page.click('#domainClaudeBtn');
		const state = { command: 'claudeState', installed: true, found: true, manual: '', server: 'srv', database: 'AdventureWorks', allowed: true, exclude: '', reads: [], canOpen: true };
		await post(page, state);
		await page.click('[data-kind=schema]');
		check(await page.isDisabled('[data-claude=open]'), 'nothing to link yet');
		await page.fill('#claudeTable', 'order');
		check((await page.$$eval('[data-pick]', items => items.map(item => item.dataset.pick).join())) === 'dbo.Orders,dbo.OrderLines,dbo.OldOrders', 'the tables, the closest first');
		await page.press('#claudeTable', 'Enter');
		await page.fill('#claudeTable', 'cust');
		await page.click('[data-pick="dbo.Customer"]');
		await post(page, { ...state, reads: [{ name: 'dbo.Orders', time: '2026-12-23T10:00:00Z' }] });
		check(await page.locator('[data-unpick]').count() === 2, 'an answer of the extension keeps the choice');
		await clearSent(page);
		await page.click('[data-claude=open]');
		check((await sent(page)).some(m => m.command === 'askClaude' && m.tables.join() === 'dbo.Orders,dbo.Customer'), 'the request leaves with the tables');
		await page.click('[data-unpick="dbo.Orders"]');
		check(await page.isDisabled('[data-claude=open]'), 'one table alone is no schema');
		await page.click('[data-kind=domain]');
		check(await page.isEnabled('[data-claude=open]'), 'a domain needs no table');
		await post(page, { command: 'domainsList', unreadable: [], select: { database: 'AdventureWorks', id: 's' }, domains: [{
			id: 's', title: 'Orders and customers', database: 'AdventureWorks', summary: 'Who ordered what.', schemaOnly: true, rules: [], snippets: [],
			tables: [{ name: 'dbo.Orders', role: 'The order', columns: ['Id'] }, { name: 'dbo.Customer', role: 'Who', columns: ['Id'] }],
			links: [{ from: { table: 'dbo.Orders', column: 'Client' }, to: { table: 'dbo.Customer', column: 'Id' }, kind: 'deduced', note: '', source: { type: 'code', object: 'dbo.Load', quote: 'ON o.Client = c.Id' } }]
		}] }, 500);
		const side = await page.textContent('#domainSide');
		check(side.includes('ON o.Client = c.Id') && !side.includes('What to know'), `the links and their proof: ${side}`);
		check(await page.locator('.domain-edge.deduced').count() === 1, 'the deduced link is on the map');
		check((await page.textContent('.domains-item-meta')).includes('schema'), 'the list says it is a schema');
		check(page.errors.length === 0, `errors: ${page.errors.join('; ')}`);
		await page.close();
		check.done();
	});

	test('the map is moved, zoomed, and found again on the small one', async () => {
		const page = await open(browser, 'dark', { width: 1100, height: 700 });
		const check = checker();
		await post(page, { command: 'domainsSettings', enabled: true });
		await post(page, { command: 'domainsList', domains: [example], unreadable: [] });
		await page.click('#domainsTabBtn');
		await page.waitForSelector('.domain-node');
		const place = () => page.$eval('[data-table="Sales.SalesOrderHeader"]', n => { const b = n.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width }; });
		const near = (a, b) => Math.abs(a - b) < 1.5;
		const frame = await (await page.$('#domainMap')).boundingBox();
		const middle = { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
		const start = await place();

		// Dragging from a table moves the map, and does not choose the table.
		await page.mouse.move(start.x + 20, start.y + 20);
		await page.mouse.down();
		await page.mouse.move(start.x + 60, start.y + 70, { steps: 4 });
		await page.mouse.up();
		let now = await place();
		check(near(now.x, start.x + 40) && near(now.y, start.y + 50), `the map follows the drag (${JSON.stringify([start, now])})`);
		check(await page.locator('.domain-node.active').count() === 0, 'a drag chooses nothing');
		await page.click('[data-table="Sales.SalesOrderHeader"]');
		check(await page.locator('.domain-node.active').count() === 1, 'a click still does');
		check(near((await place()).x, now.x), 'choosing a table does not move the map');

		await page.mouse.move(now.x, now.y);
		await page.mouse.wheel(0, -200);
		const bigger = await place();
		check(bigger.width > now.width * 1.2 && near(bigger.x, now.x) && near(bigger.y, now.y), 'the wheel zooms around the pointer');

		// Never lost, however far it goes.
		for (let k = 0; k < 6; k++) {
			await page.mouse.move(frame.x + 20, frame.y + 20);
			await page.mouse.down();
			await page.mouse.move(frame.x + frame.width - 20, frame.y + frame.height - 20);
			await page.mouse.up();
		}
		const canvas = await page.$eval('.domain-canvas', n => n.getBoundingClientRect().toJSON());
		check(canvas.left < frame.x + frame.width - 30 && canvas.top < frame.y + frame.height - 30, 'a corner of the map stays on screen');

		const mini = await page.$eval('.domain-mini rect.active', n => { const b = n.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; });
		await page.mouse.click(mini.x, mini.y);
		now = await page.$eval('[data-table="Sales.SalesOrderHeader"]', n => { const b = n.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; });
		check(Math.abs(now.x - middle.x) < 12 && Math.abs(now.y - middle.y) < 12, `the small map brings the table to the middle (${JSON.stringify([middle, now])})`);
		check(await page.locator('.domain-node.active').count() === 1, 'and leaves the choice alone');

		await page.click('[data-view=fit]');
		const out = await page.$$eval('.domain-node', (nodes, f) => nodes.filter(n => { const b = n.getBoundingClientRect(); return b.left < f.x || b.top < f.y || b.right > f.x + f.width || b.bottom > f.y + f.height; }).length, frame);
		check(out === 0, 'the whole map is seen');
		check(page.errors.length === 0, `errors: ${page.errors.join('; ')}`);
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
			const long = { ...example, tables: example.tables.map(table => ({ ...table, role: `${table.role}, with a description that is much longer than what a table of the map can show` })) };
			await post(page, { command: 'domainsList', domains: [long], unreadable: ['x.json: broken <b>'] });
			await page.click('#domainsTabBtn');
			await page.waitForSelector('.domain-node');
			check(await page.locator('.domain-node').count() === example.tables.length, 'a node for each table');
			const boxes = await page.$$eval('.domain-node', nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
			check(!boxes.some((a, i) => boxes.some((b, j) => j > i && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)), 'no two nodes overlap');
			const out = await page.$$eval('.domain-node', nodes => nodes.filter(n => [...n.querySelectorAll('span')].some(s => !s.closest('.domain-pins') && (s.getBoundingClientRect().right > n.getBoundingClientRect().right || s.getBoundingClientRect().bottom > n.getBoundingClientRect().bottom))).map(n => n.dataset.table));
			check(out.length === 0, `text runs out of ${out.join(', ')}`);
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
