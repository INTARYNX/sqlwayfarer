const { loadPlaywright, openPage, checker } = require('./harness');

const playwright = loadPlaywright();

const obj = (type, schema, name) => ({ object_type: type, schema_name: schema, object_name: name, name: schema === 'dbo' ? name : `${schema}.${name}`, qualified_name: `${schema}.${name}` });
const OBJECTS = [obj('Table', 'dbo', 'Orders'), obj('Table', 'dbo', 'Customers'), obj('View', 'Sales', 'vOrders'), obj('Procedure', 'dbo', 'usp_Load'), obj('Function', 'dbo', 'fnTotal')];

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
			const rows = () => p.$$eval('#instanceTree .instance-row', els => els.map(e => `${e.dataset.kind}:${e.querySelector('.instance-name').textContent}`));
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
			check(await p.$eval('.instance-row .instance-chevron', e => e.classList.contains('codicon-chevron-right')), `${theme}: closed chevron`);

			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('.instance-row[data-key="db:AppDb"]');
			check((await sent()).some(m => m.command === 'getInstanceObjects' && m.database === 'AppDb'), `${theme}: opening a database reads its objects`);
			check((await p.textContent('#instanceTree')).includes('Loading'), `${theme}: says it is loading`);
			check((await p.locator('#instanceTree .panel-spinner').count()) > 0, `${theme}: a spinner turns while it loads`);
			await post({ command: 'instanceObjects', database: 'AppDb', objects: OBJECTS });
			check(JSON.stringify(await rows()) === '["db:AppDb","group:Tables","group:Views","group:Procedures","group:Functions","db:Archive"]', `${theme}: groups under the database (${JSON.stringify(await rows())})`);
			check(await p.$eval('.instance-row[data-key="db:AppDb"] .instance-chevron', e => e.classList.contains('codicon-chevron-down')), `${theme}: open chevron`);

			await p.click('.instance-row[data-key="grp:AppDb:Table"]');
			check((await rows()).filter(r => r.startsWith('object')).join() === 'object:Orders,object:Customers', `${theme}: the group opens on its objects`);

			// Context menu of an object.
			await p.click('.instance-row[data-name="dbo.Orders"]', { button: 'right' });
			const menu = await p.$$eval('.script-menu .script-menu-item', els => els.map(e => e.textContent));
			check(menu.includes('Rename…') && menu.includes('Delete…') && menu.includes('Show details') && menu.some(l => l.startsWith('Script as')), `${theme}: the menu has Script, Rename, Delete (${menu.join(' | ')})`);
			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('.script-menu-item:has-text("Delete…")');
			const del = (await sent()).find(m => m.command === 'dropInstanceObject');
			check(del && del.database === 'AppDb' && del.schema === 'dbo' && del.name === 'Orders' && del.objectType === 'Table', `${theme}: Delete asks the extension, which confirms`);

			await p.click('.instance-row[data-name="dbo.Orders"]', { button: 'right' });
			await p.evaluate(() => { window.__sent.length = 0; });
			await p.click('.script-menu-item:has-text("SELECT")');
			const script = (await sent()).find(m => m.command === 'generateInstanceScript');
			check(script && script.scriptType === 'select' && script.database === 'AppDb', `${theme}: a script is asked for the object's own database`);

			// A script of another database brings its USE.
			await post({ command: 'scriptGenerated', objectName: 'dbo.X', scriptType: 'select', script: 'SELECT 1', database: 'Archive' });
			const text = await p.evaluate(() => window.queryManager.input.value);
			check(text === 'USE [Archive]\nGO\n\nSELECT 1', `${theme}: the script of another database starts with its USE (${JSON.stringify(text)})`);
			await post({ command: 'scriptGenerated', objectName: 'dbo.X', scriptType: 'select', script: 'SELECT 2', database: 'AppDb' });
			check(await p.evaluate(() => window.queryManager.input.value) === 'SELECT 2', `${theme}: none for the database the editor runs on`);

			// Filter.
			await p.fill('#instanceFilterInput', 'vord');
			check(JSON.stringify(await rows()) === '["db:AppDb","group:Views","object:Sales.vOrders"]', `${theme}: the filter keeps the matches, opened (${JSON.stringify(await rows())})`);
			await p.fill('#instanceFilterInput', 'zzz');
			check((await p.textContent('#instanceTree')).includes('Nothing matches'), `${theme}: says nothing matches`);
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
		await p.keyboard.press('ArrowDown');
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
		check(JSON.stringify(await rows()) === '["db:AppDb:AppDb","object:AppDb:dbo.Orders","db:Archive:Archive","object:Archive:dbo.OldOrders"]',
			'both databases show, grouped, with no Tables/Views/... level (' + JSON.stringify(await rows()) + ')');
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
		check((await sent()).length === 0, 'an empty box makes no network call at all');
		check(JSON.stringify(await rows()) === '["db:AppDb:AppDb","db:Archive:Archive"]', 'back to the closed browse tree (' + JSON.stringify(await rows()) + ')');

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

});
