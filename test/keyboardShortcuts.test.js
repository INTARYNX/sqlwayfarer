const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const manifest = require('../package.json');
const { normalizeKey, parseJsonc, userRules, effectiveKeys, pageCommands, slotId, readKeyboardSettings, COMMAND_PREFIX } = require('../panels/keyboardSettings');
const KeyboardController = require('../panels/KeyboardController');
const KeyboardShortcuts = require('../webview/keyboardShortcuts');

const settings = values => ({ get: (key, fallback) => (key in values ? values[key] : fallback) });
const bindings = manifest.contributes.keybindings;
const properties = manifest.contributes.configuration.properties;

suite('keyboard shortcuts: package.json', () => {
	const ids = pageCommands(manifest).map(c => c.command.slice(COMMAND_PREFIX.length));
	const shortcutIds = Object.keys(properties['sqlwayfarer.keyboard.queryShortcuts'].default).map(slotId);

	test('every keybinding has a command, and every command an action in the page', () => {
		const commands = new Set(manifest.contributes.commands.map(c => c.command));
		assert.deepStrictEqual(bindings.filter(b => !commands.has(b.command)), []);
		const actions = Object.keys(KeyboardShortcuts.prototype._buildActions.call({}));
		assert.deepStrictEqual([...ids].sort(), [...actions, ...shortcutIds].sort());
	});

	test('the help lists every command but itself', () => {
		const listed = KeyboardShortcuts.SHORTCUT_GROUPS.flatMap(([, list]) => list);
		assert.deepStrictEqual([...listed, 'help.shortcuts', ...shortcutIds].sort(), [...ids].sort());
	});

	test('the tooltips only name commands that exist', () => {
		for (const title of Object.values(KeyboardShortcuts.SHORTCUT_TITLES)) {
			for (const [, id] of title.matchAll(/\{([\w.]+)\}/g)) assert.ok(ids.includes(id), id);
		}
	});

	test('no key is taken while the focus is elsewhere', () => {
		for (const binding of bindings) assert.match(binding.when, /^sqlwayfarer\.focus\b/, binding.command);
	});

	test('one key does one thing at a time', () => {
		for (const mac of [false, true]) {
			const seen = new Map();
			for (const binding of bindings) {
				const key = `${normalizeKey((mac && binding.mac) || binding.key)} ${/&& sqlwayfarer\.inInstance/.test(binding.when)}`;
				assert.ok(!seen.has(key), `${key}: ${binding.command} and ${seen.get(key)}`);
				seen.set(key, binding.command);
			}
			// The first stroke of a chord is no shortcut of its own.
			const keys = bindings.map(b => normalizeKey((mac && b.mac) || b.key));
			for (const chord of keys.filter(k => k.includes(' '))) assert.ok(!keys.includes(chord.split(' ')[0]), chord);
		}
	});

	test('the commands stay out of the palette without a tab of ours', () => {
		const gated = new Set(manifest.contributes.menus.commandPalette.map(m => m.command));
		assert.deepStrictEqual(ids.filter(id => !gated.has(COMMAND_PREFIX + id)), []);
	});

	test('a workspace cannot choose the queries a key runs', () => {
		assert.strictEqual(properties['sqlwayfarer.keyboard.queryShortcuts'].scope, 'application');
	});
});

suite('keyboard shortcuts: which key does what', () => {
	test('a key is written in one way', () => {
		assert.strictEqual(normalizeKey('Shift+Ctrl+U'), 'ctrl+shift+u');
		assert.strictEqual(normalizeKey('ctrl+K  ctrl+C'), 'ctrl+k ctrl+c');
		assert.strictEqual(normalizeKey('meta+e'), 'cmd+e');
		assert.strictEqual(normalizeKey(undefined), '');
	});

	test('keybindings.json has comments, trailing commas, and strings that look like them', () => {
		assert.deepStrictEqual(parseJsonc('\uFEFF// mine\n[ { "key": "ctrl+/", /* x */ "a": "// no, ] \\" ,}", }, ]'), [{ key: 'ctrl+/', a: '// no, ] " ,}' }]);
		assert.deepStrictEqual(userRules('not json'), []);
		assert.deepStrictEqual(userRules('{}'), []);
	});

	test('the profile decides on the keys of SSMS', () => {
		assert.deepStrictEqual(effectiveKeys(manifest, { profile: 'ssms' })['query.run'], ['f5', 'ctrl+enter', 'ctrl+e']);
		assert.deepStrictEqual(effectiveKeys(manifest, { profile: 'vscode' })['query.run'], ['f5', 'ctrl+enter']);
		assert.deepStrictEqual(effectiveKeys(manifest, { profile: 'vscode' })['query.shortcutAltF1'], []);
		assert.deepStrictEqual(effectiveKeys(manifest, { mac: true })['query.new'], ['cmd+n']);
	});

	test('what the user changed: a key added, one removed, a command without any', () => {
		const rules = userRules(JSON.stringify([
			{ key: 'f9', command: 'sqlwayfarer.query.run' },
			{ key: 'Ctrl+E', command: '-sqlwayfarer.query.run' },
			{ command: '-sqlwayfarer.query.new' },
			{ key: 'f7', command: 'workbench.action.quit' },
			{ key: 'f7', command: 'sqlwayfarer.sqlwayfarer' }
		]));
		assert.strictEqual(rules.length, 3);
		const keys = effectiveKeys(manifest, { rules });
		assert.deepStrictEqual(keys['query.run'], ['f5', 'ctrl+enter', 'f9']);
		assert.deepStrictEqual(keys['query.new'], []);
	});

	test('the settings: the defaults, what the user wrote, and nonsense', () => {
		const defaults = readKeyboardSettings(settings({}), manifest);
		assert.strictEqual(defaults.profile, 'ssms');
		assert.deepStrictEqual(defaults.queryShortcuts.filter(s => s.sql).map(s => [s.slot, s.sql]), [['Alt+F1', 'sp_help'], ['Ctrl+1', 'sp_who'], ['Ctrl+2', 'sp_lock']]);
		const own = readKeyboardSettings(settings({ profile: 'vscode', queryShortcuts: { 'Ctrl+1': '', 'Ctrl+3': ' SELECT 1 ', 'Ctrl+4': 12, other: 'x' } }), manifest);
		assert.strictEqual(own.profile, 'vscode');
		assert.deepStrictEqual(own.queryShortcuts.filter(s => s.sql).map(s => [s.id, s.sql]), [['query.shortcutAltF1', 'sp_help'], ['query.shortcutCtrl2', 'sp_lock'], ['query.shortcutCtrl3', 'SELECT 1']]);
		assert.strictEqual(readKeyboardSettings(settings({ profile: 'emacs' }), manifest).profile, 'ssms');
	});
});

