const { loadPlaywright, openPage, post, sent, clearSent, checker } = require('./harness');

const playwright = loadPlaywright();

const TABLE = {
	schema: 'dbo', name: 'Customers', key: ['id'], columns: ['id', 'name', 'amount'],
	excludedColumns: [], rowCountReference: 100, rowCountCurrent: 103
};
const TABLE2 = {
	schema: 'dbo', name: 'Orders', key: ['id'], columns: ['id', 'total'],
	excludedColumns: [], rowCountReference: 20, rowCountCurrent: 20
};
const NOT_COMPARABLE = { schema: 'dbo', name: 'Log', reason: 'No primary key, and no unique key whose columns are all NOT NULL.' };

const RESULT_TABLE = {
	schema: 'dbo', name: 'Customers', key: ['id'], columns: ['id', 'name', 'amount'], identityColumn: null,
	counts: { added: 1, modified: 1, removed: 1, same: 1 }, truncated: false,
	added: [{ id: 4, name: 'Dana', amount: 40 }],
	removed: [{ id: 1, name: 'Alice', amount: 10 }],
	modified: [{ key: [2], before: { id: 2, name: 'Bob', amount: 20 }, after: { id: 2, name: 'Bobby', amount: 25 }, changedColumns: ['name', 'amount'] }]
};

