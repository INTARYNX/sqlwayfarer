const assert = require('assert');
const fs = require('fs');
const path = require('path');

// The Low findings of the audit that touch the footprint and the compare
// tabs:
//   - L5  : a column named like a member of Object.prototype loses its
//           foreign key in the label of the Schema tab.
//   - L22 : a row that differs without its columns being told apart shows an
//           empty detail panel.
//   - L32 : "Reveal in Explorer" does nothing on a table of another database.
//   - L33 : the failure and the progress of a comparison of another database
//           are shown in the note of the database on screen.

const webviewDir = path.join(__dirname, '..', 'webview');
const readWebview = file => fs.readFileSync(path.join(webviewDir, file), 'utf8');

const FootprintManager = require('../webview/footprintManager');
const { CompareManager } = require('../webview/compareManager');
const { DataCompareManager } = require('../webview/dataCompareManager');

// === The page the webview classes run in ================================

// A DOM element that answers what the webview asks of it.
function makeEl(extra) {
	return Object.assign({
		className: '', textContent: '', innerHTML: '', hidden: false, disabled: false,
		checked: false, value: '', title: '', style: {}, dataset: {}, children: [],
		listeners: {}, options: [], selectedOptions: [],
		classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
		appendChild(child) { this.children.push(child); return child; },
		insertBefore(child) { this.children.unshift(child); return child; },
		removeChild(child) { this.children = this.children.filter(c => c !== child); return child; },
		addEventListener(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); },
		removeEventListener() {},
		querySelector() { return null; },
		querySelectorAll() { return []; },
		closest() { return null; },
		setAttribute() {}, removeAttribute() {}, getAttribute() { return ''; },
		remove() {}, focus() {}, blur() {}, click() {}, scrollIntoView() {},
		getBoundingClientRect() { return { width: 0, height: 0, top: 0, left: 0 }; }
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
		addEventListener() {},
		removeEventListener() {}
	};
}

// The globals the webview scripts use, and the messages they post to the host.
function setupPage(options) {
	const opts = options || {};
	const sent = [];
	global.document = makeDocument();
	global.window = Object.assign({
		explorerManager: null, tabManager: null, commentsManager: null,
		dataCompareManager: null, recentChanges: null, queryManager: null
	}, opts.window || {});
	global.vscode = { postMessage: message => sent.push(message) };
	global.appState = Object.assign({
		currentDatabase: 'Sales', databases: ['Sales', 'Archive'], activeTab: 'compare',
		allObjects: [], selectedObject: null, activeDetailsTab: 'comments'
	}, opts.appState || {});
	global.LineDiff = require('../webview/lineDiff');
	return sent;
}

// The page is set up for the time of the test, and put back as it was.
function withPage(options, fn) {
	const previous = {
		document: global.document, window: global.window,
		vscode: global.vscode, appState: global.appState
	};
	const sent = setupPage(options);
	try {
		return fn(sent);
	} finally {
		global.document = previous.document;
		global.window = previous.window;
		global.vscode = previous.vscode;
		global.appState = previous.appState;
	}
}

// The text of an element and of everything under it.
const textOf = el => [el.textContent || '', ...(el.children || []).map(textOf)].join('\n');

// === L5: a column named like a member of Object.prototype ================

suite('FootprintManager: a column named like a member of Object.prototype', () => {
	const label = (doc, allColumns) => FootprintManager._schemaLabel('dbo.Orders', doc, allColumns, false);

	test('the foreign key of a column named constructor is not lost', () => {
		const doc = {
			primaryKey: ['OrderID'],
			columns: [{ name: 'OrderID' }, { name: 'constructor' }],
			foreignKeys: [{ column: 'constructor', refTable: 'dbo.Customers' }]
		};
		const text = label(doc, false);
		assert.ok(text.includes('constructor'), 'the column is listed: ' + text);
		assert.ok(text.includes('🔗 constructor'), 'it is a foreign key: ' + text);
	});

	test('a column named constructor without a foreign key is not given the FK icon', () => {
		const doc = {
			primaryKey: ['OrderID'],
			columns: [{ name: 'OrderID' }, { name: 'constructor' }],
			foreignKeys: []
		};
		const text = label(doc, true);
		assert.ok(text.includes('constructor'), 'the column is listed: ' + text);
		assert.ok(!text.includes('🔗'), 'no column pretends to be a foreign key: ' + text);
	});

	test('an ordinary foreign key is still shown', () => {
		const doc = {
			primaryKey: ['OrderID'],
			columns: [{ name: 'OrderID' }, { name: 'CustomerID' }],
			foreignKeys: [{ column: 'CustomerID', refTable: 'dbo.Customers' }]
		};
		const text = label(doc, false);
		assert.ok(text.includes('🔗 CustomerID'), text);
	});
});

