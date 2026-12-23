const { loadPlaywright, openPage, checker, unfolding } = require('./harness');

const playwright = loadPlaywright();

const SVC1_REPORT = {
	sections: [
		{
			title: 'Agent service',
			columns: ['service_name', 'status'],
			rows: [{ service_name: 'SQL Server Agent (MSSQLSERVER)', status: 'Running' }]
		},
		{
			title: 'Options',
			columns: ['name', 'value'],
			rows: [{ name: 'Agent XPs', value: 1 }]
		}
	],
	note: 'Agent service state: Running.',
	sql: 'SELECT servicename, status_desc FROM sys.dm_server_services;'
};

const SVC3_SCRIPT = "-- SQL Wayfarer - SQL Server Agent script (SVC3)\n"
	+ "-- Review this script before running it: the extension writes it, it never runs it.\n\n"
	+ "-- Agent XPs normally follows the state of the SQL Server Agent service (started = 1).\n"
	+ "EXEC master.sys.sp_configure N'Agent XPs', 1;\nRECONFIGURE;";

const FIXTURES = {
	databases: { options: [{ value: 'master', label: 'master' }, { value: 'Demo', label: 'Demo' }] },
	engine: { engineEdition: 3 },
	logins: { options: [{ value: 'sa', label: 'sa' }] },
	jobs: { options: [{ value: 'Nightly load', label: 'Nightly load' }] },
	operators: { options: [{ value: 'DBA on call', label: 'DBA on call' }] },
	alerts: { options: [{ value: 'Deadlock detected', label: 'Deadlock detected' }] },
	proxies: { options: [{ value: 'PowerShell proxy', label: 'PowerShell proxy' }] },
	credentials: { options: [{ value: 'AgentProxyCredential', label: 'AgentProxyCredential' }] },
	schedules: { options: [{ value: 'Nightly 02:00', label: 'Nightly 02:00' }] },
	subsystems: { options: [{ value: 'TSQL', label: 'TSQL' }, { value: 'PowerShell', label: 'PowerShell' }] },
	jobCategories: { options: [{ value: 'Database Maintenance', label: 'Database Maintenance' }] },
	alertCategories: { options: [{ value: 'Alert category', label: 'Alert category' }] },
	operatorCategories: { options: [{ value: 'Operator category', label: 'Operator category' }] },
	targetServers: { options: [{ value: 'SRV01', label: 'SRV01' }] },
	targetGroups: { options: [{ value: 'Reporting servers', label: 'Reporting servers' }] }
};

const STEPS = { options: [{ value: '1', label: '1 — Step 1' }] };

