const assert = require('assert');
const fs = require('fs');
const path = require('path');

// The webview scripts are classic <script> tags that share one global scope.
// The classes that are not exported are loaded here the way the page loads
// them: their source is evaluated with the globals of the page as arguments.
const webviewDir = path.join(__dirname, '..', 'webview');
const readWebview = file => fs.readFileSync(path.join(webviewDir, file), 'utf8');

// A DOM element that answers what the webview asks of it.
function makeEl(extra) {
	return Object.assign({
		className: '', textContent: '', innerHTML: '', value: '', hidden: false, disabled: false,
		isConnected: true, style: {}, dataset: {}, children: [], listeners: {},
		classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
		appendChild(child) { this.children.push(child); return child; },
		addEventListener(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); },
		querySelector() { return null; },
		querySelectorAll() { return []; },
		setAttribute() {},
		removeAttribute() {},
		remove() { this.isConnected = false; },
		scrollIntoView() {}
	}, extra || {});
}

// A document that hands out the same element for the same id.
function makeDocument(elements) {
	const known = elements || {};
	return {
		getElementById(id) {
			if (!known[id]) known[id] = makeEl();
			return known[id];
		},
		querySelector() { return makeEl(); },
		querySelectorAll() { return []; },
		createElement() { return makeEl(); },
		addEventListener() {}
	};
}

// ---- The Objects tab (the index window of the top bar) ------------------

function makeObjectsTab() {
	const source = readWebview('objectsTabManager.js');
	const factory = new Function('document', 'appState', 'vscode', 'window',
		source + '\nreturn ObjectsTabManager;');
	const posted = [];
	const ObjectsTabManager = factory(makeDocument(), { indexState: 'unknown' },
		{ postMessage: m => posted.push(m) }, {});
	const manager = new ObjectsTabManager();
	return { manager, posted };
}

suite('ObjectsTabManager: a build that finished for another database', () => {
	test('the index of another database does not make this one look up to date', () => {
		const { manager } = makeObjectsTab();
		manager.currentDatabase = 'MainDb';
		manager.state = 'none'; // the index of MainDb was never built

		manager.onIndexingCompleted('OtherDb', true, 'done');

		assert.notStrictEqual(manager.status, 'ready',
			'no "index up to date" for a database whose index is not built');
		assert.strictEqual(manager.indicatorBtn.title, 'Index not built - see the notice in Explorer',
			'the status of the database on screen is the one it really has');
		assert.strictEqual(manager.state, 'none', 'the state of the database on screen is left alone');
	});

	test('the build of the database on screen still announces the index', () => {
		const { manager, posted } = makeObjectsTab();
		manager.currentDatabase = 'MainDb';

		manager.onIndexingCompleted('MainDb', true, 'done');

		assert.strictEqual(manager.status, 'ready');
		assert.strictEqual(manager.indicatorBtn.title, 'Index up to date');
		assert.ok(posted.some(m => m.command === 'loadIndex' && m.database === 'MainDb'),
			'the index that was built is read');
	});

	test('the failure of a build of another database is not shown on this one', () => {
		const { manager } = makeObjectsTab();
		manager.currentDatabase = 'MainDb';
		manager.state = 'none';

		manager.onIndexingCompleted('OtherDb', false, 'boom');

		assert.notStrictEqual(manager.status, 'error', 'the failure of another database is not the status of this one');
		assert.ok(!/Indexing failed/.test(manager.objectsJsonContent.innerHTML),
			'the failure of another database is not written on the panel');
	});
});

// ---- The Explorer (the list of objects) ----------------------------------

// The Explorer is written in three files that share one global scope.
function loadExplorer() {
	const sources = ['explorerObjectList.js', 'explorerDetails.js', 'explorerManager.js']
		.map(readWebview).join('\n');
	return new Function('window', 'document', 'appState', 'vscode', 'swObjectIcon', 'swIcon', 'ObjectDrag',
		sources + '\nreturn ExplorerManager;');
}

