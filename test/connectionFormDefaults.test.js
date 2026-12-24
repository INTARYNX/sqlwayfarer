const assert = require('assert');
const fs = require('fs');
const path = require('path');
const GroupPaths = require('../webview/groupPaths');

// The sidebar connection form, loaded without a browser: the class only needs
// getElementById and the VS Code API, so a map of stand-in elements is enough.
// This locks the defaults of a new connection, and the values an existing one keeps.
const source = fs.readFileSync(path.join(__dirname, '..', 'webview', 'sidebarConnections.js'), 'utf8');

function fakeElement() {
	const listeners = new Map();
	return {
		checked: false,
		value: '',
		hidden: false,
		className: '',
		textContent: '',
		innerHTML: '',
		placeholder: '',
		replaceChildren() {},
		addEventListener(type, listener) {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push(listener);
		},
		fire(type) { for (const listener of listeners.get(type) || []) listener(); },
		focus() {},
		closest() { return null; }
	};
}

function loadSidebar() {
	const elements = new Map();
	const document = {
		getElementById(id) {
			if (!elements.has(id)) elements.set(id, fakeElement());
			return elements.get(id);
		},
		createElement: fakeElement,
		addEventListener() {}
	};
	const posted = [];
	const vscode = { postMessage: message => posted.push(message), getState: () => ({}), setState() {} };
	const factory = new Function('document', 'vscode', 'setTimeout', 'clearTimeout', 'GroupPaths', 'SidebarTree', source + '\nreturn SidebarConnections;');
	const SidebarConnections = factory(document, vscode, setTimeout, clearTimeout, GroupPaths, class { render() {} });
	const view = new SidebarConnections();
	return { view, el: id => document.getElementById(id), posted };
}

const saved = extra => Object.assign({ name: 'x', server: 'sql-host', authType: 'sql' }, extra);

suite('connection form: encryption defaults', () => {
	test('a new connection starts encrypted, with the certificate trusted', () => {
		const { view, el } = loadSidebar();
		view.openForm();
		assert.deepStrictEqual([el('encryptCheckbox').checked, el('trustCertCheckbox').checked], [true, true]);
	});

	test('a saved connection keeps the values it carries', () => {
		const { view, el } = loadSidebar();
		view.connections = [
			saved({ name: 'clear', encrypt: false, trustServerCertificate: false }),
			saved({ name: 'safe', encrypt: true, trustServerCertificate: true }),
			saved({ name: 'partial', encrypt: true })
		];
		view.openForm('clear');
		assert.deepStrictEqual([el('encryptCheckbox').checked, el('trustCertCheckbox').checked], [false, false]);
		view.closeForm();
		view.openForm('safe');
		assert.deepStrictEqual([el('encryptCheckbox').checked, el('trustCertCheckbox').checked], [true, true]);
		view.closeForm();
		view.openForm('partial');
		assert.deepStrictEqual([el('encryptCheckbox').checked, el('trustCertCheckbox').checked], [true, true]);
	});

	test('the certificate of an Azure host is validated, not trusted', () => {
		const { view, el } = loadSidebar();
		view.openForm();
		assert.strictEqual(el('trustCertCheckbox').checked, true);
		// The checkbox follows the host the user types.
		el('serverInput').value = 'contoso.database.windows.net';
		el('serverInput').fire('input');
		assert.strictEqual(el('trustCertCheckbox').checked, false);
		el('serverInput').value = 'sql-host';
		el('serverInput').fire('input');
		assert.strictEqual(el('trustCertCheckbox').checked, true);
	});

	test('a saved Azure connection keeps the value it carries', () => {
		const { view, el } = loadSidebar();
		view.connections = [saved({ name: 'az', server: 'contoso.database.windows.net', encrypt: true, trustServerCertificate: false })];
		view.openForm('az');
		assert.deepStrictEqual([el('encryptCheckbox').checked, el('trustCertCheckbox').checked], [true, false]);
	});

	test('what the form sends is what it shows', () => {
		const { view, el, posted } = loadSidebar();
		view.connections = [saved({ name: 'clear', encrypt: false, trustServerCertificate: false })];
		view.openForm('clear');
		el('serverInput').value = 'sql-host';
		view.save();
		const save = posted.find(message => message.command === 'saveConnection');
		assert.ok(save, 'the connection is saved');
		assert.deepStrictEqual([save.connectionConfig.encrypt, save.connectionConfig.trustServerCertificate], [false, false]);
	});

	test('a server without a name takes its address, the port included', () => {
		const { view, el, posted } = loadSidebar();
		view.openForm(null, { group: 'Production' });
		el('serverInput').value = 'sql-host';
		el('portInput').value = '1444';
		view.save();
		const { connectionConfig, originalName } = posted.find(message => message.command === 'saveConnection');
		assert.deepStrictEqual([connectionConfig.name, connectionConfig.group, originalName], ['sql-host,1444', 'Production', null]);
	});

	test('a connection string keeps the group, the description and the production mark', () => {
		const { view, el, posted } = loadSidebar();
		view.openForm();
		Object.assign(el('useConnectionStringCheckbox'), { checked: true });
		el('connectionStringInput').value = 'Server=a;Integrated Security=True';
		view.save();
		assert.strictEqual(posted.filter(message => message.command === 'saveConnection').length, 0, 'there is no address to name it');
		el('connectionNameInput').value = 'A';
		el('groupInput').value = ' Test / Paris ';
		el('connectionDescriptionInput').value = 'the lab';
		el('productionCheckbox').checked = true;
		view.save();
		const { connectionConfig } = posted.find(message => message.command === 'saveConnection');
		assert.deepStrictEqual([connectionConfig.group, connectionConfig.description, connectionConfig.production], ['Test/Paris', 'the lab', true]);
	});

	test('a duplicate asks for the password of the original, a Central Management Server is marked', () => {
		const { view, posted } = loadSidebar();
		view.connections = [saved({ name: 'a', username: 'sa' }), saved({ name: 'cms', authType: 'windows', isCms: true })];
		view.openForm('a', { copy: true });
		view.save();
		view.openForm('cms');
		view.save();
		const [copy, cms] = posted.filter(message => message.command === 'saveConnection');
		assert.deepStrictEqual([copy.connectionConfig.name, copy.connectionConfig.passwordFrom, copy.originalName], ['a (copy)', 'a', null]);
		assert.deepStrictEqual([cms.connectionConfig.isCms, cms.connectionConfig.group, cms.originalName], [true, '', 'cms']);
	});
});
