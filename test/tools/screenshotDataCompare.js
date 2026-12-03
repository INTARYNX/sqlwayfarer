// A screenshot of the Data tab of the Compare panel: the table picker with
// the tables to compare ticked (nothing is ticked by default), and the result.
// Not a test: a tool to look at the page. Run with:
//   node test/tools/screenshotDataCompare.js [out.png]
const path = require('path');
const fs = require('fs');
const { loadPlaywright, openPage, post } = require('../e2e/harness');

const TABLE = (name, ref, cur) => ({
	schema: 'dbo', name, key: ['id'], columns: ['id', 'name', 'amount'],
	excludedColumns: [], rowCountReference: ref, rowCountCurrent: cur
});

(async () => {
	const playwright = loadPlaywright();
	if (!playwright) {
		console.log('Playwright is not installed: no screenshot.');
		return;
	}
	const out = process.argv[2] || path.join(__dirname, 'screenshots', 'data-compare.png');
	fs.mkdirSync(path.dirname(out), { recursive: true });
	const browser = await playwright.chromium.launch();
	const page = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
	await post(page, { command: 'connectionStatus', success: true, message: 'ok' });
	await post(page, { command: 'databasesLoaded', databases: ['Sales'], currentDatabase: 'Sales' });
	await page.click('[data-tab=compare]');
	await page.click('#compareModeData');
	await post(page, { command: 'compareSources', database: 'Sales', snapshots: [], databases: ['SalesCopy'], support: { supported: true } });
	await page.selectOption('#dataCompareReference', 'SalesCopy');
	await post(page, {
		command: 'dataCompareTables', database: 'Sales', reference: 'SalesCopy',
		comparable: [TABLE('Customers', 12480, 12503), TABLE('Orders', 4821, 4821), TABLE('Invoices', 993, 994), TABLE('Audit', null, null)],
		notComparable: [{ schema: 'dbo', name: 'Log', reason: 'No primary key, and no unique key whose columns are all NOT NULL.' }],
		onlyInReference: ['dbo.LegacyOrders'], onlyInCurrent: ['dbo.Staging'],
		support: { supported: true, reason: '' }
	});
	// The tables to compare are the ticked ones: two of them, here.
	await page.click('#dataTableList .compare-row[data-id="dbo.Customers"] input');
	await page.click('#dataTableList .compare-row[data-id="dbo.Invoices"] input');
	await page.waitForTimeout(300);
	await page.screenshot({ path: out });
	console.log(`Screenshot: ${out} (${fs.statSync(out).size} bytes)`);

	// The result, with the global selection of the tables it found.
	await post(page, {
		command: 'dataCompareResult', database: 'Sales', reference: 'SalesCopy', durationMs: 900,
		tables: [
			{
				schema: 'dbo', name: 'Customers', key: ['id'], columns: ['id', 'name', 'amount'], identityColumn: null,
				counts: { added: 23, modified: 7, removed: 3, same: 12470 }, truncated: false,
				added: [{ id: 9001, name: 'Dana', amount: 40 }],
				removed: [{ id: 12, name: 'Alice', amount: 10 }],
				modified: [{ key: [2], before: { id: 2, name: 'Bob', amount: 20 }, after: { id: 2, name: 'Bobby', amount: 25 }, changedColumns: ['name', 'amount'] }]
			},
			{
				schema: 'dbo', name: 'Orders', key: ['id'], columns: ['id', 'total'], identityColumn: null,
				counts: { added: 0, modified: 0, removed: 0, same: 4821 }, truncated: false, added: [], removed: [], modified: []
			}
		]
	});
	await page.waitForTimeout(300);
	const result = out.replace(/\.png$/, '-result.png');
	await page.screenshot({ path: result });
	console.log(`Screenshot: ${result} (${fs.statSync(result).size} bytes)`);
	await browser.close();
})();
