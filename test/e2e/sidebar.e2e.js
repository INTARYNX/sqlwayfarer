const { loadPlaywright, openPage, post, sent, checker } = require('./harness');

const playwright = loadPlaywright();

suite('e2e: sidebar (connections, snippets) and panel basics', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	const sidebar = async () => {
		const p = await openPage(browser, 'sidebar.html', 'panels/SnippetSidebarProvider.js', 'dark', { width: 300, height: 700 });
		return Object.assign(p, {
			last: () => sent(p).then(a => a[a.length - 1] || {}),
			clear: () => p.evaluate(() => { window.__sent.length = 0; }),
			names: list => p.locator(`${list} .sb-tree-name`).allTextContents(),
			row: key => p.locator(`[data-key="${key}"]`),
			// The menu of a row, by a right click, then one of its items.
			menu: async (key, ...labels) => {
				await p.locator(`[data-key="${key}"]`).click({ button: 'right' });
				for (const label of labels) await p.locator('.script-menu-item', { hasText: new RegExp(`^${label}$`) }).click();
			}
		});
	};
	const CONNECTIONS = [
		{ name: 'Local', server: 'localhost', authType: 'windows' },
		{ name: 'ERP <b>', server: 'erp-sql', port: 1433, database: 'db', authType: 'sql', username: 'sa', group: 'Production', production: true },
		{ name: 'beta10', server: 'srv', group: 'Production/Europe' }, { name: 'beta2', server: 'special-srv', group: 'Production/Europe' },
		{ name: 'CMS', server: 'cms-sql', authType: 'windows', isCms: true }];
	const GROUPS = [{ path: 'Production', description: 'Careful' }, { path: 'Production/Europe', description: '' }, { path: 'Test', description: '' }];
	const load = (p, extra) => post(p, { command: 'savedConnectionsLoaded', connections: CONNECTIONS, groups: GROUPS, lastConnection: 'Local', openConnections: ['Local'], ...extra });
	const LIST = '#connectionList';

	test('sidebar: the tree of the registered servers, with the mouse and the keyboard', async () => {
		const check = checker();
		const p = await sidebar();
		check((await sent(p)).some(m => m.command === 'loadConnections') && (await sent(p)).some(m => m.command === 'getSnippets'), 'sidebar asks for connections and snippets');
		check(await p.locator('#connectionsView').isVisible() && !(await p.locator('#snippetsView').isVisible()), 'the servers are shown first');
		await load(p);
		const all = ['Local Server Groups', 'Production', 'Europe', 'beta2', 'beta10', 'ERP <b>', 'Test', 'Local', 'Central Management Servers', 'CMS'];
		check(JSON.stringify(await p.names(LIST)) === JSON.stringify(all), 'groups and servers, in order: ' + (await p.names(LIST)).join(','));
		check(!(await p.locator(LIST).innerHTML()).includes('<b>'), 'names are escaped');
		check(await p.locator('.sb-open-dot').count() === 1 && await p.locator('.sb-prod-badge').count() === 1, 'one open dot, one PROD badge');
		await post(p, { command: 'openConnectionsChanged', names: [] });
		check(await p.locator('.sb-open-dot').count() === 0, 'open dot cleared');

		await p.clear();
		await p.row('server:Local').click();
		check((await sent(p)).length === 0 && (await p.row('server:Local').getAttribute('aria-selected')) === 'true', 'a click selects');
		await p.row('server:Local').dblclick();
		check((await p.last()).command === 'connectToSaved' && (await p.last()).connectionName === 'Local', 'a double click connects');
		await p.menu('server:Local', 'New Query');
		check((await p.last()).newQuery === true, 'New Query opens one');

		// Keyboard: arrows, fold, menu, delete.
		await p.fill('#connectionFilter', '');
		await p.press('#connectionFilter', 'ArrowDown');
		await p.keyboard.press('Home');
		await p.keyboard.press('ArrowDown');
		await p.keyboard.press('ArrowLeft');
		check((await p.names(LIST)).length === 6 && (await p.row('group:Production').getAttribute('aria-expanded')) === 'false', 'the left arrow closes a group');
		check(JSON.stringify((await p.evaluate(() => window.__state)).serverTree) === '["group:Production"]', 'what is closed is remembered');
		check((await p.row('group:Production').textContent()).includes('(3)'), 'its count includes the groups below');
		await p.keyboard.press('ArrowRight');
		await p.keyboard.press('ArrowRight');
		await p.keyboard.press('End');
		check((await p.evaluate(() => document.activeElement.dataset.key)) === 'cms:CMS', 'End goes to the last row');
		check(await p.locator(`${LIST} [tabindex="0"]`).count() === 1, 'one stop for the Tab key');
		await p.keyboard.press('Shift+Tab');
		check((await p.evaluate(() => document.activeElement.id)) === 'connectionFilter', 'and it can be left backwards');
		await p.row('server:Local').click();
		await p.keyboard.press('Shift+F10');
		check(await p.locator('.script-menu').isVisible(), 'the keyboard opens the menu');
		await p.keyboard.press('Escape');
		check((await p.evaluate(() => document.activeElement.dataset.key)) === 'server:Local', 'Escape gives the focus back to the row');
		await p.keyboard.press('Delete');
		check((await p.last()).command === 'deleteConnection' && (await p.last()).connectionName === 'Local', 'Delete asks the extension');

		// Filter.
		await p.fill('#connectionFilter', 'SPECIAL');
		check((await p.names(LIST)).includes('beta2') && !(await p.names(LIST)).includes('beta10'), 'filter matches the server, any case');
		await p.clear();
		await p.press('#connectionFilter', 'Enter');
		check((await p.last()).connectionName === 'beta2', 'Enter in the filter opens the first match');
		await p.fill('#connectionFilter', 'nomatch');
		check((await p.locator(LIST).textContent()).includes('No server matches'), 'empty filter result is explained');
		await load(p);
		check((await p.inputValue('#connectionFilter')) === 'nomatch', 'a reload keeps what was typed');
		await p.press('#connectionFilter', 'Escape');
		check((await p.names(LIST)).length === 10, 'Escape clears the filter');
		await p.click('#collapseConnectionsBtn');
		check(JSON.stringify(await p.names(LIST)) === JSON.stringify(['Local Server Groups', 'Production', 'Test', 'Local', 'Central Management Servers', 'CMS']), 'collapse all leaves the first level');

		await post(p, { command: 'savedConnectionsLoaded', connections: [], groups: [], lastConnection: null, openConnections: [] });
		await p.clear();
		await p.click('#emptyImportConnectionsBtn');
		check((await p.last()).command === 'importConnections', 'with nothing yet, import is offered');
		await p.click('#emptyNewConnectionBtn');
		check(await p.locator('#connectionFormView').isVisible(), 'and a new registration');
		check(p.errors.length === 0, 'no page errors: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('sidebar: rename in place, move, groups, import and export', async () => {
		const check = checker();
		const p = await sidebar();
		await load(p);

		await p.row('server:Local').click();
		await p.keyboard.press('F2');
		await p.locator('.sb-tree-rename').fill('Home');
		await load(p);
		check(await p.locator('.sb-tree-rename').inputValue() === 'Home', 'a list that comes back does not throw the name away');
		await p.clear();
		await p.keyboard.press('Enter');
		let last = await p.last();
		check(last.command === 'saveConnection' && last.originalName === 'Local' && last.connectionConfig.name === 'Home' && last.connectionConfig.server === 'localhost', 'the server is saved under its new name: ' + JSON.stringify(last));
		await p.clear();
		await p.menu('group:Test', 'Rename');
		await p.locator('.sb-tree-rename').fill('nope');
		await p.keyboard.press('Escape');
		check((await sent(p)).length === 0 && (await p.names(LIST)).includes('Test'), 'Escape keeps the name');
		await p.menu('group:Test', 'Rename');
		await p.locator('.sb-tree-rename').fill('Lab');
		await p.click('#connectionFilter');
		last = await p.last();
		check(last.command === 'saveServerGroup' && last.original === 'Test' && last.name === 'Lab' && !('description' in last), 'leaving the field renames the group');

		await p.menu('server:Local', 'Move To', 'Production / Europe');
		last = await p.last();
		check(last.command === 'moveRegistration' && last.connection === 'Local' && last.to === 'Production/Europe', 'Move To lists the groups');
		await p.clear();
		await p.dragAndDrop('[data-key="server:beta2"]', '[data-key="local"]');
		last = await p.last();
		check(last.command === 'moveRegistration' && last.connection === 'beta2' && last.to === '', 'a server is dropped on a group: ' + JSON.stringify(last));
		await p.clear();
		await p.dragAndDrop('[data-key="group:Production"]', '[data-key="group:Production/Europe"]');
		check(!(await sent(p)).some(m => m.command === 'moveRegistration'), 'a group is not dropped into itself');

		await p.menu('group:Production', 'New Server Group…');
		check(await p.locator('#itemFormView').isVisible() && !(await p.locator('#itemServerField').isVisible()), 'a group has a small form');
		await p.fill('#itemNameInput', 'Asia');
		await p.fill('#itemDescriptionInput', 'soon');
		await p.press('#itemNameInput', 'Enter');
		last = await p.last();
		check(last.command === 'saveServerGroup' && last.parent === 'Production' && last.name === 'Asia' && last.description === 'soon' && last.original === null, 'Enter saves it below the group of the menu');
		await post(p, { command: 'registrationSaved', success: false, form: true, message: 'already there' });
		check(await p.locator('#itemFormView').isVisible() && (await p.locator('#itemFormStatus').textContent()) === 'already there', 'a refusal stays in the form');
		await post(p, { command: 'registrationSaved', success: true, form: true, message: 'saved' });
		check(await p.locator('#connectionListView').isVisible() && (await p.locator('#connectionsStatus').textContent()) === 'saved', 'then the tree comes back');

		await p.menu('group:Production', 'Properties…');
		check((await p.inputValue('#itemDescriptionInput')) === 'Careful', 'the properties of a group');
		await p.keyboard.press('Escape');
		await p.menu('group:Production', 'Import…');
		last = await p.last();
		check(last.command === 'importConnections' && last.target.group === 'Production', 'an import goes to the group of the menu');
		await p.menu('group:Production', 'Export…');
		check((await p.last()).command === 'exportConnections' && (await p.last()).group === 'Production', 'and so does an export');
		await p.menu('group:Production', 'Delete');
		check((await p.last()).command === 'deleteServerGroup' && (await p.last()).path === 'Production', 'deleting a group asks the extension');
		await post(p, { command: 'connectionsImported', added: 3, overwritten: 1, failed: 0, skipped: 0 });
		check((await p.locator('#connectionsStatus').textContent()) === 'Servers imported: 3 added, 1 overwritten.', 'the result is told');
		await post(p, { command: 'connectionsImported', added: 2, overwritten: 0, failed: 0, skipped: 1, reasons: ['bad: no server'], passwords: true });
		const status = await p.locator('#connectionsStatus').textContent();
		check(/1 skipped/.test(status) && /bad: no server/.test(status) && /passwords/.test(status) && await p.locator('#connectionsStatus.error').count() === 1, 'what was left out is named: ' + status);
		check(p.errors.length === 0, 'no page errors: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('sidebar: the Central Management Servers', async () => {
		const check = checker();
		const p = await sidebar();
		await load(p);
		const tree = { rootId: 1, canWrite: true, groups: [{ id: 5, parentId: 1, name: 'Finance', description: 'x' }], servers: [{ id: 3, groupId: 5, name: 'FIN01', server: 'fin01,1433', description: '' }] };
		check(!(await sent(p)).some(m => m.command === 'loadCms'), 'nothing is read before it is opened');
		await p.row('cms:CMS').click();
		check((await p.last()).command === 'loadCms' && (await p.locator(LIST).textContent()).includes('Reading the servers'), 'opening it reads it');
		await post(p, { command: 'cmsLoaded', name: 'CMS', error: 'Login failed' });
		check((await p.locator('.sb-tree-note.error').textContent()) === 'Login failed', 'a failure is told in place');
		await p.menu('cms:CMS', 'Refresh');
		check((await p.last()).command === 'loadCms', 'Refresh reads it again');
		await post(p, { command: 'cmsLoaded', name: 'CMS', tree });
		await p.row('cms:CMS:server:3').dblclick();
		let last = await p.last();
		check(last.command === 'openCmsServer' && last.name === 'CMS' && last.id === 3, 'a double click connects');
		await p.menu('cms:CMS:group:5', 'New Server Registration…');
		await p.fill('#itemServerInput', 'fin02');
		await p.click('#saveItemBtn');
		last = await p.last();
		check(last.command === 'changeCms' && last.action === 'addServer' && last.values.parentId === 5 && last.values.name === 'fin02' && last.form === true, 'a server is added, named after its address: ' + JSON.stringify(last));
		await p.keyboard.press('Escape');
		await p.menu('cms:CMS:server:3', 'Move To', 'CMS');
		last = await p.last();
		check(last.action === 'moveServer' && last.values.id === 3 && last.values.parentId === 1, 'moved to the top');
		await p.menu('cms:CMS:group:5', 'Delete');
		check((await p.last()).action === 'deleteGroup' && (await p.last()).label === 'Finance', 'a deletion says what it deletes');
		await post(p, { command: 'cmsLoaded', name: 'CMS', tree: { ...tree, canWrite: false } });
		await p.menu('cms:CMS:server:3');
		check(JSON.stringify(await p.locator('.script-menu-item').allTextContents()) === JSON.stringify(['Connect', 'New Query', 'Copy Server Name']), 'a reader is not offered the changes');
		await p.keyboard.press('Escape');
		await p.menu('cms', 'Register Central Management Server…');
		check(!(await p.locator('#groupField').isVisible()), 'it is in no group');
		await p.fill('#serverInput', 'hub');
		await p.click('#saveConnectionBtn');
		check((await p.last()).connectionConfig.isCms === true, 'and marked as one');
		check(p.errors.length === 0, 'no page errors: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('sidebar: the registration form', async () => {
		const check = checker();
		const p = await sidebar();
		await load(p);
		await p.click('#newConnectionBtn');
		check(await p.locator('#connectionFormView').isVisible() && !(await p.locator('#connectionListView').isVisible()), 'form replaces the list');
		check(!(await p.locator('.sb-tabs').isHidden()), 'tabs stay in view');
		await p.selectOption('#authTypeSelect', 'windows');
		check(!(await p.locator('#sqlAuthFields').isVisible()) && await p.locator('#windowsAuthHint').isVisible(), 'windows hides the login fields');
		await p.locator('#saveConnectionBtn').click();
		check((await p.locator('#connectionFormStatus').textContent()).includes('server'), 'a server is required');
		check(!(await p.locator('#productionCheckbox').isChecked()), 'a new connection is not production');
		await p.check('#productionCheckbox');
		await p.fill('#serverInput', 'localhost');
		await p.fill('#groupInput', ' Production / Asia/ ');
		await p.evaluate(() => { document.getElementById('usernameInput').value = 'stale'; });
		await p.locator('#saveConnectionBtn').click();
		const save = await p.last();
		check(save.command === 'saveConnection' && save.connectionConfig.authType === 'windows' && save.connectionConfig.username === '' && save.originalName === null, 'save sends a clean windows config');
		check(save.connectionConfig.production === true && save.connectionConfig.group === 'Production/Asia' && save.connectionConfig.name === 'localhost', 'with the mark, a tidy group and the name of the server');
		await post(p, { command: 'connectionSaved', success: true, message: 'saved ok' });
		check(await p.locator('#connectionListView').isVisible() && (await p.locator('#connectionsStatus').textContent()) === 'saved ok', 'back on the list with a confirmation above it');

		await p.row('group:Test').click();
		await p.click('#newConnectionBtn');
		check((await p.inputValue('#groupInput')) === 'Test', 'a new server goes to the group that is selected');
		await p.fill('#connectionNameInput', 'Quick'); await p.fill('#serverInput', 'quick');
		await p.locator('#saveAndOpenConnectionBtn').click();
		check((await p.last()).command === 'saveAndOpenConnection' && (await p.last()).connectionConfig.name === 'Quick', 'Save & Connect has its own command');
		await post(p, { command: 'connectionSaved', success: false, message: 'duplicate name' });
		check(await p.locator('#connectionFormView').isVisible() && (await p.locator('#connectionFormStatus').textContent()) === 'duplicate name', 'a failed save stays in the form and says why');
		await p.click('#connectionFormBackBtn');
		check(await p.locator('#connectionListView').isVisible(), 'back arrow returns to the list');

		await p.menu('server:ERP <b>', 'Properties…');
		check((await p.inputValue('#connectionNameInput')) === 'ERP <b>' && (await p.inputValue('#serverInput')) === 'erp-sql' && (await p.inputValue('#portInput')) === '1433', 'the properties fill the form');
		check((await p.getAttribute('#passwordInput', 'placeholder')).includes('saved'), 'the saved password is kept');
		await p.locator('#testConnectionBtn').click();
		const test = await p.last();
		check(test.command === 'testConnection' && test.connectionConfig.isLoadedConnection === true && test.connectionConfig.name === 'ERP <b>', 'testing without a password uses the saved one');
		check((await p.locator('#testConnectionBtn').textContent()) === 'Testing…' && await p.locator('#testConnectionBtn').isDisabled(), 'test button shows it is working');
		await post(p, { command: 'testConnectionResult', success: false, message: 'Login failed' });
		check((await p.locator('#testConnectionBtn').textContent()) === 'Test' && (await p.locator('#connectionFormStatus').textContent()) === 'Login failed', 'test result is shown in the form');
		check((await p.locator('#connectionFormStatus').boundingBox()).y < (await p.locator('#testConnectionBtn').boundingBox()).y, 'the result sits above the buttons');
		await p.fill('#connectionNameInput', 'Prod2');
		await p.locator('#saveConnectionBtn').click();
		check((await p.last()).originalName === 'ERP <b>', 'a rename sends the previous name');
		await p.keyboard.press('Escape');
		check(await p.locator('#connectionListView').isVisible(), 'Escape closes the form');

		await p.menu('server:ERP <b>', 'Duplicate…');
		await p.locator('#saveConnectionBtn').click();
		const copy = await p.last();
		check(copy.originalName === null && copy.connectionConfig.name === 'ERP <b> (copy)' && copy.connectionConfig.passwordFrom === 'ERP <b>', 'a duplicate is a new one, with the same password');
		check(p.errors.length === 0, 'no page errors: ' + p.errors.join(' | '));
		await p.close();
		check.done();
	});

	test('sidebar: the snippets, their folders, their preview and their form', async () => {
		const check = checker();
		const p = await sidebar();
		const SNIPPETS = '#snippetManagerList';
		await p.click('[data-sb-tab=snippets]');
		check(await p.locator('#snippetsView').isVisible() && !(await p.locator('#connectionsView').isVisible()), 'Snippets tab opens');
		check((await p.evaluate(() => window.__state)).tab === 'snippets', 'the open tab is remembered');
		await post(p, { command: 'snippetsLoaded', snippets: [{ name: 'Mine <i>', sql: 'SELECT 1' }, { name: 'Zed', sql: 'SELECT 2 -- orders', folder: 'Team', description: 'of the team' }] });
		await post(p, { command: 'snippetFoldersLoaded', folders: ['Empty', 'Team'] });
		check(JSON.stringify((await p.names(SNIPPETS)).slice(0, 6)) === JSON.stringify(['My Code Snippets', 'Empty', 'Team', 'Zed', 'Mine <i>', 'Built-in']), 'mine by folder, then built-in: ' + (await p.names(SNIPPETS)).join(','));
		check(!(await p.locator(SNIPPETS).innerHTML()).includes('<i>'), 'snippet names are escaped');
		await p.fill('#snippetFilter', 'orders');
		check((await p.names(SNIPPETS)).includes('Zed') && !(await p.names(SNIPPETS)).includes('Mine <i>'), 'snippet filter searches the SQL too');
		await p.fill('#snippetFilter', 'zzzz');
		check((await p.locator(SNIPPETS).textContent()).includes('No snippet matches'), 'empty snippet filter is explained');
		await p.press('#snippetFilter', 'Escape');

		await p.clear();
		await p.row('snippet:Zed').click();
		check(await p.locator('#snippetPreview').isVisible() && (await p.locator('#snippetPreviewSql').textContent()).includes('orders') && (await p.locator('#snippetPreviewDescription').textContent()) === 'of the team', 'a click shows the snippet');
		check((await sent(p)).length === 0, 'and does nothing else');
		await p.click('#insertSnippetBtn');
		check((await p.last()).command === 'insertSnippetInQuery' && (await p.last()).snippet.sql.includes('orders'), 'Insert sends it to the query');
		await p.clear();
		await p.row('builtin:COUNT rows').dblclick();
		check((await p.last()).command === 'insertSnippetInQuery', 'and so does a double click, built-in included');

		await p.menu('snippet:Zed', 'Properties…');
		check((await p.inputValue('#snippetNameInput')) === 'Zed' && (await p.inputValue('#snippetFolderInput')) === 'Team', 'the properties of a snippet');
		await p.fill('#snippetNameInput', 'Zed2');
		await p.click('#saveSnippetBtn');
		let last = await p.last();
		check(last.command === 'updateSnippet' && last.oldName === 'Zed' && last.newName === 'Zed2' && last.details.folder === 'Team' && last.details.description === 'of the team', 'a rename updates the snippet');
		check(await p.locator('#snippetListView').isVisible(), 'saving returns to the list');
		await p.menu('snippet:Zed', 'Delete');
		check((await p.last()).command === 'confirmDeleteSnippet' && (await p.last()).name === 'Zed', 'deleting asks the extension');
		await p.menu('folder:Team', 'Delete');
		check((await p.last()).command === 'confirmDeleteSnippetFolder' && (await p.last()).count === 1, 'and says how many a folder holds');
		await p.dragAndDrop('[data-key="snippet:Zed"]', '[data-key="folder:Empty"]');
		check((await p.last()).command === 'moveSnippet' && (await p.last()).folder === 'Empty', 'a snippet is dropped on a folder');

		await p.row('folder:Team').click();
		await p.click('#newSnippetFolderBtn');
		last = await p.last();
		check(last.command === 'saveSnippetFolder' && last.parent === 'Team' && last.name === 'New folder', 'a new folder is made in the one selected');
		await post(p, { command: 'snippetFoldersLoaded', folders: ['Empty', 'Team', 'Team/New folder'] });
		await p.locator('.sb-tree-rename').fill('Docs');
		await p.keyboard.press('Enter');
		last = await p.last();
		check(last.original === 'Team/New folder' && last.parent === 'Team' && last.name === 'Docs', 'and takes its name in place: ' + JSON.stringify(last));

		await p.row('snippet:Zed').click();
		await p.keyboard.press('F2');
		await p.locator('.sb-tree-rename').fill('Mine <i>');
		await p.clear();
		await p.keyboard.press('Enter');
		check((await sent(p)).length === 0 && (await p.locator('#snippetsStatus').textContent()).includes('already exists'), 'a name taken is refused');
		await p.menu('builtin:COUNT rows', 'Duplicate…');
		check((await p.inputValue('#snippetNameInput')).endsWith('(copy)') && (await p.inputValue('#snippetSqlInput')).length > 0, 'duplicating a built-in prefills the form');
		await p.fill('#snippetNameInput', 'Zed');
		await p.click('#saveSnippetBtn');
		check((await p.locator('#snippetFormStatus').textContent()).includes('already exists'), 'a name clash is refused');
		await p.keyboard.press('Escape');
		check(await p.locator('#snippetListView').isVisible(), 'Escape closes the snippet form');
		check(p.errors.length === 0, 'no page errors: ' + p.errors.join(' | '));

		// -- the open tab survives a rebuild of the view
		const state = await p.evaluate(() => window.__state);
		const q = await browser.newPage({ viewport: { width: 300, height: 700 } });
		await q.addInitScript(st => { window.__sent = []; window.acquireVsCodeApi = () => ({ postMessage: m => window.__sent.push(m), getState: () => st, setState: () => {} }); }, state);
		await q.goto(p.url());
		check(await q.locator('#snippetsView').isVisible(), 'the Snippets tab comes back after a rebuild');
		await q.close();
		await p.close();
		check.done();
	});

	test('panel: connect overlay, database selector, tabs', async () => {
		const check = checker();

		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1100, height: 760 });
		const errors = p.errors;
		check((await sent(p)).some(m => m.command === 'panelReady'), 'panel announces it is ready');
		check((await p.locator('#appLoadingTitle').textContent()) === 'Connecting…', 'overlay says connecting');
		check(await p.locator('[data-tab=configuration]').count() === 0, 'no Configuration tab');
		await post(p, { command: 'connectionStatus', success: false, message: 'Failed to connect: Login failed' });
		check((await p.locator('#appLoadingDetail').textContent()).includes('Login failed') && await p.locator('#appLoadingRetryBtn').isVisible(), 'failure is explained with a Retry');
		await p.locator('#appLoadingRetryBtn').click();
		check((await sent(p)).some(m => m.command === 'retryConnection'), 'Retry asks the extension');
		check(!(await p.locator('#appLoadingRetryBtn').isVisible()), 'Retry hides while retrying');
		await post(p, { command: 'connectionStatus', success: true, message: 'ok' });
		check(await p.locator('#appLoading').count() === 0, 'overlay goes away once connected');
		await post(p, { command: 'databasesLoaded', databases: ['master', 'Sales', 'HR'], currentDatabase: 'sales' });
		check((await p.inputValue('#databaseSelect')) === 'Sales', 'restored database is selected');
		await p.evaluate(() => { window.__sent.length = 0; });
		await post(p, { command: 'selectDatabase', database: 'hr' });
		check((await p.inputValue('#databaseSelect')) === 'HR', 'selectDatabase moves the tab to another database');
		check((await sent(p)).some(m => m.command === 'setCurrentDatabase' && m.database === 'HR'), 'the extension is told about it');
		await post(p, { command: 'selectDatabase', database: 'dropped' });
		check((await p.inputValue('#databaseSelect')) === 'HR', 'an unknown database leaves the selection alone');
		check(await p.locator('#queryTab.active').count() === 1, 'Query tab is the one shown');
		check(errors.length === 0, 'no page errors: ' + errors.join(' | '));
		await p.close();
		check.done();
	});

	test('sidebar snippets: import button, abbreviation, imported snippets keep their fields when edited', async () => {
		const check = checker();
		const p = await openPage(browser, 'sidebar.html', 'panels/SnippetSidebarProvider.js', 'dark', { width: 320, height: 700 });
		await p.click('[data-sb-tab=snippets]');
		await post(p, { command: 'snippetsLoaded', snippets: [
			{ name: 'Heading <1>', sql: '--$Section$\n$CURSOR$', createdAt: 1, abbreviation: 'LD_H1', description: 'A book heading', placeholders: [{ id: 'Section', default: 'Title' }], source: 'SQL Prompt' },
			{ name: 'plain', sql: 'SELECT 1', createdAt: 2 }] });
		const row = p.locator('[data-key="snippet:Heading <1>"]');
		check(await row.locator('.sb-badge').textContent() === 'LD_H1', 'the abbreviation is shown');
		check((await row.locator('.sb-tree-detail').textContent()).includes('A book heading'), 'with the description beside the name');
		check(!(await p.locator('#snippetManagerList').innerHTML()).includes('<1>'), 'names are escaped');
		check(await p.locator('[data-key="snippet:plain"] .sb-badge').count() === 0, 'a snippet without abbreviation has no badge');
		await post(p, { command: 'snippetsLoaded', snippets: [{ name: 'LD_CRLF', sql: 'CHAR(13)', createdAt: 1, abbreviation: 'LD_CRLF' }] });
		check(await p.locator('[data-key="snippet:LD_CRLF"] .sb-badge').count() === 0, 'an abbreviation equal to the name is not repeated');
		await post(p, { command: 'snippetsLoaded', snippets: [
			{ name: 'Heading <1>', sql: '--$Section$\n$CURSOR$', createdAt: 1, abbreviation: 'LD_H1', description: 'A book heading', placeholders: [{ id: 'Section', default: 'Title' }], source: 'SQL Prompt' },
			{ name: 'plain', sql: 'SELECT 1', createdAt: 2 }] });

		await p.fill('#snippetFilter', 'book');
		check(await p.locator('#snippetManagerList [data-kind=snippet]').count() === 1, 'the filter looks in the description');
		await p.fill('#snippetFilter', 'ld_h1');
		check(await p.locator('#snippetManagerList [data-kind=snippet]').count() === 1, 'and in the abbreviation');
		await p.fill('#snippetFilter', '');

		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('#importSnippetsBtn');
		check((await sent(p)).some(m => m.command === 'importSnippets'), 'the import button asks the extension');
		await post(p, { command: 'snippetsImported', added: 24, overwritten: 1, leftOut: 2, skippedFiles: 3 });
		const status = await p.locator('#snippetsStatus').textContent();
		check(/24 imported/.test(status) && /1 overwritten/.test(status) && /2 already existed/.test(status) && /3 files could not be read/.test(status), 'the result is told: ' + status);
		await post(p, { command: 'snippetsImported', added: 0, overwritten: 0, leftOut: 0, skippedFiles: 1 });
		check(await p.locator('#snippetsStatus.error').count() === 1, 'an import that brought nothing is an error');

		// Editing keeps going through update, with the abbreviation of the form.
		await row.click({ button: 'right' });
		await p.locator('.script-menu-item', { hasText: 'Properties' }).click();
		check(await p.inputValue('#snippetAbbrInput') === 'LD_H1', 'the form shows the abbreviation');
		await p.evaluate(() => { window.__sent.length = 0; });
		await p.fill('#snippetAbbrInput', 'hh');
		await p.click('#saveSnippetBtn');
		const update = (await sent(p)).find(m => m.command === 'updateSnippet');
		check(update && update.oldName === 'Heading <1>' && update.newName === 'Heading <1>' && update.abbreviation === 'hh', 'saving an edit updates it, abbreviation included: ' + JSON.stringify(update));

		await p.evaluate(() => { window.__sent.length = 0; });
		await p.click('#newSnippetBtn');
		await p.fill('#snippetNameInput', 'brand new');
		await p.fill('#snippetAbbrInput', 'bn');
		await p.fill('#snippetSqlInput', 'SELECT 2');
		await p.click('#saveSnippetBtn');
		const add = (await sent(p)).find(m => m.command === 'addSnippet');
		check(add && add.name === 'brand new' && add.abbreviation === 'bn', 'a new snippet carries its abbreviation: ' + JSON.stringify(add));
		check(p.errors.length === 0, 'no page error: ' + p.errors.join(' | '));
		check.done();
		await p.close();
	});
});