// === L32: "Reveal in Explorer" =========================================

suite('FootprintManager: "Reveal in Explorer"', () => {
	// The footprint, the Explorer it talks to, and what was asked of it.
	function withFootprint(found, fn) {
		const calls = [];
		withPage({
			appState: { currentDatabase: 'AppDb' },
			window: {
				explorerManager: {
					revealByName(name) { calls.push({ call: 'revealByName', name }); return found; },
					revealExternalObject(database, schema, name) { calls.push({ call: 'revealExternalObject', database, schema, name }); }
				}
			}
		}, () => {
			const manager = Object.create(FootprintManager.prototype);
			manager._activeTab = 'graph';
			manager.metaEl = makeEl();
			manager.schemaMetaEl = makeEl();
			fn(manager, calls);
		});
	}

	test('a table of another database is opened in its own database', () => {
		withFootprint(true, (manager, calls) => {
			manager._revealTable('OtherDb.dbo.Orders', 'OtherDb');
			assert.deepStrictEqual(calls, [
				{ call: 'revealExternalObject', database: 'OtherDb', schema: 'dbo', name: 'Orders' }
			]);
		});
	});

	test('the name of a table of another database keeps the dots of its own name', () => {
		withFootprint(true, (manager, calls) => {
			manager._revealTable('OtherDb.dbo.my.orders', 'OtherDb');
			assert.deepStrictEqual(calls, [
				{ call: 'revealExternalObject', database: 'OtherDb', schema: 'dbo', name: 'my.orders' }
			]);
		});
	});

	test('a table of the database that is selected is looked up in the Explorer', () => {
		withFootprint(true, (manager, calls) => {
			manager._revealTable('dbo.Orders', null);
			assert.deepStrictEqual(calls, [{ call: 'revealByName', name: 'dbo.Orders' }]);
			assert.strictEqual(manager.metaEl.children.length, 0, 'nothing is warned about');
		});
	});

	test('a table the Explorer does not know says so, instead of doing nothing', () => {
		withFootprint(false, (manager, calls) => {
			manager._revealTable('dbo.Orders', null);
			assert.deepStrictEqual(calls, [{ call: 'revealByName', name: 'dbo.Orders' }]);
			const warnings = manager.metaEl.children.filter(c => c.className === 'footprint-warning');
			assert.strictEqual(warnings.length, 1, 'the action says it cannot be done');
			assert.ok(warnings[0].textContent.includes('dbo.Orders'), warnings[0].textContent);
		});
	});
});

suite('Explorer: revealing an object by its name', () => {
	// The Explorer is written in three files that share one global scope: they
	// are loaded together, the way the page loads them.
	function loadExplorer() {
		const sources = ['popupMenu.js', 'explorerObjectList.js', 'explorerDetails.js', 'explorerManager.js']
			.map(readWebview).join('\n');
		return new Function('window', 'document', 'appState', 'vscode',
			sources + '\nreturn ExplorerManager;');
	}

	function makeExplorer() {
		const appState = {
			currentDatabase: 'AppDb', selectedObject: null, pendingVisualization: null,
			allObjects: [], filteredObjects: [], foreignKeys: []
		};
		const ExplorerManager = loadExplorer()(
			{ tabManager: { switchTab() {} } }, makeDocument(), appState, { postMessage() {} });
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
		return { manager, appState };
	}

	test('an object of the database that is selected is revealed', () => {
		const { manager, appState } = makeExplorer();
		const revealed = [];
		manager.revealObject = obj => revealed.push(obj);
		appState.allObjects = [{ name: 'Orders', qualified_name: 'dbo.Orders' }];

		assert.strictEqual(manager.revealByName('dbo.Orders'), true);
		assert.strictEqual(revealed.length, 1, 'the object is revealed');
	});

	test('a name that is not in the list is not revealed, and says so', () => {
		const { manager, appState } = makeExplorer();
		const revealed = [];
		manager.revealObject = obj => revealed.push(obj);
		appState.allObjects = [{ name: 'Orders', qualified_name: 'dbo.Orders' }];

		assert.strictEqual(manager.revealByName('OtherDb.dbo.Orders'), false);
		assert.strictEqual(revealed.length, 0, 'nothing is revealed');
	});
});

