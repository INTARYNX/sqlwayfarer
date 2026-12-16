const assert = require('assert');

// The tables panel of the Schema tab: three lists of the database's tables -
// the ones on screen, the ones the code uses most, and the rest of the
// database - each searched by table name or by column name.
//
// The DOM here is the smallest the panel needs: the rows are recorded, not
// painted.

function fakeElement(tag) {
	const listeners = {};
	const classes = new Set();
	const el = {
		tagName: String(tag || 'div').toUpperCase(),
		value: '', textContent: '', className: '', title: '', placeholder: '',
		hidden: false, checked: false, disabled: false,
		dataset: {}, style: {}, children: [], options: [], selectedOptions: [],
		parentElement: null, firstChild: null,
		attributes: {},
		addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
		removeEventListener() {},
		fire(type, event) {
			const e = Object.assign({ target: el, preventDefault() {}, stopPropagation() {} }, event);
			(listeners[type] || []).forEach(fn => fn(e));
		},
		appendChild(child) { this.children.push(child); child.parentElement = this; return child; },
		removeChild(child) { this.children = this.children.filter(c => c !== child); return child; },
		remove() {},
		setAttribute(name, value) { el.attributes[name] = value; },
		removeAttribute(name) { delete el.attributes[name]; },
		getAttribute(name) { return el.attributes[name]; },
		querySelector() { return null; },
		querySelectorAll() { return []; },
		closest() { return null; },
		focus() {}, blur() {}, click() {}, scrollIntoView() {},
		getBoundingClientRect() { return { width: 0, height: 0, top: 0, left: 0 }; },
		getClientRects() { return []; },
		classList: {
			add: (c) => classes.add(c),
			remove: (c) => classes.delete(c),
			toggle: (c, force) => {
				if (force === undefined) { classes.has(c) ? classes.delete(c) : classes.add(c); }
				else if (force) classes.add(c); else classes.delete(c);
			},
			contains: (c) => classes.has(c)
		}
	};
	// Setting innerHTML empties the list of children.
	Object.defineProperty(el, 'innerHTML', {
		get() { return el._html || ''; },
		set(value) { el._html = value; if (value === '') el.children = []; }
	});
	return el;
}

function fakeDocument() {
	const byId = new Map();
	const get = (id) => {
		if (!byId.has(id)) byId.set(id, fakeElement());
		return byId.get(id);
	};
	return {
		getElementById: get,
		createElement(tag) { return fakeElement(tag); },
		querySelector() { return fakeElement(); },
		querySelectorAll() { return []; },
		addEventListener() {},
		removeEventListener() {},
		body: fakeElement('body')
	};
}

const FootprintManager = require('../webview/footprintManager');

function setupPage() {
	const sent = [];
	global.document = fakeDocument();
	global.window = { cytoscape: null, cytoscapeDagre: null, ResizeObserver: null };
	global.vscode = { postMessage: (message) => sent.push(message) };
	global.appState = { currentDatabase: 'Sales' };
	return sent;
}

// The manager, with a footprint of one table and the two answers of the host.
function manager() {
	const sent = setupPage();
	const m = new FootprintManager();
	m._fp = { tables: [{ qualifiedName: 'dbo.Orders', kind: 'table' }], relationships: [] };
	m._docByName = { 'dbo.orders': { qualifiedName: 'dbo.Orders', columns: [{ name: 'Id' }, { name: 'CustomerId' }] } };
	// The panel asks the host for its two lists, then the answers come.
	m._renderTablesPanel();
	m.onCatalogResult({
		success: true,
		database: 'Sales',
		tables: [
			{ name: 'dbo.Orders', columns: ['Id', 'CustomerId'] },
			{ name: 'dbo.Invoices', columns: ['Id', 'CustomerId'] }
		]
	});
	return { m, sent };
}

// The rows of the list, by the name they show.
function rowNames(m) {
	return m.tablesListEl.children
		.filter(c => String(c.className).indexOf('fp-tables-row') === 0)
		.map(c => c.children[1].textContent);
}

