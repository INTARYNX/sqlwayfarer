/* global PlanDiagram */
const fs = require('fs');
const path = require('path');
const { loadPlaywright, openPage, post, checker, root } = require('./harness');

const playwright = loadPlaywright();
const PLANS = path.join(root, 'node_modules', 'html-query-plan', 'test_plans');
const EXPECTED = path.join(root, 'test', 'fixtures', 'planDiagrams.json');

// What every box and its tooltip say, for real plans that come with html-query-plan. The
// expected text was compared with what its XSLT stylesheet gave, box by box, on Chromium
// 156, the last one the tests ran on that had XSLT. To write it again after a change that
// is wanted: UPDATE_PLAN_DIAGRAMS=1 npx mocha --ui tdd test/e2e/planDiagram.e2e.js
const NAMES = ['adaptive_join.sqlplan', 'batch mode.sqlplan', 'clustered index update.sqlplan', 'columns_with_no_statistics.sqlplan', 'HashSpillDetails.sqlplan',
	'index_spool.sqlplan', 'issue7.sqlplan', 'KeyLookup.sqlplan', 'rid_lookup.sqlplan', 'spilltotempdb.sqlplan', 'StmtCond.sqlplan', 'StmtUseDb.sqlplan',
	'table_valued_functon.sqlplan', 'unmatched_index.sqlplan', 'Columnstore/columnstore_index_merge.sqlplan', 'Cursors/Keyset Cursor.sqlplan', 'Cursors/SnapshotCursor.sqlplan', 'Cursors/cursorPlan.sqlplan'];

function readPlan(name) {
	const bytes = fs.readFileSync(path.join(PLANS, name));
	const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8');
	return text.replace(/^\uFEFF/, '').replace(/^<\?xml[^>]*\?>\s*/, '');
}

