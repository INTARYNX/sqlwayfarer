const { loadPlaywright, openPage, checker, unfolding, tmpPath } = require('./harness');
const { MANAGEMENT_GROUPS } = require('../../webview/managementCatalog');

const playwright = loadPlaywright();

const S4_REPORT = {
	sections: [{
		title: 'Queries',
		columns: ['execution_count', 'total_cpu_ms', 'avg_cpu_ms', 'query_text'],
		rows: [{ execution_count: 12, total_cpu_ms: 34.5, avg_cpu_ms: 2.88, query_text: 'SELECT * FROM dbo.Orders' }]
	}],
	note: 'Cached plans of the instance.',
	sql: 'SELECT TOP (20) qs.execution_count\nFROM sys.dm_exec_query_stats qs;'
};

const B9_REPORT = {
	sections: [
		{ title: 'Headers', columns: ['database_name', 'backup_type'], rows: [{ database_name: 'Demo', backup_type: 1 }] },
		{
			title: 'Files',
			columns: ['logical_name', 'physical_name', 'type'],
			rows: [
				{ logical_name: 'Demo', physical_name: 'C:\Data\Demo.mdf', type: 'D' },
				{ logical_name: 'Demo_log', physical_name: 'C:\Data\Demo_log.ldf', type: 'L' }
			]
		},
		{ title: 'Verification', columns: ['verification'], rows: [{ verification: 'Backup set is valid.' }] }
	],
	note: 'These statements only read the backup file; no database is restored.',
	sql: "RESTORE HEADERONLY FROM DISK = N'C:\\Backups\\Demo.bak';"
};

const S2_REPORT = {
	sections: [{
		title: 'Databases',
		columns: ['name', 'state_desc', 'recovery_model_desc', 'compatibility_level', 'data_mb', 'log_mb'],
		rows: [
			{ name: 'Demo', state_desc: 'ONLINE', recovery_model_desc: 'FULL', compatibility_level: 160, data_mb: 16.5, log_mb: 8 },
			{ name: 'Sales', state_desc: 'ONLINE', recovery_model_desc: 'SIMPLE', compatibility_level: 150, data_mb: 120.25, log_mb: 32 }
		]
	}],
	rowLink: { kind: 'selectDatabase', column: 'name' },
	sql: 'SELECT d.name, d.state_desc\nFROM sys.databases d;'
};

const B21_REPORT = {
	sections: [{
		title: 'Restore paths',
		columns: ['plan', 'database', 'chain', 'restore_from', 'restore_to'],
		rows: [
			{ plan: 'Plan 1', database: 'Demo', chain: 'Full', restore_from: '2026-12-11 01:00:00', restore_to: '2026-12-11 01:00:00' },
			{ plan: 'Plan 2', database: 'Demo', chain: 'Full + 1 log', restore_from: '2026-12-11 01:00:00', restore_to: '2026-12-11 02:00:00' }
		]
	}],
	rowLink: {
		kind: 'openScript',
		column: 'plan',
		scripts: {
			'Plan 1': "USE [master];\nGO\nRESTORE DATABASE [Demo]\nFROM DISK = N'D:\\Backups\\full2.bak'\nWITH FILE = 1, RECOVERY, STATS = 10;\nGO",
			'Plan 2': "USE [master];\nGO\nRESTORE DATABASE [Demo]\nFROM DISK = N'D:\\Backups\\full2.bak'\nWITH FILE = 1, NORECOVERY, STATS = 10;\nGO\nRESTORE LOG [Demo]\nFROM DISK = N'D:\\Backups\\log4.trn'\nWITH FILE = 1, RECOVERY, STATS = 10;\nGO"
		}
	},
	sql: "EXEC master.sys.xp_dirtree N'D:\\Backups', 0, 1;"
};

const B16_REPORT = {
	sections: [{
		title: 'Changes',
		columns: ['kind', 'schema', 'name', 'status', 'modified'],
		rows: [{ kind: 'table', schema: 'dbo', name: 'Orders', status: 'altered', modified: '2026-12-17 09:31:00' }]
	}],
	compareLink: true,
	note: 'Since 2026-12-17 09:00:00 (server time 2026-12-17 10:00:00).',
	sql: "DECLARE @since datetime = DATEADD(MINUTE, -60, GETDATE());\nSELECT 1;"
};

// The page shows every action of the catalogue, and only them.
const ACTIONS = MANAGEMENT_GROUPS.flatMap(group => group.actions).length;

