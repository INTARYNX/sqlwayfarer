const fs = require('fs');
const path = require('path');
const { loadPlaywright, openPage, checker } = require('./harness');

// The Proof tab, with the answers of two real runs of dbo.PlaceOrder (test/liveExecutionProof.test.js):
// one that places an order, one whose customer does not exist, which goes through the CATCH.

const playwright = loadPlaywright();
const [PLACED, FAILED] = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'proof.json'), 'utf8'));
const table = (qualifiedName, access, extra) => ({ qualifiedName, schema: 'dbo', name: qualifiedName.slice(4), database: null, kind: 'table', access, viaTriggerOnly: false, conditional: false, viaTriggerFrom: null, ...extra });
const FOOTPRINT = {
	command: 'writeFootprintResult', success: true, objectName: 'dbo.PlaceOrder',
	footprint: {
		found: true, target: { qualifiedName: 'dbo.PlaceOrder', type: 'P' }, triggersFired: ['dbo.trOrders'], unresolved: [], parseIssues: [], relationships: [], missingIndexes: [],
		tables: [table('dbo.Audit', 'write', { viaTriggerOnly: true, viaTriggerFrom: { table: 'dbo.Orders', trigger: 'dbo.trOrders' } }), table('dbo.Customers', 'write'), table('dbo.ErrorLog', 'write', { conditional: true }), table('dbo.Orders', 'write'), table('dbo.Staging', 'write')]
	}
};

suite('e2e: the Proof tab of the footprint', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	for (const theme of ['dark', 'light']) {
		test(`${theme}: a run confirms, contradicts and completes the footprint`, async () => {
			const check = checker();
			const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1200, height: 780 });
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(120); };
			const sent = command => p.evaluate(c => window.__sent.filter(m => m.command === c).pop(), command);
			const shot = async name => { if (process.env.PROOF_SHOT) await p.screenshot({ path: `${process.env.PROOF_SHOT}/${name}-${theme}.png` }); };
			const group = label => p.evaluate(text => {
				const names = [];
				let inside = false;
				for (const row of document.getElementById('proofList').children) {
					if (row.classList.contains('compare-group')) inside = row.textContent.startsWith(text);
					else if (inside && row.classList.contains('proof-row')) names.push(row.querySelector('.proof-name').textContent);
				}
				return names.join();
			}, label);
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Shop'], currentDatabase: 'Shop' });
			await p.click('.tab-button[data-tab=explorer]');
			await p.evaluate(() => window.footprintManager.open('dbo.PlaceOrder'));
			await post(FOOTPRINT);
			const asked = await sent('getProofCall');
			check(asked && asked.objectName === 'dbo.PlaceOrder' && asked.type === 'P', 'the call is asked for');
			await post({ command: 'proofCall', database: 'Shop', objectName: 'dbo.PlaceOrder', call: 'EXEC [dbo].[PlaceOrder]\n    @customer = 0, -- int\n    @year = 0; -- int' });
			await p.click('[data-fptab=proof]');
			check((await p.inputValue('#proofCall')).startsWith('EXEC [dbo].[PlaceOrder]') && (await p.textContent('#proofList')).includes('rolled back'), 'the call is there, and the tab says what it does');
			await shot('proof-before');

			await p.fill('#proofCall', 'EXEC dbo.PlaceOrder 1, 2026');
			await p.click('#proofRunBtn');
			check((await sent('runProof')).call === 'EXEC dbo.PlaceOrder 1, 2026' && await p.isVisible('#proofStopBtn') && !(await p.isVisible('#proofRunBtn')), 'the call that was typed is run');
			await post({ command: 'proofProgress', database: 'Shop', objectName: 'dbo.PlaceOrder', plans: 100 });
			check((await p.textContent('#proofNote')).includes('100 statements'), 'its progress');
			await post({ command: 'proofResult', database: 'Shop', objectName: 'dbo.PlaceOrder', result: { ...PLACED, errors: ["Procedure expects parameter '@year'."], evidence: { ...PLACED.evidence, plans: 0 } } });
			check((await p.textContent('#proofNote')).includes('expects parameter') && !(await p.textContent('#proofList')).includes('After 1 run'), 'a call that never started is not a run');
			await post({ command: 'proofResult', database: 'Shop', objectName: 'dbo.PlaceOrder', result: PLACED });
			check(await group('Not predicted') === 'dbo.Archive_2026', `the dynamic SQL is a surprise (${await group('Not predicted')})`);
			check(await group('Confirmed') === 'dbo.Audit,dbo.Customers,dbo.Orders,dbo.Staging', `confirmed (${await group('Confirmed')})`);
			check(await group('Not seen') === 'dbo.ErrorLog', 'the CATCH was not seen');
			check((await p.textContent('#proofList')).includes('dbo.Opaque'), 'what the server does not say is said');
			check((await p.textContent('.proof-views .active')) === 'dbo.PlaceOrder', 'the code of the object comes first');
			check((await p.$$eval('#proofDetail .proof-line.not-run', els => els.map(e => e.querySelector('.proof-number').textContent))).join() === '6,13', 'the lines that did not run');
			check((await p.textContent('#proofDetail .proof-line.ran >> nth=0')).includes('INSERT dbo.Orders'), 'the ones that ran, with their facts');
			await shot('proof-after');
			await p.click('.proof-views >> text=Written columns');
			check((await p.textContent('.proof-columns')).includes('dbo.Audit.Amount') && (await p.textContent('.proof-columns')).includes('dbo.Orders.Total'), 'where the written columns come from');
			check(!(await p.isVisible('#proofLegend')) && (await p.textContent('.proof-columns')).includes('@customer') && !(await p.textContent('.proof-columns')).includes('getidentity'), 'their values in plain words');
			await shot('proof-columns');

			await p.click('[data-fptab=graph]');
			const node = id => p.evaluate(n => { const e = window.footprintManager._cy.getElementById(`tbl::${n}`); return e.length ? [e.data('proof'), e.data('label')].join() : null; }, id);
			check(await node('dbo.Orders') === 'confirmed,✓ dbo.Orders' && await node('dbo.Archive_2026') === 'surprise,⚠ dbo.Archive_2026' && await node('dbo.ErrorLog') === 'unseen,dbo.ErrorLog', 'the graph says it too');
			check(await p.isVisible('#fpLegendProof'), 'and its legend says what the marks mean');
			await shot('proof-graph');

			await p.click('[data-fptab=proof]');
			await p.click('#proofRunBtn');
			await post({ command: 'proofResult', database: 'Shop', objectName: 'dbo.PlaceOrder', result: FAILED });
			check((await p.textContent('#proofList')).includes('After 2 runs') && (await group('Confirmed')).includes('dbo.ErrorLog'), 'another value takes another branch: the runs add up');
			await p.click('#proofRunBtn');
			await post({ command: 'proofFailed', database: 'Shop', objectName: 'dbo.PlaceOrder', message: '', cancelled: true });
			check(await p.textContent('#proofNote') === 'Not run.' && await p.isEnabled('#proofRunBtn'), 'a "no" leaves everything as it was');
			await p.click('#proofClearBtn');
			check(await p.locator('.proof-row').count() === 0 && await p.locator('.proof-line.ran:visible').count() === 0, 'the runs are forgotten');
			check(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'nothing goes out of the page');
			check(p.errors.length === 0, p.errors.join(' | '));
			await p.close();
			check.done();
		});
	}
});