function row(m, name) {
	return m.tablesListEl.children
		.filter(c => String(c.className).indexOf('fp-tables-row') === 0)
		.find(c => c.children[1].textContent === name);
}

suite('the tables panel of the Schema tab', () => {
	test('the list on screen shows the tables the schema draws', () => {
		const { m } = manager();
		assert.deepStrictEqual(rowNames(m), ['dbo.Orders']);
	});

	test('a table of the schema is found by the name of one of its columns', () => {
		const { m } = manager();
		m.tablesSearchInput.value = 'customerid';
		m._renderTablesPanel();
		assert.deepStrictEqual(rowNames(m), ['dbo.Orders']);
	});

	test('clicking a table of the schema centers the graph on it', () => {
		const { m } = manager();
		const centered = [];
		const added = [];
		m._centerOnTable = (name) => centered.push(name);
		m._addTable = (name) => added.push(name);
		row(m, 'dbo.Orders').fire('click');
		assert.deepStrictEqual(centered, ['dbo.Orders']);
		assert.deepStrictEqual(added, [], 'a table of the schema is not added again');
	});

	test('the most used list is a proposal: it adds nothing by itself', () => {
		const { m } = manager();
		const added = [];
		m._addTable = (name) => added.push(name);
		m.onFrequentTablesResult({
			success: true, available: true,
			tables: [{ qualifiedName: 'dbo.Invoices', count: 3, objects: ['dbo.P1', 'dbo.P2', 'dbo.P3'] }]
		});
		assert.deepStrictEqual(added, [], 'nothing is added until the user asks for it');
	});

	test('the most used list says how many objects use a table, and a click adds it', () => {
		const { m } = manager();
		const added = [];
		m._addTable = (name) => added.push(name);
		m.onFrequentTablesResult({
			success: true, available: true,
			tables: [{ qualifiedName: 'dbo.Invoices', count: 3, objects: ['dbo.P1', 'dbo.P2', 'dbo.P3'] }]
		});
		m._setPanelTab('frequent');
		assert.deepStrictEqual(rowNames(m), ['dbo.Invoices']);
		const badge = row(m, 'dbo.Invoices').children.find(c => c.className === 'fp-tables-badge');
		assert.strictEqual(badge.textContent, '3');
		row(m, 'dbo.Invoices').fire('click');
		assert.deepStrictEqual(added, ['dbo.Invoices']);
	});

	test('the other tables are the ones the schema does not show', () => {
		const { m } = manager();
		m._setPanelTab('all');
		assert.deepStrictEqual(rowNames(m), ['dbo.Invoices']);
	});

	test('a table of another list is found by the name of one of its columns', () => {
		const { m } = manager();
		m._setPanelTab('all');
		m.tablesSearchInput.value = 'customerid';
		m._renderTablesPanel();
		assert.deepStrictEqual(rowNames(m), ['dbo.Invoices']);
		const hint = row(m, 'dbo.Invoices').children.find(c => c.className === 'fp-tables-hint');
		assert.strictEqual(hint.textContent, 'CustomerId', 'the column that matched is named');
	});

	test('a table name is searched too', () => {
		const { m } = manager();
		m._setPanelTab('all');
		m.tablesSearchInput.value = 'invo';
		m._renderTablesPanel();
		assert.deepStrictEqual(rowNames(m), ['dbo.Invoices']);
	});

	test('the lists of the panel are asked for once per database', () => {
		const { m, sent } = manager();
		m._renderTablesPanel();
		m._renderTablesPanel();
		const commands = sent.filter(x => x.command === 'getSchemaCatalog' || x.command === 'getFrequentTables');
		assert.deepStrictEqual(commands.map(c => c.command), ['getSchemaCatalog', 'getFrequentTables']);
		assert.strictEqual(commands[0].database, 'Sales');
	});

	test('the search box says what the list on screen searches', () => {
		const { m } = manager();
		assert.ok(m.tablesSearchInput.placeholder.indexOf('on screen') !== -1, m.tablesSearchInput.placeholder);
		m._setPanelTab('all');
		assert.ok(m.tablesSearchInput.placeholder.indexOf('table or a column') !== -1, m.tablesSearchInput.placeholder);
	});
});
