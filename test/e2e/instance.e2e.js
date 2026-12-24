const { loadPlaywright, openPage, checker } = require('./harness');

const playwright = loadPlaywright();

const obj = (type, schema, name) => ({ object_type: type, schema_name: schema, object_name: name, name: schema === 'dbo' ? name : `${schema}.${name}`, qualified_name: `${schema}.${name}` });
const OBJECTS = [obj('Table', 'dbo', 'Orders'), obj('Table', 'dbo', 'Customers'), obj('View', 'Sales', 'vOrders'), obj('Procedure', 'dbo', 'usp_Load'), obj('Function', 'dbo', 'fnTotal')];

// The rows that belong to a database: the server and its folders are always there.
const ofDatabases = p => p.$$eval('#instanceTree .instance-row[data-database]', els => els.map(e => `${e.dataset.kind}:${e.querySelector('.instance-name').textContent}`));

suite('e2e: the instance tree', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	for (const theme of ['dark', 'light']) {
		test(`${theme}: tabs, chevrons, lazy loading, filter, context menu, refresh`, async () => {
			const check = checker();
			const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', theme, { width: 1100, height: 700 });
			const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
			const sent = () => p.evaluate(() => window.__sent.slice());
			const rows = () => ofDatabases(p);
			await post({ command: 'connectionStatus', success: true, message: 'ok' });
			await post({ command: 'databasesLoaded', databases: ['AppDb'], currentDatabase: 'AppDb' });

			const chevron = () => p.$eval('#queryFilesBtn .codicon', e => e.className.replace('codicon ', ''));
			check(await chevron() === 'codicon-layout-sidebar-left-off', `${theme}: closed, the button is the outlined side bar icon`);
			await p.click('#queryFilesBtn');
			check(await chevron() === 'codicon-layout-sidebar-left' && await p.getAttribute('#queryFilesBtn', 'aria-expanded') === 'true', `${theme}: open, the icon fills in`);
			check(await p.isVisible('#sqlFilesView') && !(await p.isVisible('#instanceView')), `${theme}: the panel opens on Files`);
			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('#panelTabInstance');
			check(await p.isVisible('#instanceView') && !(await p.isVisible('#sqlFilesView')), `${theme}: the Instance tab shows the tree`);
			check((await sent()).some(m => m.command === 'getInstanceDatabases'), `${theme}: the databases are asked on first show`);

			await post({ command: 'instanceDatabases', databases: ['AppDb', 'Archive'] });
			check(JSON.stringify(await rows()) === '["db:AppDb","db:Archive"]', `${theme}: databases listed, closed`);
			check(await p.$eval('.instance-row .instance-chevron', e => e.classList.contains('codicon-chevron-down')), `${theme}: the server is open`);
			check(await p.$eval('.instance-row[data-key="db:AppDb"] .instance-chevron', e => e.classList.contains('codicon-chevron-right')), `${theme}: closed chevron`);

			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('.instance-row[data-key="db:AppDb"]');
			check((await sent()).some(m => m.command === 'getInstanceObjects' && m.database === 'AppDb'), `${theme}: opening a database reads its objects`);
			check((await p.textContent('#instanceTree')).includes('Loading'), `${theme}: says it is loading`);
			check((await p.locator('#instanceTree .panel-spinner').count()) > 0, `${theme}: a spinner turns while it loads`);
			await post({ command: 'instanceObjects', database: 'AppDb', objects: OBJECTS });
			check(JSON.stringify(await rows()) === '["db:AppDb","group:Tables","group:Views","folder:Programmability","door:Query Store","folder:Storage","folder:Security","db:Archive"]', `${theme}: groups under the database (${JSON.stringify(await rows())})`);
			check(await p.$eval('.instance-row[data-key="db:AppDb"] .instance-chevron', e => e.classList.contains('codicon-chevron-down')), `${theme}: open chevron`);

			await p.click('.instance-row[data-key="grp:AppDb:Table"]');
			check((await rows()).filter(r => r.startsWith('object')).join() === 'object:dbo.Orders,object:dbo.Customers', `${theme}: the group opens on its objects`);

			// Context menu of an object.
			await p.click('.instance-row[data-name="dbo.Orders"]', { button: 'right' });
			const menu = await p.$$eval('.script-menu .script-menu-item', els => els.map(e => e.textContent));
			check(menu.includes('Rename…') && menu.includes('Delete…') && menu[0] === 'New Query' && menu.includes('View Dependencies') && menu.includes('Script Table as'), `${theme}: the menu has Script, Rename, Delete (${menu.join(' | ')})`);
			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('.script-menu-item:has-text("Delete…")');
			const del = (await sent()).find(m => m.command === 'dropInstanceObject');
			check(del && del.database === 'AppDb' && del.schema === 'dbo' && del.name === 'Orders' && del.objectType === 'Table', `${theme}: Delete asks the extension, which confirms`);

			await p.click('.instance-row[data-name="dbo.Orders"]', { button: 'right' });
			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('.script-menu-item:has-text("Script Table as")');
			await p.click('.script-menu-item:text-is("SELECT To")');
			const script = (await sent()).find(m => m.command === 'generateInstanceScript');
			check(script && script.scriptType === 'select' && script.database === 'AppDb', `${theme}: a script is asked for the object's own database`);

			// A script of another database brings its USE.
			await post({ command: 'scriptGenerated', objectName: 'dbo.X', scriptType: 'select', script: 'SELECT 1', database: 'Archive' });
			const text = await p.evaluate(() => window.queryManager.input.value);
			check(text === 'USE [Archive]\nGO\n\nSELECT 1', `${theme}: the script of another database starts with its USE (${JSON.stringify(text)})`);
			await post({ command: 'scriptGenerated', objectName: 'dbo.X', scriptType: 'select', script: 'SELECT 2', database: 'AppDb' });
			check(await p.evaluate(() => window.queryManager.input.value) === 'SELECT 2', `${theme}: none for the database the editor runs on`);

			// Filter.
			await p.fill('#instanceFilterInput', 'zzz');
			await p.waitForTimeout(400);
			const search = (await sent()).find(m => m.command === 'searchInstanceObjects');
			await post({ command: 'instanceSearched', id: search.id, results: [] });
			check((await p.textContent('#instanceTree')).includes('No object matches'), `${theme}: says nothing matches`);
			await p.fill('#instanceFilterInput', '');

			// Refresh and the change reported by the extension.
			await p.evaluate(() => { window.__sent.length = 0; });
			await post({ command: 'instanceChanged', database: 'AppDb' });
			const after = await sent();
			check(after.some(m => m.command === 'getInstanceObjects' && m.database === 'AppDb') && after.some(m => m.command === 'getObjects' && m.database === 'AppDb'), `${theme}: a change refreshes the tree and the Explorer`);
			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('#sqlFilesRefreshBtn');
			check((await sent()).some(m => m.command === 'getInstanceDatabases'), `${theme}: the header refresh reloads the instance`);

			await p.click('#sqlFilesHideBtn');
			check(await chevron() === 'codicon-layout-sidebar-left-off' && !(await p.isVisible('#sqlFilesPanel')), `${theme}: hiding the panel flips it back`);
			await p.click('#queryFilesBtn');
			// Back to Files.
			await p.click('#panelTabFiles');
			check(await p.isVisible('#sqlFilesView') && !(await p.isVisible('#instanceView')), `${theme}: back to Files`);
			check(p.errors.length === 0, `${theme}: no page error: ` + p.errors.join(' | '));
			check.done();
			await p.close();
		});
	}

	test('keyboard: arrows move and open, F2 renames, Delete deletes', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 700 });
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['AppDb'], currentDatabase: 'AppDb' });
		await p.click('#queryFilesBtn');
		await p.click('#panelTabInstance');
		await post({ command: 'instanceDatabases', databases: ['AppDb'] });
		await p.focus('#instanceTree');
		for (let i = 0; i < 3; i++) await p.keyboard.press('ArrowDown'); // the server, Databases, AppDb
		await p.keyboard.press('ArrowRight');
		await post({ command: 'instanceObjects', database: 'AppDb', objects: OBJECTS });
		await p.keyboard.press('ArrowDown');
		await p.keyboard.press('ArrowRight');
		const focused = () => p.evaluate(() => document.activeElement.dataset.key || '');
		check((await focused()) === 'grp:AppDb:Table', 'the group is focused and open: ' + await focused());
		await p.keyboard.press('ArrowDown');
		check((await focused()) === 'obj:AppDb:dbo.Orders', 'ArrowDown goes to the object: ' + await focused());
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.keyboard.press('F2');
		await p.keyboard.press('Delete');
		const sent = (await p.evaluate(() => window.__sent)).map(m => m.command);
		check(sent.join() === 'renameInstanceObject,dropInstanceObject', 'F2 and Delete: ' + sent.join());
		await p.keyboard.press('ArrowLeft');
		check((await focused()) === 'grp:AppDb:Table', 'ArrowLeft goes back to the group: ' + await focused());
		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});

	test('picking an object brings the explorer to its database', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 700 });
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
		const sent = () => p.evaluate(() => window.__sent.slice());
		const explorerDb = () => p.inputValue('#databaseSelect');
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['AppDb', 'Archive'], currentDatabase: 'AppDb' });
		check((await explorerDb()) === 'AppDb', 'the explorer starts on AppDb');

		await p.click('#queryFilesBtn');
		await p.click('#panelTabInstance');
		await post({ command: 'instanceDatabases', databases: ['AppDb', 'Archive'] });
		await p.click('.instance-row[data-key="db:Archive"]');
		check((await explorerDb()) === 'AppDb', 'opening a database does not change it');
		await post({ command: 'instanceObjects', database: 'Archive', objects: [{ qualified_name: 'dbo.Old', schema_name: 'dbo', object_name: 'Old', name: 'Old', object_type: 'Table' }] });
		await p.click('.instance-row[data-key="grp:Archive:Table"]');

		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('.instance-row[data-name="dbo.Old"]');
		check((await explorerDb()) === 'Archive', 'picking an object of Archive brings the explorer to it (' + (await explorerDb()) + ')');
		check((await sent()).some(m => m.command === 'setCurrentDatabase' && m.database === 'Archive'), 'the extension is told');

		// Already on it: nothing is read again.
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('.instance-row[data-name="dbo.Old"]');
		check(!(await sent()).some(m => m.command === 'getObjects'), 'on the same database, nothing is loaded again');

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('an object is dragged from the tree into the editor as database.schema.object, and the editor keeps working', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 700 });
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
		const editor = () => p.evaluate(() => window.queryManager.input.value);
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['AppDb'], currentDatabase: 'AppDb' });
		await p.click('#queryFilesBtn');
		await p.click('#panelTabInstance');
		await post({ command: 'instanceDatabases', databases: ['AppDb'] });
		await p.click('.instance-row[data-key="db:AppDb"]');
		await post({ command: 'instanceObjects', database: 'AppDb', objects: OBJECTS });
		await p.click('.instance-row[data-key="grp:AppDb:Table"]');
		await p.click('.instance-row[data-key="grp:AppDb:View"]');

		check((await p.getAttribute('.instance-row[data-name="dbo.Orders"]', 'draggable')) === 'true', 'the rows of objects can be dragged');
		check((await p.textContent('.instance-row[data-name="dbo.Orders"] .instance-name')) === 'dbo.Orders', 'the schema is in the name, the default one too');

		await p.dragAndDrop('.instance-row[data-name="dbo.Orders"]', '.cm-content');
		check((await editor()) === 'dbo.Orders', 'dropped as schema.object: the database is the one of the query (' + JSON.stringify(await editor()) + ')');

		// The editor takes the keyboard straight away: no click beside the text first.
		await p.keyboard.type(' x');
		check((await editor()).endsWith('dbo.Orders x'), 'typing works right after the drop (' + JSON.stringify(await editor()) + ')');

		await p.dragAndDrop('.instance-row[data-name="Sales.vOrders"]', '.cm-content');
		check((await editor()).includes('Sales.vOrders') && !(await editor()).includes('AppDb.'), 'a view of another schema (' + JSON.stringify(await editor()) + ')');

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('the instance-wide search: names across every database, then definitions, modeled on the Files tab', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 700 });
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
		const sent = () => p.evaluate(() => window.__sent.slice());
		const rows = () => p.$$eval('#instanceTree .instance-row', els => els.map(e => `${e.dataset.kind}:${e.dataset.database}:${e.querySelector('.instance-name').textContent}`));
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['AppDb', 'Archive'], currentDatabase: 'AppDb' });
		await p.click('#queryFilesBtn');
		await p.click('#panelTabInstance');
		await post({ command: 'instanceDatabases', databases: ['AppDb', 'Archive'] });

		// Neither database is expanded: a name search still reaches both.
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.fill('#instanceFilterInput', 'order');
		await p.waitForTimeout(400);
		const nameSearch = (await sent()).find(m => m.command === 'searchInstanceObjects');
		check(nameSearch && nameSearch.query === 'order' && nameSearch.inCode === false, 'a non-empty query asks the extension (' + JSON.stringify(nameSearch) + ')');
		check((await p.textContent('#instanceTree')).includes('Searching'), 'shows a spinner while the search is in flight');

		await post({
			command: 'instanceSearched', id: nameSearch.id,
			results: [
				{ database: 'Archive', object: obj('Table', 'dbo', 'OldOrders') },
				{ database: 'AppDb', object: obj('Table', 'dbo', 'Orders') }
			]
		});
		check(JSON.stringify(await rows()) === '["server:undefined:Server","folder:undefined:Databases","db:AppDb:AppDb","group:AppDb:Tables","object:AppDb:dbo.Orders","db:Archive:Archive","group:Archive:Tables","object:Archive:dbo.OldOrders"]',
			'both databases show, open, in the tree itself (' + JSON.stringify(await rows()) + ')');
		check((await p.locator('#instanceTree .sql-file-count').count()) === 0, 'a name hit carries no match-count badge');

		// Switch to the content search.
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('#instanceContentBtn');
		check((await p.getAttribute('#instanceContentBtn', 'aria-pressed')) === 'true', 'the content button is now pressed');
		check((await p.getAttribute('#instanceRegexBtn', 'disabled')) === null, 'the regex button unlocks with it');
		await p.waitForTimeout(400);
		const contentSearch = (await sent()).find(m => m.command === 'searchInstanceObjects');
		check(contentSearch && contentSearch.inCode === true, 'the same query is now asked in content mode (' + JSON.stringify(contentSearch) + ')');

		await post({
			command: 'instanceSearched', id: contentSearch.id,
			results: [{ database: 'Archive', object: obj('Procedure', 'dbo', 'usp_OldOrders'), count: 2, line: 5 }]
		});
		check((await p.textContent('.instance-row[data-name="dbo.usp_OldOrders"] .sql-file-count')) === '2', 'the match count of a content hit shows as a badge');

		// Double-clicking a hit of a database never expanded still opens it.
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.dblclick('.instance-row[data-name="dbo.usp_OldOrders"]');
		check((await p.inputValue('#databaseSelect')) === 'Archive', 'the Explorer switches to the hit\'s database, never expanded in the tree');
		const detail = (await sent()).find(m => m.command === 'getObjectDetailsAuto');
		check(detail && detail.database === 'Archive' && detail.objectName === 'dbo.usp_OldOrders', 'its details are asked for (' + JSON.stringify(detail) + ')');

		// A content-search hit: the match lives in the code, so it lands on the
		// Code tab, and once the definition arrives, the find panel opens on
		// the searched term with every occurrence highlighted.
		check(await p.evaluate(() => appState.activeDetailsTab) === 'code', 'a content-search hit switches straight to the Code tab');
		check(await p.locator('.details-tab-button[data-details-tab="code"]').evaluate(el => el.classList.contains('active')), 'whose button shows active');
		await post({
			command: 'objectDetailsLoaded', objectName: 'dbo.usp_OldOrders', objectType: 'Procedure', dependencies: [], database: 'Archive',
			definition: 'CREATE PROCEDURE dbo.usp_OldOrders AS\n    DELETE FROM dbo.Orders WHERE 1 = 0;'
		});
		check((await p.locator('#codeContainer input[name=search]').inputValue()) === 'order', 'the find panel opens pre-filled with the searched term');
		check((await p.locator('#codeContainer .cm-searchMatch').count()) > 0, 'and every occurrence in the code is highlighted');

		// Clearing the box goes back to the plain browse tree, with no further request.
		// Opening the object switched to the Explorer tab, which hides the Query
		// tab's side panel (and its filter box): back to Query first.
		await p.click('.tab-button[data-tab="query"]');
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.fill('#instanceFilterInput', '');
		await p.waitForTimeout(400);
		check(!(await sent()).some(m => m.command === 'searchInstanceObjects'), 'an empty box searches nothing');
		check((await sent()).some(m => m.command === 'getInstanceObjects' && m.database === 'Archive'), 'the database of the object that was picked is read');
		await post({ command: 'instanceObjects', database: 'Archive', objects: [obj('Procedure', 'dbo', 'usp_OldOrders'), obj('Procedure', 'dbo', 'usp_Other')] });
		check((await rows()).join().includes('object:Archive:dbo.usp_OldOrders,object:Archive:dbo.usp_Other'), 'and the tree is open on it (' + JSON.stringify(await rows()) + ')');
		check(await p.$eval('.instance-row.selected', e => e.dataset.name) === 'dbo.usp_OldOrders', 'still picked');

		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('a change in another database reloads the list, and a list read again keeps its filter', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 700 });
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
		const sent = () => p.evaluate(() => window.__sent.slice());
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['AppDb'], currentDatabase: 'AppDb' });
		await p.click('#queryFilesBtn');
		await p.click('#panelTabInstance');
		await post({ command: 'instanceDatabases', databases: ['AppDb'] });
		await p.evaluate(() => { window.__sent.length = 0; });
		await post({ command: 'instanceChanged', database: 'AppDb', elsewhere: true });
		check((await sent()).some(m => m.command === 'getInstanceDatabases'), 'the databases are listed again');
		check((await sent()).some(m => m.command === 'getObjects' && m.database === 'AppDb'), 'the Explorer reads its database again');

		await post({ command: 'objectsLoaded', database: 'AppDb', objects: OBJECTS });
		await p.click('[data-tab="explorer"]');
		await p.fill('#objectSearch', 'cust');
		await p.waitForTimeout(400);
		const shown = () => p.$$eval('#objectList .object-item:not(.hidden)', items => items.length);
		check(await shown() === 1, 'the search keeps one object');
		await post({ command: 'objectsLoaded', database: 'AppDb', objects: OBJECTS });
		check(await shown() === 1, 'the list read again is still filtered');
		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});

	const connected = async (options, viewport = { width: 1300, height: 800 }) => {
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', viewport, options);
		p.setDefaultTimeout(5000);
		p.say = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(100); };
		p.sent = command => p.evaluate(c => window.__sent.filter(m => m.command === c), command);
		p.editor = () => p.evaluate(() => window.queryManager.input.value);
		p.menu = async (key, ...path) => {
			await p.click(`.instance-row[data-key="${key}"]`, { button: 'right' });
			const labels = await p.$$eval('.script-menu .script-menu-item', els => els.map(e => e.textContent));
			for (const label of path) await p.click(`.script-menu-item:text-is("${label}")`);
			await p.waitForTimeout(100);
			return labels;
		};
		await p.say({ command: 'connectionStatus', success: true, message: 'ok' });
		await p.say({ command: 'databasesLoaded', databases: ['master', 'AppDb', 'Archive'], currentDatabase: 'AppDb' });
		await p.say({ command: 'instanceDatabases', databases: ['master', 'AppDb', 'Archive'], server: { name: 'SRV1', version: '16.0.1', login: 'me', engineEdition: 3, states: {} } });
		return p;
	};

	test('the first opening shows the instance, then the panel comes back the way it was left', async () => {
		const check = checker();
		let p = await connected({ sidePanel: null });
		check(await p.isVisible('#instanceTree') && await p.isVisible('#instanceNewQueryBtn'), 'the tree and New Query are there without a click');
		check((await p.sent('getInstanceDatabases')).length === 1, 'the databases are asked once, after the connection');
		check((await p.textContent('.instance-row[data-kind="server"]')).includes('SRV1'), 'the server is the root');
		const kept = () => p.evaluate(() => window.localStorage.getItem('sqlwayfarer.sidePanel'));
		await p.click('#panelTabFiles');
		check(await kept() === 'files', 'the view is kept');
		await p.click('#sqlFilesHideBtn');
		check(await kept() === 'closed-files', 'and the closed panel');
		await p.close();

		p = await connected({ sidePanel: 'closed-instance' });
		check(!(await p.isVisible('#sqlFilesPanel')), 'closed stays closed');
		await p.click('#queryFilesBtn');
		check(await p.isVisible('#instanceTree'), 'and opens on the view it was left on');
		await p.close();

		p = await connected({ sidePanel: null }, { width: 800, height: 700 });
		check(!(await p.isVisible('#sqlFilesPanel')), 'a narrow window starts without it');
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('New Query opens a tab on the database of the row, from the button and from every right click', async () => {
		const check = checker();
		const p = await connected({ sidePanel: 'instance' });
		const state = () => p.evaluate(() => ({ tabs: window.queryFileManager.tabs.length, database: document.getElementById('databaseSelect').value, active: appState.activeTab }));
		check((await p.textContent('#instanceNewQueryDatabase')) === 'AppDb', 'the button names the database of the query');
		await p.click('.instance-row[data-key="db:Archive"]');
		check((await p.textContent('#instanceNewQueryDatabase')) === 'Archive', 'then the one of the picked row');
		await p.click('#instanceNewQueryBtn');
		let now = await state();
		check(now.tabs === 2 && now.database === 'Archive', 'a second tab, on Archive: ' + JSON.stringify(now));
		await p.keyboard.type('SELECT 1');
		check(await p.editor() === 'SELECT 1', 'the editor has the keyboard');

		await p.say({ command: 'instanceObjects', database: 'Archive', objects: OBJECTS });
		await p.click('.instance-row[data-key="grp:Archive:Table"]');
		const first = {};
		for (const key of ['srv', 'fld:databases', 'fld:system', 'db:AppDb', 'grp:Archive:Table', 'obj:Archive:dbo.Orders', 'fld:srv:security', 'fld:Archive:storage', 'door:Archive:queryStore']) {
			first[key] = (await p.menu(key)).includes('New Query');
			await p.keyboard.press('Escape');
		}
		check(Object.values(first).every(Boolean), 'New Query is in every menu: ' + JSON.stringify(first));

		await p.evaluate(() => window.tabManager.switchTab('management'));
		check(await p.isVisible('#instanceTree'), 'the panel stays beside the Management tab');
		await p.menu('db:AppDb', 'New Query');
		now = await state();
		check(now.tabs === 3 && now.database === 'AppDb' && now.active === 'query' && await p.editor() === '', 'from another tab, back to a new query on AppDb: ' + JSON.stringify(now));
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('the menus of SSMS: select top 1000, modify, script as, new procedure', async () => {
		const check = checker();
		const p = await connected({ sidePanel: 'instance' });
		await p.click('.instance-row[data-key="db:Archive"]');
		await p.say({ command: 'instanceObjects', database: 'Archive', objects: OBJECTS });
		await p.click('.instance-row[data-key="grp:Archive:Table"]');
		await p.menu('obj:Archive:dbo.Orders', 'Select Top 1000 Rows');
		check(await p.editor() === 'SELECT TOP (1000) *\nFROM [dbo].[Orders];', 'the query is written: ' + await p.editor());
		const run = (await p.sent('executeQuery')).pop();
		check(run && run.database === 'Archive', 'and run on the database of the table: ' + JSON.stringify(run));

		await p.click('.instance-row[data-key="fld:Archive:programmability"]');
		await p.click('.instance-row[data-key="grp:Archive:Procedure"]');
		await p.menu('obj:Archive:dbo.usp_Load', 'Modify');
		await p.menu('obj:Archive:dbo.usp_Load', 'Execute Stored Procedure…');
		await p.menu('obj:Archive:dbo.usp_Load', 'Script Stored Procedure as', 'DROP And CREATE To');
		check((await p.sent('generateInstanceScript')).map(m => m.scriptType).join() === 'alter,exec,dropcreate', 'the scripts are asked: ' + JSON.stringify(await p.sent('generateInstanceScript')));
		await p.say({ command: 'scriptGenerated', objectName: 'dbo.usp_Load', scriptType: 'alter', script: 'ALTER PROCEDURE dbo.usp_Load AS SELECT 1', database: 'AppDb' });
		check(await p.editor() === 'ALTER PROCEDURE dbo.usp_Load AS SELECT 1' && await p.inputValue('#databaseSelect') === 'AppDb', 'a script opens on its database, with no USE');
		await p.menu('grp:Archive:Procedure', 'New Stored Procedure…');
		check((await p.editor()).startsWith('CREATE PROCEDURE') && await p.inputValue('#databaseSelect') === 'Archive', 'a template to start from');

		// The submenu, with the keyboard.
		await p.click('.instance-row[data-key="db:Archive"]', { button: 'right' });
		await p.keyboard.press('ArrowDown');
		await p.keyboard.press('ArrowDown');
		await p.keyboard.press('ArrowRight');
		check(await p.evaluate(() => document.activeElement.textContent) === 'Back Up…', 'ArrowRight goes into Tasks');
		await p.keyboard.press('ArrowLeft');
		check(await p.evaluate(() => document.activeElement.textContent) === 'Tasks' && await p.locator('.script-menu').count() === 1, 'ArrowLeft comes back');
		await p.keyboard.press('Escape');
		check(await p.locator('.script-menu').count() === 0, 'Escape closes');
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('a table opens on its columns, keys and indexes; a click on its name does not open it', async () => {
		const check = checker();
		const p = await connected({ sidePanel: 'instance' });
		await p.click('.instance-row[data-key="db:AppDb"]');
		await p.say({ command: 'instanceObjects', database: 'AppDb', objects: OBJECTS });
		await p.click('.instance-row[data-key="grp:AppDb:Table"]');
		await p.click('.instance-row[data-name="dbo.Orders"] .instance-name');
		check((await p.sent('getInstanceParts')).length === 0, 'the name only picks it');
		await p.click('.instance-row[data-name="dbo.Orders"] .instance-chevron');
		const asked = (await p.sent('getInstanceParts'))[0];
		check(asked && asked.schema === 'dbo' && asked.name === 'Orders' && asked.objectType === 'Table', 'the chevron asks: ' + JSON.stringify(asked));
		const parts = { command: 'instanceParts', database: 'AppDb', schema: 'dbo', name: 'Orders', parts: [{ id: 'columns', label: 'Columns', items: [{ name: 'Id', detail: 'PK, int, not null', icon: 'primaryKey' }] }, { id: 'keys', label: 'Keys', items: [] }] };
		await p.say(parts);
		await p.click('.instance-row[data-key="part:obj:AppDb:dbo.Orders:columns"]');
		check((await p.textContent('.instance-row[data-kind="item"]')).includes('PK, int, not null'), 'the column says its type');
		await p.dragAndDrop('.instance-row[data-kind="item"]', '.cm-content');
		check(await p.editor() === 'Id', 'a column is dropped by its name: ' + await p.editor());
		// A schema change reads the open table again.
		await p.say({ command: 'instanceChanged', database: 'AppDb' });
		await p.say({ command: 'instanceObjects', database: 'AppDb', objects: OBJECTS });
		check((await p.sent('getInstanceParts')).length === 2, 'after a change, the open table is read again');
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('the folders under a table, and what they hold, lead to Management with the form filled in', async () => {
		const check = checker();
		const p = await connected({ sidePanel: 'instance' });
		await p.click('.instance-row[data-key="db:AppDb"]');
		await p.say({ command: 'instanceObjects', database: 'AppDb', objects: OBJECTS });
		await p.click('.instance-row[data-key="grp:AppDb:Table"]');
		await p.click('.instance-row[data-name="dbo.Orders"] .instance-chevron');
		const folder = (id, label, items) => ({ id, label, items });
		await p.say({ command: 'instanceParts', database: 'AppDb', schema: 'dbo', name: 'Orders', parts: [
			folder('columns', 'Columns', [{ name: 'Id', detail: 'int', icon: 'column', identity: true }]), folder('keys', 'Keys', []), folder('constraints', 'Constraints', []),
			folder('triggers', 'Triggers', []), folder('indexes', 'Indexes', [{ name: 'IX_Day', detail: 'nonclustered', icon: 'index', kind: 'nonclustered' }]), folder('statistics', 'Statistics', [])] });
		const part = id => `part:obj:AppDb:dbo.Orders:${id}`;
		const labels = () => p.$$eval('.script-menu .script-menu-item', els => els.map(el => el.textContent));
		const open = key => p.click(`.instance-row[data-key="${key}"]`, { button: 'right' });
		const first = { columns: 'New Column…', keys: 'New Key…', constraints: 'New Constraint…', triggers: 'New Trigger…', indexes: 'New Index…', statistics: 'New Statistics…' };
		for (const id of Object.keys(first)) {
			await open(part(id));
			const menu = await labels();
			check(menu[0] === first[id] && menu.includes('New Query') && menu[menu.length - 1] === 'Refresh', `${id}: ${menu.join(' | ')}`);
			await p.keyboard.press('Escape');
		}
		const form = (action, field) => p.$eval(`.mgmt-action[data-action="${action}"] [data-param="${field}"]`, el => el.value);
		await p.menu(part('indexes'), 'Fragmentation');
		check((await p.sent('managementReport')).some(m => m.action === 'I3' && m.params.tableName === 'dbo.Orders'), 'a report runs on the table');
		await p.click(`.instance-row[data-key="${part('indexes')}"]`);
		await p.menu(`item:${part('indexes')}:0`, 'Rebuild…');
		check(await form('M1', 'tableName') === 'dbo.Orders' && await form('M1', 'indexName') === 'IX_Day', 'the form names the index');
		check((await p.sent('managementScript')).length === 0, 'and waits');
		await p.menu(part('triggers'), 'New Trigger…');
		check((await p.editor()).includes('ON [dbo].[Orders]'), 'a new trigger is a template on the table: ' + await p.editor());
		await p.menu(part('keys'), 'New Key…');
		check((await p.sent('dataBrowserDesignerOpen')).some(m => m.schema === 'dbo' && m.name === 'Orders'), 'a new key opens the designer');
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('the doors: a report runs in its tab, a form waits, and Azure SQL Database has no Agent', async () => {
		const check = checker();
		const p = await connected({ sidePanel: 'instance' });
		const active = () => p.evaluate(() => appState.activeTab);
		await p.click('.instance-row[data-key="fld:srv:security"]');
		await p.click('.instance-row[data-key="door:srv:logins"]');
		check(await active() === 'management' && (await p.sent('managementReport')).some(m => m.action === 'SEC1'), 'Logins runs its report');
		const reports = (await p.sent('managementReport')).length;
		await p.menu('door:srv:logins', 'New Login…');
		check(await p.evaluate(() => window.managementManager.expandedAction) === 'SEC2' && (await p.sent('managementReport')).length === reports && (await p.sent('managementScript')).length === 0, 'New Login opens its form and runs nothing');
		await p.click('.instance-row[data-key="fld:srv:agent"]');
		await p.click('.instance-row[data-key="door:srv:jobs"]');
		check(await active() === 'agent' && (await p.sent('agentReport')).some(m => m.action === 'JOB1'), 'Jobs runs in the Agent tab');
		await p.menu('door:srv:alerts', 'New Alert…');
		check(await p.evaluate(() => window.agentManager.expandedAction) === 'AL3' && (await p.sent('agentScript')).length === 0, 'New Alert opens its form');
		await p.menu('db:Archive', 'Tasks', 'Back Up…');
		check(await active() === 'management' && await p.evaluate(() => window.managementManager.expandedAction) === 'B4' && await p.inputValue('#databaseSelect') === 'Archive', 'Back Up opens on the database of the row');
		await p.menu('db:Archive', 'Tasks', 'Extract Data-tier Application…');
		await p.menu('db:Archive', 'Tasks', 'Export Data-tier Application…');
		check((await p.sent('extractDacpac'))[0].database === 'Archive' && (await p.sent('exportBacpac'))[0].database === 'Archive', 'Extract and Export are about the database of the row');
		await p.menu('fld:databases', 'Import Data-tier Application…');
		check((await p.sent('importBacpac')).length === 1, 'Import is on the Databases folder');
		await p.menu('db:Archive', 'Tasks', 'Upgrade Data-tier Application…');
		check(await active() === 'compare' && await p.isVisible('#compareDacpacView') && await p.inputValue('#compareDatabase') === 'Archive', 'Upgrade opens the DACPAC view on that database');

		await p.say({ command: 'instanceDatabases', databases: ['AppDb'], server: { name: 'x', version: '12.0', login: 'me', engineEdition: 5, states: {} } });
		check(await p.locator('.instance-row[data-key="fld:srv:agent"]').count() === 0 && await p.locator('.instance-row[data-key="door:srv:logins"]').count() === 1, 'no Agent on Azure SQL Database');
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('the filter box keeps the tree: open folders, scroll and columns come back as they were', async () => {
		const check = checker();
		const p = await connected({ sidePanel: 'instance' });
		const names = () => p.$$eval('#instanceTree .instance-row', els => els.map(e => e.querySelector('.instance-name').textContent).join());
		await p.click('.instance-row[data-key="db:AppDb"]');
		const many = Array.from({ length: 60 }, (_, i) => obj('Table', 'dbo', `Item${i}`));
		await p.say({ command: 'instanceObjects', database: 'AppDb', objects: [...OBJECTS, ...many] });
		await p.click('.instance-row[data-key="grp:AppDb:Table"]');
		const before = await names();
		await p.$eval('#instanceTree', e => { e.scrollTop = 300; });

		await p.fill('#instanceFilterInput', 'order');
		await p.waitForTimeout(50);
		check(await names() === 'SRV1,Databases,AppDb,Tables,dbo.Orders,Views,Sales.vOrders', 'what is loaded is filtered at once, before any answer: ' + await names());
		check(await p.isVisible('#instanceSearching'), 'a spinner: the other databases are searched');
		check(await p.$$eval('.instance-match', els => els.map(e => e.textContent).join()) === 'Order,Order', 'the match is marked');
		await p.waitForTimeout(350);
		const asked = (await p.sent('searchInstanceObjects')).pop();
		await p.say({ command: 'instanceSearched', id: asked.id, results: [{ database: 'Archive', object: obj('Table', 'dbo', 'OldOrders') }] });
		check((await names()).endsWith('Archive,Tables,dbo.OldOrders') && !(await p.isVisible('#instanceSearching')), 'then the others: ' + await names());

		// A refresh, or a change, does not lose it.
		await p.click('#sqlFilesRefreshBtn');
		check((await names()).includes('dbo.Orders') && await p.inputValue('#instanceFilterInput') === 'order', 'a refresh keeps the filter and the tree on screen');
		await p.click('.instance-row[data-key="db:Archive"] .instance-chevron');
		check(!(await names()).includes('dbo.OldOrders'), 'a database can be closed');

		// An object that is found opens on its columns, like anywhere.
		await p.click('.instance-row[data-name="dbo.Orders"] .instance-chevron');
		check((await p.sent('getInstanceParts')).length === 1, 'its columns are asked');
		await p.evaluate(() => { window.instanceTree.expanded.delete('obj:AppDb:dbo.Orders'); window.instanceTree._search.picked = null; });

		await p.focus('#instanceFilterInput');
		await p.keyboard.press('ArrowDown');
		check(await p.evaluate(() => document.activeElement.dataset.name) === 'dbo.Orders', 'ArrowDown goes to the first object');
		await p.evaluate(() => { window.instanceTree._search.picked = null; });
		await p.focus('#instanceFilterInput');
		await p.keyboard.press('Escape');
		check(await names() === before, 'Escape gives the tree back');
		check(await p.$eval('#instanceTree', e => e.scrollTop) === 300, 'where it was: ' + await p.$eval('#instanceTree', e => e.scrollTop));
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('the filter of a folder, like SSMS: funnel, right click, dialog, removal, reconnection', async () => {
		const check = checker();
		const p = await connected({ sidePanel: 'instance' });
		const objects = () => p.$$eval('#instanceTree .instance-row[data-kind="object"]', els => els.map(e => e.dataset.name).join());
		const label = () => p.$eval('.instance-row[data-key="grp:AppDb:Table"]', e => e.textContent);
		const list = [...OBJECTS, obj('Table', 'Sales', 'Invoices')];
		await p.click('.instance-row[data-key="db:AppDb"]');
		await p.say({ command: 'instanceObjects', database: 'AppDb', objects: list });

		await p.hover('.instance-row[data-key="grp:AppDb:Table"]');
		await p.click('.instance-row[data-key="grp:AppDb:Table"] .instance-filter-btn');
		check(await p.textContent('#instanceFilterTitle') === 'Filter Tables of AppDb', 'the funnel opens the dialog');
		check(await objects() === '', 'and does not open the folder');
		await p.fill('.instance-filter-dialog [data-value="schema"]', 'sales');
		check(await p.textContent('.instance-filter-count') === '1 of 3', 'it counts while typing: ' + await p.textContent('.instance-filter-count'));
		check(!(await p.isVisible('.instance-filter-dialog [data-to="created"]')), 'one date');
		await p.selectOption('.instance-filter-dialog [data-op="created"]', 'between');
		check(await p.isVisible('.instance-filter-dialog [data-to="created"]'), 'two for between');
		await p.focus('.instance-filter-dialog [data-value="schema"]');
		await p.keyboard.press('Enter');
		check(await p.locator('.instance-filter-dialog').count() === 0 && await objects() === 'Sales.Invoices', 'Enter applies it: ' + await objects());
		check(await label() === 'Tables(1 of 3)' && await p.isVisible('.instance-row[data-key="grp:AppDb:Table"] .instance-filter-btn.active'), 'the folder says so: ' + await label());

		await p.say({ command: 'instanceChanged', database: 'AppDb' });
		await p.say({ command: 'instanceObjects', database: 'AppDb', objects: list });
		check(await objects() === 'Sales.Invoices', 'a refresh keeps it');
		await p.say({ command: 'connectionStatus', success: true, message: 'ok' });
		await p.say({ command: 'instanceDatabases', databases: ['AppDb'], server: { name: 'SRV1', states: {} } });
		await p.click('.instance-row[data-key="db:AppDb"]');
		await p.say({ command: 'instanceObjects', database: 'AppDb', objects: list });
		check(await label() === 'Tables(1 of 3)', 'the same server again too');

		await p.menu('grp:AppDb:Table', 'Filter', 'Filter Settings…');
		check(await p.inputValue('.instance-filter-dialog [data-value="schema"]') === 'sales', 'the menu opens it as it is');
		await p.keyboard.press('Escape');
		await p.menu('grp:AppDb:Table', 'Filter', 'Remove Filter');
		check(await label() === 'Tables(3)', 'removed');

		await p.menu('fld:databases', 'Filter', 'Filter Settings…');
		check(await p.locator('.instance-filter-dialog [data-op]').count() === 1, 'a database only has a name');
		await p.fill('.instance-filter-dialog [data-value="name"]', 'zzz');
		await p.click('.instance-filter-dialog .btn-primary');
		check(await p.locator('.instance-row[data-kind="db"]').count() === 0 && (await p.textContent('.instance-row[data-key="fld:databases"]')).includes('0 of 1'), 'the databases are filtered');
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});
});
