const { loadPlaywright, openPage, post, checker } = require('./harness');

const playwright = loadPlaywright();

// Same shape as the plan e2e fixture: Nested Loops (self cost 20%) over an
// Index Seek (30%) and an Index Scan (50%, flagged for missing statistics).
const PLAN_LEFT = `<?xml version="1.0"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.5" Build="16.0">
  <BatchSequence><Batch><Statements>
    <StmtSimple StatementId="1" StatementText="SELECT * FROM T1 JOIN T2 ON T1.Id = T2.Id">
      <QueryPlan>
        <RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="10" AvgRowSize="50" EstimatedTotalSubtreeCost="1.0">
          <NestedLoops>
            <RelOp NodeId="1" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="1" AvgRowSize="20" EstimatedTotalSubtreeCost="0.3">
              <IndexScan><Object Schema="[dbo]" Table="[T1]" Index="[IX_T1]" /></IndexScan>
              <RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="1" ActualExecutions="1" /></RunTimeInformation>
            </RelOp>
            <RelOp NodeId="2" PhysicalOp="Index Scan" LogicalOp="Index Scan" EstimateRows="100" AvgRowSize="30" EstimatedTotalSubtreeCost="0.5">
              <IndexScan>
                <Object Schema="[dbo]" Table="[T2]" />
                <Warnings><ColumnsWithNoStatistics /></Warnings>
              </IndexScan>
              <RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="100" ActualExecutions="1" /></RunTimeInformation>
            </RelOp>
          </NestedLoops>
          <RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="1" ActualExecutions="1" /></RunTimeInformation>
        </RelOp>
      </QueryPlan>
    </StmtSimple>
  </Statements></Batch></BatchSequence>
</ShowPlanXML>`;

// The compared plan: same operators, the join cost unchanged (20%), the seek
// and scan costs moved (35% and 45% instead of 30% and 50%).
const PLAN_RIGHT = `<?xml version="1.0"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.5" Build="16.0">
  <BatchSequence><Batch><Statements>
    <StmtSimple StatementId="1" StatementText="SELECT * FROM T1 JOIN T2 ON T1.Id = T2.Id">
      <QueryPlan>
        <RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="10" AvgRowSize="50" EstimatedTotalSubtreeCost="1.0">
          <NestedLoops>
            <RelOp NodeId="9" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="1" AvgRowSize="20" EstimatedTotalSubtreeCost="0.35">
              <IndexScan><Object Schema="[dbo]" Table="[T1]" Index="[IX_T1]" /></IndexScan>
              <RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="1" ActualExecutions="1" /></RunTimeInformation>
            </RelOp>
            <RelOp NodeId="10" PhysicalOp="Index Scan" LogicalOp="Index Scan" EstimateRows="100" AvgRowSize="30" EstimatedTotalSubtreeCost="0.45">
              <IndexScan>
                <Object Schema="[dbo]" Table="[T2]" />
                <Warnings><ColumnsWithNoStatistics /></Warnings>
              </IndexScan>
              <RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="100" ActualExecutions="1" /></RunTimeInformation>
            </RelOp>
          </NestedLoops>
          <RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="1" ActualExecutions="1" /></RunTimeInformation>
        </RelOp>
      </QueryPlan>
    </StmtSimple>
  </Statements></Batch></BatchSequence>
</ShowPlanXML>`;

suite('e2e: comparing two execution plans', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	test('compare asks for a .sqlplan file, then shows the operator differences and both diagrams', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1200, height: 860 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master' });
		await post(p, { command: 'planResult', planXmls: [PLAN_LEFT] });

		// The Compare sub-tab starts with a prompt; the toolbar button asks for the file.
		await p.click('.plan-subtab[data-plan-subtab="compare"]');
		check((await p.locator('.plan-compare-empty').textContent()).includes('Compare with .sqlplan'), 'the empty Compare view asks for a file');

		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('.plan-subtabs .plan-tool-btn[data-plan-file="compare"]');
		const openMessage = (await p.evaluate(() => window.__sent)).find(m => m.command === 'openPlanFile');
		check(!!openMessage, 'Compare posts openPlanFile');
		check(openMessage && openMessage.purpose === 'compare' && openMessage.tabId === 1, 'purpose compare for the active tab');

		await post(p, { command: 'planFileOpened', success: true, purpose: 'compare', path: 'C:\\Temp\\other.sqlplan', planXmls: [PLAN_RIGHT], tabId: 1 });
		check(await p.$eval('.plan-subtab[data-plan-subtab="compare"]', el => el.classList.contains('active')), 'the Compare sub-tab is active');
		check(await p.$eval('.plan-subpane[data-plan-subpane="compare"]', el => el.style.display === ''), 'the Compare pane is shown');

		const summary = await p.locator('.plan-compare-actions .rs-label').textContent();
		check(summary.includes('3 operator(s) in current plan, 3 in compared plan'), 'the summary counts both plans: ' + summary);
		check(summary.includes('2 changed') && summary.includes('1 same'), 'the summary counts changed and same: ' + summary);
		check((await p.locator('.plan-compare-file').textContent()).includes('Compared with other.sqlplan'), 'the compared file is named');

		const statuses = await p.$$eval('.plan-compare-row .plan-compare-status', cells => cells.map(c => c.textContent.trim()));
		check(statuses.join(' | ') === 'Changed | Changed | Same', 'differences come first: ' + statuses.join(' | '));
		const deltaCells = await p.$$eval('.plan-compare-row td:nth-child(6)', cells => cells.map(c => c.textContent.trim()));
		check(deltaCells[0] === '-5.0%' && deltaCells[1] === '+5.0%', 'cost deltas: ' + deltaCells.join(', '));

		// Both diagrams render, and the differing nodes are outlined (2 on each side).
		const leftNodes = await p.$$eval('#comparePlanLeft .qp-node[data-node-id]', nodes => nodes.length);
		const rightNodes = await p.$$eval('#comparePlanRight .qp-node[data-node-id]', nodes => nodes.length);
		const leftDiffs = await p.$$eval('#comparePlanLeft .qp-node.qp-compare-diff', nodes => nodes.length);
		const rightDiffs = await p.$$eval('#comparePlanRight .qp-node.qp-compare-diff', nodes => nodes.length);
		check(leftNodes === 3 && rightNodes === 3, `both diagrams show 3 nodes (${leftNodes}, ${rightNodes})`);
		check(leftDiffs === 2 && rightDiffs === 2, `the changed nodes are outlined on both sides (${leftDiffs}, ${rightDiffs})`);

		// Cancel and error answers speak for the compare action.
		await post(p, { command: 'planFileOpened', success: false, cancelled: true, purpose: 'compare', tabId: 1 });
		let status = await p.locator('#queryStatus').textContent();
		check(status.includes('Plan comparison cancelled.'), 'a cancelled compare is shown: ' + status);
		await post(p, { command: 'planFileOpened', success: false, message: 'Not a plan', purpose: 'compare', tabId: 1 });
		status = await p.locator('#queryStatus').textContent();
		check(status.includes('Could not open the plan file: Not a plan'), 'a failed compare is shown: ' + status);

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});
});
