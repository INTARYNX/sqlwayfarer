const assert = require('assert');

// The webview tools that answer the host late: a comparison, a footprint or a
// save that comes back after the user changed what is selected. The DOM here
// is the smallest the classes need: the elements are recorded, not painted.

function fakeElement(tag) {
	const listeners = {};
	const el = {
		tagName: String(tag || 'div').toUpperCase(),
		value: '', textContent: '', innerHTML: '', className: '', title: '', id: '',
		hidden: false, checked: false, disabled: false, indeterminate: false,
		dataset: {}, style: {}, children: [], options: [], selectedOptions: [],
		parentElement: null, firstChild: null,
		addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
		removeEventListener() {},
		fire(type, event) {
			const e = Object.assign({ target: el, preventDefault() {}, stopPropagation() {} }, event);
			(listeners[type] || []).forEach(fn => fn(e));
		},
		appendChild(child) { this.children.push(child); child.parentElement = this; return child; },
		insertBefore(child) { this.children.unshift(child); child.parentElement = this; return child; },
		removeChild(child) { this.children = this.children.filter(c => c !== child); return child; },
		remove() {},
		contains() { return false; },
		setAttribute() {}, removeAttribute() {}, getAttribute() { return ''; },
		querySelector() { return null; },
		querySelectorAll() { return []; },
		closest() { return null; },
		focus() {}, blur() {}, click() {}, scrollIntoView() {},
		getBoundingClientRect() { return { width: 0, height: 0, top: 0, left: 0 }; },
		getClientRects() { return []; },
		classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }
	};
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

// The page the webview classes run in: the globals they use, and the list of
// the messages they post to the host.
function setupPage(extra) {
	const sent = [];
	const options = extra || {};
	global.document = fakeDocument();
	global.window = Object.assign({
		cytoscape: null, cytoscapeDagre: null, ResizeObserver: null,
		explorerManager: null, commentsManager: null, codeViewManager: null,
		dataCompareManager: null, recentChanges: null, queryFileManager: null,
		tabManager: null, instanceTree: null, addEventListener() {},
		localStorage: { getItem() { return null; }, setItem() {} }
	}, options.window || {});
	global.vscode = { postMessage: (message) => sent.push(message) };
	global.appState = Object.assign({
		currentDatabase: 'Sales', databases: ['Sales', 'Archive'], activeTab: 'compare',
		selectedObject: null, activeDetailsTab: 'comments'
	}, options.appState || {});
	global.LineDiff = require('../webview/lineDiff');
	global.OpenTabsMenu = require('../webview/openTabsMenu').OpenTabsMenu;
	return sent;
}

// The editor of the Query tab, as far as the files need it.
function stubQueryManager(content) {
	return {
		content,
		getEditorContent() { return this.content; },
		loadEditorContent(text) { this.content = text; },
		setStatus() {},
		captureResultsView() {},
		input: { addEventListener() {}, goToLine() {} }
	};
}

const { CompareManager } = require('../webview/compareManager');
const { DataCompareManager } = require('../webview/dataCompareManager');
const FootprintManager = require('../webview/footprintManager');
const DetailsTabManager = require('../webview/detailsTabManager');
const QueryFileManager = require('../webview/queryFileManager');

// === The Compare tab: a result that belongs to another database or reference

