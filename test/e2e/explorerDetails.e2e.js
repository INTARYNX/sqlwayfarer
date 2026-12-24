const fs = require('fs');
const path = require('path');
const { loadPlaywright, openPage, checker } = require('./harness');

// The Explorer on real data: the answers of the real handlers, captured from
// AdventureWorks (npm run e2e:fixtures). The structure of a table is wider
// than the panel that shows it - the panel has to scroll, not widen the page.

const playwright = loadPlaywright();
const EXPLORER = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'explorer.json'), 'utf8'));

suite('e2e: the Explorer on AdventureWorks data', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	for (const theme of ['dark', 'light']) {
		test(`${theme}: the structure of a wide table scrolls in its panel, it does not widen the page`, async () => {
			const check = checker();
			const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1100, height: 760 });
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(200); };
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['AdventureWorks'], currentDatabase: 'AdventureWorks' });
			await p.click('.tab-button[data-tab=explorer]');
			await post(EXPLORER.find(m => m.command === 'objectsLoaded'));

			for (const details of EXPLORER.filter(m => m.command === 'tableDetailsLoaded')) {
				await p.evaluate(name => { appState.selectedObject = appState.allObjects.find(o => o.qualified_name === name) || appState.selectedObject; }, details.tableName);
				await post(details);
				const m = await p.evaluate(() => {
					const panel = document.querySelector('.details-panel').getBoundingClientRect();
					const list = document.querySelector('.selector-panel').getBoundingClientRect();
					return { overflow: document.documentElement.scrollWidth - window.innerWidth, panelRight: panel.right, listWidth: list.width, width: window.innerWidth };
				});
				check(m.overflow <= 0, `${details.tableName}: the page did not widen (${m.overflow}px too wide)`);
				check(m.panelRight <= m.width, `${details.tableName}: the details end inside the window (${m.panelRight} > ${m.width})`);
				check(m.listWidth >= 300, `${details.tableName}: the object list keeps its width (${Math.round(m.listWidth)}px)`);
			}
			check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
			await p.close();
			check.done();
		});
	}

	test('the object on screen: its header on every tab, its columns kept, its links', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1300, height: 800 });
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
		const last = c => p.evaluate(x => window.__sent.filter(m => m.command === x).pop(), c);
		const obj = (s, n, t) => ({ name: s === 'dbo' ? n : `${s}.${n}`, object_name: n, schema_name: s, qualified_name: `${s}.${n}`, object_type: t });
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['AppDb'], currentDatabase: 'AppDb' });
		await p.click('.tab-button[data-tab=explorer]');
		await post({ command: 'objectsLoaded', database: 'AppDb', objects: [obj('dbo', 'Orders', 'Table'), obj('Sales', 'Customers', 'Table'), obj('dbo', 'usp_Load', 'Procedure')] });
		const label = () => p.$$eval('.type-chip', els => els.map(e => e.textContent.trim().replace(/\s+/g, ' ')).join());
		check(await label() === 'Tables2,Views0,Procedures1,Functions0', 'each type says how many: ' + await label());
		check(!(await p.isVisible('#objectHeader')), 'no header before an object');

		await p.click('.object-item[data-name="Orders"]');
		const header = () => p.$eval('#objectHeader', e => e.textContent.replace(/\s+/g, ' ').trim());
		check((await header()).startsWith('dbo.Orders Table'), 'named as soon as it is picked: ' + await header());
		const col = (name, type, extra) => ({ COLUMN_NAME: name, DATA_TYPE: type, IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, CHARACTER_MAXIMUM_LENGTH: null, NUMERIC_PRECISION: null, NUMERIC_SCALE: null, DATETIME_PRECISION: null, IS_IDENTITY: 0, IS_COMPUTED: 0, ...extra });
		await post({
			command: 'tableDetailsLoaded', database: 'AppDb', tableName: 'dbo.Orders',
			columns: [col('Id', 'int', { NUMERIC_PRECISION: 10, NUMERIC_SCALE: 0 }), col('CustomerId', 'int', { NUMERIC_PRECISION: 10, NUMERIC_SCALE: 0 }), col('Note', 'nvarchar', { CHARACTER_MAXIMUM_LENGTH: -1, IS_NULLABLE: 'YES' }), col('Total', 'decimal', { NUMERIC_PRECISION: 18, NUMERIC_SCALE: 2 }), col('At', 'datetime2', { DATETIME_PRECISION: 3 }), col('Data', 'xml', { CHARACTER_MAXIMUM_LENGTH: -1 })],
			indexes: [{ index_name: 'PK_Orders', is_primary_key: true, is_unique: true, type_desc: 'CLUSTERED', columns: 'Id' }],
			foreignKeys: [{ fk_name: 'FK_C', column_name: 'CustomerId', referenced_table: 'Sales.Customers', referenced_column: 'Id' }],
			dependencies: { dependsOn: [], referencedBy: [{ referencing_object: 'dbo.usp_Load', referencing_object_type: 'Procedure', operations: ['SELECT'] }] },
			stats: { rowCount: 1234, dataKb: 80, indexKb: 16, reservedKb: 128 }
		});
		check((await header()).includes('1,234 rows'), 'with its size: ' + await header());
		const types = await p.$$eval('#detailsContent table:first-of-type td code', els => els.map(e => e.textContent).join());
		check(types.startsWith('int,int,nvarchar(max),decimal(18,2),datetime2(3),xml'), 'the types as they are written: ' + types);
		const heads = await p.$$eval('#detailsContent table:first-of-type th', els => els.map(e => e.textContent).join());
		check(heads === 'Name,Type,Null,Used by', 'no column for what the table does not have: ' + heads);
		check(await p.locator('.col-pk').count() === 1 && await p.locator('.col-fk').count() === 1, 'the keys are marked');
		check(await p.$$eval('.index-badge', els => els.map(e => e.textContent.trim()).join()) === 'Primary Key,Clustered', 'a primary key is not said to be unique as well');

		// Graph asks for the dependencies alone: the columns stay.
		await p.click('[data-details-tab=graph]');
		await post({ command: 'objectDetailsLoaded', database: 'AppDb', objectName: 'dbo.Orders', objectType: 'Table', dependencies: { dependsOn: [], referencedBy: [] }, definition: null });
		check((await header()).includes('1,234 rows'), 'the header is there on Graph too');
		await p.click('[data-details-tab=structure]');
		check((await p.textContent('#detailsContent')).includes('CustomerId'), 'the columns are still there after the graph');

		await p.click('#objectMoreBtn');
		check((await p.$$eval('.script-menu-item', els => els.map(e => e.textContent))).includes('Copy name'), 'the menu of the object');
		await p.keyboard.press('Escape');
		await p.click('#showRowsBtn');
		check(await p.evaluate(() => appState.activeTab) === 'dataBrowser', 'Rows opens the Data tab');
		await p.click('.tab-button[data-tab=explorer]');

		await p.click('#detailsContent .dep-link[data-name="Customers"]');
		check((await last('getTableDetails')).table === 'Sales.Customers' && await p.$eval('.object-item.selected', e => e.dataset.name) === 'Sales.Customers', 'a foreign key leads to its table, picked in the list');

		await p.click('.type-chip:has(#filterTable)');
		check(await p.$$eval('.object-item:not(.hidden)', els => els.map(e => e.dataset.name).join()) === 'usp_Load', 'a type is hidden with a click');
		await p.click('#selectAllTypesBtn');
		check(await p.textContent('#objectCount') === '3 objects', 'All brings them back');
		// A procedure: its footprint stands out beside its name, the script to call it is in the menu.
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('.object-item[data-name="usp_Load"]');
		await post({ command: 'objectDetailsLoaded', database: 'AppDb', objectName: 'dbo.usp_Load', objectType: 'Procedure', dependencies: { dependsOn: [], referencedBy: [] }, definition: 'x' });
		const [name, footprint] = await p.$$eval('.object-header-type, #writeFootprintBtn', els => els.map(e => e.getBoundingClientRect().toJSON()));
		check(footprint.left - name.right < 30 && await p.locator('#writeFootprintBtn.primary').count() === 1, 'the footprint is beside the name');
		check(!(await last('generateScript')), 'no script is asked for');
		await p.click('#objectMoreBtn');
		check((await p.$$eval('.script-menu-item', els => els.map(e => e.textContent))).includes('Script: EXEC template'), 'the menu gives the script');
		await p.keyboard.press('Escape');
		await p.click('#writeFootprintBtn');
		check(await p.isVisible('#writeFootprintOverlay'), 'the footprint opens');
		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('nothing of the object that was left stays under the name of another object, or of another database', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1300, height: 800 });
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(60); };
		const last = c => p.evaluate(x => window.__sent.filter(m => m.command === x).pop(), c);
		const obj = n => ({ name: n, object_name: n, schema_name: 'dbo', qualified_name: `dbo.${n}`, object_type: 'Procedure' });
		const deps = { dependsOn: [{ referenced_object: 'dbo.OldTable', schema_name: 'dbo', object_name: 'OldTable' }], referencedBy: [] };
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['Test', 'Prod'], currentDatabase: 'Test' });
		await p.click('.tab-button[data-tab=explorer]');
		await post({ command: 'objectsLoaded', database: 'Test', objects: [obj('usp_Old'), obj('usp_New')] });
		const fill = async () => {
			await p.click('.object-item[data-name="usp_Old"]');
			await post({ command: 'objectDetailsLoaded', database: 'Test', objectName: 'dbo.usp_Old', objectType: 'Procedure', dependencies: deps, definition: 'CREATE PROC dbo.usp_Old AS SELECT 1 AS OldTable' });
			await p.click('.details-tab-button[data-details-tab=tree]');
			await post({ command: 'dependencyTreeResult', database: 'Test', objectName: 'dbo.usp_Old', dependencyTree: { name: 'dbo.usp_Old', dependencies: [{ name: 'dbo.OldTable', dependencies: [] }] } });
			await p.click('.details-tab-button[data-details-tab=graph]');
			await post({ command: 'objectDetailsLoaded', database: 'Test', objectName: 'dbo.usp_Old', objectType: 'Procedure', dependencies: deps, definition: 'CREATE PROC dbo.usp_Old AS SELECT 1 AS OldTable' });
			await p.waitForSelector('#graphContainer svg');
			await p.click('.details-tab-button[data-details-tab=code]');
		};
		const shown = () => p.evaluate(() => ['detailsContent', 'treeContainer', 'graphContainer', 'codeContainer'].filter(id => /OldTable|usp_Old/.test(document.getElementById(id).textContent)).join());
		await fill();
		check(await shown() === 'detailsContent,treeContainer,graphContainer,codeContainer', 'the four tabs are filled: ' + await shown());
		await p.click('.object-item[data-name="usp_New"]');
		await p.waitForTimeout(250);
		check(await shown() === '', 'another object that is long to come: ' + await shown());
		check(/Loading dbo\.usp_New/.test(await p.textContent('#detailsContent')), 'and it says it is loading');
		await fill();
		await p.selectOption('#databaseSelect', 'Prod');
		check(await shown() === '', 'another database: ' + await shown());

		// A link to another database: its tabs ask that database.
		await p.evaluate(() => window.explorerManager.revealExternalObject('Test', 'dbo', 'usp_Old'));
		await post({ command: 'objectDetailsLoaded', database: 'Test', objectName: 'dbo.usp_Old', objectType: 'Procedure', dependencies: deps, definition: null });
		await p.click('.details-tab-button[data-details-tab=tree]');
		check((await last('getDependencyTree')).database === 'Test', 'the tree of the object is asked to its database');
		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('an object of another database says which one, and what is not known without its index', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['AppDb', 'Archive'], currentDatabase: 'AppDb' });
		await post({ command: 'objectsLoaded', database: 'AppDb', objects: [{ name: 'dbo.T', object_name: 'T', schema_name: 'dbo', qualified_name: 'dbo.T', object_type: 'Table' }] });
		await post({ command: 'indexStatus', database: 'AppDb', state: 'ready' });
		await p.evaluate(() => window.explorerManager.revealExternalObject('Archive', 'dbo', 'Clients'));
		await post({ command: 'tableDetailsLoaded', database: 'Archive', tableName: 'dbo.Clients', columns: [], indexes: [], foreignKeys: [], dependencies: { dependsOn: [], referencedBy: [], notIndexed: true }, stats: null });
		check((await p.textContent('.object-header-name')) === 'Archive.dbo.Clients', 'the database is in the name: ' + await p.textContent('.object-header-name'));
		const text = await p.textContent('#detailsContent');
		check(/index of Archive is not built/.test(text) && /Not known without the index/.test(text), 'the missing index is the one of its database');
		check(!(await p.$('#detailsContent [data-index-action=build]')), 'no button that would build the other one');
		await p.click('#objectList [role=option], #objectList .object-item');
		check((await p.textContent('.object-header-name')) === 'dbo.T', 'nothing is added to an object of the database of the selector');
		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});
});
