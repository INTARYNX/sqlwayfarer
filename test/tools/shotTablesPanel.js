const { loadPlaywright, openPage, post, tmpPath } = require('../e2e/harness');
const playwright = loadPlaywright();

(async () => {
	const browser = await playwright.chromium.launch();
	const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1400, height: 900 });
	await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
	await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master' });
	await p.evaluate(() => window.footprintManager.openQueryGraph('select 1'));
	await post(p, {
		command: 'queryGraphResult', success: true,
		graph: {
			tables: [
				{ qualifiedName: 'dbo.Orders', access: 'direct' },
				{ qualifiedName: 'dbo.Customers', access: 'direct' },
				{ qualifiedName: 'dbo.OrderLines', access: 'direct' }
			],
			joins: [{ from: 'dbo.Orders', to: 'dbo.Customers', condition: 'Orders.CustomerID = Customers.CustomerID', confident: true }],
			relationships: [{ fkName: 'FK_Orders_Customers', fromTable: 'dbo.Orders', toTable: 'dbo.Customers' }],
			unresolved: [], truncated: false
		}
	});
	await p.click('.fp-tab[data-fptab="schema"]');
	await post(p, {
		command: 'footprintDocResult', success: true,
		doc: { tables: [
			{ qualifiedName: 'dbo.Orders', description: '', columns: [{ name: 'OrderID' }, { name: 'CustomerID' }], primaryKey: ['OrderID'], foreignKeys: [{ column: 'CustomerID', refTable: 'dbo.Customers' }] },
			{ qualifiedName: 'dbo.Customers', description: '', columns: [{ name: 'CustomerID' }, { name: 'Name' }], primaryKey: ['CustomerID'], foreignKeys: [] },
			{ qualifiedName: 'dbo.OrderLines', description: '', columns: [{ name: 'OrderLineID' }, { name: 'ProductId' }], primaryKey: ['OrderLineID'], foreignKeys: [] }
		] }
	});
	await post(p, {
		command: 'schemaCatalogResult', success: true, database: 'master',
		tables: [
			{ name: 'dbo.Orders', columns: ['OrderID', 'CustomerID'] },
			{ name: 'dbo.Customers', columns: ['CustomerID', 'Name'] },
			{ name: 'dbo.OrderLines', columns: ['OrderLineID', 'ProductId'] },
			{ name: 'dbo.Invoices', columns: ['InvoiceID', 'CustomerID', 'Total'] },
			{ name: 'dbo.Products', columns: ['ProductID', 'Name', 'Price'] },
			{ name: 'dbo.Shipments', columns: ['ShipmentID', 'OrderID'] }
		]
	});
	await post(p, {
		command: 'frequentTablesResult', success: true, database: 'master', available: true,
		tables: [
			{ qualifiedName: 'dbo.Orders', count: 42, objects: ['dbo.P1'] },
			{ qualifiedName: 'dbo.Customers', count: 27, objects: ['dbo.P1'] },
			{ qualifiedName: 'dbo.OrderLines', count: 19, objects: ['dbo.P1'] },
			{ qualifiedName: 'dbo.Shipments', count: 8, objects: ['dbo.P1'] }
		]
	});
	await p.waitForFunction(() => !document.getElementById('footprintSchemaGraph').classList.contains('fp-layout-pending'), null, { timeout: 60000 });
	await p.waitForTimeout(500);

	const panel = await p.$('#footprintTablesPanel');
	await panel.screenshot({ path: tmpPath('panel-shown.png') });

	// The tab as a whole: the legend bar with the schema-wide controls.
	const legend = await p.$('#schemaLegend');
	await legend.screenshot({ path: tmpPath('panel-legend.png') });
	const dialog = await p.$('.modal-dialog-footprint');
	await dialog.screenshot({ path: tmpPath('panel-dialog.png') });

	await p.click('.fp-tables-tab[data-fpltab="frequent"]');
	await p.waitForTimeout(200);
	await panel.screenshot({ path: tmpPath('panel-frequent.png') });

	await p.click('.fp-tables-tab[data-fpltab="all"]');
	await p.fill('#footprintTablesSearch', 'customer');
	await p.waitForTimeout(200);
	await panel.screenshot({ path: tmpPath('panel-all.png') });

	// A table added from the list: the pane zooms on it.
	await p.fill('#footprintTablesSearch', '');
	await p.click('.fp-tables-tab[data-fpltab="all"]');
	await p.waitForTimeout(150);
	await p.click('#footprintTablesList .fp-tables-row:has-text("dbo.Invoices")');
	await p.waitForTimeout(1500);
	const graph = await p.$('#footprintSchemaGraph');
	await graph.screenshot({ path: tmpPath('panel-added-zoom.png') });

	// Nothing to show: the tabs are hidden and a message takes their place.
	await p.evaluate(() => window.footprintManager.openQueryGraph('select 1'));
	await post(p, {
		command: 'queryGraphResult', success: true,
		graph: { tables: [], joins: [], relationships: [], unresolved: [], truncated: false }
	});
	await p.waitForTimeout(300);
	const emptyDialog = await p.$('.modal-dialog-footprint');
	await emptyDialog.screenshot({ path: tmpPath('panel-empty.png') });

	// The panel with nothing at all to show: its tabs are hidden.
	await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master', activeTab: 'explorer' });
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
	await p.waitForTimeout(400);
	const emptyPanel = await p.$('#footprintTablesPanel');
	await emptyPanel.screenshot({ path: tmpPath('panel-empty-state.png') });

	// The popup maximized, with the Query tab's own left panel (Files /
	// Instance) and its drag bar still beside it.
	await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master', activeTab: 'query' });
	await p.evaluate(() => window.queryFileManager._setFilesPanel(true));
	await p.evaluate(() => window.footprintManager.openQueryGraph('select 1'));
	await post(p, {
		command: 'queryGraphResult', success: true,
		graph: {
			tables: [{ qualifiedName: 'dbo.Orders', access: 'direct' }, { qualifiedName: 'dbo.Customers', access: 'direct' }],
			joins: [], relationships: [], unresolved: [], truncated: false
		}
	});
	await p.waitForTimeout(600);
	await p.screenshot({ path: tmpPath('panel-with-side-panel.png') });

	console.log('screenshots done');
	await browser.close();
})();