suite('CompareManager (a result that comes back late)', () => {
	const result = (database, reference) => ({
		database, reference, createOrAlter: true, durationMs: 1200,
		diff: {
			identical: false, changes: [],
			summary: { added: 0, modified: 0, removed: 0 },
			notCompared: {}, skipped: []
		}
	});

	const manager = () => {
		setupPage();
		const m = new CompareManager();
		m.database = 'Sales';
		m.el.reference.value = 'R1';
		return m;
	};

	test('the result of another database is not shown, and nothing is scripted of it', () => {
		const m = manager();
		m.onResult(result('Archive', 'R1'));
		assert.strictEqual(m.result, null);
		assert.deepStrictEqual(m.pickedIds(), []);
	});

	test('the result of another reference is not shown, and nothing is scripted of it', () => {
		const m = manager();
		// the user picks another reference while the comparison runs
		m.el.reference.value = 'SalesCopy';
		m.onResult(result('Sales', 'R1'));
		assert.strictEqual(m.result, null);
		assert.deepStrictEqual(m.pickedIds(), []);
	});

	test('the result of the database and the reference that are shown is kept', () => {
		const m = manager();
		m.onResult(result('Sales', 'R1'));
		assert.ok(m.result);
		assert.strictEqual(m.result.reference, 'R1');
	});

	test('with no reference picked, there is nothing to check the answer against: it is shown', () => {
		const m = manager();
		m.el.reference.value = '';
		m.onResult(result('Sales', 'R1'));
		assert.ok(m.result);
	});

	test('picking another reference clears the result that is on screen', () => {
		const m = manager();
		m.onResult(result('Sales', 'R1'));
		assert.ok(m.result);
		m.el.reference.value = 'SalesCopy';
		m.el.reference.fire('change');
		assert.strictEqual(m.result, null);
		assert.deepStrictEqual(m.pickedIds(), []);
	});
});

// === The Data compare tab: a result of another reference

suite('DataCompareManager (a result that comes back late)', () => {
	const result = (database, reference) => ({
		database, reference, tables: [], durationMs: 900
	});

	const manager = () => {
		setupPage();
		const m = new DataCompareManager();
		m.database = 'Sales';
		m.el.reference.value = 'R1';
		return m;
	};

	test('the result of another reference is not shown', () => {
		const m = manager();
		// the user picks another reference while the comparison runs
		m.el.reference.value = 'SalesCopy';
		m.onResult(result('Sales', 'R1'));
		assert.strictEqual(m.result, null);
	});

	test('the result of another database is not shown', () => {
		const m = manager();
		m.onResult(result('Archive', 'R1'));
		assert.strictEqual(m.result, null);
	});

	test('the result of the database and the reference that are shown is kept', () => {
		const m = manager();
		m.onResult(result('Sales', 'R1'));
		assert.ok(m.result);
		assert.strictEqual(m.result.reference, 'R1');
	});

	test('with no reference picked, there is nothing to check the answer against: it is shown', () => {
		const m = manager();
		m.el.reference.value = '';
		m.onResult(result('Sales', 'R1'));
		assert.ok(m.result);
	});

	test('picking another reference clears the result and stops the running comparison', () => {
		const m = manager();
		m.onResult(result('Sales', 'R1'));
		assert.ok(m.result);
		m.running = true;
		m.el.reference.value = 'SalesCopy';
		m.el.reference.fire('change');
		assert.strictEqual(m.result, null);
		assert.strictEqual(m.running, false);
	});
});

// === The Query files: the save that comes back late

suite('QueryFileManager (the save that comes back late)', () => {
	const fileTab = (manager) => {
		const tab = {
			id: 7, filePath: 'c:\\work\\q.sql', fileName: 'q.sql', draftLabel: null,
			content: 'SELECT 1', savedContent: 'SELECT 0',
			encoding: 'utf8', savedEncoding: 'utf8', eol: 'lf', database: null
		};
		manager.tabs = [tab];
		manager.activeTabId = tab.id;
		return tab;
	};

	test('the file is saved with the content that was sent, not with what was typed since', () => {
		setupPage();
		const queryManager = stubQueryManager('SELECT 1');
		const manager = new QueryFileManager(queryManager);
		const tab = fileTab(manager);

		manager.saveActiveTab();
		// the user keeps typing while the file is being written
		queryManager.content = 'SELECT 2';
		manager.persistDraftsNow();
		manager.onSqlFileSaved({ path: tab.filePath, success: true });

		assert.strictEqual(tab.savedContent, 'SELECT 1');
		assert.strictEqual(tab.content, 'SELECT 2');
		// the tab is still modified: the typing is not declared saved
		assert.ok(manager._isDirty(tab, tab.content));
		manager.updateSaveButtonState();
		assert.strictEqual(manager.saveBtn.disabled, false);
		assert.strictEqual(manager._tabState(tab, tab.content), 'modified');
	});

	test('Save As saves the content that was sent too', () => {
		setupPage();
		const queryManager = stubQueryManager('SELECT 1');
		const manager = new QueryFileManager(queryManager);
		const tab = fileTab(manager);
		tab.filePath = null;
		tab.fileName = null;
		tab.draftLabel = 'Query 1';
		tab.savedContent = null;

		manager.saveActiveTabAs();
		queryManager.content = 'SELECT 2';
		manager.persistDraftsNow();
		manager.onSqlFileSavedAs({ path: 'c:\\work\\q.sql', name: 'q.sql', success: true });

		assert.strictEqual(tab.savedContent, 'SELECT 1');
		assert.strictEqual(tab.content, 'SELECT 2');
	});
});

