const { loadPlaywright, openPage, post, checker } = require('./harness');

const playwright = loadPlaywright();

// The tables panel of the Schema tab: three lists of the database's tables
// (the ones on screen, the ones the code uses most, and the rest of the
// database), each searched by table name or by column name.

const QUERY_GRAPH = {
	command: 'queryGraphResult', success: true,
	graph: {
		tables: [{ qualifiedName: 'dbo.Orders', access: 'direct' }, { qualifiedName: 'dbo.Customers', access: 'direct' }],
		joins: [{ from: 'dbo.Orders', to: 'dbo.Customers', condition: 'Orders.CustomerID = Customers.CustomerID', confident: true }],
		relationships: [{ fkName: 'FK_Orders_Customers', fromTable: 'dbo.Orders', toTable: 'dbo.Customers' }],
		unresolved: [], truncated: false
	}
};

const DOC_SEEDS = {
	command: 'footprintDocResult', success: true,
	doc: {
		tables: [
			{ qualifiedName: 'dbo.Orders', description: '', columns: [{ name: 'OrderID' }, { name: 'CustomerID' }], primaryKey: ['OrderID'], foreignKeys: [{ column: 'CustomerID', refTable: 'dbo.Customers' }] },
			{ qualifiedName: 'dbo.Customers', description: '', columns: [{ name: 'CustomerID' }], primaryKey: ['CustomerID'], foreignKeys: [] }
		]
	}
};

// The tables of the database, with their columns (to search a column name).
const CATALOG = {
	command: 'schemaCatalogResult', success: true, database: 'master',
	tables: [
		{ name: 'dbo.Orders', columns: ['OrderID', 'CustomerID'] },
		{ name: 'dbo.Customers', columns: ['CustomerID', 'Name'] },
		{ name: 'dbo.OrderLines', columns: ['OrderLineID', 'ProductId'] }
	]
};

// The tables the code uses most: a proposal, never an addition on its own.
const FREQUENT = {
	command: 'frequentTablesResult', success: true, database: 'master', available: true,
	tables: [{ qualifiedName: 'dbo.OrderLines', count: 7, objects: ['dbo.P1', 'dbo.P2'] }]
};

const DOC_ORDERLINES = {
	command: 'footprintDocResult', success: true,
	doc: {
		tables: [
			{ qualifiedName: 'dbo.OrderLines', description: '', columns: [{ name: 'OrderLineID' }, { name: 'ProductId' }], primaryKey: ['OrderLineID'], foreignKeys: [] }
		]
	}
};

const waitForLayout = (p) => p.waitForFunction(
	() => !document.getElementById('footprintSchemaGraph').classList.contains('fp-layout-pending'),
	null, { timeout: 60000 }
);

// The names the list on screen shows.
const listNames = (p) => p.evaluate(() => Array.from(
	document.querySelectorAll('#footprintTablesList .fp-tables-row')
).map(row => row.querySelector('span').textContent));

