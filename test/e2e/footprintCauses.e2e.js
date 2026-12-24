const { loadPlaywright, openPage, checker } = require('./harness');

// What is reached without the code saying it: a queue, a cascade, a trigger of the database.
const playwright = loadPlaywright();
const table = (name, viaTriggerFrom) => ({ qualifiedName: `dbo.${name}`, schema: 'dbo', name, database: null, kind: 'table', access: 'write', viaTriggerOnly: !!viaTriggerFrom, conditional: false, viaTriggerFrom: viaTriggerFrom || null });
const FOOTPRINT = {
	command: 'writeFootprintResult', success: true, objectName: 'dbo.Fire',
	footprint: {
		found: true, target: { qualifiedName: 'dbo.Fire', type: 'P' }, triggersFired: ['TR_Audit'], unresolved: [], parseIssues: [], unreadable: [], dynamic: ['dbo.BuildsSql'], truncated: false,
		messages: [{ queue: 'dbo.AsyncQueue', procedure: 'dbo.ReadQueue', from: null, sure: true }],
		tables: [
			table('AsyncTarget', { table: 'dbo.AsyncQueue', trigger: 'dbo.ReadQueue', queue: true }), table('Child', { table: 'dbo.Parent', trigger: 'FK_Child', cascade: true }),
			table('DdlAudit', { table: null, trigger: 'TR_Audit', ddl: true }), table('Parent'),
			{ ...table('History'), alsoVia: { table: 'dbo.Parent', trigger: 'dbo.trParent' } }
		]
	}
};

suite('e2e: the causes of a write in the footprint', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	for (const theme of ['dark', 'light']) {
		test(`${theme}: a queue, a cascade and a trigger of the database are on the graph and in the summary`, async () => {
			const check = checker();
			const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1300, height: 850 });
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(250); };
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Shop'], currentDatabase: 'Shop' });
			await p.click('.tab-button[data-tab=explorer]');
			await p.evaluate(() => window.footprintManager.open('dbo.Fire'));
			await post(FOOTPRINT);
			const edges = await p.evaluate(() => window.footprintManager._cy.edges().map(edge => `${edge.source().id()} > ${edge.target().id()}`));
			for (const wanted of ['tbl::dbo.AsyncQueue > tbl::dbo.AsyncTarget', 'tbl::dbo.Parent > tbl::dbo.Child', 'tbl::dbo.Parent > tbl::dbo.History']) check(edges.includes(wanted), `${wanted} in ${edges.join(', ')}`);
			check(edges.some(edge => /dbo\.Fire > tbl::dbo\.DdlAudit$/.test(edge)), `the trigger of the database starts from the procedure: ${edges.join(', ')}`);
			const text = await p.evaluate(() => document.querySelector('.modal-dialog-footprint').innerText);
			check(/cascade of a foreign key/.test(text) && /1 via trigger/.test(text) && /queue/.test(text), `the summary tells them apart: ${text.slice(0, 400)}`);
			check(/dbo\.BuildsSql runs SQL built at run time/.test(text), 'the SQL that cannot be read is said');
			check(await p.locator('#fpLegendQueue').isVisible(), 'the legend has the queue');
			if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}/causes-${theme}.png` });
			check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
			await p.close();
			check.done();
		});
	}
});