// === L33: the answers that come back late ==============================

suite('CompareManager: the failure of a comparison of another database', () => {
	// The Compare tab, on the database 'Sales' and the reference 'R1'.
	const withCompare = fn => withPage({}, () => {
		const compare = new CompareManager();
		compare.database = 'Sales';
		compare.el.reference.value = 'R1';
		fn(compare);
	});

	test('the failure of a comparison of another database is not shown', () => {
		withCompare(m => {
			m.compare();                    // the comparison of 'Sales'
			m.database = 'Archive';         // the user picks another database
			m.onFailed({ message: 'cannot read R1' });

			assert.ok(!m.el.note.textContent.includes('cannot read'), m.el.note.textContent);
		});
	});

	test('the failure of a comparison of another reference is not shown', () => {
		withCompare(m => {
			m.compare();
			m.el.reference.value = 'SalesCopy';   // the user picks another reference
			m.onFailed({ message: 'cannot read R1' });

			assert.ok(!m.el.note.textContent.includes('cannot read'), m.el.note.textContent);
		});
	});

	test('the failure of the comparison on screen is shown', () => {
		withCompare(m => {
			m.compare();
			m.onFailed({ message: 'cannot read R1' });

			assert.ok(m.el.note.textContent.includes('cannot read R1'), m.el.note.textContent);
		});
	});
});

suite('DataCompareManager: the progress and the failure of another database', () => {
	// The Data tab, on the database 'Sales' and the reference 'R1'.
	const withData = fn => withPage({}, () => {
		const data = new DataCompareManager();
		data.database = 'Sales';
		data.el.reference.value = 'R1';
		data.selectedTables.add('dbo.Customers');
		fn(data);
	});

	test('the progress of a comparison of another database is not shown', () => {
		withData(m => {
			m.runCompare();                 // the comparison of 'Sales'
			m.database = 'Archive';         // the user picks another database
			m.onProgress({ table: 'dbo.Customers', done: 1, total: 3 });

			assert.ok(!m.el.note.textContent.includes('dbo.Customers'), m.el.note.textContent);
		});
	});

	test('the progress of the comparison on screen is shown', () => {
		withData(m => {
			m.runCompare();
			m.onProgress({ table: 'dbo.Customers', done: 1, total: 3 });

			assert.ok(m.el.note.textContent.includes('Comparing dbo.Customers'), m.el.note.textContent);
		});
	});

	test('the failure of a comparison of another database is not shown', () => {
		withData(m => {
			m.runCompare();
			m.database = 'Archive';
			m.onFailed({ message: 'cannot read R1' });

			assert.ok(!m.el.note.textContent.includes('cannot read'), m.el.note.textContent);
		});
	});

	test('the failure of the comparison on screen is shown', () => {
		withData(m => {
			m.runCompare();
			m.onFailed({ message: 'cannot read R1' });

			assert.ok(m.el.note.textContent.includes('cannot read R1'), m.el.note.textContent);
		});
	});
});

// === L22: a row that differs without its columns being told apart ========

suite('DataCompareManager: the detail of a row that differs', () => {
	const withData = fn => withPage({}, () => {
		const data = new DataCompareManager();
		data.database = 'Sales';
		data.el.reference.value = 'R1';
		return fn(data);
	});

	const table = (changedColumns) => ({
		schema: 'dbo', name: 'Customers', key: ['id'], columns: ['id', 'amount'],
		counts: { added: 0, modified: 1, removed: 0, same: 0 },
		modified: [{ before: { id: 1, amount: '1.00' }, after: { id: 1, amount: '1.000000000000' }, changedColumns }],
		added: [], removed: []
	});

	const show = (changedColumns) => withData(m => {
		m.result = { database: 'Sales', reference: 'R1', durationMs: 10, tables: [table(changedColumns)] };
		m.active = DataCompareManager.rowId('dbo.Customers', 'modified', 0);
		m.renderDetail();
		return textOf(m.el.resultDetail);
	});

	test('a row that differs without its columns being told apart says so', () => {
		const text = show([]);
		assert.ok(text.includes('different'), text);
		assert.ok(text.includes('not available'), text);
	});

	test('the columns that differ are still listed', () => {
		const text = show(['amount']);
		assert.ok(text.includes('amount: 1.00'), text);
	});
});
