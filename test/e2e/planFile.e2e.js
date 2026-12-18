const { loadPlaywright, openPage, post, checker } = require('./harness');

const playwright = loadPlaywright();

const PLAN_XML = `<?xml version="1.0"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.5" Build="16.0">
  <BatchSequence><Batch><Statements>
    <StmtSimple StatementId="1" StatementText="SELECT * FROM T1">
      <QueryPlan>
        <RelOp NodeId="0" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="1" AvgRowSize="20" EstimatedTotalSubtreeCost="0.3">
          <IndexScan><Object Schema="[dbo]" Table="[T1]" Index="[IX_T1]" /></IndexScan>
        </RelOp>
      </QueryPlan>
    </StmtSimple>
  </Statements></Batch></BatchSequence>
</ShowPlanXML>`;

const PLAN_XML_B = `<?xml version="1.0"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.5" Build="16.0">
  <BatchSequence><Batch><Statements>
    <StmtSimple StatementId="1" StatementText="SELECT * FROM T9">
      <QueryPlan>
        <RelOp NodeId="0" PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="5" AvgRowSize="40" EstimatedTotalSubtreeCost="0.2">
          <IndexScan><Object Schema="[dbo]" Table="[T9]" /></IndexScan>
        </RelOp>
      </QueryPlan>
    </StmtSimple>
  </Statements></Batch></BatchSequence>
</ShowPlanXML>`;

suite('e2e: saving and opening .sqlplan files', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	test('save posts the plan XML and default name; open loads a plan from a file and reports answers', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		await post(p, { command: 'databasesLoaded', databases: ['master'], currentDatabase: 'master' });
		await post(p, { command: 'planResult', planXmls: [PLAN_XML] });

		// --- Save .sqlplan from the plan pane ---
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('.plan-tool-btn[data-plan-file="save"]');
		const saveMessage = (await p.evaluate(() => window.__sent)).find(m => m.command === 'savePlanFile');
		check(!!saveMessage, 'the Save button posts savePlanFile');
		check(saveMessage && Array.isArray(saveMessage.planXmls) && saveMessage.planXmls.length === 1, 'one plan XML is sent');
		check(saveMessage && saveMessage.planXmls[0].includes('ShowPlanXML'), 'the XML itself is sent');
		check(saveMessage && saveMessage.defaultName === 'Query 1.sqlplan', 'default name comes from the tab: ' + (saveMessage && saveMessage.defaultName));
		check(saveMessage && saveMessage.tabId === 1, 'the tab is named: ' + (saveMessage && saveMessage.tabId));

		// Host answers: saved, cancelled, failed.
		await post(p, { command: 'planFileSaved', success: true, path: 'C:\\Temp\\Query 1.sqlplan', tabId: 1 });
		let status = await p.locator('#queryStatus').textContent();
		check(status.includes('Execution plan saved to C:\\Temp\\Query 1.sqlplan.'), 'the saved path is shown: ' + status);
		await post(p, { command: 'planFileSaved', success: false, cancelled: true, tabId: 1 });
		status = await p.locator('#queryStatus').textContent();
		check(status.includes('Plan save cancelled.'), 'a cancelling save is shown: ' + status);
		await post(p, { command: 'planFileSaved', success: false, message: 'Disk full', tabId: 1 });
		status = await p.locator('#queryStatus').textContent();
		check(status.includes('Plan save failed: Disk full'), 'a failed save is shown: ' + status);

		// --- Open .sqlplan from the query toolbar ---
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('#openPlanFileBtn');
		const openMessage = (await p.evaluate(() => window.__sent)).find(m => m.command === 'openPlanFile');
		check(!!openMessage && openMessage.tabId === 1, 'the open button asks for a file for the active tab');
		await post(p, { command: 'planFileOpened', success: true, path: 'C:\\Temp\\other.sqlplan', planXmls: [PLAN_XML_B], tabId: 1 });
		const operations = await p.$$eval('.plan-op-row td:nth-child(1)', cells => cells.map(c => c.textContent.trim()));
		check(operations.join(' | ') === 'Clustered Index Scan', 'the opened plan replaces the results pane: ' + operations.join(' | '));
		status = await p.locator('#queryStatus').textContent();
		check(status.includes('Execution plan loaded from C:\\Temp\\other.sqlplan.'), 'the opened path is shown: ' + status);

		// Failure and cancel answers.
		await post(p, { command: 'planFileOpened', success: false, cancelled: true, tabId: 1 });
		status = await p.locator('#queryStatus').textContent();
		check(status.includes('Open plan cancelled.'), 'a cancelled open is shown: ' + status);
		await post(p, { command: 'planFileOpened', success: false, message: 'This file is not a SQL Server execution plan.', tabId: 1 });
		status = await p.locator('#queryStatus').textContent();
		check(status.includes('Could not open the plan file: This file is not a SQL Server execution plan.'), 'a failed open is shown: ' + status);

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});
});
