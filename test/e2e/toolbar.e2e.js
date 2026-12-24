const { loadPlaywright, openPage, checker } = require('./harness');

const playwright = loadPlaywright();

suite('e2e: the top bar stays on one line', function () {
	this.timeout(120000);
	let browser;
	suiteSetup(async function () {
		if (!playwright) this.skip();
		browser = await playwright.chromium.launch();
	});
	suiteTeardown(async () => { if (browser) await browser.close(); });

	const WIDTHS = [700, 800, 900, 999, 1000, 1101, 1181, 1299, 1300, 1341, 1421, 1501, 1601, 1701, 1920];
	// The bar is measured with the font of the theme, and with a font as wide as those of
	// Linux: a bar that only fits with the fonts of Windows overlaps elsewhere.
	const FONTS = { '': null, ', wide font': 'Verdana, "DejaVu Sans", sans-serif' };
	// From this width on the bar is one line; under it, the actions may go to a second line, whole.
	const SINGLE_LINE_FROM = { 'Query tab': 1000, 'Query tab, schema from another connection': 1300, 'Explorer tab': 1000, 'Management tab': 1000 };

	// What the bar holds, per situation: the Query tab, the Query tab with the schema read from
	// another connection (two more selects), and the Explorer tab.
	const SITUATIONS = {
		'Query tab': async () => {},
		'Query tab, schema from another connection': async post => {
			await post({ command: 'schemaSources', ownName: 'PROD', activeName: 'DEV', sources: [{ name: 'PROD', server: 'prod-sql', database: 'AppDb', isOwn: true }, { name: 'DEV', server: 'localhost', database: 'AppDb_Dev', isOwn: false }] });
			await post({ command: 'schemaSourceChanged', active: true, activeName: 'DEV', schema: { name: 'DEV', server: 'localhost' }, run: { name: 'PROD', server: 'prod-sql' } });
			await post({ command: 'queryDatabases', databases: ['AdventureWorks'] });
		},
		'Explorer tab': async (post, p) => { await p.click('[data-tab=explorer]'); },
		'Management tab': async (post, p) => { await p.click('[data-tab=management]'); }
	};

	for (const [name, setup] of Object.entries(SITUATIONS)) {
		for (const [suffix, font] of Object.entries(FONTS)) test(`${name}${suffix}: one line from ${SINGLE_LINE_FROM[name]}px, never overlapping or cut`, async () => {
			const check = checker();
			for (const width of WIDTHS) {
				const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width, height: 420 });
				if (font) await p.addStyleTag({ content: `body, button, select, input, label { font-family: ${font} !important; }` });
				const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(60); };
				await post({ command: 'connectionStatus', success: true, message: 'ok' });
				await post({ command: 'databasesLoaded', databases: ['AdventureWorks'], currentDatabase: 'AdventureWorks' });
				await setup(post, p);
				await p.waitForTimeout(150);
				const bar = await p.evaluate(() => {
					const toolbar = document.querySelector('.app-toolbar');
					const box = toolbar.getBoundingClientRect();
					const items = [...toolbar.querySelectorAll('button, select, label, .tab-nav > *')]
						.filter(e => e.offsetParent && e.getBoundingClientRect().width > 0 && !e.closest('.query-tabs-dropdown'))
						.map(e => { const r = e.getBoundingClientRect(); return { id: e.id || e.className, left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
					const cut = items.filter(i => i.right > box.right + 1).map(i => i.id);
					// Two items side by side on one line must not cover each other.
					const overlapping = [];
					for (let a = 0; a < items.length; a++) for (let b = a + 1; b < items.length; b++) {
						const x = items[a], y = items[b];
						const sameLine = Math.abs((x.top + x.bottom) / 2 - (y.top + y.bottom) / 2) < 10;
						const nested = (x.left <= y.left && x.right >= y.right) || (y.left <= x.left && y.right >= x.right);
						if (sameLine && !nested && Math.min(x.right, y.right) - Math.max(x.left, y.left) > 2) overlapping.push(`${x.id} / ${y.id}`);
					}
					return { height: Math.round(box.height), cut, overlapping };
				});
				if (width >= SINGLE_LINE_FROM[name]) check(bar.height <= 45, `${width}px: one line (height ${bar.height})`);
				check(bar.cut.length === 0, `${width}px: nothing cut off on the right: ${bar.cut.join(', ')}`);
				check(bar.overlapping.length === 0, `${width}px: nothing overlaps: ${bar.overlapping.join(' | ')}`);
				await p.close();
			}
			check.done();
		});
	}

	test('the Query tab keeps one width: whatever is open, the name of the query and the window', async () => {
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1920, height: 420 });
		const post = async m => { await p.evaluate(x => window.postMessage(x, '*'), m); await p.waitForTimeout(60); };
		await post({ command: 'connectionStatus', success: true, message: 'ok' });
		await post({ command: 'databasesLoaded', databases: ['AdventureWorks'], currentDatabase: 'AdventureWorks' });
		const widths = new Set();
		for (const width of [700, 800, 1000, 1200, 1920]) {
			await p.setViewportSize({ width, height: 420 });
			for (const text of ['', 'SELECT 1', 'SELECT a_very_long_name FROM another_very_long_name']) {
				await p.evaluate(value => { window.queryManager.loadEditorContent(value); window.queryFileManager.onEditorInput(); }, text);
				for (const tab of ['query', 'explorer', 'management', 'query']) {
					await p.click(`.tab-button[data-tab=${tab}]`);
					await p.waitForTimeout(30);
					widths.add(await p.$eval('.query-tab-main', e => Math.round(e.getBoundingClientRect().width)));
				}
			}
		}
		await p.close();
		if (widths.size !== 1) throw new Error(`several widths: ${[...widths].join(', ')}`);
	});

	test('the Query tab stands out whatever is open; the tools are alike, and the open one has its name', async () => {
		const check = checker();
		const p = await openPage(browser, 'index.html', 'panels/SqlWayfarerPanel.js', 'dark', { width: 1300, height: 420 });
		await p.evaluate(m => window.postMessage(m, '*'), { command: 'connectionStatus', success: true, message: 'ok' });
		await p.waitForTimeout(100);
		const tint = () => p.$eval('.query-tab-main', e => getComputedStyle(e).backgroundColor);
		const named = () => p.$$eval('.tool-tab .tab-button-label', els => els.filter(e => e.offsetParent).map(e => e.textContent).join());
		await p.mouse.move(600, 400);
		const active = await tint();
		check(await named() === '', 'icons alone on the Query tab: ' + await named());
		for (const [tab, name] of [['explorer', 'Explorer'], ['compare', 'Compare'], ['management', 'Management'], ['agent', 'Agent'], ['recorder', 'Recorder'], ['dataBrowser', 'Data']]) {
			await p.click(`[data-tab=${tab}]`);
			await p.mouse.move(600, 400);
			await p.waitForTimeout(50);
			check(await named() === name, `${tab}: its name shows, alone (${await named()})`);
			const now = await tint();
			check(now !== 'rgba(0, 0, 0, 0)' && now !== active, `${tab}: the Query tab keeps a softer colour (${now})`);
		}
		await p.setViewportSize({ width: 1920, height: 420 });
		check(await named() === 'Explorer,Compare,Management,Agent,Recorder,Data', 'every name when there is room: ' + await named());
		check(p.errors.length === 0, p.errors.join(' | '));
		await p.close();
		check.done();
	});
});
