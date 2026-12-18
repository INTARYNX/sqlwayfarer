const { loadPlaywright, openPage, post, checker } = require('./harness');

const playwright = loadPlaywright();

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
	doc: { tables: [
		{ qualifiedName: 'dbo.Orders', description: '', columns: [], primaryKey: ['OrderID'], foreignKeys: [{ column: 'CustomerID', refTable: 'dbo.Customers' }] },
		{ qualifiedName: 'dbo.Customers', description: '', columns: [], primaryKey: ['CustomerID'], foreignKeys: [] }
	] }
};

const waitForLayout = (p) => p.waitForFunction(
	() => !document.getElementById('footprintSchemaGraph').classList.contains('fp-layout-pending'),
	null, { timeout: 60000 }
);

suite('e2e: diagram export (SVG and PNG)', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	test('the graph and schema toolbars export the visible diagram, and the host answer is shown', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master' });
		await p.evaluate(() => window.footprintManager.openQueryGraph('select 1'));
		await post(p, QUERY_GRAPH);

		// --- Graph tab: SVG ---
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('.graph-zoom-controls[data-for="graph"] [data-zoom-action="export-svg"]');
		const svgMessage = (await p.evaluate(() => window.__sent)).find(m => m.command === 'exportGraphImage');
		check(!!svgMessage, 'the SVG export posts exportGraphImage');
		check(svgMessage && svgMessage.format === 'SVG' && svgMessage.encoding === 'utf8', 'SVG format and encoding');
		check(svgMessage && svgMessage.defaultName.endsWith('.svg'), 'SVG default file name: ' + (svgMessage && svgMessage.defaultName));
		check(svgMessage && svgMessage.data.includes('<svg xmlns="http://www.w3.org/2000/svg"'), 'the SVG document is valid');
		check(svgMessage && svgMessage.data.includes('>dbo.Orders</text>'), 'the node labels are in the SVG');
		check(svgMessage && svgMessage.data.includes('Orders.CustomerID') && svgMessage.data.includes('Customers.CustomerID'), 'the join label is in the SVG');

		// --- Graph tab: PNG ---
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('.graph-zoom-controls[data-for="graph"] [data-zoom-action="export-png"]');
		const pngMessage = (await p.evaluate(() => window.__sent)).find(m => m.command === 'exportGraphImage');
		check(!!pngMessage, 'the PNG export posts exportGraphImage');
		check(pngMessage && pngMessage.format === 'PNG' && pngMessage.encoding === 'base64', 'PNG format and encoding');
		check(pngMessage && pngMessage.defaultName.endsWith('.png'), 'PNG default file name');
		check(pngMessage && pngMessage.data.length > 100, 'PNG base64 data is there (' + (pngMessage && pngMessage.data.length) + ' chars)');

		// --- Schema tab: SVG includes the schema nodes ---
		await p.click('.fp-tab[data-fptab="schema"]');
		await post(p, DOC_SEEDS);
		await waitForLayout(p);
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('.graph-zoom-controls[data-for="schema"] [data-zoom-action="export-svg"]');
		const schemaMessage = (await p.evaluate(() => window.__sent)).find(m => m.command === 'exportGraphImage');
		check(!!schemaMessage, 'the schema SVG export posts exportGraphImage');
		check(schemaMessage && schemaMessage.defaultName.startsWith('schema_'), 'the schema export is named after the schema: ' + (schemaMessage && schemaMessage.defaultName));
		check(schemaMessage && schemaMessage.data.includes('>dbo.Orders</text>'), 'the schema nodes are in the SVG');

		// --- The host answer shows in the modal header ---
		await post(p, { command: 'graphExported', success: true, path: 'C:\\Out\\diagram.svg', format: 'SVG' });
		check((await p.locator('#footprintExportStatus').textContent()).includes('SVG saved to C:\\Out\\diagram.svg'), 'the saved path is shown');
		await post(p, { command: 'graphExported', success: false, message: 'Disk full', format: 'PNG' });
		check((await p.locator('#footprintExportStatus').textContent()).includes('PNG export failed: Disk full'), 'a failure is shown');

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});
});