function makeExplorer() {
	const appState = {
		currentDatabase: 'MainDb', selectedObject: null,
		allObjects: [], filteredObjects: [], foreignKeys: []
	};
	const windowStub = {
		tabManager: { switchTab() {} },
		queryManager: { runQueryText() {} }
	};
	const ExplorerManager = loadExplorer()(windowStub, makeDocument(), appState, { postMessage() {} },
		() => '', () => '', { attach() {}, forEditor() {} });
	const manager = Object.create(ExplorerManager.prototype);
	manager.elements = {
		databaseSelect: makeEl({ value: '' }),
		objectList: makeEl(),
		detailsContent: makeEl(),
		explorerSection: makeEl(),
		exportDictionaryBtn: makeEl()
	};
	manager._objectItemsByName = new Map();
	manager._collapsedSchemas = new Set();
	manager.tableStats = new Map();
	manager.filterManager = {
		resetFilters() {}, disableFilters() {}, enableFilters() {}, updateObjectCount() {}
	};
	return { manager, appState };
}

suite('Explorer: the order of the schema headers', () => {
	test('the schema headers are sorted like the objects of a schema', () => {
		const { manager } = makeExplorer();
		const objects = [
			{ name: 'Zebra', object_name: 'Zebra', schema_name: 'Zebra', object_type: 'Table' },
			{ name: 'apple', object_name: 'apple', schema_name: 'apple', object_type: 'Table' },
			{ name: 'Banana', object_name: 'Banana', schema_name: 'Banana', object_type: 'Table' }
		];

		manager.displayObjects(objects);

		const schemas = manager.elements.objectList.children
			.filter(child => child.className === 'schema-header')
			.map(header => header.dataset.schema);
		assert.deepStrictEqual(schemas, ['apple', 'Banana', 'Zebra'],
			'the headers follow the locale order, not the order of the UTF-16 codes');
	});

	test('the objects of a schema are sorted the same way', () => {
		const { manager } = makeExplorer();
		const objects = [
			{ name: 'Zebra', object_name: 'Zebra', schema_name: 'dbo', object_type: 'Table' },
			{ name: 'apple', object_name: 'apple', schema_name: 'dbo', object_type: 'Table' }
		];

		const grouped = manager._groupObjectsBySchema(objects);

		assert.deepStrictEqual(grouped.get('dbo').map(o => o.object_name), ['apple', 'Zebra']);
	});
});

// ---- The connections of the sidebar --------------------------------------

function makeSidebar(connections, collapsed) {
	const source = readWebview('sidebarConnections.js');
	const factory = new Function('document', 'vscode', source + '\nreturn SidebarConnections;');
	const SidebarConnections = factory(makeDocument(), {
		postMessage() {},
		getState: () => ({}),
		setState() {}
	});
	const sidebar = new SidebarConnections();
	sidebar.connections = connections;
	sidebar.collapsed = new Set(collapsed || []);
	return sidebar;
}

// Two connections in two sub-groups: the group "Production" holds none of them.
const SUB_GROUP_CONNECTIONS = [
	{ name: 'Paris', server: 'paris-sql', authType: 'windows', group: 'Production/Europe' },
	{ name: 'Boston', server: 'boston-sql', authType: 'windows', group: 'Production/America' }
];