suite('keyboard shortcuts: the controller', () => {
	const build = (values = {}, keybindingsFile = null) => {
		const context = {};
		const registered = {};
		const calls = [];
		let changed;
		const vscode = {
			ConfigurationTarget: { Global: 1 },
			commands: {
				registerCommand: (id, fn) => { registered[id] = fn; return { dispose() {} }; },
				executeCommand: (id, ...args) => { if (id === 'setContext') context[args[0]] = args[1]; else calls.push([id, ...args]); }
			},
			workspace: {
				getConfiguration: () => ({ ...settings(values), update: (...args) => calls.push(args) }),
				onDidChangeConfiguration: fn => { changed = fn; return { dispose() {} }; }
			}
		};
		const controller = new KeyboardController({ vscode, manifest, keybindingsFile, mac: false });
		controller.register();
		return { controller, context, registered, calls, change: () => changed({ affectsConfiguration: s => s === 'sqlwayfarer.keyboard' }) };
	};
	const panel = (active = false) => ({ posted: [], post(m) { this.posted.push(m); }, isActive: () => active });

	test('a command goes to the page that has the focus, else to the tab on screen', async () => {
		const { controller, registered } = build();
		const [a, b] = [panel(), panel(true)];
		registered['sqlwayfarer.query.run'](); // no tab: nothing happens
		await controller.onPageReady(a);
		await controller.onPageReady(b);
		registered['sqlwayfarer.query.run']();
		assert.deepStrictEqual(b.posted.at(-1), { command: 'runShortcut', id: 'query.run' });
		await controller.onPageContext(a, { focus: true, tab: 'query' });
		registered['sqlwayfarer.query.new']();
		assert.deepStrictEqual(a.posted.at(-1), { command: 'runShortcut', id: 'query.new' });
	});

	test('the keys count while a page has the focus, and the late goodbye of another tab changes nothing', async () => {
		const { controller, context } = build();
		const [a, b] = [panel(), panel()];
		await controller.onPageContext(a, { focus: true, tab: 'query', inInstance: true });
		assert.deepStrictEqual([context['sqlwayfarer.focus'], context['sqlwayfarer.tab'], context['sqlwayfarer.inInstance']], [true, 'query', true]);
		await controller.onPageContext(b, { focus: true, tab: 'explorer', inInstance: false });
		await controller.onPageContext(a, { focus: false, tab: 'query' });
		assert.strictEqual(context['sqlwayfarer.focus'], true);
		assert.strictEqual(context['sqlwayfarer.tab'], 'explorer');
		controller.onPanelInactive(b);
		assert.strictEqual(context['sqlwayfarer.focus'], false);
		await controller.onPageContext(b, { focus: true, tab: 'query' });
		controller.onPanelClosed(b);
		assert.strictEqual(context['sqlwayfarer.focus'], false);
	});

	test('a query shortcut without a query leaves its key to VS Code, live', async () => {
		const values = {};
		const { controller, context, change } = build(values);
		assert.strictEqual(context['sqlwayfarer.query.shortcutAltF1'], true);
		assert.strictEqual(context['sqlwayfarer.query.shortcutCtrl3'], false);
		const page = panel();
		await controller.onPageReady(page);
		values.queryShortcuts = { 'Ctrl+3': 'sp_helptext' };
		change();
		assert.strictEqual(context['sqlwayfarer.query.shortcutCtrl3'], true);
		assert.ok(page.posted.at(-1).queryShortcuts.some(s => s.sql === 'sp_helptext'));
	});

	test('keybindings.json is read again when the user comes back', async () => {
		const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wf-keys-')), 'keybindings.json');
		const { controller } = build({}, file);
		const page = panel();
		await controller.onPageReady(page);
		assert.ok(page.posted[0].keys['query.run'].includes('f5'));
		fs.writeFileSync(file, '[{ "key": "f5", "command": "-sqlwayfarer.query.run" }]');
		await controller.onPageContext(page, { focus: true, tab: 'query' });
		assert.ok(!page.posted.at(-1).keys['query.run'].includes('f5'));
		const count = page.posted.length;
		await controller.onPageContext(page, { focus: false });
		await controller.onPageContext(page, { focus: true, tab: 'query' });
		assert.strictEqual(page.posted.length, count, 'nothing changed: nothing is sent');
		fs.rmSync(path.dirname(file), { recursive: true });
		await controller.onPageContext(page, { focus: false });
		await controller.onPageContext(page, { focus: true, tab: 'query' });
		assert.ok(page.posted.at(-1).keys['query.run'].includes('f5'), 'the file is gone: the defaults are back');
	});

	test('the help opens the keys and the settings of VS Code', () => {
		const { controller, calls } = build();
		controller.openKeybindings();
		controller.openQueryShortcuts();
		controller.setProfile('vscode');
		controller.setProfile('nonsense');
		assert.deepStrictEqual(calls, [
			['workbench.action.openGlobalKeybindings', '@ext:intarynx.sqlwayfarer'],
			['workbench.action.openSettings', 'sqlwayfarer.keyboard.queryShortcuts'],
			['profile', 'vscode', 1]
		]);
	});
});