(playwright ? suite : suite.skip)('e2e: the diagram of a plan, without XSLT', function () {
	this.timeout(60000);
	let browser;
	let page;
	suiteSetup(async () => {
		browser = await playwright.chromium.launch();
		page = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1300, height: 800 });
		await post(page, { command: 'connectionStatus', success: true, message: 'ok' });
		await page.evaluate(() => {
			delete window.XSLTProcessor;
			const box = document.createElement('div');
			box.id = 'plans';
			box.className = 'query-plan-container';
			box.style.cssText = 'position:fixed;inset:0;overflow:auto;min-height:0';
			for (const other of document.body.children) other.style.display = 'none';
			document.body.append(box);
		});
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	const show = xml => page.evaluate(text => {
		const box = document.getElementById('plans');
		const diagram = new PlanDiagram(box);
		PlanDiagram.show(box, text);
		diagram._draw(new DOMParser().parseFromString(text, 'text/xml').documentElement);
		const lines = element => [...element.children].flatMap(part => (part.localName === 'table'
			? [...part.rows].map(row => [...row.cells].map(cell => cell.textContent).join(' = ')) : [part.textContent]));
		return {
			headers: [...box.querySelectorAll('.qp-statement-header-row')].map(row => row.textContent),
			nodes: [...box.querySelectorAll('.qp-node')].map(node => ({
				id: `${node.closest('[data-statement-id]').dataset.statementId}/${node.dataset.nodeId || ''}`,
				icon: [node.children[0].className, ...[...node.children[0].children].map(mark => mark.className)].join(' '),
				labels: [...node.children].slice(1).map(label => label.textContent),
				tooltip: lines(diagram.tooltip(node))
			})),
			arrows: [...box.querySelectorAll('polyline')].map(line => `${line.dataset.statementId}/${line.dataset.nodeId || ''}`)
		};
	}, xml);

	test('every box, every tooltip and every arrow of real plans', async () => {
		const found = {};
		for (const name of NAMES) found[name] = await show(readPlan(name));
		if (process.env.UPDATE_PLAN_DIAGRAMS) fs.writeFileSync(EXPECTED, `${JSON.stringify(found, null, 1)}\n`);
		const expected = JSON.parse(fs.readFileSync(EXPECTED, 'utf8'));
		const check = checker();
		for (const name of NAMES) {
			check(found[name].arrows.length > 0 || found[name].nodes.length === 1, `${name}: arrows are drawn`);
			for (const part of ['headers', 'nodes', 'arrows']) {
				check(found[name][part].length === expected[name][part].length, `${name}: as many ${part}`);
				found[name][part].forEach((item, index) => check(JSON.stringify(item) === JSON.stringify(expected[name][part][index]),
					`${name}, ${part} ${index}:\n${JSON.stringify(item)}\nexpected\n${JSON.stringify(expected[name][part][index])}`));
			}
		}
		check.done();
	});

	test('an arrow joins two boxes, and is thicker when more rows go through it', async () => {
		const check = checker();
		await show(readPlan('columns_with_no_statistics.sqlplan'));
		const arrows = await page.$$eval('#plans polyline', lines => lines.map(line => {
			const box = line.getBoundingClientRect();
			const node = document.querySelector(`#plans [data-statement-id="${line.dataset.statementId}"] [data-node-id="${line.dataset.nodeId}"]`);
			const child = node.getBoundingClientRect();
			const parent = node.closest('.qp-tr').parentElement.closest('.qp-tr').querySelector('.qp-node').getBoundingClientRect();
			const y = line.getAttribute('points').split(' ').map(point => Number(point.split(',')[1]));
			return { start: child.left - box.right, end: box.left - parent.right, width: y[6] - y[5] };
		}));
		check(arrows.length > 2, `${arrows.length} arrows`);
		for (const { start, end } of arrows) check(Math.abs(start) < 4 && Math.abs(end) < 4, `from ${start} to ${end}`);
		check(new Set(arrows.map(arrow => Math.round(arrow.width))).size > 1, 'not all of one width');
		check.done();
	});

	test('a tooltip opens on a box and on an arrow, stays while it is read, and leaves nothing behind', async () => {
		const check = checker();
		await page.evaluate(text => PlanDiagram.show(document.getElementById('plans'), text), readPlan('KeyLookup.sqlplan'));
		const tooltips = () => page.$$eval('.qp-tt', items => items.map(item => item.textContent));
		await page.hover('#plans [data-node-id="0"].qp-node');
		check((await tooltips()).length === 0, 'not at once');
		await page.waitForSelector('.qp-tt');
		check((await tooltips()).join().includes('Estimated Operator Cost'), 'the tooltip of the box');
		await page.hover('.qp-tt');
		await page.waitForTimeout(100);
		check((await tooltips()).length === 1, 'the mouse can go on it');
		await page.mouse.move(1290, 790);
		await page.waitForTimeout(100);
		check((await tooltips()).length === 0, 'it closes');
		const at = await page.$eval('#plans polyline', line => { const [x, y] = line.getAttribute('points').split(' ')[2].split(',').map(Number); const root = line.closest('.qp-root').getBoundingClientRect(); return { x: root.left + x + 8, y: root.top + y + 1 }; });
		await page.mouse.move(at.x, at.y);
		await page.waitForSelector('.qp-tt');
		check((await tooltips()).join().includes('Estimated Data Size'), `the tooltip of the arrow: ${await tooltips()}`);
		await page.evaluate(() => document.getElementById('plans').replaceChildren());
		await page.mouse.move(1290, 790);
		await page.waitForTimeout(100);
		check((await tooltips()).length === 0, 'nor does it outlive its plan');
		check.done();
	});

	test('what is not a plan is refused, and a text of a plan is never read as HTML', async () => {
		const check = checker();
		const refused = await page.evaluate(() => ['', '<a/>', '<ShowPlanXML>'].map(text => { try { PlanDiagram.show(document.getElementById('plans'), text); return false; } catch { return true; } }));
		check(refused.every(Boolean), refused.join());
		await show('<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements><StmtSimple StatementId="1" StatementType="&lt;img src=x&gt;" StatementText="&lt;img src=x&gt;"/></Statements></Batch></BatchSequence></ShowPlanXML>');
		check(await page.locator('#plans img').count() === 0 && (await page.textContent('#plans .qp-node')).includes('<img src=x>'), 'the text is shown as it is');
		check(page.errors.length === 0, page.errors.join(' | '));
		check.done();
	});
});