suite('SidebarConnections: a group that holds no connection of its own', () => {
	test('a folded group keeps its header, so it can be unfolded again', () => {
		const sidebar = makeSidebar(SUB_GROUP_CONNECTIONS, ['Production']);

		sidebar.renderList();

		const html = sidebar.elements.list.innerHTML;
		assert.ok(html.includes('data-group-toggle="Production"'),
			'the parent group still has a header, it is the only way to unfold it');
		assert.ok(!html.includes('data-group-toggle="Production/Europe"'),
			'the sub-groups of a folded group stay hidden');
		assert.ok(!html.includes('data-connection-name="Paris"'),
			'the connections of a folded group stay hidden');
	});

	test('an unfolded group shows its sub-groups and their connections', () => {
		const sidebar = makeSidebar(SUB_GROUP_CONNECTIONS, []);

		sidebar.renderList();

		const html = sidebar.elements.list.innerHTML;
		assert.ok(html.includes('data-group-toggle="Production"'), 'the parent group has a header');
		assert.ok(html.includes('data-group-toggle="Production/America"'), 'the sub-group has its header');
		assert.ok(html.includes('data-connection-name="Paris"'), 'the connection is shown');
	});

	test('folding the group hides what is below it, the header stays', () => {
		const sidebar = makeSidebar(SUB_GROUP_CONNECTIONS, []);

		sidebar.toggleGroup('Production');

		const html = sidebar.elements.list.innerHTML;
		assert.ok(html.includes('data-group-toggle="Production"'), 'the header of the folded group stays');
		assert.ok(html.includes('aria-expanded="false"'), 'the header says the group is folded');
		assert.ok(!html.includes('data-connection-name="Paris"'), 'the connections below are hidden');
	});
});

// ---- The filter of the Explorer -------------------------------------------

// A schema header of the Explorer, with the badge the filter updates.
function makeSchemaHeader(schema, total) {
	const count = makeEl();
	const classes = new Set();
	const header = makeEl({
		dataset: { schema: schema, total: String(total) },
		classList: {
			add(name) { classes.add(name); },
			remove(name) { classes.delete(name); },
			toggle(name, force) {
				const on = force === undefined ? !classes.has(name) : force;
				if (on) classes.add(name); else classes.delete(name);
			},
			contains(name) { return classes.has(name); }
		},
		querySelector(selector) { return selector === '.schema-count' ? count : null; }
	});
	return { header, count, classes };
}

function makeFilterManager(headers) {
	const source = readWebview('filterManager.js');
	const factory = new Function('document', 'appState', 'vscode', 'window',
		source + '\nreturn FilterManager;');
	const objectList = makeEl({
		querySelectorAll(selector) { return selector === '.schema-header' ? headers : []; }
	});
	const appState = {
		allObjects: [], filteredObjects: [],
		filters: { search: '', inCode: false, types: {} }
	};
	const windowStub = { explorerManager: { _objectItemsByName: new Map() } };
	const FilterManager = factory(makeDocument({ objectList }), appState, { postMessage() {} }, windowStub);
	const manager = new FilterManager();
	return { manager, appState };
}

// 15 objects, two of them in the schema "constructor".
const SCHEMA_OBJECTS = [
	{ name: 'constructor.T1', schema_name: 'constructor' },
	{ name: 'constructor.T2', schema_name: 'constructor' }
].concat(Array.from({ length: 13 }, (unused, i) => ({ name: 'dbo.T' + i, schema_name: 'dbo' })));

suite('FilterManager: a schema named like a member of Object.prototype', () => {
	test('the badge of the schema counts its objects, not an inherited member', () => {
		const { header, count, classes } = makeSchemaHeader('constructor', 15);
		const { manager, appState } = makeFilterManager([header]);
		appState.allObjects = SCHEMA_OBJECTS;
		appState.filteredObjects = SCHEMA_OBJECTS.filter(o => o.schema_name === 'constructor');

		manager.updateObjectDisplay();

		assert.strictEqual(count.textContent, '(2 of 15)', 'the badge counts the objects of the schema');
		assert.strictEqual(classes.has('hidden'), false, 'the schema is not hidden');
	});

	test('a schema whose objects are all filtered out is hidden', () => {
		const { header, count, classes } = makeSchemaHeader('constructor', 15);
		const { manager, appState } = makeFilterManager([header]);
		appState.allObjects = SCHEMA_OBJECTS;
		appState.filteredObjects = [];

		manager.updateObjectDisplay();

		assert.strictEqual(count.textContent, '(0 of 15)', 'the badge counts nothing');
		assert.strictEqual(classes.has('hidden'), true, 'the schema is hidden');
	});
});