suite('e2e: the Compare tab, Data mode', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	test('listing tables, comparing, the detail, selection, script and apply', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['Sales'], currentDatabase: 'Sales' });

		await p.click('[data-tab=compare]');
		await p.click('#compareModeData');
		check(await p.isVisible('#compareDataView') && !(await p.isVisible('#compareRefView')) && !(await p.isVisible('#compareRecentView')), 'the Data view shows, the others hide');
		check(await p.isDisabled('#dataListTablesBtn'), 'List tables waits for a reference');

		await post(p, { command: 'compareSources', database: 'Sales', snapshots: [], databases: ['SalesCopy'], support: { supported: true } });
		const options = await p.$$eval('#dataCompareReference option', os => os.map(o => o.value));
		check(options.includes('SalesCopy'), `the other database is offered as a reference (${options})`);
		await p.selectOption('#dataCompareReference', 'SalesCopy');
		check(!(await p.isDisabled('#dataListTablesBtn')), 'List tables is available once a reference is picked');

		await clearSent(p);
		await p.click('#dataListTablesBtn');
		check((await sent(p)).some(m => m.command === 'getDataCompareTables' && m.database === 'Sales' && m.reference === 'SalesCopy'), 'the tables are asked for');

		await post(p, { command: 'dataCompareTables', database: 'Sales', reference: 'SalesCopy', comparable: [TABLE], notComparable: [NOT_COMPARABLE], onlyInReference: [], onlyInCurrent: [], support: { supported: true, reason: '' } });
		check(await p.isVisible('#dataTablePicker'), 'the table picker shows');
		const rows = await p.$$eval('#dataTableList .compare-row', rs => rs.map(r => r.dataset.id));
		check(JSON.stringify(rows) === JSON.stringify(['dbo.Customers', 'dbo.Log']), `both the comparable and not-comparable tables are listed (${rows})`);
		check(!(await p.isChecked('#dataTableList .compare-row[data-id="dbo.Customers"] input')), 'no table is checked by default');
		check(await p.isDisabled('#dataTableList .compare-row[data-id="dbo.Log"] input'), 'the not-comparable table cannot be checked');
		check(await p.isDisabled('#dataRunCompareBtn'), 'nothing to compare while no table is ticked');
		check((await p.textContent('#dataTableSelected')).startsWith('0 table(s) to compare'), `the foot says what will be compared (${await p.textContent('#dataTableSelected')})`);
		check((await p.textContent('#dataTableSummary')).includes('Nothing is ticked yet'), 'the picker says what the ticks are for');

		// Ticking a table: the comparison is on the ticked tables only.
		await p.click('#dataTableList .compare-row[data-id="dbo.Customers"] input');
		check(await p.isChecked('#dataTableList .compare-row[data-id="dbo.Customers"] input'), 'the table is ticked');
		check(!(await p.isDisabled('#dataRunCompareBtn')), 'Compare data is available');
		check(await p.textContent('#dataRunCompareLabel') === 'Compare 1 table', `the button says what it will do (${await p.textContent('#dataRunCompareLabel')})`);
		check(await p.isChecked('#dataTableSelectAll'), 'the master box is on when every table shown is ticked');

		// Unchecking every table at once, then checking them again.
		await p.click('#dataTableSelectNoneBtn');
		check(!(await p.isChecked('#dataTableList .compare-row[data-id="dbo.Customers"] input')), 'Uncheck all unchecks the tables');
		check(await p.isDisabled('#dataRunCompareBtn'), 'nothing to compare when no table is checked');
		check(!(await p.isChecked('#dataTableSelectAll')), 'the master box is off when no table is checked');

		await p.click('#dataTableSelectAll');
		check(await p.isChecked('#dataTableList .compare-row[data-id="dbo.Customers"] input'), 'the master box checks the tables back');
		check(!(await p.isDisabled('#dataRunCompareBtn')), 'Compare data is available again');

		// Clicking the row toggles its box, like a click on the box itself.
		await p.click('#dataTableList .compare-row[data-id="dbo.Customers"] .compare-name');
		check(!(await p.isChecked('#dataTableList .compare-row[data-id="dbo.Customers"] input')), 'a click on the row unchecks the table');
		await p.click('#dataTableList .compare-row[data-id="dbo.Customers"] .compare-name');
		check(await p.isChecked('#dataTableList .compare-row[data-id="dbo.Customers"] input'), 'a click on the row checks it back');

		// The filter narrows what the master box acts on.
		await p.fill('#dataTableFilter', 'log');
		await p.waitForTimeout(60);
		check(await p.isVisible('#dataTableList .compare-row[data-id="dbo.Customers"]') === false, 'the filter hides the tables that do not match');
		check(await p.isVisible('#dataTableList .compare-row[data-id="dbo.Log"]'), 'the table that matches is still there');
		check(await p.isDisabled('#dataTableSelectAll'), 'the master box has nothing to check when no comparable table is shown');
		await p.fill('#dataTableFilter', '');
		await p.waitForTimeout(60);
		check(await p.isVisible('#dataTableList .compare-row[data-id="dbo.Customers"]'), 'clearing the filter brings the tables back');

		await clearSent(p);
		await p.click('#dataRunCompareBtn');
		const runMessage = (await sent(p)).find(m => m.command === 'runDataCompare');
		check(runMessage && JSON.stringify(runMessage.tables) === JSON.stringify(['dbo.Customers']), `the picked table is compared (${JSON.stringify(runMessage)})`);

		await post(p, { command: 'dataCompareResult', database: 'Sales', reference: 'SalesCopy', tables: [RESULT_TABLE], durationMs: 420 });
		check(await p.isVisible('#dataCompareResult') && !(await p.isVisible('#dataTablePicker')), 'the result shows, the picker hides');
		const resultRows = await p.$$eval('#dataResultList .compare-row', rs => rs.length);
		check(resultRows === 3, `the three differing rows are listed (${resultRows})`);
		const detailTitle = await p.textContent('.compare-detail-title');
		check(/dbo\.Customers/.test(detailTitle), `a row is shown by default (${detailTitle})`);

		// A removed row's detail: Differences by default, no "Current" tab.
		await p.click('.compare-row:has(i[title="Not in the current database"])');
		check(await p.isDisabled('[data-view="after"]'), 'a removed row has no "Current" side');
		await p.click('[data-view="before"]');
		const beforeText = await p.textContent('#dataResultDetail');
		check(beforeText.includes('Alice'), `the reference row is shown (${beforeText})`);

		// A modified row's Differences tab: only the changed columns, old -> new.
		await p.click('.compare-row:has(i[title="Different from the reference"])');
		const changesText = await p.textContent('#dataResultDetail');
		check(changesText.includes('Bob') && changesText.includes('Bobby'), `the column change is shown (${changesText})`);

		// Deselecting the only table disables the footer actions.
		await p.click('#dataResultList .compare-group input[type="checkbox"]');
		check(await p.isDisabled('#dataScriptBtn') && await p.isDisabled('#dataExportBtn') && await p.isDisabled('#dataApplyBtn'), 'nothing to script once the table is unchecked');
		await p.click('#dataResultList .compare-group input[type="checkbox"]');
		check(!(await p.isDisabled('#dataScriptBtn')), 'checking it back re-enables the actions');

		// Unchecking every table of the result at once.
		await p.click('#dataResultSelectNoneBtn');
		check(await p.isDisabled('#dataScriptBtn') && await p.isDisabled('#dataExportBtn') && await p.isDisabled('#dataApplyBtn'), 'Uncheck all leaves nothing to script');
		check(!(await p.isChecked('#dataResultSelectAll')), 'the master box is off when no table of the result is checked');
		await p.click('#dataResultSelectAll');
		check(!(await p.isDisabled('#dataScriptBtn')), 'the master box checks the tables back');
		check(await p.isChecked('#dataResultSelectAll'), 'the master box is on again');

		await clearSent(p);
		await p.click('#dataScriptBtn');
		const scriptMessage = (await sent(p)).find(m => m.command === 'buildDataScript');
		check(scriptMessage && JSON.stringify(scriptMessage.ids) === JSON.stringify(['dbo.Customers']), `the script is asked for the selected table (${JSON.stringify(scriptMessage)})`);

		await clearSent(p);
		await p.click('#dataApplyBtn');
		check(await p.evaluate(() => document.getElementById('dataApplyOverlay').classList.contains('visible')), 'the Apply dialog opens');
		check((await sent(p)).some(m => m.command === 'getCompareTargets'), 'the Apply dialog asks for the targets');

		check(p.errors.length === 0, `no console error (${p.errors.join(' | ')})`);
		check.done();
	});

	test('a table that is on one side only is named, and the picker can be reached again', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['Sales'], currentDatabase: 'Sales' });

		await p.click('[data-tab=compare]');
		await p.click('#compareModeData');
		await post(p, { command: 'compareSources', database: 'Sales', snapshots: [], databases: ['SalesCopy'], support: { supported: true } });
		await p.selectOption('#dataCompareReference', 'SalesCopy');
		await post(p, {
			command: 'dataCompareTables', database: 'Sales', reference: 'SalesCopy',
			comparable: [TABLE, TABLE2], notComparable: [NOT_COMPARABLE],
			onlyInReference: ['dbo.Legacy'], onlyInCurrent: ['dbo.BrandNew'],
			support: { supported: true, reason: '' }
		});

		const ids = await p.$$eval('#dataTableList .compare-row', rs => rs.map(r => r.dataset.id));
		check(ids.includes('dbo.Legacy') && ids.includes('dbo.BrandNew'), `the tables that are on one side only are listed (${ids})`);
		check(await p.isDisabled('#dataTableList .compare-row[data-id="dbo.Legacy"] input'), 'a table that is on one side only cannot be checked');
		const note = await p.textContent('#dataTableList .compare-row[data-id="dbo.Legacy"]');
		check(/reference/i.test(note), `the reason is said (${note})`);

		// The master box acts on the tables that can be compared.
		await p.click('#dataTableSelectNoneBtn');
		check(!(await p.isChecked('#dataTableList .compare-row[data-id="dbo.Customers"] input')), 'Uncheck all unchecks the comparable tables');
		check(await p.isDisabled('#dataTableList .compare-row[data-id="dbo.Legacy"] input'), 'a table that is on one side only stays out of the way');
		await p.click('#dataTableSelectAll');
		check(await p.isChecked('#dataTableList .compare-row[data-id="dbo.Orders"] input'), 'the master box checks the comparable tables back');

		// After a comparison, the picker is reachable again, with the tables that were compared still checked.
		await clearSent(p);
		await p.click('#dataRunCompareBtn');
		const runMessage = (await sent(p)).find(m => m.command === 'runDataCompare');
		check(runMessage && JSON.stringify(runMessage.tables) === JSON.stringify(['dbo.Customers', 'dbo.Orders']), `both tables are compared (${JSON.stringify(runMessage)})`);
		await post(p, { command: 'dataCompareResult', database: 'Sales', reference: 'SalesCopy', tables: [RESULT_TABLE], durationMs: 420 });
		check(await p.isVisible('#dataCompareResult'), 'the result shows');
		await p.click('#dataBackToTablesBtn');
		check(await p.isVisible('#dataTablePicker') && !(await p.isVisible('#dataCompareResult')), 'the picker comes back');
		check(await p.isChecked('#dataTableList .compare-row[data-id="dbo.Customers"] input'), 'the tables that were compared are still checked');

		check(p.errors.length === 0, `no console error (${p.errors.join(' | ')})`);
		check.done();
	});
});
