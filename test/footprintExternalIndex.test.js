const assert = require('assert');
const FootprintManager = require('../webview/footprintManager');

// The footprint of an object that refers to ANOTHER database: the references
// to that database are resolved in ITS index, and an index is built only when
// the user asks for it. The panel says which databases are missing and
// offers the button that builds them - the analysis then runs again.

function makeEl() {
	return {
		className: '', textContent: '', innerHTML: '', hidden: false,
		children: [], listeners: {},
		appendChild(child) { this.children.push(child); return child; },
		addEventListener(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); },
		click() { for (const fn of this.listeners.click || []) fn({}); },
		querySelector(selector) {
			const wanted = selector.replace('.', '');
			return this.children.find(c => c.className === wanted) || null;
		}
	};
}

// The webview globals the manager uses: the DOM, the message channel and the
// database currently selected.
function withWebview(fn) {
	const previous = { document: global.document, vscode: global.vscode, appState: global.appState };
	const posted = [];
	global.document = { createElement: () => makeEl() };
	global.vscode = { postMessage: m => posted.push(m) };
	global.appState = { currentDatabase: 'AppDb' };
	try {
		fn(posted);
	} finally {
		global.document = previous.document;
		global.vscode = previous.vscode;
		global.appState = previous.appState;
	}
}

function makeManager() {
	const manager = Object.create(FootprintManager.prototype);
	manager.metaEl = makeEl();
	manager._open = true;
	manager._mode = 'footprint';
	return manager;
}

const EMPTY = { tables: [], triggersFired: [], unresolved: [] };
const COUNTS = { write: 0, read: 0, trigger: 0, possible: 0 };

suite('FootprintManager: the index of another database', () => {
	test('the database whose index is not built is named, and a button builds it', () => {
		withWebview(posted => {
			const manager = makeManager();
			manager._renderMeta({ ...EMPTY, missingIndexes: ['OtherDb'] }, COUNTS);

			const summary = manager.metaEl.children.find(c => c.className === 'footprint-summary');
			assert.ok(summary.textContent.includes('not indexed'), 'the summary says the index is missing');

			const actions = manager.metaEl.children.find(c => c.className === 'footprint-actions');
			assert.ok(actions, 'the actions are rendered');
			const button = actions.children[0];
			assert.ok(button.textContent.includes('OtherDb'), 'the database is named on the button');

			button.click();
			assert.deepStrictEqual(posted, [{ command: 'buildExternalIndex', database: 'OtherDb' }]);
		});
	});

	test('no button when every referenced database is indexed', () => {
		withWebview(() => {
			const manager = makeManager();
			manager._renderMeta({ ...EMPTY, missingIndexes: [] }, COUNTS);
			assert.ok(!manager.metaEl.children.find(c => c.className === 'footprint-actions'), 'no actions');
		});
	});

	test('once the index is built, the analysis runs again', () => {
		withWebview(posted => {
			const manager = makeManager();
			manager._fp = { target: { qualifiedName: 'dbo.uspCross' } };
			manager.onIndexBuilt({ success: true, database: 'OtherDb' });
			assert.deepStrictEqual(posted, [
				{ command: 'getWriteFootprint', database: 'AppDb', objectName: 'dbo.uspCross' }
			]);
		});
	});

	test('a failed build says so, and asks for nothing', () => {
		withWebview(posted => {
			const manager = makeManager();
			manager._fp = { target: { qualifiedName: 'dbo.uspCross' } };
			manager.onIndexBuilt({ success: false, database: 'OtherDb', message: 'permission denied' });

			assert.deepStrictEqual(posted, [], 'the analysis is not run again');
			const status = manager.metaEl.children.find(c => c.className === 'footprint-index-status');
			assert.ok(status, 'the status is shown');
			assert.ok(status.textContent.includes('permission denied'), 'the error is named');
		});
	});

	test('the progress of the build is said while it runs', () => {
		withWebview(() => {
			const manager = makeManager();
			manager.onIndexProgress({ database: 'OtherDb', progress: 40, current: 4, total: 10 });
			const status = manager.metaEl.children.find(c => c.className === 'footprint-index-status');
			assert.ok(status, 'the status is shown');
			assert.ok(status.textContent.includes('OtherDb'), 'the database is named');
			assert.ok(status.textContent.includes('40%'), 'the progress is said');
		});
	});
});