suite('e2e: the Agent tab', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	for (const theme of ['dark', 'light']) {
		test(theme + ': catalogue, views, filter, option lists and parameter controls', async () => {
			const check = checker();
			const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 900 }));
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const sent = () => p.evaluate(() => window.__sent.slice());
			const clear = () => p.evaluate(() => { window.__sent.length = 0; });
			const answerOptions = async request => {
				const results = {};
				for (const item of request.requests) {
					if (item.kind === 'jobSteps') results[item.key] = item.tableName === 'Nightly load' ? STEPS : { options: [] };
					else if (FIXTURES[item.kind]) results[item.key] = FIXTURES[item.kind];
				}
				await post({ command: 'agentOptionsResult', requestId: request.requestId, database: request.database, results });
			};
			const answerAll = async () => {
				for (const request of (await sent()).filter(m => m.command === 'agentOptions')) await answerOptions(request);
			};
			const reveal = async (...ids) => {
				for (const id of ids) {
					await p.evaluate(x => window.agentManager.reveal(x), id);
					await p.waitForTimeout(150);
				}
				await answerAll();
			};
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Demo', 'Sales'], currentDatabase: 'Demo' });
			await answerAll();
			await clear();

			await p.click('[data-tab=agent]');
			await p.waitForTimeout(200);
			check(!(await sent()).some(m => m.command === 'managementOptions'), theme + ': the Agent tab asks for agentOptions, never managementOptions');
			await answerAll();
			check(await p.isVisible('#agentTab') && !(await p.isVisible('#queryTab')), theme + ': the Agent tab opens');
			check((await p.locator('#agentDatabase').textContent()).includes('Server-level actions (msdb)'), theme + ': the server-level label is shown');
			check((await p.locator('#agentTab .agent-notice').textContent()).includes('read-only'), theme + ': the notice says reports are read-only');
			check((await p.locator('#agentTab .agent-notice').textContent()).includes('nothing is executed'), theme + ': the notice says nothing runs from here');
			check((await p.locator('#agentCatalog .mgmt-group').count()) === 10, theme + ': ten groups of the inventory');
			check((await p.locator('#agentCatalog .mgmt-action').count()) === 72, theme + ': 72 actions');
			check((await p.locator('#agentTab .mgmt-action[data-action=SVC1] .mgmt-kind').textContent()) === 'Report', theme + ': SVC1 is a report');
			check((await p.locator('#agentTab .mgmt-action[data-action=SVC3] .mgmt-kind').textContent()) === 'Script', theme + ': SVC3 is a script');
			check((await p.locator('#agentTab .mgmt-action[data-action=SVC1] .mgmt-kind').getAttribute('class')).includes('mgmt-kind-report'), theme + ': the report badge is coloured');
			check((await p.locator('#agentTab .mgmt-action[data-action=SVC3] .mgmt-kind').getAttribute('class')).includes('mgmt-kind-script'), theme + ': the script badge is coloured');

			// Filter
			await p.fill('#agentFilter', 'proxy');
			await p.waitForTimeout(80);
			const filtered = await p.locator('#agentCatalog .mgmt-action:not([hidden])').count();
			check(filtered > 0 && filtered < 72, theme + ': the filter narrows the catalogue (' + filtered + ')');
			check((await p.locator('#agentTab .mgmt-action[data-action=PRX3]:visible').count()) === 1, theme + ': PRX3 matches "proxy"');
			check((await p.locator('#agentTab .mgmt-action[data-action=SVC1]:visible').count()) === 0, theme + ': SVC1 is filtered out');
			await p.fill('#agentFilter', '');
			await p.waitForTimeout(80);
			check((await p.locator('#agentCatalog .mgmt-action:not([hidden])').count()) === 72, theme + ': clearing the filter shows every action again');

			// Views: by object (default).
			const titles = async () => JSON.stringify(await p.locator('#agentCatalog .mgmt-group:visible .mgmt-group-title > span:first-child').allTextContents());
			const mode = () => p.getAttribute('#agentCatalog', 'data-mode');
			const pressed = group => p.getAttribute('#agentTab .mgmt-segment-btn[data-group=' + group + ']', 'aria-pressed');
			check(await titles() === JSON.stringify(['Service Agent', 'Jobs', 'Job Activity Monitor', 'Operators', 'Alerts', 'Proxies & Credentials', 'Error Logs', 'Job Categories', 'Shared Schedules', 'Multi Server Administration']), theme + ': by object: the ten groups of the inventory');
			check(await mode() === 'object' && await pressed('object') === 'true', theme + ': by object is the default view');

			// By category.
			await p.click('#agentTab .mgmt-segment-btn[data-group=category]');
			await p.waitForTimeout(100);
			check(await titles() === JSON.stringify(['Service & configuration', 'Jobs & schedules', 'Monitoring & diagnostics', 'Alerts & notifications', 'Proxies & credentials', 'Multi-server administration']), theme + ': by category: the six categories');
			check(await mode() === 'category' && await pressed('category') === 'true' && await pressed('object') === 'false', theme + ': by category: the button is pressed, the other released');
			check((await p.locator('#agentCatalog .mgmt-group[data-group=security] .mgmt-action[data-action=PRX3]').count()) === 1, theme + ': by category: PRX3 is under Proxies & credentials');
			check((await p.locator('#agentTab .mgmt-action[data-action=PRX3] .mgmt-origin').textContent()).includes('Proxies & Credentials'), theme + ': by category: an action says which object it belongs to');
			check((await p.locator('#agentCatalog .mgmt-action').count()) === 72, theme + ': by category: every action is there once (72)');
			check((await p.locator('#agentCatalog .mgmt-group[data-group=alerting] .mgmt-action[data-action=AL3]').count()) === 1, theme + ': by category: AL3 is under Alerts & notifications');

			// By type, then the kind filter.
			await p.click('#agentTab .mgmt-segment-btn[data-group=type]');
			await p.waitForTimeout(100);
			check(await titles() === JSON.stringify(['Reports', 'Scripts']), theme + ': by type: Reports and Scripts');
			check((await p.locator('#agentCatalog .mgmt-group[data-group=report] .mgmt-action').count()) === 21, theme + ': by type: 21 reports');
			check((await p.locator('#agentCatalog .mgmt-group[data-group=script] .mgmt-action').count()) === 51, theme + ': by type: 51 scripts');
			check((await p.locator('#agentCatalog .mgmt-group[data-group=report] .mgmt-action[data-kind=script]').count()) === 0, theme + ': by type: no script under Reports');
			await p.selectOption('#agentKindFilter', 'script');
			await p.waitForTimeout(80);
			check(await titles() === JSON.stringify(['Scripts']) && (await p.locator('#agentCatalog .mgmt-action:not([hidden])').count()) === 51, theme + ': Show: Scripts leaves the 51 scripts');
			check((await p.locator('#agentCatalog .mgmt-action[data-kind=report]:not([hidden])').count()) === 0, theme + ': Show: Scripts hides every report');
			await p.selectOption('#agentKindFilter', 'report');
			await p.waitForTimeout(80);
			check(await titles() === JSON.stringify(['Reports']) && (await p.locator('#agentCatalog .mgmt-action:not([hidden])').count()) === 21, theme + ': Show: Reports leaves the 21 reports');
			await p.selectOption('#agentKindFilter', 'all');
			await p.waitForTimeout(80);
			await p.click('#agentTab .mgmt-segment-btn[data-group=object]');
			await p.waitForTimeout(100);
			check(await mode() === 'object' && (await p.locator('#agentCatalog .mgmt-group').count()) === 10, theme + ': back by object: the ten groups again');

			// Textareas, conditional fields and server-fed lists.
			await reveal('JOB7', 'JOB10', 'JOB16', 'AL3', 'PRX6', 'CAT2', 'OP6', 'OP3', 'JOB21');
			const listRequests = (await sent()).filter(m => m.command === 'agentOptions');
			check(listRequests.length > 0 && listRequests.every(m => m.database === 'Demo'), theme + ': the lists on screen are read for the connection');
			check((await p.locator('#agentTab .mgmt-action[data-action=JOB7] [data-param=command]').evaluate(el => el.tagName)) === 'TEXTAREA', theme + ': JOB7 command is a textarea');
			check((await p.locator('#agentTab .mgmt-action[data-action=JOB7] [data-param=command]').getAttribute('rows')) === '5', theme + ': JOB7 command has 5 rows');
			check((await p.locator('#agentTab .mgmt-action[data-action=AL3] [data-param=notificationMessage]').evaluate(el => el.tagName)) === 'TEXTAREA', theme + ': AL3 notification message is a textarea');
			check((await p.locator('#agentTab .mgmt-action[data-action=OP6] [data-param=body]').evaluate(el => el.tagName)) === 'TEXTAREA', theme + ': OP6 body is a textarea');
			check((await p.inputValue('#agentTab .mgmt-action[data-action=OP6] [data-param=body]')) === 'Test message from SQL Server Agent.', theme + ': OP6 body keeps its default value');

			// JOB10: choosing a job asks for its steps under a server-level cache key.
			check(await p.isDisabled('#agentTab .mgmt-action[data-action=JOB10] [data-param=stepName]'), theme + ': JOB10 step list starts disabled');
			check((await p.getAttribute('#agentTab .mgmt-action[data-action=JOB10] [data-param=stepName]', 'title')) === 'Choose a job first.', theme + ': JOB10 step list hint names its job dependency');
			await p.selectOption('#agentTab .mgmt-action[data-action=JOB10] [data-param=jobName]', 'Nightly load');
			await p.waitForTimeout(120);
			const stepRequest = (await sent()).find(m => m.command === 'agentOptions' && m.requests.some(r => r.kind === 'jobStepNames' && r.tableName === 'Nightly load'));
			check(!!stepRequest, theme + ': choosing a job asks for its steps');
			if (stepRequest) {
				check(stepRequest.requests[0].key === 'jobStepNames|Nightly load', theme + ': the step list has its own key (' + (stepRequest.requests[0] && stepRequest.requests[0].key) + ')');
				await post({ command: 'agentOptionsResult', requestId: stepRequest.requestId, database: 'Demo', results: { 'jobStepNames|Nightly load': STEPS } });
			}
			check((await p.locator('#agentTab .mgmt-action[data-action=JOB10] select[data-param=stepName] option').allTextContents()).includes('1 — Step 1'), theme + ': JOB10 step list is filled for the chosen job');

			// AL3: the alert type drives the fields shown.
			check(await p.isVisible('#agentTab .mgmt-action[data-action=AL3] [data-param-wrapper=severity]'), theme + ': AL3 SQL alert shows severity');
			check(await p.isHidden('#agentTab .mgmt-action[data-action=AL3] [data-param-wrapper=performanceCondition]'), theme + ': AL3 SQL alert hides the performance condition');
			await p.selectOption('#agentTab .mgmt-action[data-action=AL3] [data-param=alertType]', 'PERFORMANCE');
			await p.waitForTimeout(80);
			check(await p.isVisible('#agentTab .mgmt-action[data-action=AL3] [data-param-wrapper=performanceCondition]'), theme + ': AL3 performance alert shows its condition');
			check(await p.isHidden('#agentTab .mgmt-action[data-action=AL3] [data-param-wrapper=severity]'), theme + ': AL3 performance alert hides severity');
			check((await p.locator('#agentTab .mgmt-action[data-action=AL3] [data-param=performanceCondition]').evaluate(el => el.tagName)) === 'TEXTAREA', theme + ': AL3 performance condition is a textarea');
			await p.selectOption('#agentTab .mgmt-action[data-action=AL3] [data-param=alertType]', 'WMI');
			await p.waitForTimeout(80);
			check(await p.isVisible('#agentTab .mgmt-action[data-action=AL3] [data-param-wrapper=wmiNamespace]') && await p.isVisible('#agentTab .mgmt-action[data-action=AL3] [data-param-wrapper=wmiQuery]'), theme + ': AL3 WMI alert shows namespace and query');
			check((await p.locator('#agentTab .mgmt-action[data-action=AL3] [data-param=wmiQuery]').evaluate(el => el.tagName)) === 'TEXTAREA', theme + ': AL3 WMI query is a textarea');

			// JOB16: an e-mail notify level shows the operator list.
			await p.selectOption('#agentTab .mgmt-action[data-action=JOB16] [data-param=notifyLevelEmail]', '2');
			await p.waitForTimeout(120);
			await answerAll();
			check(await p.isVisible('#agentTab .mgmt-action[data-action=JOB16] [data-param-wrapper=notifyEmailOperatorName]'), theme + ': JOB16 e-mail level shows the operator field');
			check((await p.locator('#agentTab .mgmt-action[data-action=JOB16] select[data-param=notifyEmailOperatorName] option').allTextContents()).includes('DBA on call'), theme + ': JOB16 operator list is filled');

			// PRX6: the principal type switches the name control.
			check(await p.isVisible('#agentTab .mgmt-action[data-action=PRX6] [data-param-wrapper=loginName]') && await p.isHidden('#agentTab .mgmt-action[data-action=PRX6] [data-param-wrapper=fixedServerRole]'), theme + ': PRX6 login is the default principal');
			await p.selectOption('#agentTab .mgmt-action[data-action=PRX6] [data-param=principalType]', 'FIXED_SERVER_ROLE');
			await p.waitForTimeout(80);
			check(await p.isHidden('#agentTab .mgmt-action[data-action=PRX6] [data-param-wrapper=loginName]') && await p.isVisible('#agentTab .mgmt-action[data-action=PRX6] [data-param-wrapper=fixedServerRole]'), theme + ': PRX6 fixed server role replaces the login');
			check((await p.locator('#agentTab .mgmt-action[data-action=PRX6] select[data-param=fixedServerRole] option').count()) === 8, theme + ': PRX6 lists the eight fixed server roles');
			await p.selectOption('#agentTab .mgmt-action[data-action=PRX6] [data-param=principalType]', 'MSDB_ROLE');
			await p.waitForTimeout(80);
			check(await p.isVisible('#agentTab .mgmt-action[data-action=PRX6] [data-param-wrapper=msdbRole]') && await p.isHidden('#agentTab .mgmt-action[data-action=PRX6] [data-param-wrapper=fixedServerRole]'), theme + ': PRX6 msdb role replaces the fixed server role');
			check((await p.locator('#agentTab .mgmt-action[data-action=PRX6] select[data-param=msdbRole] option').count()) === 3, theme + ': PRX6 lists the three Agent msdb roles');

			// CAT2: the class drives the category list (variants).
			check(await p.isVisible('#agentTab .mgmt-action[data-action=CAT2] [data-param-wrapper=categoryType]') && await p.isHidden('#agentTab .mgmt-action[data-action=CAT2] [data-param-wrapper=categoryName]'), theme + ': CAT2 ADD shows the type and hides the category');
			await p.selectOption('#agentTab .mgmt-action[data-action=CAT2] [data-param=action]', 'RENAME');
			await p.waitForTimeout(120);
			await answerAll();
			check(await p.isHidden('#agentTab .mgmt-action[data-action=CAT2] [data-param-wrapper=categoryType]') && await p.isVisible('#agentTab .mgmt-action[data-action=CAT2] [data-param-wrapper=categoryName]'), theme + ': CAT2 RENAME shows the category list');
			check((await p.locator('#agentTab .mgmt-action[data-action=CAT2] [data-param=categoryName]').evaluate(el => el.tagName)) === 'SELECT', theme + ': CAT2 category is a server list for RENAME');
			check((await p.locator('#agentTab .mgmt-action[data-action=CAT2] select[data-param=categoryName] option').allTextContents()).includes('Database Maintenance'), theme + ': CAT2 job category list is filled');
			await p.selectOption('#agentTab .mgmt-action[data-action=CAT2] [data-param=categoryClass]', 'ALERT');
			await p.waitForTimeout(120);
			await answerAll();
			check((await p.locator('#agentTab .mgmt-action[data-action=CAT2] select[data-param=categoryName] option').allTextContents()).includes('Alert category'), theme + ': CAT2 alert category list follows the class');

			// JOB21: APPLY / REMOVE hide the local server name and show the targets.
			check(await p.isVisible('#agentTab .mgmt-action[data-action=JOB21] [data-param-wrapper=serverName]') && await p.isHidden('#agentTab .mgmt-action[data-action=JOB21] [data-param-wrapper=targetGroup]'), theme + ': JOB21 ADD shows the server name');
			await p.selectOption('#agentTab .mgmt-action[data-action=JOB21] [data-param=operation]', 'APPLY');
			await p.waitForTimeout(80);
			check(await p.isHidden('#agentTab .mgmt-action[data-action=JOB21] [data-param-wrapper=serverName]') && await p.isVisible('#agentTab .mgmt-action[data-action=JOB21] [data-param-wrapper=targetGroup]'), theme + ': JOB21 APPLY shows the targets');
			check(await p.isVisible('#agentTab .mgmt-action[data-action=JOB21] [data-param-wrapper=targetServers]'), theme + ': JOB21 APPLY shows the target servers field');

			check(p.errors.length === 0, theme + ': no page error (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});

		test(theme + ': reports, scripts, textarea, validation and engine blocking', async () => {
			const check = checker();
			const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 900 }));
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const sent = () => p.evaluate(() => window.__sent.slice());
			const clear = () => p.evaluate(() => { window.__sent.length = 0; });
			const last = async () => { const list = await sent(); return list[list.length - 1]; };
			const editorText = () => p.evaluate(() => window.queryManager.input.value);
			const answerOptions = async request => {
				const results = {};
				for (const item of request.requests) {
					if (item.kind === 'jobSteps') results[item.key] = item.tableName === 'Nightly load' ? STEPS : { options: [] };
					else if (FIXTURES[item.kind]) results[item.key] = FIXTURES[item.kind];
				}
				await post({ command: 'agentOptionsResult', requestId: request.requestId, database: request.database, results });
			};
			const answerAll = async () => {
				for (const request of (await sent()).filter(m => m.command === 'agentOptions')) await answerOptions(request);
			};
			const reveal = async (...ids) => {
				for (const id of ids) {
					await p.evaluate(x => window.agentManager.reveal(x), id);
					await p.waitForTimeout(150);
				}
				await answerAll();
			};
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Demo', 'Sales'], currentDatabase: 'Demo' });
			const opened = (await sent()).filter(m => m.command === 'agentOptions');
			await answerAll();
			await clear();
			await p.click('[data-tab=agent]');
			await p.waitForTimeout(200);
			await answerAll();

			// SVC1 report: a request is posted, the result renders in the Agent tab.
			await reveal('SVC1');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=SVC1] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const reportRequest = await last();
			check(reportRequest.command === 'agentReport' && reportRequest.action === 'SVC1' && reportRequest.database === 'Demo', theme + ': the report request names SVC1 and the database');
			check(typeof reportRequest.requestId === 'number' && reportRequest.requestId > 0, theme + ': the report request carries an id');
			await post({ command: 'agentReportResult', action: 'SVC1', database: null, requestId: reportRequest.requestId, report: SVC1_REPORT });
			check((await p.locator('#agentReportTitle').textContent()).includes('Agent status and properties'), theme + ': the report title names the action');
			check((await p.locator('#agentReportBody .mgmt-table tbody tr').count()) === 2, theme + ': the report renders one row per section');
			check((await p.locator('#agentReportBody').textContent()).includes('SQL Server Agent (MSSQLSERVER)'), theme + ': the service row is shown');
			const headers = await p.locator('#agentReportBody .mgmt-table th').allTextContents();
			check(headers.includes('Service name') && headers.includes('Status'), theme + ': the column labels are readable (' + headers.join(', ') + ')');
			check((await p.locator('#agentReportNote').textContent()).includes('Agent service state'), theme + ': the note is shown');
			check(await p.isVisible('#agentOpenQueryBtn'), theme + ': "Open in query" is offered');
			check(await p.isVisible('#agentRefreshBtn'), theme + ': Refresh is offered');
			await p.click('#agentOpenQueryBtn');
			await p.waitForTimeout(200);
			check(await p.isVisible('#queryTab'), theme + ': "Open in query" switches to the Query tab');
			check((await editorText()).includes('SELECT servicename, status_desc FROM sys.dm_server_services;'), theme + ': the read-only SQL is in the editor');

			// Back to the Agent tab: SVC3 script, then an error path.
			await p.click('[data-tab=agent]');
			await p.waitForTimeout(150);
			await answerAll();
			await reveal('SVC3');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=SVC3] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const scriptRequest = await last();
			check(scriptRequest.command === 'agentScript' && scriptRequest.action === 'SVC3' && scriptRequest.database === 'Demo', theme + ': the script request names SVC3 and the database');
			check(scriptRequest.params.enabled === '1', theme + ': the script request carries its parameters');
			await post({ command: 'agentError', action: 'SVC3', message: 'Simulated server error.' });
			await p.waitForTimeout(100);
			check((await p.locator('#agentTab .mgmt-action[data-action=SVC3] .mgmt-action-error').textContent()).includes('Simulated server error.'), theme + ': agentError shows the message inline');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=SVC3] .mgmt-run-btn');
			await p.waitForFunction(() => window.__sent.some(m => m.command === 'agentScript')).catch(() => {});
			check(await p.evaluate(() => window.__sent.some(m => m.command === 'agentScript')), theme + ': a script can be asked again after an error');
			await post({ command: 'scriptGenerated', objectName: 'SVC3', scriptType: 'agent', script: SVC3_SCRIPT, preview: false });
			await p.waitForTimeout(200);
			check(await p.isVisible('#queryTab'), theme + ': the script switches to the Query tab');
			check((await editorText()).includes("EXEC master.sys.sp_configure N'Agent XPs', 1;"), theme + ': the script is in the editor');
			check(!(await editorText()).includes('USE ['), theme + ': the Agent script carries no USE database');

			// Back again: SVC2 validation then JOB6, JOB7, AL3 and OP3 validation.
			await p.click('[data-tab=agent]');
			await p.waitForTimeout(150);
			await answerAll();
			await reveal('SVC2', 'JOB6', 'JOB7', 'AL3', 'OP3');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=SVC2] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await sent()).length === 0, theme + ': SVC2 with no property posts nothing');
			check((await p.locator('#agentTab .mgmt-action[data-action=SVC2] .mgmt-action-error').textContent()) === 'Fill in at least one Agent property to change.', theme + ': SVC2 says to fill in a property');
			await p.selectOption('#agentTab .mgmt-action[data-action=SVC2] [data-param=autoStart]', '1');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=SVC2] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const svc2Request = await last();
			check(svc2Request.command === 'agentScript' && svc2Request.action === 'SVC2' && svc2Request.params.autoStart === '1', theme + ': SVC2 posts the filled property');

			await clear();
			await p.click('#agentTab .mgmt-action[data-action=JOB6] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await sent()).length === 0 && (await p.locator('#agentTab .mgmt-action[data-action=JOB6] .mgmt-action-error').textContent()) === 'Source job is required.', theme + ': JOB6 needs a source job');
			await p.selectOption('#agentTab .mgmt-action[data-action=JOB6] [data-param=jobName]', 'Nightly load');
			await p.waitForTimeout(80);
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=JOB6] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await sent()).length === 0 && (await p.locator('#agentTab .mgmt-action[data-action=JOB6] .mgmt-action-error').textContent()) === 'New job name is required.', theme + ': JOB6 needs the new name');
			await p.fill('#agentTab .mgmt-action[data-action=JOB6] [data-param=newJobName]', 'Copy of job');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=JOB6] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const job6Request = await last();
			check(job6Request.command === 'agentScript' && job6Request.action === 'JOB6' && job6Request.params.jobName === 'Nightly load' && job6Request.params.newJobName === 'Copy of job', theme + ': JOB6 posts the source and the new name');

			// JOB7: go-to-step fields appear with action 4 and are required by the validation.
			await p.fill('#agentTab .mgmt-action[data-action=JOB7] [data-param=newJobName]', 'Nightly load');
			await p.fill('#agentTab .mgmt-action[data-action=JOB7] [data-param=command]', 'SELECT 1;');
			await p.selectOption('#agentTab .mgmt-action[data-action=JOB7] [data-param=onSuccessAction]', '4');
			await p.waitForTimeout(80);
			check(await p.isVisible('#agentTab .mgmt-action[data-action=JOB7] [data-param-wrapper=onSuccessStepId]'), theme + ': JOB7 action 4 shows the success step');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=JOB7] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await sent()).length === 0 && (await p.locator('#agentTab .mgmt-action[data-action=JOB7] .mgmt-action-error').textContent()) === 'On success step is required.', theme + ': JOB7 action 4 needs its step');
			await p.fill('#agentTab .mgmt-action[data-action=JOB7] [data-param=onSuccessStepId]', '2');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=JOB7] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const job7Request = await last();
			check(job7Request.command === 'agentScript' && job7Request.action === 'JOB7' && job7Request.params.newJobName === 'Nightly load' && job7Request.params.command === 'SELECT 1;' && job7Request.params.onSuccessAction === '4' && job7Request.params.onSuccessStepId === '2', theme + ': JOB7 posts the textarea command and the go-to-step');

			// AL3: severity or message id, not both; then a performance condition in a textarea.
			await p.fill('#agentTab .mgmt-action[data-action=AL3] [data-param=alertName]', 'Deadlock detected');
			await p.fill('#agentTab .mgmt-action[data-action=AL3] [data-param=severity]', '13');
			await p.fill('#agentTab .mgmt-action[data-action=AL3] [data-param=messageId]', '50001');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=AL3] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await sent()).length === 0 && (await p.locator('#agentTab .mgmt-action[data-action=AL3] .mgmt-action-error').textContent()) === 'Specify a severity or a message id, not both.', theme + ': AL3 refuses both severity and message id');
			await p.fill('#agentTab .mgmt-action[data-action=AL3] [data-param=messageId]', '');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=AL3] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const al3Request = await last();
			check(al3Request.command === 'agentScript' && al3Request.action === 'AL3' && al3Request.params.severity === '13' && al3Request.params.messageId === '', theme + ': AL3 posts the severity alone');
			await p.selectOption('#agentTab .mgmt-action[data-action=AL3] [data-param=alertType]', 'PERFORMANCE');
			await p.waitForTimeout(80);
			await p.fill('#agentTab .mgmt-action[data-action=AL3] [data-param=performanceCondition]', 'SQLServer:SQL Statistics\\Batch Requests/sec > 1000');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=AL3] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const perfRequest = await last();
			check(perfRequest.command === 'agentScript' && perfRequest.action === 'AL3' && perfRequest.params.alertType === 'PERFORMANCE' && perfRequest.params.performanceCondition === 'SQLServer:SQL Statistics\\Batch Requests/sec > 1000', theme + ': AL3 posts the performance condition');

			// OP3: the pager window needs both ends; the date mask fills the separators.
			await p.fill('#agentTab .mgmt-action[data-action=OP3] [data-param=operatorName]', 'DBA on call');
			await p.fill('#agentTab .mgmt-action[data-action=OP3] [data-param=pagerStart]', '20261217080000');
			check((await p.inputValue('#agentTab .mgmt-action[data-action=OP3] [data-param=pagerStart]')) === '2026-12-17 08:00:00', theme + ': OP3 pager start uses the date mask');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=OP3] .mgmt-run-btn');
			await p.waitForTimeout(100);
			check((await sent()).length === 0 && (await p.locator('#agentTab .mgmt-action[data-action=OP3] .mgmt-action-error').textContent()) === 'The pager start and end times go together.', theme + ': OP3 pager start and end go together');
			await p.fill('#agentTab .mgmt-action[data-action=OP3] [data-param=pagerEnd]', '2026-12-17 17:00:00');
			await clear();
			await p.click('#agentTab .mgmt-action[data-action=OP3] .mgmt-run-btn');
			await p.waitForTimeout(100);
			const op3Request = await last();
			check(op3Request.command === 'agentScript' && op3Request.action === 'OP3' && op3Request.params.pagerStart === '2026-12-17T08:00:00' && op3Request.params.pagerEnd === '2026-12-17T17:00:00', theme + ': OP3 posts the pager window');

			// Platform: Azure SQL Database blocks everything, Managed Instance only MSX.
			check(opened.length > 0, theme + ': the options request of the tab is known');
			if (opened.length) {
				const requestId = opened[0].requestId;
				await post({ command: 'agentOptionsResult', requestId, database: 'Demo', results: { 'engine|': { engineEdition: 5 } } });
				check(await p.isDisabled('#agentTab .mgmt-action[data-action=SVC1] .mgmt-run-btn'), theme + ': Azure SQL Database: the report action is disabled');
				check(await p.isVisible('#agentTab .mgmt-action[data-action=SVC1] .mgmt-action-unavailable'), theme + ': Azure SQL Database: the reason is written under it');
				check((await p.locator('#agentTab .mgmt-action[data-action=SVC1] .mgmt-action-unavailable').textContent()).includes('SQL Server Agent is not available on Azure SQL Database.'), theme + ': Azure SQL Database: the reason is clear');
				check(await p.isDisabled('#agentTab .mgmt-action[data-action=MSX1] .mgmt-run-btn'), theme + ': Azure SQL Database: MSX1 is disabled too');
				await post({ command: 'agentOptionsResult', requestId, database: 'Demo', results: { 'engine|': { engineEdition: 8 } } });
				check(await p.isEnabled('#agentTab .mgmt-action[data-action=SVC1] .mgmt-run-btn'), theme + ': Managed Instance: the report action is available again');
				check(await p.isHidden('#agentTab .mgmt-action[data-action=SVC1] .mgmt-action-unavailable'), theme + ': Managed Instance: the reason is gone');
				check(await p.isDisabled('#agentTab .mgmt-action[data-action=MSX1] .mgmt-run-btn'), theme + ': Managed Instance: the MSX report is disabled');
				check((await p.locator('#agentTab .mgmt-action[data-action=MSX1] .mgmt-action-unavailable').textContent()).includes('Multi-server administration (MSX) is not supported on Azure SQL Managed Instance.'), theme + ': Managed Instance: the MSX reason is clear');
				check(await p.isEnabled('#agentTab .mgmt-action[data-action=SVC3] .mgmt-run-btn'), theme + ': Managed Instance: a normal script stays available');
				await post({ command: 'agentOptionsResult', requestId, database: 'Demo', results: { 'engine|': { engineEdition: 3 } } });
				check(await p.isEnabled('#agentTab .mgmt-action[data-action=MSX1] .mgmt-run-btn'), theme + ': another engine: MSX1 is available again');
				check(await p.isHidden('#agentTab .mgmt-action[data-action=MSX1] .mgmt-action-unavailable'), theme + ': another engine: the MSX reason is gone');
			}

			check(p.errors.length === 0, theme + ': no page error (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});
	}

	// The two tabs share the same manager class and the same button markup: a
	// grouping click in one tab must never move the buttons or the catalogue of the other.
	test('the grouping of one tab never changes the other tab', async () => {
		const check = checker();
		const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1280, height: 900 }));
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(80); };
		const pressed = (tab, group) => p.getAttribute(tab + ' .mgmt-segment-btn[data-group=' + group + ']', 'aria-pressed');
		const titles = tab => p.locator(tab + ' .mgmt-group-title > span:first-child').allTextContents();
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['Demo', 'Sales'], currentDatabase: 'Demo' });
		await p.click('[data-tab=management]');
		await p.waitForTimeout(150);

		// Category in Management: the Agent buttons and catalogue are left alone.
		await p.click('#managementTab .mgmt-segment-btn[data-group=category]');
		await p.waitForTimeout(150);
		const managementCategories = JSON.stringify(['Configuration', 'Monitoring & performance', 'Backup & restore', 'Maintenance', 'Security', 'Schema & objects']);
		check(await pressed('#managementTab', 'category') === 'true' && await pressed('#managementTab', 'object') === 'false', 'Management: Category is the pressed button');
		check(await p.getAttribute('#managementCatalog', 'data-mode') === 'category', 'Management: grouped by category');
		check(JSON.stringify(await titles('#managementTab')) === managementCategories, 'Management: the category groups are shown');
		check(await pressed('#agentTab', 'object') === 'true' && await pressed('#agentTab', 'category') === 'false' && await pressed('#agentTab', 'type') === 'false', 'Agent: its buttons stay on Object after a Management click');
		check(await p.getAttribute('#agentCatalog', 'data-mode') === 'object', 'Agent: its catalogue stays grouped by object');
		check((await p.locator('#agentCatalog .mgmt-group').count()) === 10, 'Agent: its ten object groups are untouched');

		// Type in Agent: the hidden Management tab keeps its buttons, its mode and its catalogue.
		await p.click('[data-tab=agent]');
		await p.waitForTimeout(150);
		await p.click('#agentTab .mgmt-segment-btn[data-group=type]');
		await p.waitForTimeout(150);
		check(await pressed('#agentTab', 'type') === 'true' && await pressed('#agentTab', 'object') === 'false' && await pressed('#agentTab', 'category') === 'false', 'Agent: Type is the pressed button');
		check(await p.getAttribute('#agentCatalog', 'data-mode') === 'type', 'Agent: grouped by type');
		check(JSON.stringify(await titles('#agentTab')) === JSON.stringify(['Reports', 'Scripts']), 'Agent: the type groups are shown');
		check(await pressed('#managementTab', 'category') === 'true' && await pressed('#managementTab', 'type') === 'false' && await pressed('#managementTab', 'object') === 'false', 'Management: its buttons keep Category after an Agent click');
		check(await p.getAttribute('#managementCatalog', 'data-mode') === 'category', 'Management: its hidden catalogue keeps its grouping');
		check(JSON.stringify(await titles('#managementTab')) === managementCategories, 'Management: its hidden catalogue is untouched');

		// Back on Management: what was on screen there is still what it shows.
		await p.click('[data-tab=management]');
		await p.waitForTimeout(150);
		check(await pressed('#managementTab', 'category') === 'true', 'Management: still Category when shown again');
		check(await p.getAttribute('#managementCatalog', 'data-mode') === 'category', 'Management: still grouped by category when shown again');
		check(await pressed('#agentTab', 'type') === 'true' && await pressed('#agentTab', 'object') === 'false', 'Agent: its Type choice is unchanged');
		check(p.errors.length === 0, 'no page error (' + p.errors.join(' | ') + ')');
		await p.close();
		check.done();
	});

	for (const theme of ['dark', 'light']) {
		test(theme + ': the tab opens on the jobs overview, with badges, job links and the way back', async () => {
			const check = checker();
			const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1280, height: 900 }));
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const sent = () => p.evaluate(() => window.__sent.slice());
			const clear = () => p.evaluate(() => { window.__sent.length = 0; });
			const reports = async () => (await sent()).filter(m => m.command === 'agentReport');
			const columns = ['job_name', 'enabled', 'state', 'last_outcome', 'last_run', 'failures_24h'];
			const job = (name, extra) => Object.assign({ job_name: name, enabled: 'Yes', state: 'Idle', last_outcome: 'Succeeded', last_run: '2026-12-17 02:00:00', failures_24h: 0 }, extra);
			const overview = {
				sections: [{ title: 'Jobs', columns, rows: [
					job('Backup <full>', { last_outcome: 'Failed', failures_24h: 2 }),
					job('Index rebuild', { state: 'Running' }),
					job('Cleanup', { enabled: 'No', last_outcome: 'Never run', last_run: null })
				] }],
				rowLink: { kind: 'job', column: 'job_name' },
				sql: 'SELECT 1;',
				note: '3 jobs (top 100): 1 to look at, 1 running. Click a job for its history.'
			};
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['Demo'], currentDatabase: 'Demo' });
			await clear();

			await p.click('[data-tab=agent]');
			await p.waitForTimeout(200);
			let asked = await reports();
			check(asked.length === 1 && asked[0].action === 'JOB1', theme + ': the tab asks for the jobs overview when it opens (' + JSON.stringify(asked.map(m => m.action)) + ')');
			await post({ command: 'agentReportResult', action: 'JOB1', requestId: asked[0].requestId, database: 'Demo', report: overview });
			check(await p.locator('#agentReportBody .agent-job-name').count() === 3, theme + ': one job link per row');
			check(await p.locator('#agentReportBody .agent-badge-bad').count() === 2, theme + ': the failed outcome and the failure count are red badges');
			check(await p.locator('#agentReportBody .agent-badge-active').count() === 1, theme + ': the running job has its badge');
			check(await p.locator('#agentReportBody .agent-badge-warn').count() === 1, theme + ': the disabled job has its badge');
			check((await p.locator('#agentReportBody .agent-badge-bad').first().textContent()) === 'Failed', theme + ': a badge says its word');
			check((await p.locator('#agentReportBody .agent-job-name').first().textContent()) === 'Backup <full>', theme + ': a job name is shown as text, not as markup');
			check(await p.isHidden('#agentBackBtn'), theme + ': no way back from the overview itself');
			const rowActions = job => p.locator('#agentReportBody tr', { hasText: job }).locator('.agent-job-actions button').allTextContents();
			check(JSON.stringify(await rowActions('Index rebuild')) === JSON.stringify(['Steps', 'Schedules', 'Details', 'Edit…', 'Start…', 'Stop…', 'Disable…']), theme + ': a running job can be stopped');
			check(JSON.stringify(await rowActions('Cleanup')) === JSON.stringify(['Steps', 'Schedules', 'Details', 'Edit…', 'Start…', 'Enable…']), theme + ': a disabled job is offered Enable');
			const rowHeight = await p.locator('#agentReportBody tbody tr').first().evaluate(row => row.getBoundingClientRect().height);
			check(rowHeight < 72, theme + ': a job row stays compact (' + Math.round(rowHeight) + 'px)');

			// The name leads to the history, with the job put in the form of the action.
			await clear();
			await p.click('#agentReportBody button[data-job-action=JOB4]');
			await p.waitForTimeout(150);
			asked = await reports();
			check(asked.length === 1 && asked[0].action === 'JOB4' && asked[0].params.jobName === 'Backup <full>', theme + ': the name asks for the history of that job');
			check(await p.inputValue('#agentTab .mgmt-action[data-action=JOB4] select[data-param=jobName]') === 'Backup <full>', theme + ': the form of the history shows the job');
			await post({ command: 'agentReportResult', action: 'JOB4', requestId: asked[0].requestId, database: 'Demo', report: { sections: [{ title: 'History', columns: ['step_id', 'status'], rows: [{ step_id: 0, status: 'Failed' }] }], sql: 'EXEC x;', note: '' } });
			check(await p.isVisible('#agentBackBtn'), theme + ': the way back is shown on another report');
			check(await p.locator('#agentReportBody .agent-badge-bad').count() === 1, theme + ': the status of the history is a badge');

			// Another action of the row: the report of the steps runs, a script is written, not run.
			await clear();
			await p.click('#agentBackBtn');
			await p.waitForTimeout(150);
			asked = await reports();
			check(asked.length === 1 && asked[0].action === 'JOB1', theme + ': the way back asks for the overview again');
			await post({ command: 'agentReportResult', action: 'JOB1', requestId: asked[0].requestId, database: 'Demo', report: overview });
			check(await p.isHidden('#agentBackBtn'), theme + ': the way back is gone on the overview');
			await clear();
			await p.locator('#agentReportBody tr', { hasText: 'Cleanup' }).locator('button[data-job-action=JOB9]').click();
			await p.waitForTimeout(150);
			const scripts = (await sent()).filter(m => m.command === 'agentScript');
			check(scripts.length === 1 && scripts[0].action === 'JOB9' && scripts[0].params.jobName === 'Cleanup' && scripts[0].params.enabled === '1', theme + ': Enable writes the script of JOB9 for that job, enabled (' + JSON.stringify(scripts) + ')');
			check((await reports()).length === 0, theme + ': a script action runs no report');

			// A new connection starts again on the overview.
			await clear();
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await p.click('[data-tab=query]');
			await p.click('[data-tab=agent]');
			await p.waitForTimeout(200);
			asked = await reports();
			check(asked.length === 1 && asked[0].action === 'JOB1', theme + ': a new connection opens the tab on the overview again');
			check(p.errors.length === 0, 'no page error (' + p.errors.join(' | ') + ')');
			await p.close();
			check.done();
		});
	}

	test('the job editor, the timeline and the days of a schedule', async () => {
		const check = checker();
		const p = unfolding(await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1280, height: 900 }));
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(80); };
		const step = (id, name, onSuccessAction) => ({ originalId: id, stepName: name, subsystem: 'TSQL', databaseName: 'Demo', command: 'SELECT ' + id + ';', onSuccessAction, onSuccessStep: 0, onFailAction: '2', onFailStep: 0, retryAttempts: '0', retryInterval: '0', outputFile: '', proxyName: '' });
		const definition = {
			job: { jobName: 'Nightly load', enabled: '1', description: '', categoryName: 'Database Maintenance', ownerLoginName: 'sa', notifyLevelEventlog: '0', notifyLevelEmail: '0', notifyLevelPage: '0', notifyLevelNetsend: '0', deleteLevel: '0' },
			startStepId: 1, steps: [step(1, 'Extract', '3'), step(2, 'Load', '3'), step(3, 'Check', '1')],
			schedules: [{ scheduleId: 5, jobCount: 1, nextRun: null, values: { scheduleName: 'Nightly 02:00', enabled: '1', freqType: '8', freqInterval: '62', freqRecurrenceFactor: '1', freqSubdayType: '1', activeStart: '2026-01-01 02:00:00', activeEnd: '', ownerLoginName: 'sa' } }]
		};
		const answered = new Set();
		// Every list that is asked for is answered, as the extension does.
		const settle = async () => {
			for (let turn = 0; turn < 6; turn++) {
				const requests = await p.evaluate(() => window.__sent.filter(m => m.command === 'agentOptions'));
				for (const request of requests.filter(m => !answered.has(m.requestId))) {
					answered.add(request.requestId);
					const results = {};
					for (const item of request.requests) results[item.key] = item.kind === 'jobDefinition' ? { definition } : (item.kind === 'clock' ? { clock: Date.UTC(2026, 11, 23, 14) } : FIXTURES[item.kind] || { options: [] });
					await post({ command: 'agentOptionsResult', requestId: request.requestId, database: request.database, results });
				}
				await p.waitForTimeout(40);
			}
		};
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['Demo', 'Sales'], currentDatabase: 'Demo' });
		await p.click('[data-tab=agent]');
		await settle();

		// The days of a schedule, and when it runs next.
		await p.evaluate(() => window.agentManager.reveal('SCH2'));
		await settle();
		const form = '#agentTab .mgmt-action[data-action=SCH2] ';
		await p.selectOption(form + '[data-param=freqType]', '8');
		check(await p.isChecked(form + '[data-day="2"]') && !(await p.isChecked(form + '[data-day="64"]')), 'a weekly schedule starts with Monday');
		await p.click(form + '[data-day="64"]');
		check((await p.evaluate(() => window.agentManager.collectParams('SCH2').freqInterval)) === '66', 'the days checked are the number of msdb');
		check(/Sat 2026-12-26/.test(await p.textContent(form + '.mgmt-preview')), 'the next date is written: ' + await p.textContent(form + '.mgmt-preview'));
		await p.selectOption(form + '[data-param=freqType]', '4');
		check((await p.evaluate(() => window.agentManager.collectParams('SCH2').freqInterval)) === '1', 'a daily one does not keep the days as a number');
		check((await p.locator(form + '.mgmt-preview li').count()) === 5, 'five dates');

		// The editor opens on what the server holds.
		await p.evaluate(() => window.agentManager.openAction('JOB22', { jobName: 'Nightly load' }));
		await settle();
		const editor = '#agentReportBody .job-editor ';
		const names = () => p.locator(editor + '[data-part=steps] .job-item-name').allTextContents();
		check(JSON.stringify(await names()) === JSON.stringify(['Extract', 'Load', 'Check']), 'the steps are listed');
		check((await p.textContent(editor + '.job-editor-state')).includes('As it is on the server'), 'nothing is changed yet');
		check((await p.inputValue(editor + '[data-param=ownerLoginName]')) === 'sa', 'the owner is the one of the server');
		await p.click(editor + '[data-part=steps] li:nth-child(3) [data-do=up]');
		check(JSON.stringify(await names()) === JSON.stringify(['Extract', 'Check', 'Load']), 'a step moves up');
		check(await p.evaluate(() => document.activeElement.dataset.do === 'up' && document.activeElement.closest('.job-item').querySelector('.job-item-name').textContent === 'Check'), 'and keeps the focus');
		await p.click(editor + '[data-part=steps] li:nth-child(2) [data-do=open-step]');
		await settle();
		check((await p.inputValue(editor + '[data-action=JOB22S] [data-param=command]')) === 'SELECT 3;', 'its form is that of the step');
		await p.fill(editor + '[data-action=JOB22S] [data-param=stepName]', 'Verify');
		check((await names())[1] === 'Verify' && await p.evaluate(() => document.activeElement.dataset.param === 'stepName'), 'the line follows what is typed, the field keeps the focus');
		await p.selectOption(editor + '[data-param=onFailAction]', '4');
		await p.click(editor + '[data-do=script]');
		check((await p.textContent(editor + '[data-action=JOB22S] .mgmt-action-error')).includes('required'), 'a step to go to must be chosen');
		await p.selectOption(editor + '[data-param=onFailStep]', { label: '3 — Load' });
		await p.click(editor + '[data-do=add-step]');
		await settle();
		await p.fill(editor + '[data-action=JOB22S] [data-param=command]', 'SELECT 4;');
		check((await p.locator(editor + '.job-item-soft').nth(2).textContent()).includes('then step 4'), 'the step before it leads to the new one');
		await p.click(editor + '[data-do=add-schedule]');
		await settle();
		check((await p.locator(editor + '[data-part=schedules] .job-item').count()) === 2, 'a schedule is added');
		check(/Every day at 00:00:00/.test(await p.locator(editor + '[data-part=schedules] .job-item-soft').nth(1).textContent()), 'and says when it runs');

		// A report on screen, then back: what was changed is still there.
		await p.evaluate(() => window.agentManager.run('JOB1'));
		await p.evaluate(() => window.agentManager.openAction('JOB22', { jobName: 'Nightly load' }));
		await settle();
		check((await names())[1] === 'Verify', 'the changes are not lost by looking at something else');
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click(editor + '[data-do=script]');
		const request = await p.evaluate(() => window.__sent.find(m => m.command === 'agentScript'));
		check(request && request.action === 'JOB22' && request.params.jobName === 'Nightly load', 'the script is asked for');
		const design = request.params.design;
		check(JSON.stringify(design.steps.map(item => [item.stepName, item.originalId, item.onSuccessAction])) === JSON.stringify([['Extract', 1, '3'], ['Verify', 3, '3'], ['Load', 2, '3'], ['Step 4', null, '1']]), 'with every step in its order: ' + JSON.stringify(design.steps.map(item => item.stepName)));
		check(design.steps[1].onFailStep === 3 && design.schedules.length === 2 && design.schedules[0].scheduleId === 5, 'the step to go to by its number, and the schedules');
		await post({ command: 'agentError', action: 'JOB22', message: 'Simulated.' });
		check((await names()).length === 4 && (await p.textContent('#agentReportNote')).includes('Simulated.'), 'an error leaves the editor in place');

		// The timeline.
		await p.evaluate(() => window.agentManager.openAction('JAM3', {}));
		const asked = await p.evaluate(() => window.__sent.filter(m => m.command === 'agentReport').pop());
		const now = Date.UTC(2026, 11, 23, 14);
		await post({ command: 'agentReportResult', action: 'JAM3', database: null, requestId: asked.requestId, report: {
			layout: 'timeline', note: '', sql: 'SELECT 1;', rowLink: { kind: 'job', column: 'job_name' },
			timeline: { now, from: now - 86400000, to: now + 28800000, lanes: [{ job: 'Nightly load', runs: [{ start: now - 7200000, end: now - 3600000, status: 'Failed', message: 'Disk full' }], planned: [{ time: now + 3600000, schedule: 'Nightly 02:00' }] }] },
			sections: [{ title: 'Runs', columns: ['job_name', 'status'], rows: [{ job_name: 'Nightly load', status: 'Failed' }] }]
		} });
		check((await p.locator('.timeline-run').count()) === 1 && (await p.locator('.timeline-lane .timeline-planned').count()) === 1, 'a bar and a planned mark');
		await p.hover('.timeline-run');
		check((await p.textContent('.timeline-tip')).includes('Disk full') && await p.isVisible('.timeline-tip'), 'the message of a failed run is under the mouse');
		await p.click('.timeline-run');
		check((await p.evaluate(() => window.__sent.filter(m => m.command === 'agentReport').pop())).action === 'JOB4', 'a run leads to the history of its job');
		check(p.errors.length === 0, 'no error in the page: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});
});