suite('e2e: the Management tab', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	for (const theme of ['dark', 'light']) {
		test(theme + ': accordion: one group open and one action unfolded at a time', async () => {
			const check = checker();
			const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 900 });
			p.setDefaultTimeout(5000);
			await p.evaluate(() => window.postMessage({ command: 'connectionStatus', success: true, message: 'ok' }, '*'));
			await p.waitForTimeout(150);
			await p.click('[data-tab=management]');
			const open = () => p.locator('#managementCatalog .mgmt-group[open]').evaluateAll(list => list.map(item => item.dataset.group));
			const unfolded = () => p.locator('#managementCatalog .mgmt-action.expanded').evaluateAll(list => list.map(item => item.dataset.action));
			const buttons = () => p.locator('#managementCatalog .mgmt-run-btn:visible').count();
			const title = group => '#managementCatalog .mgmt-group[data-group=' + group + '] > .mgmt-group-title';
			const head = id => '#managementCatalog .mgmt-action[data-action=' + id + '] .mgmt-action-head';
			const groups = await p.locator('#managementCatalog .mgmt-group').evaluateAll(list => list.map(item => item.dataset.group));

			check((await open()).length === 0, theme + ': every group is folded at first');
			const backup = await p.evaluate(() => window.managementManager.groups.find(group => group.definition.actions.includes('B4')).definition.id);
			await p.click(title(groups[0]));
			await p.click(title(backup));
			check(JSON.stringify(await open()) === JSON.stringify([backup]), theme + ': opening a group closes the other');
			check(await buttons() === 0, theme + ': the actions of an open group are one line each');
			await p.click(head('B4'));
			await p.click(head('B9'));
			check(JSON.stringify(await unfolded()) === '["B9"]' && await buttons() === 1, theme + ': unfolding an action folds the other');
			check(await p.getAttribute(head('B9'), 'aria-expanded') === 'true' && await p.getAttribute(head('B4'), 'aria-expanded') === 'false', theme + ': the state is announced');
			await p.click(head('B9'));
			check((await unfolded()).length === 0, theme + ': the head folds its action back');
			await p.focus(head('B4'));
			await p.keyboard.press('Enter');
			check(JSON.stringify(await unfolded()) === '["B4"]', theme + ': Enter unfolds the focused action');

			await p.fill('#managementFilter', 'backup');
			check((await open()).length > 1, theme + ': a filter opens every group with a match');
			await p.fill('#managementFilter', '');
			check(JSON.stringify(await open()) === JSON.stringify([backup]), theme + ': clearing the filter goes back to the group of the unfolded action');
			await p.click(title(backup));
			check((await open()).length === 0, theme + ': the open group closes on its title');
			check(p.errors.length === 0, theme + ': no page error (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});

		test(theme + ': the tab opens on the overview, and its tiles lead to the reports', async () => {
			const check = checker();
			const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 820 });
			p.setDefaultTimeout(5000);
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const last = command => p.evaluate(name => window.__sent.filter(m => m.command === name).pop(), command);
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Demo', 'Sales'], currentDatabase: 'Demo' });
			await p.click('[data-tab=management]');
			const asked = await last('managementReport');
			check(asked.action === 'S0', theme + ': the overview is asked');
			const rows = { Findings: ['Demo', 'Sales'].map(database_name => ({ severity: 'High', database_name, finding: 'No full backup.', check: 'fullBackup' })),
				Databases: [{ database_name: 'Demo' }, { database_name: 'Sales' }], Volumes: [{ volume: 'C:', size_gb: 100, free_gb: 3, volume_free_pct: 3 }],
				Processor: [10, 5, 0].map(minutes_ago => ({ minutes_ago, cpu_pct: 40 + minutes_ago })), 'Blocked sessions': [],
				'Failed jobs': [{ job_name: 'Nightly', failures: 1, last_failure: '2026-01-01 00:00:00', last_outcome: 'Failed', step_name: 'Load', message: 'Broken' }] };
			await post({ command: 'managementReportResult', action: 'S0', database: 'Demo', requestId: asked.requestId, report: {
				layout: 'overview', sql: 'SELECT 1;', note: '', sections: Object.entries(rows).map(([title, list]) => ({ title, columns: Object.keys(list[0] || {}), rows: list }))
			} });
			check((await p.locator('.overview-tile').count()) === 6 && (await p.locator('.overview-tile-bad').count()) === 4, theme + ': six tiles, four to fix');
			const tops = await p.locator('.overview-tile').evaluateAll(list => new Set(list.map(item => item.offsetTop)).size);
			check(tops === 1, theme + ': the tiles hold on one line');
			check(await p.isHidden('#managementBackBtn'), theme + ': no way back from the overview');
			const plot = await p.locator('.overview-cpu-plot').boundingBox();
			await p.mouse.move(plot.x + plot.width - 2, plot.y + 20);
			check(await p.textContent('.overview-cpu-tip') === '40 % — now', theme + ': the reading under the mouse');
			await p.mouse.move(5, 5);
			check(await p.isHidden('.overview-cpu-tip'), theme + ': gone with the mouse');
			await p.click('.overview-chips .mgmt-link:has-text("Sales")');
			check(await p.locator('.mgmt-action.expanded').getAttribute('data-action') === 'B4' && await p.evaluate(() => appState.currentDatabase) === 'Sales', theme + ': a database leads to its fix');
			await p.click('[data-tile=disks]');
			const disks = await last('managementReport');
			await post({ command: 'managementReportResult', action: 'S3', database: 'Sales', requestId: disks.requestId, report: { sections: [{ title: 'Files', columns: ['a'], rows: [] }] } });
			check(disks.action === 'S3' && await p.isVisible('#managementBackBtn'), theme + ': a tile leads to its report, and back');
			await p.click('#managementBackBtn');
			const again = await last('managementReport');
			check(again.action === 'S0', theme + ': the overview is read again');
			await post({ command: 'managementReportResult', action: 'S0', database: 'Sales', requestId: again.requestId, report: { layout: 'overview', sections: [{ title: 'Failed jobs', columns: [], rows: rows['Failed jobs'] }] } });
			await p.click('.overview-card .mgmt-link:has-text("Nightly")');
			const job = await last('agentReport');
			check(await p.isVisible('#agentTab') && job.action === 'JOB4' && job.params.jobName === 'Nightly', theme + ': a job leads to its history');
			check(p.errors.length === 0, theme + ': no page error (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});

		test(theme + ': a row leads to its fix, and an object to its actions', async () => {
			const check = checker();
			const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 820 });
			p.setDefaultTimeout(5000);
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const last = command => p.evaluate(name => window.__sent.filter(m => m.command === name).pop(), command);
			const value = (id, name) => p.locator(`.mgmt-action[data-action=${id}] [data-param=${name}]`).inputValue();
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Demo', 'Sales'], currentDatabase: 'Demo' });
			await p.click('[data-tab=management]');
			await p.evaluate(() => window.managementManager.openAction('S12', {}));
			const asked = await last('managementReport');
			await post({ command: 'managementReportResult', action: 'S12', database: 'Demo', requestId: asked.requestId, report: { sections: [{
				title: 'Findings', columns: ['severity', 'database_name', 'finding'], rows: [
					{ severity: 'High', database_name: 'Sales', finding: 'No log backup.', check: 'logBackup' },
					{ severity: 'Low', database_name: 'Gone', finding: 'No full backup.', check: 'fullBackup' }
				]
			}] } });
			check(await p.locator('.agent-badge-bad').textContent() === 'High', theme + ': the severity has its colour');
			await p.fill('#managementFilter', 'nothing like this');
			await p.click('.mgmt-row-links .mgmt-link:has-text("Switch to SIMPLE")');
			check(await p.evaluate(() => appState.currentDatabase) === 'Sales', theme + ': the database of the row is selected');
			check(await value('B2', 'option') === 'RECOVERY' && await value('B2', 'value') === 'SIMPLE', theme + ': the form is filled in');
			check(await p.evaluate(() => document.activeElement.closest('.mgmt-action').dataset.action) === 'B2', theme + ': its button has the focus');
			check(!(await last('managementScript')), theme + ': no script before the user asks');
			await p.click('.mgmt-row-links .mgmt-link:has-text("Back up…")');
			check((await p.textContent('#managementReportNote')).startsWith('Gone is not in the database list'), theme + ': a database the toolbar has not is said');

			await p.click('[data-tab=explorer]');
			await post({ command: 'objectsLoaded', database: 'Sales', objects: [{ name: 'Orders', qualified_name: 'dbo.Orders', schema_name: 'dbo', object_type: 'Table' }] });
			const menu = () => p.locator('.script-menu .script-menu-item').allTextContents();
			await p.click('.object-item', { button: 'right' });
			check((await menu()).includes('New index…'), theme + ': the menu has the first actions: ' + await menu());
			await p.click('.script-menu-item:has-text("Manage…")');
			check((await menu()).includes('Compress…') && !(await menu()).includes('Copy name'), theme + ': the others are behind Manage');
			await p.click('.script-menu-item:has-text("Update statistics")');
			check(await p.isVisible('#managementTab') && await value('M3', 'tableName') === 'dbo.Orders', theme + ': the tab opens with the table');
			await p.click('[data-tab=explorer]');
			await p.click('.object-item', { button: 'right' });
			await p.click('.script-menu-item:has-text("Index fragmentation")');
			const report = await last('managementReport');
			check(report.action === 'I3' && report.params.tableName === 'dbo.Orders' && report.database === 'Sales', theme + ': a report runs at once');
			check(p.errors.length === 0, theme + ': no page error (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});

		test(theme + ': catalogue, filter, reports, links, MOVE restore and script', async () => {
			const check = checker();
			const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 820 }));
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const sent = () => p.evaluate(() => window.__sent.slice());
			const clear = () => p.evaluate(() => { window.__sent.length = 0; });
			const last = async () => { const s = await sent(); return s[s.length - 1]; };
			const editorText = () => p.evaluate(() => window.queryManager.input.value);
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Demo', 'Sales'], currentDatabase: 'Demo' });
			await clear();

			await p.click('[data-tab=management]');
			check(await p.isVisible('#managementTab') && !(await p.isVisible('#queryTab')), theme + ': the Management tab opens');
			check((await p.locator('#managementCatalog .mgmt-group').count()) === 9, theme + ': nine groups of the inventory');
			check((await p.locator('#managementCatalog .mgmt-action').count()) === ACTIONS, theme + ': ' + ACTIONS + ' actions');
			check((await p.locator('#managementDatabase').textContent()).includes('Demo'), theme + ': the selected database is shown');
			const notice = await p.locator('.management-notice').textContent();
			check(notice.includes('read-only') && notice.includes('nothing is executed'), theme + ': the notice says nothing runs from here');
			check((await p.locator('.mgmt-action[data-action=S4] .mgmt-kind').textContent()) === 'Report', theme + ': S4 is a report');
			check((await p.locator('.mgmt-action[data-action=B4] .mgmt-kind').textContent()) === 'Script', theme + ': B4 is a script');
			check((await p.locator('.mgmt-action[data-action=S4] .mgmt-kind').getAttribute('class')).includes('mgmt-kind-report'), theme + ': the report badge is coloured');
			check((await p.locator('.mgmt-action[data-action=B4] .mgmt-kind').getAttribute('class')).includes('mgmt-kind-script'), theme + ': the script badge is coloured');

			// Filter
			await p.fill('#managementFilter', 'backup');
			await p.waitForTimeout(80);
			const filtered = await p.locator('#managementCatalog .mgmt-action:not([hidden])').count();
			check(filtered > 0 && filtered < ACTIONS, theme + ': the filter narrows the catalogue (' + filtered + ')');
			check((await p.locator('.mgmt-action[data-action=B4]:visible').count()) === 1, theme + ': B4 matches "backup"');
			check((await p.locator('.mgmt-action[data-action=S1]:visible').count()) === 0, theme + ': S1 is filtered out');
			await p.fill('#managementFilter', '');
			await p.waitForTimeout(80);
			check((await p.locator('#managementCatalog .mgmt-action:not([hidden])').count()) === ACTIONS, theme + ': clearing the filter shows every action again');

			// S4 report
			await clear();
			await p.click('.mgmt-action[data-action=S4] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const s4Request = await last();
			check(s4Request.command === 'managementReport' && s4Request.action === 'S4' && s4Request.database === 'Demo', theme + ': the report request names S4 and the database');
			check(s4Request.params.top === '20' && s4Request.params.sort === 'CPU', theme + ': the default parameters are sent');
			check(typeof s4Request.requestId === 'number' && s4Request.requestId > 0, theme + ': the request carries an id');
			await post({ command: 'managementReportResult', action: 'S4', database: 'Demo', requestId: s4Request.requestId, report: S4_REPORT });
			check((await p.locator('#managementReportTitle').textContent()).includes('Top expensive queries'), theme + ': the report title names the action');
			check((await p.locator('#managementReportBody .mgmt-table tbody tr').count()) === 1, theme + ': the report renders its row');
			check((await p.locator('#managementReportBody').textContent()).includes('SELECT * FROM dbo.Orders'), theme + ': the row shows the query text');
			const headers = await p.locator('#managementReportBody .mgmt-table th').allTextContents();
			check(headers.includes('Execution count') && headers.includes('Total cpu ms'), theme + ': the column labels are readable (' + headers.join(', ') + ')');
			check((await p.locator('#managementReportNote').textContent()).includes('Cached plans'), theme + ': the note is shown');
			check(await p.isVisible('#managementOpenQueryBtn'), theme + ': "Open in query" is offered');
			check(await p.isHidden('#managementOpenCompareBtn') && await p.isHidden('#managementUseLogicalBtn'), theme + ': the other actions are hidden');

			await p.click('#managementOpenQueryBtn');
			await p.waitForTimeout(200);
			check(await p.isVisible('#queryTab'), theme + ': "Open in query" switches to the Query tab');
			check((await editorText()).includes('SELECT TOP (20)'), theme + ': the read-only SQL is in the editor (' + JSON.stringify(await editorText()) + ')');

			// Back to Management: B9 metadata, then "Use in MOVE restore"
			await p.click('[data-tab=management]');
			await p.fill('.mgmt-action[data-action=B9] [data-param=path]', 'C:\\Backups\\Demo.bak');
			await p.click('.mgmt-action[data-action=B9] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const b9Request = await last();
			check(b9Request.command === 'managementReport' && b9Request.action === 'B9' && b9Request.params.path === 'C:\\Backups\\Demo.bak', theme + ': B9 sends the backup path');
			await post({ command: 'managementReportResult', action: 'B9', database: 'Demo', requestId: b9Request.requestId, report: B9_REPORT });
			check(await p.isVisible('#managementUseLogicalBtn'), theme + ': "Use in MOVE restore" is offered for a backup file');
			await p.click('#managementUseLogicalBtn');
			await p.waitForTimeout(80);
			check((await p.inputValue('.mgmt-action[data-action=B8] [data-param=logicalData]')) === 'Demo', theme + ': the data logical name is copied to B8');
			check((await p.inputValue('.mgmt-action[data-action=B8] [data-param=logicalLog]')) === 'Demo_log', theme + ': the log logical name is copied to B8');
			check((await p.locator('#managementReportNote').textContent()).includes('logical names copied to B8'), theme + ': the copy is confirmed');

			// Script B4: only the request is posted, the script lands in a new query tab
			await clear();
			await p.fill('.mgmt-action[data-action=B4] [data-param=path]', 'C:\\Backups\\Demo.bak');
			await p.click('.mgmt-action[data-action=B4] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const scriptRequest = await last();
			check(scriptRequest.command === 'managementScript' && scriptRequest.action === 'B4' && scriptRequest.database === 'Demo', theme + ': the script request names B4 and the database');
			check(scriptRequest.params.path === 'C:\\Backups\\Demo.bak', theme + ': the script request carries its parameters');
			const script = 'BACKUP DATABASE [Demo] TO DISK = N\'C:\\Backups\\Demo.bak\'\nWITH INIT, COMPRESSION, CHECKSUM, STATS = 10;';
			await post({ command: 'scriptGenerated', objectName: 'B4', scriptType: 'management', script, preview: false });
			await p.waitForTimeout(200);
			check(await p.isVisible('#queryTab'), theme + ': the script switches to the Query tab');
			check((await editorText()).includes('BACKUP DATABASE [Demo]'), theme + ': the script is in the editor (' + JSON.stringify(await editorText()) + ')');

			// S2 report: a database name selects it in the toolbar
			await p.click('[data-tab=management]');
			await p.click('.mgmt-action[data-action=S2] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const s2Request = await last();
			await post({ command: 'managementReportResult', action: 'S2', database: 'Demo', requestId: s2Request.requestId, report: S2_REPORT });
			check((await p.locator('#managementReportBody .mgmt-link[data-database]').count()) === 2, theme + ': the database names are links');
			await clear();
			await p.click('#managementReportBody .mgmt-link[data-database=Sales]');
			await p.waitForTimeout(150);
			const afterLink = await sent();
			check(afterLink.some(m => m.command === 'setCurrentDatabase' && m.database === 'Sales'), theme + ': clicking a database link selects it in the toolbar');
			check((await p.locator('#managementDatabase').textContent()).includes('Sales'), theme + ': the database label follows the toolbar');

			// B16 report: "Open in Compare" opens the Modified since view
			await p.click('.mgmt-action[data-action=B16] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const b16Request = await last();
			await post({ command: 'managementReportResult', action: 'B16', database: 'Sales', requestId: b16Request.requestId, report: B16_REPORT });
			check(await p.isVisible('#managementOpenCompareBtn'), theme + ': "Open in Compare" is offered on recent changes');
			await p.click('#managementOpenCompareBtn');
			await p.waitForTimeout(150);
			check(await p.isVisible('#compareTab'), theme + ': "Open in Compare" switches to the Compare tab');
			check((await p.locator('#managementReportTitle').textContent()).includes('Recent schema changes'), theme + ': the report title stays on B16');

			// B21 report: a row is a restore path, and clicking it opens its script
			await p.click('[data-tab=management]');
			await p.fill('.mgmt-action[data-action=B21] [data-param=folder]', 'D:\\Backups');
			await clear();
			await p.click('.mgmt-action[data-action=B21] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const b21Request = (await sent()).filter(m => m.command === 'managementReport').pop();
			check(b21Request.command === 'managementReport' && b21Request.action === 'B21' && b21Request.params.folder === 'D:\\Backups' && b21Request.params.recursive === 'YES', theme + ': B21 sends the folder, subfolders included by default');
			await post({ command: 'managementReportResult', action: 'B21', database: 'Sales', requestId: b21Request.requestId, report: B21_REPORT });
			check((await p.locator('#managementReportBody .mgmt-link[data-script]').count()) === 2, theme + ': every restore path is a link');
			await p.click('#managementReportBody .mgmt-link[data-script="Plan 2"]');
			await p.waitForTimeout(150);
			check(await p.isVisible('#queryTab'), theme + ': a restore path opens the Query tab');
			check((await editorText()).includes('RESTORE LOG [Demo]') && !(await editorText()).includes('USE [Sales]'), theme + ': the script of the path is in the editor, as it is (' + JSON.stringify(await editorText()) + ')');

			check(p.errors.length === 0, theme + ': no page error (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});

		test(theme + ': parameter controls, server lists, file picker and validation', async () => {
			const check = checker();
			const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 900 }));
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const sent = () => p.evaluate(() => window.__sent.slice());
			const clear = () => p.evaluate(() => { window.__sent.length = 0; });
			const last = async () => { const s = await sent(); return s[s.length - 1]; };
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Demo', 'master'], currentDatabase: 'Demo' });
			const beforeTab = (await sent()).filter(m => m.command === 'managementOptions');
			check(beforeTab.length > 0 && beforeTab.every(m => m.requests.every(r => r.kind === 'engine')), theme + ': before the tab is opened only the engine edition is read');
			const fixtures = {
				databases: { options: [{ value: 'master', label: 'master' }, { value: 'Demo', label: 'Demo' }] },
				serverOptions: { options: [{ value: 'max degree of parallelism', label: 'max degree of parallelism (current: 0)' }] },
				paths: { paths: { backup: 'C:\\Backups', data: 'C:\\Data', log: 'C:\\Logs' } },
				logins: { options: [{ value: 'sa', label: 'sa' }, { value: 'app', label: 'app' }] },
				serverRoles: { options: [{ value: 'sysadmin', label: 'sysadmin' }] },
				objectPermissions: { options: [{ value: 'SELECT', label: 'SELECT' }, { value: 'EXECUTE', label: 'EXECUTE' }] },
				tables: { options: [{ value: 'dbo.Orders', label: 'dbo.Orders' }, { value: 'dbo.Customers', label: 'dbo.Customers' }] },
				views: { options: [{ value: 'dbo.vOrders', label: 'dbo.vOrders' }] },
				procedures: { options: [{ value: 'dbo.usp_Load', label: 'dbo.usp_Load' }] },
				functions: { options: [{ value: 'dbo.fnTotal', label: 'dbo.fnTotal' }] },
				modules: { options: [{ value: 'dbo.usp_Load', label: 'dbo.usp_Load (procedure)' }] },
				triggers: { options: [{ value: 'dbo.trgOrders', label: 'dbo.trgOrders' }] },
				schemas: { options: [{ value: 'dbo', label: 'dbo' }] },
				databaseFiles: { options: [{ value: 'Demo', label: 'Demo' }, { value: 'Demo_log', label: 'Demo_log' }] },
				objects: { options: [{ value: 'dbo.Orders', label: 'dbo.Orders' }] },
				databaseRoles: { options: [{ value: 'db_datareader', label: 'db_datareader' }] },
				userDefinedRoles: { options: [{ value: 'app_role', label: 'app_role' }] },
				databaseUsers: { options: [{ value: 'app_user', label: 'app_user' }] },
				databasePrincipals: { options: [{ value: 'app_user', label: 'app_user' }] },
				engine: { engineEdition: 3, version: 16, edition: 'Developer Edition (64-bit)' }
			};
			const answerOptions = async request => {
				const results = {};
				for (const item of request.requests) {
					if (fixtures[item.kind]) results[item.key] = fixtures[item.kind];
				}
				await post({ command: 'managementOptionsResult', requestId: request.requestId, database: request.database, results });
			};
			// The lists of an action are read when it is unfolded: unfold it, answer what was asked.
			const answerAll = async () => {
				for (const request of (await sent()).filter(m => m.command === 'managementOptions')) await answerOptions(request);
			};
			const reveal = async (...ids) => {
				for (const id of ids) {
					await p.evaluate(x => window.managementManager.reveal(x), id);
					await p.waitForTimeout(150);
				}
				await answerAll();
			};
			await answerAll();
			await clear();

			await p.click('[data-tab=management]');
			await p.waitForTimeout(200);
			const opened = (await sent()).filter(m => m.command === 'managementOptions');
			check(!opened.some(m => m.requests.some(r => r.kind !== 'engine')), theme + ': opening the tab reads no list: every action is folded');
			await reveal('S6', 'T1', 'B4', 'B7', 'B9', 'B15', 'B18', 'B2', 'SEC9', 'SEC13', 'B10', 'I5');
			check(await p.locator('.mgmt-action[data-action=S4] [data-param=top]').getAttribute('data-mask') === 'integer', theme + ': S4 top is a masked integer field');
			check(await p.locator('.mgmt-action[data-action=S4] [data-param=top]').getAttribute('inputmode') === 'numeric', theme + ': S4 top asks for the numeric keyboard');
			check(await p.locator('.mgmt-action[data-action=S4] [data-param=top]').getAttribute('data-min') === '1', theme + ': S4 top has its minimum');
			check((await p.inputValue('.mgmt-action[data-action=S4] [data-param=sort]')) === 'CPU', theme + ': S4 sort defaults to CPU');
			check(await p.locator('.mgmt-action[data-action=S6] select[data-param=option] option').count() === 2, theme + ': S6 option is a server-fed select');
			check((await p.locator('.mgmt-action[data-action=S6] select[data-param=option] option').allTextContents()).some(text => text.includes('current: 0')), theme + ': S6 option shows the current value');
			check(await p.locator('.mgmt-action[data-action=T1] select[data-param=objectName] option').count() === 3, theme + ': T1 table list is filled from the server');
			check((await p.locator('.mgmt-action[data-action=B4] .mgmt-browse-btn').count()) === 1, theme + ': B4 has a file picker button');
			check((await p.locator('.mgmt-action[data-action=B9] .mgmt-browse-btn').count()) === 1, theme + ': B9 has a file picker button');
			check((await p.locator('.mgmt-action[data-action=B15] [data-param=mdfPath] + .mgmt-browse-btn').count()) === 1, theme + ': B15 MDF has a file picker button');
			check((await p.locator('.mgmt-action[data-action=B18] select[data-param=login] option').allTextContents()).includes('sa'), theme + ': B18 login is a server-fed select');
			check((await p.inputValue('.mgmt-action[data-action=B2] select[data-param=value]')) === 'FULL', theme + ': B2 value defaults to FULL for RECOVERY');
			await p.selectOption('.mgmt-action[data-action=B2] select[data-param=option]', 'COMPATIBILITY_LEVEL');
			await p.waitForTimeout(80);
			check((await p.inputValue('.mgmt-action[data-action=B2] select[data-param=value]')) === '160', theme + ': B2 value options follow the chosen option');

			// Conditional fields follow the mode or the recovery choice.
			check(await p.isHidden('.mgmt-action[data-action=SEC9] [data-param-wrapper=memberName]'), theme + ': SEC9 member is hidden for CREATE_ROLE');
			check((await p.locator('.mgmt-action[data-action=SEC9] [data-param=roleName]').evaluate(el => el.tagName)) === 'INPUT', theme + ': SEC9 role is free text for CREATE_ROLE');
			await p.selectOption('.mgmt-action[data-action=SEC9] [data-param=mode]', 'ADD_MEMBER');
			await p.waitForTimeout(120);
			await answerAll();
			check((await p.locator('.mgmt-action[data-action=SEC9] [data-param=roleName]').evaluate(el => el.tagName)) === 'SELECT', theme + ': SEC9 role becomes a server list for ADD_MEMBER');
			check((await p.locator('.mgmt-action[data-action=SEC9] select[data-param=roleName] option').allTextContents()).includes('db_datareader'), theme + ': SEC9 role list is filled');
			check(await p.isVisible('.mgmt-action[data-action=SEC9] [data-param-wrapper=memberName]'), theme + ': SEC9 member appears for ADD_MEMBER');
			check((await p.locator('.mgmt-action[data-action=SEC9] select[data-param=memberName] option').allTextContents()).includes('app_user'), theme + ': SEC9 member list is filled');
			await p.selectOption('.mgmt-action[data-action=SEC13] [data-param=kind]', 'ROLE');
			await p.waitForTimeout(120);
			await answerAll();
			check((await p.locator('.mgmt-action[data-action=SEC13] select[data-param=principalName] option').allTextContents()).includes('app_role'), theme + ': SEC13 list follows USER / ROLE');
			check(await p.isHidden('.mgmt-action[data-action=B10] [data-param-wrapper=standbyFile]'), theme + ': B10 standby file is hidden for RECOVERY');
			await p.selectOption('.mgmt-action[data-action=B10] [data-param=recovery]', 'STANDBY');
			await p.waitForTimeout(80);
			check(await p.isVisible('.mgmt-action[data-action=B10] [data-param-wrapper=standbyFile]'), theme + ': B10 standby file appears for STANDBY');

			// Dependent list: table -> indexes.
			await p.selectOption('.mgmt-action[data-action=I5] [data-param=tableName]', 'dbo.Orders');
			await p.waitForTimeout(100);
			const indexRequest = (await sent()).find(m => m.command === 'managementOptions' && m.requests.some(r => r.kind === 'indexes' && r.tableName === 'dbo.Orders'));
			check(!!indexRequest, theme + ': choosing a table asks for its indexes');
			if (indexRequest) {
				await post({
					command: 'managementOptionsResult', requestId: indexRequest.requestId, database: 'Demo',
					results: { ['indexes|Demo|dbo.Orders']: { options: [{ value: 'IX_Orders_Date', label: 'IX_Orders_Date' }] } }
				});
			}
			check((await p.locator('.mgmt-action[data-action=I5] select[data-param=indexName] option').allTextContents()).includes('IX_Orders_Date'), theme + ': the index list is filled for the table');

			const listRequests = (await sent()).filter(m => m.command === 'managementOptions');
			check(listRequests.length > 0 && listRequests.every(m => m.database === 'Demo'), theme + ': unfolding an action reads its lists for the selected database');

			// Azure SQL Database cannot run backups, attach / detach or sp_configure: the actions are greyed out, the others stay.
			await post({ command: 'managementOptionsResult', requestId: listRequests[0].requestId, database: 'Demo', results: { 'engine||': { engineEdition: 5 } } });
			check(await p.isDisabled('.mgmt-action[data-action=B4] .mgmt-run-btn'), theme + ': Azure SQL Database: the backup action is disabled');
			check(await p.isVisible('.mgmt-action[data-action=B4] .mgmt-action-unavailable'), theme + ': Azure SQL Database: the reason is written under it');
			check(await p.isEnabled('.mgmt-action[data-action=S4] .mgmt-run-btn'), theme + ': Azure SQL Database: a report it can run stays available');
			await post({ command: 'managementOptionsResult', requestId: listRequests[0].requestId, database: 'Demo', results: { 'engine||': { engineEdition: 3 } } });
			check(await p.isEnabled('.mgmt-action[data-action=B4] .mgmt-run-btn'), theme + ': another engine: the backup action is available again');
			check(await p.isHidden('.mgmt-action[data-action=B4] .mgmt-action-unavailable'), theme + ': another engine: the reason is gone');

			// Alignment: every control is 24px high, two short ones share a row, a wide one takes the row,
			// and the button closes the form on the right edge of the fields.
			const box = selector => p.locator(selector).evaluate(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, height: r.height }; });
			await p.evaluate(() => window.managementManager.reveal('B2'));
			const b2Option = await box('.mgmt-action[data-action=B2] [data-param=option]');
			const b2Value = await box('.mgmt-action[data-action=B2] [data-param=value]');
			check(Math.abs(b2Option.top - b2Value.top) < 1 && b2Option.left < b2Value.left, theme + ': B2: the two short selects share a row');
			check(Math.abs(b2Option.height - 24) < 1 && Math.abs(b2Value.height - 24) < 1, theme + ': B2: the selects are 24px high');
			await p.evaluate(() => window.managementManager.reveal('B7'));
			const b7Target = await box('.mgmt-action[data-action=B7] [data-param=target]');
			const b7Path = await box('.mgmt-action[data-action=B7] input[data-param=path]');
			const b7Browse = await box('.mgmt-action[data-action=B7] .mgmt-browse-btn');
			const b7Run = await box('.mgmt-action[data-action=B7] .mgmt-run-btn');
			const b7Recovery = await box('.mgmt-action[data-action=B7] [data-param=recovery]');
			const b7Replace = await box('.mgmt-action[data-action=B7] [data-param=replace]');
			check(Math.abs(b7Target.left - b7Path.left) < 1 && b7Path.top > b7Target.top, theme + ': B7: the name and the path have their own rows, on the same left edge');
			check(Math.abs(b7Target.right - b7Browse.right) < 1, theme + ': B7: the path and its Browse button fill the row of the name');
			check(Math.abs(b7Path.height - 24) < 1 && Math.abs(b7Browse.height - 24) < 1 && Math.abs(b7Target.height - 24) < 1, theme + ': B7: the fields and the button are as high as each other');
			check(Math.abs(b7Recovery.top - b7Replace.top) < 1 && b7Recovery.left < b7Replace.left, theme + ': B7: the two short selects share a row');
			check(Math.abs(b7Run.right - b7Target.right) < 1 && b7Run.top > b7Replace.top, theme + ': B7: the button closes the form on the right edge of the fields');

			// Masks: the field keeps to what the parameter can hold, as it is typed.
			await p.fill('.mgmt-action[data-action=S4] [data-param=top]', 'ab12x');
			check((await p.inputValue('.mgmt-action[data-action=S4] [data-param=top]')) === '12', theme + ': S4 top keeps its digits only');
			await p.fill('.mgmt-action[data-action=S6] [data-param=value]', '-5a');
			check((await p.inputValue('.mgmt-action[data-action=S6] [data-param=value]')) === '-5', theme + ': S6 value accepts a minus (its range goes below zero)');
			await p.fill('.mgmt-action[data-action=S4] [data-param=top]', '-5');
			check((await p.inputValue('.mgmt-action[data-action=S4] [data-param=top]')) === '5', theme + ': S4 top refuses a minus');
			check((await p.locator('.mgmt-action[data-action=B10] [data-param=stopAt]').getAttribute('placeholder')) === 'yyyy-mm-dd hh:mm:ss', theme + ': B10 stop at shows its format');
			await p.fill('.mgmt-action[data-action=B10] [data-param=stopAt]', '20261217093045');
			check((await p.inputValue('.mgmt-action[data-action=B10] [data-param=stopAt]')) === '2026-12-17 09:30:45', theme + ': B10 stop at puts its separators in');
			await p.selectOption('.mgmt-action[data-action=B10] [data-param=recovery]', 'RECOVERY');
			await p.fill('.mgmt-action[data-action=B10] [data-param=target]', 'Demo_copy');
			await p.fill('.mgmt-action[data-action=B10] [data-param=path]', 'b.trn');
			await clear();
			await p.click('.mgmt-action[data-action=B10] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await sent()).length === 0 && (await p.locator('.mgmt-action[data-action=B10] .mgmt-action-error').textContent()).includes('must be a full path'), theme + ': B10: a relative path is refused');
			await p.fill('.mgmt-action[data-action=B10] [data-param=path]', 'D:\\Backups\\Demo.trn');
			await p.fill('.mgmt-action[data-action=B10] [data-param=stopAt]', '20261301000000');
			await p.click('.mgmt-action[data-action=B10] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await sent()).length === 0 && (await p.locator('.mgmt-action[data-action=B10] .mgmt-action-error').textContent()).includes('not a valid date and time'), theme + ': B10: month 13 is refused');
			await p.fill('.mgmt-action[data-action=B10] [data-param=stopAt]', '20261217093045');
			await p.click('.mgmt-action[data-action=B10] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const b10Request = await last();
			check(b10Request && b10Request.command === 'managementScript' && b10Request.action === 'B10' && b10Request.params.stopAt === '2026-12-17T09:30:45', theme + ': B10: the date goes as ISO 8601 (' + (b10Request && b10Request.params && b10Request.params.stopAt) + ')');
			check(b10Request && b10Request.params.target === 'Demo_copy', theme + ': B10: the name goes as typed');

			// Validation blocks the request with a clear message.
			await p.fill('.mgmt-action[data-action=B4] [data-param=path]', '');
			await clear();
			await p.click('.mgmt-action[data-action=B4] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await sent()).length === 0, theme + ': an empty backup path does not post a script');
			check((await p.locator('.mgmt-action[data-action=B4] .mgmt-action-error').textContent()) === 'Backup file is required.', theme + ': the missing path error is clear');
			check((await p.locator('.mgmt-action[data-action=B4] .mgmt-action-error').isVisible()), theme + ': the error is shown inline');
			await p.fill('.mgmt-action[data-action=S4] [data-param=top]', '999');
			await p.click('.mgmt-action[data-action=S4] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await p.locator('.mgmt-action[data-action=S4] .mgmt-action-error').textContent()).includes('between 1 and 100'), theme + ': an out-of-range number is rejected');

			// The explorer of the server, then the chosen path lands in the editable field.
			await clear();
			await p.click('.mgmt-action[data-action=B4] .mgmt-browse-btn');
			await p.waitForTimeout(100);
			const pick = await last();
			check(pick.command === 'managementListFiles' && pick.path === 'C:\\Backups\\Demo_full.bak' && pick.places === true, theme + ': Browse reads the folder of the proposed path (' + JSON.stringify(pick) + ')');
			await post({ command: 'managementFiles', requestId: pick.requestId, folder: 'C:\\Backups', name: 'Demo_full.bak', parent: 'C:\\', entries: [{ name: 'Old', folder: true }], problem: '', drives: ['C:\\'], recent: [] });
			check((await p.inputValue('#serverFilesName')) === 'Demo_full.bak', theme + ': the proposed name is kept');
			await p.fill('#serverFilesName', 'Mine');
			await p.press('#serverFilesName', 'Enter');
			check((await p.inputValue('.mgmt-action[data-action=B4] [data-param=path]')) === 'C:\\Backups\\Mine.bak' && await p.isHidden('#serverFilesOverlay'), theme + ': the new name takes its extension and fills the field');
			await p.fill('.mgmt-action[data-action=B4] [data-param=path]', 'E:\\Edited\\Demo_full.bak');
			check((await p.inputValue('.mgmt-action[data-action=B4] [data-param=path]')) === 'E:\\Edited\\Demo_full.bak', theme + ': the chosen path stays editable');
			await clear();
			await p.click('.mgmt-action[data-action=B4] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const scriptRequest = await last();
			check(scriptRequest.command === 'managementScript' && scriptRequest.action === 'B4' && scriptRequest.params.path === 'E:\\Edited\\Demo_full.bak', theme + ': the script request carries the chosen path');
			await p.click('.mgmt-action[data-action=B9] .mgmt-browse-btn');
			await p.waitForTimeout(100);
			const openPick = await last();
			check(openPick.command === 'managementListFiles' && openPick.backups === true && openPick.path === 'C:\\Backups\\', theme + ': an existing backup is looked for in the backup folder (' + openPick.path + ')');
			await p.keyboard.press('Escape');
			check(await p.isHidden('#serverFilesOverlay'), theme + ': Escape closes the explorer');

			// Required server list validation, then a valid selection posts the report.
			await clear();
			await p.click('.mgmt-action[data-action=T1] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await p.locator('.mgmt-action[data-action=T1] .mgmt-action-error').textContent()) === 'Table is required.', theme + ': a missing table is reported before the query');
			check((await sent()).length === 0, theme + ': no report is posted without its table');
			await p.selectOption('.mgmt-action[data-action=T1] [data-param=objectName]', 'dbo.Orders');
			await clear();
			await p.click('.mgmt-action[data-action=T1] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const t1Request = await last();
			check(t1Request.command === 'managementReport' && t1Request.action === 'T1' && t1Request.params.objectName === 'dbo.Orders', theme + ': the selected table is posted');

			check(p.errors.length === 0, theme + ': no page error in the parameter controls (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});

		test(theme + ': activity monitor (live): curves, processes, kill, pause, stop', async () => {
			const check = checker();
			const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 900 }));
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const sent = () => p.evaluate(() => window.__sent.slice());
			const samples = () => p.evaluate(() => window.__sent.filter(m => m.command === 'managementActivitySample'));
			const sample = (at, cpu, extra) => Object.assign({
				at, seconds: 5, cpu, batchesPerSecond: 120.5, diskMbPerSecond: 3.25, waitingTasks: 2, connections: 9,
				waitTypes: [{ wait_type: 'LCK_M_X', tasks: 2, longest_ms: 1200 }],
				files: [{ database_name: 'Sales', logical_name: 'Sales', type_desc: 'ROWS', read_mb_s: 2, write_mb_s: 1.25, reads: 40, writes: 20, avg_read_ms: 4.5, avg_write_ms: 1 }],
				processes: [
					{ session_id: 55, login_name: 'app', host_name: 'web1', program_name: 'api', database_name: 'Sales', status: 'suspended', command: 'UPDATE', wait_type: 'LCK_M_X', wait_ms: 1200, blocked_by: 60, blocking_count: 0, open_tran: 1, cpu_ms: 30, reads: 120, elapsed_ms: 1500, query_text: 'UPDATE dbo.Orders SET x = 1' },
					{ session_id: 60, login_name: 'sa', host_name: 'ops', program_name: 'ssms', database_name: 'Sales', status: 'sleeping', command: null, wait_type: null, wait_ms: 0, blocked_by: null, blocking_count: 1, open_tran: 1, cpu_ms: 5, reads: 10, elapsed_ms: null, query_text: null }
				]
			}, extra || {});
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Demo', 'Sales'], currentDatabase: 'Sales' });
			await p.click('[data-tab=management]');

			check((await p.locator('.mgmt-action[data-action=S21] .mgmt-kind').textContent()) === 'Live', theme + ': the action is of the new kind, Live');
			check((await p.locator('.mgmt-action[data-action=S21] .mgmt-run-btn').textContent()) === 'Start', theme + ': its button starts it');
			check(await p.isHidden('#managementMonitor'), theme + ': no monitor before it is started');

			await p.click('.mgmt-action[data-action=S21] .mgmt-run-btn');
			await p.waitForTimeout(150);
			let asked = await samples();
			check(asked.length === 1 && asked[0].reset === true && typeof asked[0].requestId === 'number', theme + ': starting asks for a first sample, from nothing');
			check(await p.isVisible('#managementMonitor') && (await p.locator('.mgmt-tile').count()) === 4, theme + ': four tiles are there');
			await p.waitForTimeout(300);
			check((await samples()).length === 1, theme + ': no new sample is asked while the first one is read');

			await post({ command: 'managementActivityResult', requestId: asked[0].requestId, sample: sample('2026-12-17T10:00:05.000Z', null, { cpu: null, batchesPerSecond: null, diskMbPerSecond: null }) });
			check((await p.locator('.mgmt-tile[data-metric=cpu] .mgmt-tile-value').textContent()) === '…', theme + ': the first sample has no rate yet');
			check((await p.locator('.mgmt-tile[data-metric=waiting] .mgmt-tile-value').textContent()) === '2', theme + ': what is known is shown (waiting tasks)');
			check((await p.locator('.mgmt-monitor-meta').textContent()).includes('9 connections') && (await p.locator('.mgmt-monitor-meta').textContent()).includes('10:00:05'), theme + ': the bar says connections and time');
			check((await p.locator('#managementReportBody .mgmt-section').count()) === 3, theme + ': the processes, the waits and the disk are three grids');
			check((await p.locator('#managementReportBody .mgmt-section-title').first().textContent()).includes('Processes'), theme + ': the processes come first');

			// The next sample arrives when the timer asks for it.
			await p.evaluate(() => window.managementManager.monitor.tick());
			await p.waitForTimeout(100);
			asked = await samples();
			check(asked.length === 2 && asked[1].reset === false, theme + ': the next sample is asked without a reset');
			await post({ command: 'managementActivityResult', requestId: asked[1].requestId, sample: sample('2026-12-17T10:00:10.000Z', 47.66) });
			check((await p.locator('.mgmt-tile[data-metric=cpu] .mgmt-tile-value').textContent()) === '47.7 %', theme + ': CPU is a percentage');
			check((await p.locator('.mgmt-tile[data-metric=batches] .mgmt-tile-value').textContent()) === '120.5 /s', theme + ': batches per second');
			check((await p.locator('.mgmt-tile[data-metric=disk] .mgmt-tile-value').textContent()) === '3.25 MB/s', theme + ': disk in MB per second');
			const points = await p.getAttribute('.mgmt-tile[data-metric=cpu] polyline', 'points');
			check(typeof points === 'string' && points.split(' ').length === 1 && points.startsWith('120,'), theme + ': the curve has its point on the right edge (' + points + ')');

			// A stale answer is ignored.
			await post({ command: 'managementActivityResult', requestId: 999, sample: sample('2026-12-17T10:00:15.000Z', 99) });
			check((await p.locator('.mgmt-tile[data-metric=cpu] .mgmt-tile-value').textContent()) === '47.7 %', theme + ': an answer to an old request changes nothing');

			// The processes: Kill writes a script, SQL opens the text.
			check((await p.locator('#managementReportBody tbody tr').first().locator('.mgmt-session-cell').textContent()).includes('55'), theme + ': a process row starts with its session id');
			check((await p.locator('[data-kill]').count()) === 2 && (await p.locator('[data-sql]').count()) === 1, theme + ': Kill on every process, SQL where there is a query');
			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('[data-kill="60"]');
			await p.waitForTimeout(100);
			const kill = (await sent()).find(m => m.command === 'managementScript');
			check(kill && kill.action === 'S11' && kill.params.spid === '60' && kill.database === 'Sales', theme + ': Kill writes the KILL script of that session (' + JSON.stringify(kill) + ')');
			await p.click('[data-sql="55"]');
			await p.waitForTimeout(150);
			check(await p.isVisible('#queryTab') && (await p.evaluate(() => window.queryManager.input.value)).includes('UPDATE dbo.Orders SET x = 1'), theme + ': SQL opens the text of the query');
			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('[data-tab=management]');
			await p.waitForTimeout(100);
			asked = await samples();
			check(asked.length === 1, theme + ': back on the tab, a sample is asked at once');
			await post({ command: 'managementActivityResult', requestId: asked[0].requestId, sample: sample('2026-12-17T10:00:18.000Z', 10) });

			// Pause stops the sampling, Resume takes it up again.
			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('.mgmt-monitor-pause');
			await p.evaluate(() => window.managementManager.monitor.tick());
			await p.waitForTimeout(100);
			check((await samples()).length === 0 && (await p.locator('.mgmt-monitor-pause').textContent()) === 'Resume', theme + ': paused, no sample is asked');
			await p.click('.mgmt-monitor-pause');
			await p.waitForTimeout(100);
			asked = await samples();
			check(asked.length === 1, theme + ': Resume asks for a sample at once');
			await post({ command: 'managementActivityResult', requestId: asked[0].requestId, sample: sample('2026-12-17T10:00:20.000Z', 10) });

			// A sample that fails once does not stop it.
			await p.evaluate(() => window.managementManager.monitor.tick());
			await p.waitForTimeout(100);
			asked = await samples();
			await post({ command: 'managementActivityResult', requestId: asked[asked.length - 1].requestId, error: 'Timeout' });
			check(await p.isVisible('#managementMonitor') && (await p.locator('#managementReportNote').textContent()).includes('tries again'), theme + ': one failed sample is said, and the monitor goes on');

			// A right that is missing stops it and says so.
			await p.evaluate(() => window.managementManager.monitor.tick());
			await p.waitForTimeout(100);
			asked = await samples();
			await post({ command: 'managementActivityResult', requestId: asked[asked.length - 1].requestId, error: 'VIEW SERVER STATE permission was denied' });
			check((await p.locator('#managementReportNote').textContent()).includes('Activity monitor stopped: VIEW SERVER STATE'), theme + ': a failing sample stops the monitor and says why');
			check(await p.isHidden('#managementMonitor'), theme + ': the curves are gone');

			// Running a report takes the pane back.
			await p.click('.mgmt-action[data-action=S21] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check(await p.isVisible('#managementMonitor'), theme + ': it can be started again');
			await p.click('.mgmt-action[data-action=S1] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check(await p.isHidden('#managementMonitor'), theme + ': running a report stops the monitor');
			const before = (await samples()).length;
			await p.evaluate(() => window.managementManager.monitor.tick());
			check((await samples()).length === before, theme + ': and nothing is sampled any more');

			check(p.errors.length === 0, theme + ': no page error (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});

		test(theme + ': report grid: sort, filter, copy, CSV, refresh', async () => {
			const check = checker();
			const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 900 }));
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const reportRequests = () => p.evaluate(() => window.__sent.filter(m => m.command === 'managementReport'));
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Demo', 'Sales'], currentDatabase: 'Demo' });
			await p.evaluate(() => {
				window.__clip = null;
				Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__clip = text; } } });
			});
			await p.click('[data-tab=management]');
			await p.click('.mgmt-action[data-action=S2] .mgmt-run-btn');
			await p.waitForTimeout(100);
			let request = (await reportRequests()).pop();
			await post({ command: 'managementReportResult', action: 'S2', database: 'Demo', requestId: request.requestId, report: S2_REPORT });
			const firstRow = () => p.locator('#managementReportBody tbody tr:first-child td:first-child').textContent();

			check(await firstRow() === 'Demo', theme + ': the rows come in the order of the report');
			await p.click('th[data-column=data_mb]');
			check(await p.getAttribute('th[data-column=data_mb]', 'aria-sort') === 'ascending' && await firstRow() === 'Demo', theme + ': a click sorts ascending (16.5 before 120.25, as numbers)');
			await p.click('th[data-column=data_mb]');
			check(await p.getAttribute('th[data-column=data_mb]', 'aria-sort') === 'descending' && await firstRow() === 'Sales', theme + ': a second click sorts descending');
			await p.click('th[data-column=data_mb]');
			check(await p.getAttribute('th[data-column=data_mb]', 'aria-sort') === 'none' && await firstRow() === 'Demo', theme + ': a third click goes back to the order of the report');

			await p.fill('.mgmt-section-filter', 'sal');
			check((await p.locator('#managementReportBody tbody tr').count()) === 1 && await firstRow() === 'Sales', theme + ': the filter keeps the matching rows');
			check((await p.locator('.mgmt-section-count').textContent()).includes('1 of 2 rows'), theme + ': the count says what is shown');
			await p.fill('.mgmt-section-filter', 'zzz');
			check((await p.locator('.mgmt-empty-cell').textContent()).includes('No row matches'), theme + ': nothing matching is said');
			await p.fill('.mgmt-section-filter', 'sal');

			await p.click('.mgmt-section-copy');
			await p.waitForTimeout(100);
			const clip = await p.evaluate(() => window.__clip);
			check(typeof clip === 'string' && clip.includes('Sales') && !clip.includes('Demo') && clip.split('\r\n')[0].includes('\t'), theme + ': Copy puts the rows shown on the clipboard, tab separated (' + JSON.stringify(clip) + ')');

			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('.mgmt-section-csv');
			await p.waitForTimeout(100);
			const exported = (await p.evaluate(() => window.__sent)).find(m => m.command === 'exportCsv');
			check(exported && exported.defaultName === 'S2-databases.csv' && exported.csv.includes('Sales') && !exported.csv.includes('Demo'), theme + ': CSV saves the rows shown, named after the report (' + JSON.stringify(exported) + ')');
			await post({ command: 'resultsExported', success: true, path: 'C:\\Out\\S2-databases.csv', format: 'CSV' });
			check((await p.locator('#managementReportNote').textContent()).includes('CSV saved to C:\\Out\\S2-databases.csv'), theme + ': the answer of the export is said in this tab');

			// Refresh keeps what the user did on the grid.
			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('#managementRefreshBtn');
			await p.waitForTimeout(100);
			request = (await reportRequests()).pop();
			check(request && request.action === 'S2', theme + ': Refresh runs the report again');
			check((await p.locator('#managementReportBody tbody tr').count()) === 1, theme + ': the grid stays while the report is read again');
			await post({ command: 'managementReportResult', action: 'S2', database: 'Demo', requestId: request.requestId, report: S2_REPORT });
			check(await p.inputValue('.mgmt-section-filter') === 'sal' && (await p.locator('#managementReportBody tbody tr').count()) === 1, theme + ': the filter survives the refresh');

			// Auto refresh reads again by itself, once at a time.
			await p.evaluate(() => { window.__sent.length = 0; window.managementManager.setAutoRefresh(1); });
			await p.waitForTimeout(1400);
			check((await reportRequests()).length === 1, theme + ': auto refresh asked for one new read, and waits for its answer');
			await p.evaluate(() => window.managementManager.setAutoRefresh(0));

			check(p.errors.length === 0, theme + ': no page error (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});

		test(theme + ': views: by object, by category, by type, and the kind filter', async () => {
			const check = checker();
			const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 900 }));
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Demo'], currentDatabase: 'Demo' });
			await p.click('[data-tab=management]');
			const titles = async () => JSON.stringify(await p.locator('#managementCatalog .mgmt-group:visible .mgmt-group-title > span:first-child').allTextContents());
			const mode = () => p.getAttribute('#managementCatalog', 'data-mode');
			const pressed = group => p.getAttribute('.mgmt-segment-btn[data-group=' + group + ']', 'aria-pressed');

			// By object (the default).
			check(await titles() === JSON.stringify(['Server', 'High availability', 'Database', 'Table', 'View', 'Procedure / Function / Trigger', 'Index', 'Security', 'Maintenance']), theme + ': by object: the groups of the inventory');
			check(await mode() === 'object' && await pressed('object') === 'true', theme + ': by object is the default view');
			check(await p.isHidden('.mgmt-action[data-action=B4] .mgmt-origin'), theme + ': by object: the origin of an action is not repeated');
			await p.fill('.mgmt-action[data-action=B4] [data-param=path]', 'D:\\Keep\\Demo.bak');

			// By category.
			await p.click('.mgmt-segment-btn[data-group=category]');
			check(await titles() === JSON.stringify(['Configuration', 'Monitoring & performance', 'Backup & restore', 'Maintenance', 'Security', 'Schema & objects']), theme + ': by category: Configuration, Monitoring, Backup, Maintenance, Security, Schema');
			check(await mode() === 'category' && await pressed('category') === 'true' && await pressed('object') === 'false', theme + ': by category: the button is pressed, the other released');
			check((await p.locator('.mgmt-group[data-group=backup] .mgmt-action[data-action=B4]').count()) === 1, theme + ': by category: B4 is under Backup & restore');
			check((await p.locator('.mgmt-group[data-group=config] .mgmt-action[data-action=S6]').count()) === 1, theme + ': by category: S6 is under Configuration');
			check((await p.locator('#managementCatalog .mgmt-action').count()) === ACTIONS, theme + ': by category: every action is there once');
			check((await p.locator('.mgmt-action[data-action=B4] .mgmt-origin').textContent()).includes('Database'), theme + ': by category: an action says which object it belongs to');
			check((await p.inputValue('.mgmt-action[data-action=B4] [data-param=path]')) === 'D:\\Keep\\Demo.bak', theme + ': what was typed in a field survives the change of view');

			// By type, then the kind filter.
			await p.click('.mgmt-segment-btn[data-group=type]');
			check(await titles() === JSON.stringify(['Reports', 'Live', 'Scripts']), theme + ': by type: Reports, Live and Scripts');
			check((await p.locator('.mgmt-group[data-group=report] .mgmt-action[data-kind=script]').count()) === 0, theme + ': by type: no script under Reports');
			await p.selectOption('#managementKindFilter', 'live');
			check(await titles() === JSON.stringify(['Live']) && (await p.locator('#managementCatalog .mgmt-action:not([hidden])').count()) === 1, theme + ': Show: Live leaves the real-time monitor alone');
			await p.selectOption('#managementKindFilter', 'script');
			check(await titles() === JSON.stringify(['Scripts']), theme + ': Show: Scripts hides the Reports group');
			check((await p.locator('#managementCatalog .mgmt-action[data-kind=report]:not([hidden])').count()) === 0, theme + ': Show: Scripts hides every report');
			const badge = await p.locator('.mgmt-group[data-group=script] .mgmt-group-count').textContent();
			check(Number(badge) === (await p.locator('.mgmt-group[data-group=script] .mgmt-action:not([hidden])').count()), theme + ': the count of a group follows what is shown (' + badge + ')');
			await p.click('.mgmt-segment-btn[data-group=category]');
			const scriptCategories = await titles();
			check(scriptCategories.includes('Backup & restore') && (await p.locator('#managementCatalog .mgmt-action[data-kind=report]:not([hidden])').count()) === 0, theme + ': the kind filter holds in another view: no report is shown');
			await p.selectOption('#managementKindFilter', 'report');
			const reportCategories = await titles();
			check(reportCategories.includes('Monitoring & performance') && reportCategories.includes('Maintenance'), theme + ': Show: Reports keeps Maintenance, which has the fragmentation report');
			await p.selectOption('#managementKindFilter', 'all');

			// The filter reads the category and the kind as well as the name.
			await p.fill('#managementFilter', 'configuration');
			await p.waitForTimeout(80);
			check((await p.locator('.mgmt-action[data-action=B12]:visible').count()) === 1 && (await p.locator('.mgmt-action[data-action=B4]:visible').count()) === 0, theme + ': the filter "configuration" finds the actions of that category');
			await p.fill('#managementFilter', '');
			await p.waitForTimeout(80);

			// Back to the objects.
			await p.click('.mgmt-segment-btn[data-group=object]');
			check(await mode() === 'object' && (await p.locator('#managementCatalog .mgmt-group').count()) === 9, theme + ': back by object: the nine groups');
			check(p.errors.length === 0, theme + ': no page error in the views (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});
	}

	// A page connected to Demo, whose engine and paths are answered on demand.
	const connected = async () => {
		const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1280, height: 900 }));
		p.say = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(80); };
		p.reports = () => p.evaluate(() => window.__sent.filter(m => m.command === 'managementReport'));
		p.forget = () => p.evaluate(() => { window.__sent.length = 0; });
		p.lists = async results => {
			const asked = await p.evaluate(() => window.__sent.filter(m => m.command === 'managementOptions'));
			for (const request of asked) {
				const answers = {};
				for (const item of request.requests) if (results[item.kind]) answers[item.key] = results[item.kind];
				await p.say({ command: 'managementOptionsResult', requestId: request.requestId, database: request.database, results: answers });
			}
		};
		p.path = (action, name) => p.inputValue(`.mgmt-action[data-action=${action}] [data-param=${name}]`);
		await p.say({ command: 'connectionStatus', success: true, message: 'ok' });
		await p.say({ command: 'databasesLoaded', databases: ['Demo', 'Sales'], currentDatabase: 'Demo' });
		await p.click('[data-tab=management]');
		return p;
	};
	const LISTS = {
		engine: { engineEdition: 3, version: 16, edition: 'Developer Edition (64-bit)' },
		paths: { paths: { backup: 'C:\\Backups', data: 'C:\\Data\\', log: 'C:\\Logs' } }
	};
	const unfold = async (p, id) => {
		await p.evaluate(x => window.managementManager.reveal(x), id);
		await p.waitForTimeout(100);
		await p.lists(LISTS);
	};

	test('the paths are filled in with the folders of the server, until the user types one', async () => {
		const check = checker();
		const p = await connected();
		for (const [id, name, expected] of [
			['B4', 'path', 'C:\\Backups\\Demo_full.bak'], ['B5', 'path', 'C:\\Backups\\Demo_diff.bak'], ['B6', 'path', /^C:\\Backups\\Demo_log_\d{14}\.trn$/],
			['B7', 'path', 'C:\\Backups\\'], ['B9', 'path', 'C:\\Backups\\'], ['B21', 'folder', 'C:\\Backups'], ['B26', 'path', 'C:\\Data\\Demo_2.ndf'], ['B15', 'mdfPath', 'C:\\Data\\']
		]) {
			await unfold(p, id);
			check((expected instanceof RegExp ? expected.test(await p.path(id, name)) : await p.path(id, name) === expected), `${id}.${name}: ${expected} (${await p.path(id, name)})`);
		}
		// The name of the restored files follows the target.
		await unfold(p, 'B8');
		check(await p.path('B8', 'dataPath') === '', 'B8: no data path before the target is named');
		await p.fill('.mgmt-action[data-action=B8] [data-param=target]', 'Demo_copy');
		check(await p.path('B8', 'dataPath') === 'C:\\Data\\Demo_copy.mdf', 'B8: the data path follows the target');
		await p.fill('.mgmt-action[data-action=B8] [data-param=logicalLog]', 'Demo_log');
		check(await p.path('B8', 'logPath') === 'C:\\Logs\\Demo_copy_log.ldf', 'B8: the log path comes with the log name');
		await p.fill('.mgmt-action[data-action=B8] [data-param=dataPath]', 'E:\\mine.mdf');
		await p.fill('.mgmt-action[data-action=B8] [data-param=target]', 'Other');
		check(await p.path('B8', 'dataPath') === 'E:\\mine.mdf', 'B8: a path that was typed is left alone');
		check(await p.path('B8', 'logPath') === 'C:\\Logs\\Other_log.ldf', 'B8: the other one still follows');
		// A folder is not a file.
		await p.fill('.mgmt-action[data-action=B7] [data-param=target]', 'x');
		await p.forget();
		await p.click('.mgmt-action[data-action=B7] .mgmt-run-btn');
		check((await p.locator('.mgmt-action[data-action=B7] .mgmt-action-error').textContent()).includes('must name a file'), 'B7: the proposed folder still needs its file');
		// The database changes: so do the paths that were proposed.
		await p.evaluate(() => window.explorerManager.selectDatabase('Sales'));
		await p.waitForTimeout(100);
		check(await p.path('B4', 'path') === 'C:\\Backups\\Sales_full.bak', 'B4: the path follows the selected database');
		check(p.errors.length === 0, 'no page error (' + p.errors.join(' | ') + ')');
		await p.close();
		check.done();
	});

	test('a form starts from the current settings, and keeps what the user types', async () => {
		const check = checker();
		const p = await connected();
		const SETTINGS = {
			Demo: { FILEGROWTH: '64', SIZE: '100', MAXSIZE: 'UNLIMITED' },
			Demo_log: { FILEGROWTH: '10%', SIZE: '50', MAXSIZE: '2048' }
		};
		const field = name => `.mgmt-action[data-action=B27] [data-param=${name}]`;
		const value = () => p.inputValue(field('value'));
		const marked = () => p.locator('.mgmt-action[data-action=B27] [data-param-wrapper=value][data-current]').count();
		// Answers the lists, and the current settings of the file and the property of the form.
		const answer = async () => {
			const asked = await p.evaluate(() => window.__sent.splice(0).filter(m => m.command === 'managementOptions'));
			for (const request of asked) {
				const results = {};
				for (const item of request.requests) {
					if (item.kind === 'current:B27') {
						const given = JSON.parse(item.tableName);
						results[item.key] = { values: { value: SETTINGS[given.logicalName][given.property] } };
					} else if (LISTS[item.kind]) results[item.key] = LISTS[item.kind];
					else results[item.key] = { options: ['Demo', 'Demo_log'].map(name => ({ value: name, label: name })) };
				}
				await p.say({ command: 'managementOptionsResult', requestId: request.requestId, database: request.database, results });
			}
		};
		await p.evaluate(() => window.managementManager.reveal('B27'));
		await p.waitForTimeout(100);
		await answer();
		check(await value() === '' && await marked() === 0, 'nothing is filled in before the file is named');
		await p.selectOption(field('logicalName'), 'Demo');
		await p.waitForTimeout(100);
		await answer();
		check(await value() === '64' && await marked() === 1, `the growth of the file is filled in and marked (${await value()})`);
		await p.selectOption(field('property'), 'SIZE');
		await p.waitForTimeout(100);
		await answer();
		check(await value() === '100', `another property: its value (${await value()})`);
		await p.fill(field('value'), '300');
		await p.locator(field('value')).blur();
		await p.waitForTimeout(100);
		await answer();
		check(await value() === '300' && await marked() === 0, `what is typed is kept, and is not "current" any more (${await value()})`);
		await p.selectOption(field('logicalName'), 'Demo_log');
		await p.waitForTimeout(100);
		await answer();
		check(await value() === '50', `another file: what was typed for the first one goes (${await value()})`);
		check(p.errors.length === 0, 'no page error (' + p.errors.join(' | ') + ')');
		await p.close();
		check.done();
	});

	test('a picked backup file stays readable, and Browse starts from what is typed', async () => {
		const check = checker();
		const p = await connected();
		await unfold(p, 'B7');
		const path = '.mgmt-action[data-action=B7] [data-param=path]';
		const answer = async files => {
			const asked = await p.evaluate(() => window.__sent.filter(m => m.command === 'managementListFiles').pop());
			await p.say({ command: 'managementFiles', requestId: asked.requestId, problem: '', name: '', ...files });
			return asked;
		};
		const names = () => p.locator('.sf-row .sf-cell-name').allTextContents();
		const FOLDER = 'C:\\Program Files\\Microsoft SQL Server\\MSSQL16.MSSQLSERVER\\MSSQL\\Backup';
		const file = (name, date, size) => ({ name, folder: false, date, size });
		await p.click('.mgmt-action[data-action=B7] .mgmt-browse-btn');
		const first = await answer({
			folder: FOLDER, parent: FOLDER.replace(/\\Backup$/, ''), drives: ['C:\\', 'D:\\'],
			recent: [{ path: 'D:\\Far\\Shop.bak', database: 'Shop', kind: 'full', date: '2026-12-22 10:00' }],
			entries: [{ name: 'a rather long folder', folder: true, date: '2026-12-01 10:00' }, file('old.bak', '2026-01-01 10:00', 10), file('new.bak', '2026-12-01 10:00', 2048), file('notes.txt', '2026-12-02 10:00', 1)]
		});
		check(first.path === 'C:\\Backups\\', `the first Browse starts in the backup folder (${first.path})`);
		check((await names()).join() === 'a rather long folder,new.bak,old.bak', `the folders, then the newest backups first (${await names()})`);
		check((await p.locator('.sf-place').count()) === 6, 'the folders of the server, its drives and its last backups are beside');
		await p.click('.sf-head [data-sort=size]');
		await p.click('.sf-head [data-sort=size]');
		check((await names()).join() === 'a rather long folder,old.bak,new.bak', 'a column sorts');
		await p.fill('.sf-search', 'new');
		check((await names()).join() === 'new.bak', 'the search narrows the list');
		await p.fill('.sf-search', '');
		await p.selectOption('.sf-type', 'all');
		check((await names()).includes('notes.txt'), 'every file can be shown');
		await p.selectOption('.sf-type', 'typed');
		await p.screenshot({ path: tmpPath('server-files.png') });
		// Into a folder with the double click, back up with the keyboard, a folder that cannot be read.
		await p.dblclick('.sf-row >> nth=0');
		check((await answer({ folder: FOLDER + '\\a rather long folder', parent: FOLDER, entries: [file('Demo_full.bak', '2026-12-01 10:00', 5)] })).path === FOLDER + '\\a rather long folder', 'a double click opens the folder');
		await p.fill('.sf-address', 'X:\\nowhere');
		await p.press('.sf-address', 'Enter');
		await answer({ folder: 'X:\\nowhere', parent: 'X:\\', entries: [], problem: 'X:\\nowhere does not exist' });
		check((await names()).join() === 'Demo_full.bak' && (await p.textContent('.sf-status')).includes('does not exist') && (await p.inputValue('.sf-address')).endsWith('long folder'), 'a folder that is not there says so, and the list stays');
		await p.fill('#serverFilesName', 'missing.bak');
		await p.click('.sf-actions .primary');
		check(await p.isVisible('#serverFilesOverlay') && (await p.textContent('.sf-status')).includes('no missing.bak'), 'a file that is not there is not chosen');
		await p.focus('.sf-list');
		await p.keyboard.press('ArrowDown');
		await p.keyboard.press('Enter');
		const long = FOLDER + '\\a rather long folder\\Demo_full.bak';
		check(await p.isHidden('#serverFilesOverlay'), 'Enter chooses the file and closes');
		const view = () => p.evaluate(selector => {
			const field = document.querySelector(selector);
			return { value: field.value, title: field.title, atEnd: field.scrollLeft + field.clientWidth >= field.scrollWidth - 2, longer: field.scrollWidth > field.clientWidth };
		}, path);
		let shown = await view();
		check(shown.value === long && shown.title === long && shown.longer && shown.atEnd, `the end of the path is in view (${JSON.stringify(shown)})`);
		await p.click(path);
		await p.press(path, 'Home');
		await p.locator(path).blur();
		await p.waitForTimeout(100);
		shown = await view();
		check(shown.atEnd, 'and again once the field is left');
		await p.fill(path, 'D:\\Mine\\x.bak');
		await p.click('.mgmt-action[data-action=B7] .mgmt-browse-btn');
		const second = await answer({ folder: 'D:\\Mine', name: 'x.bak', parent: 'D:\\', drives: ['D:\\'], recent: [{ path: 'D:\\Far\\Shop.bak', database: 'Shop', kind: 'full', date: '2026-12-22 10:00' }], entries: [file('x.bak', '2026-12-01 10:00', 5)] });
		check(second.path === 'D:\\Mine\\x.bak' && (await p.locator('.sf-row.selected').textContent()).includes('x.bak'), `Browse starts from the path of the field, its file chosen (${second.path})`);
		await p.click('.sf-place[data-file]');
		check((await p.inputValue(path)) === 'D:\\Far\\Shop.bak', 'a last backup is one click away');
		// The dialog of this computer is still there.
		await p.click('.mgmt-action[data-action=B7] .mgmt-browse-btn');
		await p.click('.sf-local');
		check((await p.evaluate(() => window.__sent[window.__sent.length - 1].command)) === 'managementPickFile', 'this computer stays one click away');
		check(p.errors.length === 0, 'no page error (' + p.errors.join(' | ') + ')');
		await p.close();
		check.done();
	});

	test('the reports are kept up to date: script in between, failure, tab, database', async () => {
		const check = checker();
		const p = await connected();
		const note = () => p.locator('#managementReportNote').textContent();
		const rows = () => p.locator('#managementReportBody tbody tr').count();
		const answer = async extra => { const request = (await p.reports()).pop(); await p.say(Object.assign({ command: 'managementReportResult', action: request.action, database: request.database, requestId: request.requestId }, extra)); return request; };
		await p.click('.mgmt-action[data-action=B16] .mgmt-run-btn');
		await answer({ report: B16_REPORT });
		check(/^Read at \d\d:\d\d:\d\d$/.test(await p.locator('#managementReportTime').textContent()), 'the time of the read is shown');

		// Choosing an interval reads at once; a script written meanwhile changes nothing.
		await p.forget();
		await p.selectOption('#managementAutoRefresh', { index: 1 });
		check((await p.reports()).length === 1, 'an auto refresh reads at once');
		await answer({ report: B16_REPORT });
		await p.evaluate(() => window.managementManager.setAutoRefresh(1));
		await p.click('.mgmt-action[data-action=M4] .mgmt-run-btn');
		await p.forget();
		await p.waitForTimeout(1300);
		check((await p.reports()).some(m => m.action === 'B16'), 'the report is still read after a script was launched');

		// A failure keeps the rows, and the next turn tries again.
		await answer({ error: 'Timeout' });
		check(await rows() === 1 && (await note()).includes('The refresh failed') && (await note()).includes('Timeout'), 'a failed refresh keeps the rows and says it');
		await p.forget();
		await p.waitForTimeout(1300);
		check((await p.reports()).length === 1, 'the auto refresh goes on after a failure');
		await answer({ report: B16_REPORT });
		check(!(await note()).includes('failed'), 'and its message is gone with the next rows');
		await p.evaluate(() => window.managementManager.setAutoRefresh(0));

		// Back on the tab, most often after a script was run: the rows are read again.
		await p.click('[data-tab=query]');
		await p.forget();
		await p.click('[data-tab=management]');
		await p.waitForTimeout(100);
		check((await p.reports()).length === 1, 'back on the tab, the report is read again');
		await answer({ report: B16_REPORT });

		// Another database: its report is read.
		await p.forget();
		await p.evaluate(() => window.explorerManager.selectDatabase('Sales'));
		await p.waitForTimeout(150);
		const followed = (await p.reports()).pop();
		check(followed && followed.action === 'B16' && followed.database === 'Sales', 'the report follows the selected database');
		await answer({ report: B16_REPORT });

		// A first read that fails can be tried again.
		await p.click('.mgmt-action[data-action=S1] .mgmt-run-btn');
		await answer({ error: 'Login failed' });
		check(await p.isVisible('#managementRefreshBtn'), 'Refresh is there after an error');
		check(p.errors.length === 0, 'no page error (' + p.errors.join(' | ') + ')');
		await p.close();
		check.done();
	});

	test('the actions and their values are those of the version and of the edition', async () => {
		const check = checker();
		const p = await connected();
		const engine = async value => { await p.evaluate(() => { window.__sent.length = 0; window.managementManager.refreshOptions(); }); await p.waitForTimeout(80); await p.lists({ engine: value }); };
		const values = name => p.locator(`.mgmt-action[data-action=B2] [data-param=${name}] option`).evaluateAll(list => list.map(o => o.value));
		await p.selectOption('.mgmt-action[data-action=B2] [data-param=option]', 'COMPATIBILITY_LEVEL');
		await engine({ engineEdition: 2, version: 14, edition: 'Standard Edition (64-bit)' });
		check(await p.locator('#managementEngine').textContent() === 'SQL Server 2017 · Standard', 'the version and the edition are shown');
		check((await values('value'))[0] === '140' && await p.inputValue('.mgmt-action[data-action=B2] [data-param=value]') === '140', '2017: the highest level is 140, and it is the one proposed');
		check(!(await values('option')).includes('ACCELERATED_DATABASE_RECOVERY'), '2017: no accelerated recovery');
		check(await p.isDisabled('.mgmt-action[data-action=SEC20] .mgmt-run-btn') && (await p.locator('.mgmt-action[data-action=SEC20] .mgmt-action-unavailable').textContent()) === 'Needs SQL Server 2019 or later.', '2017: the classification is greyed out, with the reason');
		check((await p.locator('.mgmt-action[data-action=M11] [data-param=online] option').count()) === 1, 'Standard: no online rebuild');
		await engine({ engineEdition: 3, version: 17, edition: 'Enterprise Developer Edition (64-bit)' });
		check((await values('value')).includes('170') && (await values('option')).includes('OPTIMIZED_LOCKING'), '2025: its level and its options are there');
		check(await p.isEnabled('.mgmt-action[data-action=SEC20] .mgmt-run-btn') && (await p.locator('.mgmt-action[data-action=M11] [data-param=online] option').count()) === 2, '2025 Developer: everything is available');
		// The provider to use first is chosen.
		await p.evaluate(() => { window.__sent.length = 0; window.managementManager.reveal('S18'); });
		await p.waitForTimeout(80);
		await p.lists({ oledbProviders: { options: [{ value: 'SQLNCLI11', label: 'SQLNCLI11' }, { value: 'MSOLEDBSQL', label: 'MSOLEDBSQL' }] } });
		check(await p.inputValue('.mgmt-action[data-action=S18] [data-param=provider]') === 'SQLNCLI11', 'S18: the first provider of the server is chosen');
		// A value does not go from one option to the next.
		await p.selectOption('.mgmt-action[data-action=B2] [data-param=option]', 'READ_COMMITTED_SNAPSHOT');
		await p.selectOption('.mgmt-action[data-action=B2] [data-param=option]', 'AUTO_SHRINK');
		check(await p.inputValue('.mgmt-action[data-action=B2] [data-param=value]') === 'OFF', 'AUTO_SHRINK starts at OFF whatever was chosen before');
		check(p.errors.length === 0, 'no page error (' + p.errors.join(' | ') + ')');
		await p.close();
		check.done();
	});
});
