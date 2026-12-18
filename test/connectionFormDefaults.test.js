const assert = require('assert');
const fs = require('fs');
const path = require('path');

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
		addEventListener() {}
	};
	const posted = [];
	const vscode = { postMessage: message => posted.push(message), getState: () => ({}), setState() {} };
	const factory = new Function('document', 'vscode', 'setTimeout', 'clearTimeout', source + '\nreturn SidebarConnections;');
	const SidebarConnections = factory(document, vscode, setTimeout, clearTimeout);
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
});
