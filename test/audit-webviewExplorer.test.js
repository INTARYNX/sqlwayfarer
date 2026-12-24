const assert = require('assert');
const fs = require('fs');
const path = require('path');

// The webview scripts are classic <script> tags that share one global scope.
// The classes that are not exported are loaded here the same way: their
// source is evaluated with the globals of the page as arguments.
const webviewDir = path.join(__dirname, '..', 'webview');
const readWebview = file => fs.readFileSync(path.join(webviewDir, file), 'utf8');

const SqlContext = require('../webview/sqlContext');
const SqlMatcher = require('../webview/sqlMatcher');
const SqlAutocomplete = require('../webview/sqlAutocomplete');

// The webview scripts use these as globals of the page.
global.SqlContext = SqlContext;
global.SqlMatcher = SqlMatcher;

// A DOM element that answers what the webview asks of it.
function makeEl(extra) {
	return Object.assign({
		className: '', textContent: '', innerHTML: '', hidden: false, disabled: false,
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

function makeDocument() {
	const elements = new Map();
	return {
		getElementById(id) {
			if (!elements.has(id)) elements.set(id, makeEl());
			return elements.get(id);
		},
		querySelector() { return makeEl(); },
		querySelectorAll() { return []; },
		createElement() { return makeEl(); },
		addEventListener() {}
	};
}

// The Explorer is written in three files that share one global scope: they
// are loaded together, the way the page loads them.
function loadExplorer() {
	const sources = ['popupMenu.js', 'explorerObjectList.js', 'explorerDetails.js', 'explorerManager.js']
		.map(readWebview).join('\n');
	return new Function('window', 'document', 'appState', 'vscode',
		sources + '\nreturn ExplorerManager;');
}

// An Explorer with the parts of the page it talks to.
function makeExplorer() {
	const appState = {
		currentDatabase: null, selectedObject: null, pendingVisualization: null,
		allObjects: [], filteredObjects: [], foreignKeys: []
	};
	const windowStub = {
		tabManager: { switchTab() {} },
		queryManager: {
			runQueryText(sql) { this.runText = sql; },
			onDatabaseChanged() {}
		},
		commentsManager: { onDatabaseChanged() {} }
	};
	const ExplorerManager = loadExplorer()(windowStub, makeDocument(), appState, { postMessage() {} });
	const manager = Object.create(ExplorerManager.prototype);
	manager.elements = {
		databaseSelect: makeEl({ value: '' }),
		objectList: makeEl(),
		detailsContent: makeEl(),
		explorerSection: makeEl(),
		exportDictionaryBtn: makeEl()
	};
	manager.filterManager = {
		resetFilters() {}, disableFilters() {}, enableFilters() {}, updateObjectCount() {}
	};
	return { manager, appState, window: windowStub };
}

// The globals the webview scripts use.
function withWebview(fn) {
	const previous = { document: global.document, vscode: global.vscode, appState: global.appState };
	const posted = [];
	global.document = makeDocument();
	global.vscode = { postMessage: m => posted.push(m) };
	global.appState = {
		allObjects: [], databases: ['MainDb', 'constructor'], currentDatabase: 'MainDb', foreignKeys: []
	};
	try {
		fn(posted);
	} finally {
		global.document = previous.document;
		global.vscode = previous.vscode;
		global.appState = previous.appState;
	}
}

// The query editor with its autocompletion.
function makeEditor() {
	const textarea = makeEl({
		value: '', selectionStart: 0, parentElement: makeEl(), coordsAtOffset: () => null
	});
	return new SqlAutocomplete(textarea);
}

suite('Explorer: the object list', () => {
	test('a schema named like a member of Object.prototype is a group of its own', () => {
		const { manager } = makeExplorer();
		const objects = [
			{ name: 'T1', object_name: 'T1', schema_name: 'constructor', object_type: 'Table' },
			{ name: 'T2', object_name: 'T2', schema_name: '__proto__', object_type: 'Table' },
			{ name: 'T3', object_name: 'T3', schema_name: 'dbo', object_type: 'Table' }
		];

		const grouped = manager._groupObjectsBySchema(objects);

		assert.strictEqual(grouped.size, 3, 'the three schemas are three groups');
		assert.strictEqual(grouped.get('constructor').length, 1);
		assert.strictEqual(grouped.get('__proto__')[0].object_name, 'T2');
		assert.strictEqual(grouped.get('dbo')[0].object_name, 'T3');
	});

	test('the objects of a schema are sorted by type and name', () => {
		const { manager } = makeExplorer();
		const objects = [
			{ name: 'b', object_name: 'b', schema_name: 'dbo', object_type: 'Table' },
			{ name: 'a', object_name: 'a', schema_name: 'dbo', object_type: 'Table' },
			{ name: 'v', object_name: 'v', schema_name: 'dbo', object_type: 'View' }
		];

		const grouped = manager._groupObjectsBySchema(objects);

		assert.deepStrictEqual(grouped.get('dbo').map(o => o.object_name), ['a', 'b', 'v']);
	});

	test('"Top 10" of an object whose name contains a dot is a two-part name', () => {
		const { manager, window } = makeExplorer();
		manager.handlePeekTop10({
			name: 'my.table', object_name: 'my.table', qualified_name: 'dbo.my.table',
			schema_name: 'dbo', object_type: 'Table'
		});

		assert.strictEqual(window.queryManager.runText, 'SELECT TOP 10 * FROM [dbo].[my.table]');
	});

	test('"Top 10" of an ordinary object is unchanged', () => {
		const { manager, window } = makeExplorer();
		manager.handlePeekTop10({
			name: 'Orders', object_name: 'Orders', qualified_name: 'Sales.Orders',
			schema_name: 'Sales', object_type: 'Table'
		});

		assert.strictEqual(window.queryManager.runText, 'SELECT TOP 10 * FROM [Sales].[Orders]');
	});

	test('a name containing ] is bracketed properly', () => {
		const { manager, window } = makeExplorer();
		manager.handlePeekTop10({
			name: 'a]b', object_name: 'a]b', qualified_name: 'dbo.a]b',
			schema_name: 'dbo', object_type: 'Table'
		});

		assert.strictEqual(window.queryManager.runText, 'SELECT TOP 10 * FROM [dbo].[a]]b]');
	});
});

suite('Explorer: a database switch', () => {
	const select = (manager, appState, database) => {
		appState.currentDatabase = 'DbA';
		appState.selectedObject = {
			name: 'dbo.T', object_name: 'T', qualified_name: 'dbo.T', schema_name: 'dbo', object_type: 'Table'
		};
		manager._currentDetailsDatabase = 'DbA';
		manager.elements.databaseSelect.value = database;
		manager.handleDatabaseChange();
	};

	test('the object of the database that was left is forgotten', () => {
		const { manager, appState } = makeExplorer();

		select(manager, appState, 'DbB');

		assert.strictEqual(appState.currentDatabase, 'DbB');
		assert.strictEqual(appState.selectedObject, null, 'the object of the previous database is forgotten');
		assert.strictEqual(manager._currentDetailsDatabase, null);
	});

	test('the answer of the previous database does not land in the panel', () => {
		const { manager, appState } = makeExplorer();

		select(manager, appState, 'DbB');

		assert.strictEqual(manager._isAwaitedDetails('DbA', 'dbo.T'), false, 'the late answer is refused');
		assert.strictEqual(manager._isAwaitedDetails('DbB', 'dbo.T'), true, 'the database on screen is awaited');
	});

	test('an object of another database, revealed from the editor, is still awaited', () => {
		const { manager, appState } = makeExplorer();
		appState.currentDatabase = 'MainDb';
		manager._currentDetailsDatabase = 'OtherDb';

		assert.strictEqual(manager._isAwaitedDetails('OtherDb', 'dbo.T'), true);
		assert.strictEqual(manager._isAwaitedDetails('MainDb', 'dbo.T'), false);
	});
});

suite('ConnectionStatus: an error that comes after the connection', () => {
	function makeStatus() {
		const source = readWebview('connectionStatus.js');
		const factory = new Function('document', 'appState', 'vscode', 'setTimeout', 'clearTimeout',
			source + '\nreturn ConnectionStatus;');
		return factory(makeDocument(), { isConnected: true }, { postMessage() {} }, () => 0, () => {});
	}

	test('the message is shown on the banner, which stays on the page', () => {
		const ConnectionStatus = makeStatus();
		const status = new ConnectionStatus();

		// The tab is connected: the overlay that covered the app is gone.
		status.overlay.remove();

		status.showStatus('Failed to get objects: the server said no');

		assert.strictEqual(status.bannerText.textContent, 'Failed to get objects: the server said no');
		assert.strictEqual(status.banner.hidden, false, 'the banner is shown');
	});

	test('while the app is connecting, the error is written on the overlay', () => {
		const ConnectionStatus = makeStatus();
		const status = new ConnectionStatus();

		status.showStatus('Failed to connect');

		assert.strictEqual(status.detail.textContent, 'Failed to connect');
	});
});

suite('SqlAutocomplete: a name that is a member of Object.prototype', () => {
	const objects = [
		{ name: 'Employee', object_name: 'Employee', qualified_name: 'dbo.Employee', object_type: 'Table', schema_name: 'dbo' }
	];
	const noColumns = () => undefined;

	test('typing constructor. does not throw', () => {
		assert.doesNotThrow(() => SqlAutocomplete.buildSuggestions(
			{ base: 'constructor', partial: '' }, objects, {}, noColumns));
	});

	test('typing __proto__. does not throw', () => {
		assert.doesNotThrow(() => SqlAutocomplete.buildSuggestions(
			{ base: '__proto__', partial: '' }, objects, {}, noColumns));
	});

	test('the suggestions of a script that uses such a name are computed', () => {
		const text = 'SELECT constructor.';
		const env = {
			objects, databases: ['MainDb'], currentDatabase: 'MainDb', foreignKeys: [],
			getColumns: noColumns, settings: null
		};

		assert.doesNotThrow(() => SqlAutocomplete.compute(text, text.length, env));
	});

	test('an alias named constructor still points at its table', () => {
		const { needsColumns } = SqlAutocomplete.buildSuggestions(
			{ base: 'constructor', partial: '' }, objects, { constructor: 'dbo.Employee' }, noColumns);

		assert.deepStrictEqual(needsColumns, { database: undefined, qualifiedName: 'dbo.Employee' });
	});
});

suite('SqlAutocomplete: a database named like a member of Object.prototype', () => {
	test('the objects of the database are asked for, and the script keeps working', () => {
		withWebview(posted => {
			const editor = makeEditor();
			const text = 'USE constructor;\nSELECT * FROM dbo.';
			editor.textarea.value = text;
			editor.textarea.selectionStart = text.length;

			assert.doesNotThrow(() => editor.update(), 'the autocompletion of the script does not break');

			assert.ok(posted.some(m => m.command === 'getAutocompleteObjects' && m.database === 'constructor'),
				'the objects of the database are asked for');
		});
	});
});

suite('SqlContext: the temp tables of the script', () => {
	test('CREATE TABLE #t defines a temp table', () => {
		const text = 'CREATE TABLE #t (a int);\nSELECT  FROM #tmp';

		assert.ok(SqlContext.analyze(text, text.length).temps.has('#t'));
	});

	test('CREATE OR ALTER TABLE #t defines a temp table too', () => {
		const text = 'CREATE OR ALTER TABLE #t (a int);\nSELECT  FROM #tmp';

		assert.ok(SqlContext.analyze(text, text.length).temps.has('#t'));
	});
});