// === The Details tab: the Comments tab asks for another object

suite('DetailsTabManager (the Comments tab)', () => {
	test('the comments are asked for the qualified name, like the code and the tree', () => {
		const asked = [];
		setupPage({
			appState: {
				selectedObject: { name: 'Orders', schema_name: 'sales', object_type: 'Table' },
				currentDatabase: 'Sales'
			},
			window: {
				explorerManager: { _detailsDatabase: () => global.appState.currentDatabase, _getQualifiedName: () => 'sales.Orders' },
				commentsManager: { loadCommentsForObject: (db, name) => asked.push(name) },
				codeViewManager: { loadCodeForObject: () => {} }
			}
		});
		const manager = new DetailsTabManager();
		manager.switchDetailsTab('comments');
		assert.deepStrictEqual(asked, ['sales.Orders']);
	});
});

// === The write footprint: the answers that come back late

suite('FootprintManager (an answer that comes back late)', () => {
	const footprint = (name) => ({
		target: { qualifiedName: name },
		tables: [{ qualifiedName: `${name}T` }],
		relationships: []
	});

	const manager = () => {
		setupPage();
		return new FootprintManager();
	};

	test('the footprint of another object is not shown', () => {
		const m = manager();
		m.open('dbo.First');
		m.onResult({ success: true, objectName: 'dbo.First', footprint: footprint('dbo.First') });
		assert.ok(m._fp);
		// the user opens another object, and the answer of the first one comes back
		m.open('dbo.Second');
		m.onResult({ success: true, objectName: 'dbo.First', footprint: footprint('dbo.First') });
		assert.strictEqual(m._fp, null);
	});

	test('the graph of another query is not shown', () => {
		const sent = setupPage();
		const m = new FootprintManager();
		m.openQueryGraph('SELECT * FROM dbo.A');
		m.openQueryGraph('SELECT * FROM dbo.B');
		// the answer of the first query comes back: it is dropped, and the
		// second query is the one that is asked for
		m.onQueryGraphResult({ success: true, graph: { tables: [{ qualifiedName: 'dbo.A' }], joins: [] } });
		assert.strictEqual(m._fp, null);
		const asked = sent.filter(s => s.command === 'getQueryGraph');
		assert.strictEqual(asked.length, 2);
		assert.strictEqual(asked[1].sql, 'SELECT * FROM dbo.B');
	});

	test('the documentation of another object is not merged into the current one', () => {
		const m = manager();
		m.open('dbo.First');
		m.onResult({ success: true, objectName: 'dbo.First', footprint: footprint('dbo.First') });
		m._ensureDoc();
		// the user opens another object before the answer comes back
		m.open('dbo.Second');
		m.onResult({ success: true, objectName: 'dbo.Second', footprint: footprint('dbo.Second') });
		m.onDocResult({ success: true, doc: { tables: [{ qualifiedName: 'dbo.FirstT', description: 'the first' }] } });
		assert.strictEqual(m._doc, null);
	});

	test('the documentation of the object that is open is merged', () => {
		const m = manager();
		m.open('dbo.Second');
		m.onResult({ success: true, objectName: 'dbo.Second', footprint: footprint('dbo.Second') });
		m._ensureDoc();
		m.onDocResult({ success: true, doc: { tables: [{ qualifiedName: 'dbo.SecondT', description: 'the second' }] } });
		assert.ok(m._doc);
		assert.deepStrictEqual(m._doc.tables.map(t => t.qualifiedName), ['dbo.SecondT']);
	});
});