suite('e2e: the tables panel of the Schema tab', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async function () { if (browser) await browser.close(); });

	test('three lists: the tables on screen, the most used, and the others', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master' });
		await p.evaluate(() => window.footprintManager.openQueryGraph('select 1'));
		await post(p, QUERY_GRAPH);
		await p.click('.fp-tab[data-fptab="schema"]');
		await post(p, DOC_SEEDS);
		await waitForLayout(p);

		// The panel asks the host for its two lists.
		const asked = (await p.evaluate(() => window.__sent)).map(m => m.command);
		check(asked.includes('getSchemaCatalog'), 'the tables of the database are asked for: ' + asked.join(','));
		check(asked.includes('getFrequentTables'), 'the most used tables are asked for: ' + asked.join(','));

		await post(p, CATALOG);
		await post(p, FREQUENT);

		// The list on screen: the tables the schema draws.
		check(JSON.stringify(await listNames(p)) === JSON.stringify(['dbo.Orders', 'dbo.Customers']),
			'the tables on screen are listed: ' + JSON.stringify(await listNames(p)));

		// The most used list: a proposal, and the count of the objects.
		await p.click('.fp-tables-tab[data-fpltab="frequent"]');
		check(JSON.stringify(await listNames(p)) === JSON.stringify(['dbo.OrderLines']),
			'the most used table is listed: ' + JSON.stringify(await listNames(p)));
		const badge = await p.$eval('#footprintTablesList .fp-tables-badge', el => el.textContent);
		check(badge === '7', 'the number of objects that use it is shown: ' + badge);
		const nodesAfterFrequent = await p.evaluate(() => window.footprintManager._schemaCy.nodes().map(n => n.id()));
		check(!nodesAfterFrequent.includes('s::dbo.OrderLines'),
			'nothing is added to the schema on its own: ' + JSON.stringify(nodesAfterFrequent));

		// The other tables: the ones the schema does not show.
		await p.click('.fp-tables-tab[data-fpltab="all"]');
		check(JSON.stringify(await listNames(p)) === JSON.stringify(['dbo.OrderLines']),
			'the tables that are not on screen are listed: ' + JSON.stringify(await listNames(p)));

		// The search finds a table by the name of one of its columns.
		await p.fill('#footprintTablesSearch', 'productid');
		await p.waitForTimeout(120);
		check(JSON.stringify(await listNames(p)) === JSON.stringify(['dbo.OrderLines']),
			'a table is found by its column: ' + JSON.stringify(await listNames(p)));
		const hint = await p.$eval('#footprintTablesList .fp-tables-hint', el => el.textContent);
		check(hint === 'ProductId', 'the column that matched is named: ' + hint);

		// A click adds the table to the schema.
		await p.click('#footprintTablesList .fp-tables-row');
		await post(p, DOC_ORDERLINES);
		await waitForLayout(p);
		await p.waitForTimeout(600);
		const nodes = await p.evaluate(() => window.footprintManager._schemaCy.nodes().map(n => n.id()));
		check(nodes.includes('s::dbo.OrderLines'), 'the table is added to the schema: ' + JSON.stringify(nodes));

		// The zoom lands on the table that was just added.
		const selected = await p.evaluate(() => window.footprintManager._schemaCy.$(':selected').map(n => n.id()));
		check(selected.includes('s::dbo.OrderLines'), 'the added table is selected: ' + JSON.stringify(selected));
		const centered = await p.evaluate(() => {
			const cy = window.footprintManager._schemaCy;
			const node = cy.getElementById('s::dbo.OrderLines');
			const box = node.renderedBoundingBox();
			const pane = document.getElementById('footprintSchemaGraph').getBoundingClientRect();
			return {
				dx: Math.abs((box.x1 + box.x2) / 2 - pane.width / 2),
				dy: Math.abs((box.y1 + box.y2) / 2 - pane.height / 2)
			};
		});
		check(centered.dx < 80 && centered.dy < 80, 'the added table is in the middle of the pane: ' + JSON.stringify(centered));

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});

	test('nothing to show: the tabs are hidden and a message says so', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master' });

		// A query that reads no table: there is nothing to graph.
		await p.evaluate(() => window.footprintManager.openQueryGraph('select 1'));
		await post(p, {
			command: 'queryGraphResult', success: true,
			graph: { tables: [], joins: [], relationships: [], unresolved: [], truncated: false }
		});
		check(await p.$eval('#footprintTabs', el => el.hidden), 'the tabs are hidden');
		check(await p.$eval('#footprintEmpty', el => !el.hidden), 'the message is shown');
		const message = await p.$eval('#footprintEmpty', el => el.textContent);
		check(message.includes('No table found in this query'), 'the message says there is nothing to show: ' + message);
		check(await p.$eval('#footprintSchemaGraph', el => !el.textContent.includes('Loading')), 'no "Loading..." is left behind');

		// An object the index does not know: the same, with another reason.
		await p.evaluate(() => window.footprintManager.open('dbo.pMissing'));
		await post(p, {
			command: 'writeFootprintResult', success: true, objectName: 'dbo.pMissing',
			footprint: { found: false, target: null, tables: [], triggersFired: [], unresolved: [], parseIssues: [], truncated: false }
		});
		const other = await p.$eval('#footprintEmpty', el => el.textContent);
		check(other.includes('not in the dependency index'), 'the message says why there is nothing to show: ' + other);

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});

	test('the panel has nothing to show: its tabs are hidden and a message says so', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master', activeTab: 'explorer' });

		// An object that touches no table, in a database that has none.
		await p.evaluate(() => window.footprintManager.open('dbo.pEmpty'));
		await post(p, {
			command: 'writeFootprintResult', success: true, objectName: 'dbo.pEmpty',
			footprint: {
				found: true, target: { qualifiedName: 'dbo.pEmpty' }, tables: [], relationships: [],
				triggersFired: [], unresolved: [], parseIssues: [], truncated: false
			}
		});
		await post(p, { command: 'schemaCatalogResult', success: true, database: 'master', tables: [] });
		await post(p, { command: 'frequentTablesResult', success: true, database: 'master', available: true, tables: [] });
		await p.click('.fp-tab[data-fptab="schema"]');
		await p.waitForTimeout(200);

		check(await p.$eval('.fp-tables-tabs', el => el.hidden), 'the tabs of the panel are hidden');
		check(await p.$eval('#footprintTablesSearch', el => el.hidden), 'the search is hidden too');
		const message = await p.$eval('#footprintTablesList', el => el.textContent);
		check(message.includes('no table'), 'the panel says there is nothing to show: ' + message);

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});

	test('the Query tab left panel can still be resized while the popup is open', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1400, height: 900 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master' });
		// The Query tab's own left panel (Files / Instance), open.
		await p.evaluate(() => window.queryFileManager._setFilesPanel(true));
		await p.waitForTimeout(150);

		await p.evaluate(() => window.footprintManager.openQueryGraph('select 1'));
		await post(p, {
			command: 'queryGraphResult', success: true,
			graph: { tables: [{ qualifiedName: 'dbo.Orders', access: 'direct' }], joins: [], relationships: [], unresolved: [], truncated: false }
		});
		await p.waitForTimeout(400);
		check(await p.evaluate(() => document.querySelector('.modal-dialog-footprint').classList.contains('fp-maximized')),
			'the popup is maximized');

		// The drag bar of the panel is not under the popup: it is what the
		// cursor finds at its own place.
		const under = await p.evaluate(() => {
			const bar = document.getElementById('sqlFilesSplitter');
			const box = bar.getBoundingClientRect();
			const el = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
			return el ? (el.id || el.className) : 'none';
		});
		check(under === 'sqlFilesSplitter', 'the drag bar is under the cursor, not under the popup: ' + under);

		// And it can be dragged: the panel grows, and the popup follows.
		const before = await p.evaluate(() => document.getElementById('sqlFilesPanel').getBoundingClientRect().width);
		const bar = await p.evaluate(() => {
			const b = document.getElementById('sqlFilesSplitter').getBoundingClientRect();
			return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
		});
		await p.mouse.move(bar.x, bar.y);
		await p.mouse.down();
		await p.mouse.move(bar.x + 120, bar.y, { steps: 8 });
		await p.mouse.up();
		await p.waitForTimeout(400);
		const after = await p.evaluate(() => document.getElementById('sqlFilesPanel').getBoundingClientRect().width);
		check(after > before + 60, 'the panel was resized while the popup was open: ' + before + ' -> ' + after);

		const offset = await p.evaluate(() => document.getElementById('writeFootprintOverlay').style.getPropertyValue('--fp-left-offset'));
		check(offset !== '', 'the popup follows the panel: --fp-left-offset = ' + offset);

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});

	test('clicking a table of the schema centers the graph on it', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master' });
		await p.evaluate(() => window.footprintManager.openQueryGraph('select 1'));
		await post(p, QUERY_GRAPH);
		await p.click('.fp-tab[data-fptab="schema"]');
		await post(p, DOC_SEEDS);
		await waitForLayout(p);
		await post(p, CATALOG);

		// Zoomed out, the table is nowhere near the middle of the pane.
		await p.evaluate(() => window.footprintManager._schemaCy.zoom(0.3));
		await p.click('#footprintTablesList .fp-tables-row:has-text("dbo.Orders")');
		await p.waitForTimeout(600);

		// The rendered box of a node is in the pane's own coordinates: the
		// center of the table is compared with the center of the pane.
		const offset = await p.evaluate(() => {
			const cy = window.footprintManager._schemaCy;
			const node = cy.getElementById('s::dbo.Orders');
			const box = node.renderedBoundingBox();
			const pane = document.getElementById('footprintSchemaGraph').getBoundingClientRect();
			return {
				dx: Math.abs((box.x1 + box.x2) / 2 - pane.width / 2),
				dy: Math.abs((box.y1 + box.y2) / 2 - pane.height / 2)
			};
		});
		check(offset.dx < 80 && offset.dy < 80, 'the table is centered in the pane: ' + JSON.stringify(offset));

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});
});