suite('keyboard shortcuts: the page', () => {
	test('a key event has the name VS Code gives it', () => {
		const stroke = (keyCode, mods = {}, mac = false) => KeyboardShortcuts.strokeOf({ keyCode, ...mods }, mac);
		assert.strictEqual(stroke(116), 'f5');
		assert.strictEqual(stroke(85, { ctrlKey: true, shiftKey: true }), 'ctrl+shift+u');
		// The digit 3 of a French keyboard: the character is '"', the key is still 3.
		assert.strictEqual(stroke(51, { ctrlKey: true, key: '"' }), 'ctrl+3');
		assert.strictEqual(stroke(69, { metaKey: true }, true), 'cmd+e');
		assert.strictEqual(stroke(19, { altKey: true }), 'alt+pausebreak');
		assert.strictEqual(stroke(17, { ctrlKey: true }), null);
	});

	test('every default key can be recognized', () => {
		const names = new Set();
		for (let code = 0; code < 256; code++) names.add(KeyboardShortcuts.strokeOf({ keyCode: code }));
		for (const binding of bindings) {
			for (const stroke of normalizeKey(binding.key).split(' ')) assert.ok(names.has(stroke.split('+').pop()), binding.key);
		}
	});

	test('the keys are shown the way a keyboard is read', () => {
		assert.strictEqual(KeyboardShortcuts.label('ctrl+k ctrl+c'), 'Ctrl+K Ctrl+C');
		assert.strictEqual(KeyboardShortcuts.label('ctrl+alt+pagedown'), 'Ctrl+Alt+PageDown');
		assert.strictEqual(KeyboardShortcuts.label('alt+pausebreak'), 'Alt+Pause');
	});

	test('a query shortcut runs with the selected text, like in SSMS', () => {
		const sql = KeyboardShortcuts.queryShortcutSql;
		assert.strictEqual(sql('sp_help', 'dbo.Orders'), 'EXEC sp_help N\'dbo.Orders\'');
		assert.strictEqual(sql('sp_help', ' [dbo].[Order Details] '), 'EXEC sp_help N\'[dbo].[Order Details]\'');
		assert.strictEqual(sql('sp_help', '[O\'Brien]'), 'EXEC sp_help N\'[O\'\'Brien]\'');
		assert.strictEqual(sql('sp_help', null), 'EXEC sp_help');
		assert.strictEqual(sql('sp_who', '53'), 'EXEC sp_who 53');
		assert.strictEqual(sql('sp_rename', '\'a\', \'b\''), 'EXEC sp_rename \'a\', \'b\'');
		assert.strictEqual(sql('EXEC dbo.usp_Find', 'Orders'), 'EXEC dbo.usp_Find N\'Orders\'');
		assert.strictEqual(sql('SELECT TOP (100) * FROM', 'dbo.Orders'), 'SELECT TOP (100) * FROM dbo.Orders');
		assert.strictEqual(sql('SELECT @@VERSION', null), 'SELECT @@VERSION');
	});

	test('the object under the caret is only for the sp_help family', () => {
		for (const sql of ['sp_help', 'EXEC sp_helptext', 'sys.sp_helpindex']) assert.ok(KeyboardShortcuts.wantsObject(sql), sql);
		for (const sql of ['sp_who', 'SELECT 1', 'sp_help_me now']) assert.ok(!KeyboardShortcuts.wantsObject(sql), sql);
	});
});
