const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

// The host modules (panels/...) require the 'vscode' module, which only
// exists inside the extension host. This suite drives the logic of the
// handlers, so outside the extension host the module is replaced by a stub
// that answers nothing - nothing here calls it. Inside the extension host
// the real module is used, and nothing is stubbed at all.
const VSCODE_OVERRIDES = {
	'workspace.workspaceFolders': undefined,
	'window.showSaveDialog': undefined,
	'window.showWarningMessage': async () => 'Execute',
	'window.showInformationMessage': () => undefined,
	'window.showErrorMessage': () => undefined,
	'Uri.file': p => ({ fsPath: p })
};

// A stub that answers anything with another stub: only the few properties
// the code under test reads for real are given a value.
function vscodeStub(where = '') {
	return new Proxy(function () {}, {
		get(_target, prop) {
			// Not a thenable: an await on it must not wait for anything.
			if (prop === 'then') return undefined;
			if (prop === Symbol.toPrimitive) return () => where;
			const key = where ? where + '.' + String(prop) : String(prop);
			if (Object.prototype.hasOwnProperty.call(VSCODE_OVERRIDES, key)) return VSCODE_OVERRIDES[key];
			return vscodeStub(key);
		},
		apply() { return vscodeStub(where ? where + '()' : '()'); }
	});
}

function isMissingVscode(error) {
	return !!error && error.code === 'MODULE_NOT_FOUND' && /vscode/.test(error.message);
}

// Loads a module of the extension host. Outside the extension host the
// vscode module does not exist: it is replaced by a stub for the time of the
// load, and the modules loaded with it are dropped from the cache
// afterwards, so a suite that runs later in the extension host gets the real
// vscode and not the stub.
function loadHostModule(relativePath) {
	const cached = new Set(Object.keys(require.cache));
	try {
		return require(relativePath);
	} catch (error) {
		if (!isMissingVscode(error)) throw error;
	}
	const originalLoad = Module._load;
	Module._load = function (request) {
		if (request === 'vscode') return vscodeStub();
		return originalLoad.apply(this, arguments);
	};
	try {
		return require(relativePath);
	} finally {
		Module._load = originalLoad;
		for (const key of Object.keys(require.cache)) {
			if (!cached.has(key)) delete require.cache[key];
		}
	}
}

const SqlWayfarerPanel = loadHostModule('../panels/SqlWayfarerPanel');
const QueryHandlers = loadHostModule('../panels/handlers/QueryHandlers');
const QueryFileHandlers = loadHostModule('../panels/handlers/QueryFileHandlers');
const DatabaseHandlers = loadHostModule('../panels/handlers/DatabaseHandlers');
const { PanelStateStore } = require('../panels/panelState');

// Minimal Memento stand-in for workspaceState.
function makeMemento() {
	const store = new Map();
	return {
		get: (k, d) => (store.has(k) ? store.get(k) : d),
		update: async (k, v) => { store.set(k, v); }
	};
}

// A panel without a webview: only the parts the tests drive are set.
function makePanel(overrides = {}) {
	const panel = Object.create(SqlWayfarerPanel.prototype);
	panel._disposed = false;
	panel._pageFresh = false;
	panel._currentSelectedDatabase = null;
	panel._activeTab = null;
	panel._pendingTabRestore = null;
	panel.connectionIdentity = 'srv:1433:sa';
	panel.connectionName = 'srv';
	panel._connectionStorage = { getConnection: () => null };
	panel._panel = { webview: { postMessage: () => {} } };
	panel._panelState = new PanelStateStore(makeMemento());
	panel._connectionManager = { isConnected: () => true };
	panel._schemaSource = { restore: async () => {} };
	return Object.assign(panel, overrides);
}

// A connection that answers the batches of the plan with a script: the
// script returns what the batch answers, or an Error to fail it.
function makePlanConn(script) {
	const sent = [];
	const conn = {
		sent,
		released: false,
		createRequest: () => ({
			batch: async sql => {
				sent.push(sql);
				const answer = script(sql);
				if (answer instanceof Error) throw answer;
				return answer;
			}
		}),
		transactionCount: async () => 0,
		endTransaction: async () => {},
		release: () => { conn.released = true; }
	};
	return conn;
}

function makeConnManager(conn) {
	return { acquireConnection: async () => conn };
}

suite('L6 - Save As keeps the line ends of the file', () => {
	test('Save As writes the file with the line ends it was given', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlwayfarer-saveas-'));
		const target = path.join(dir, 'copy.sql');
		const posts = [];
		const handlers = new QueryFileHandlers(m => posts.push(m), makeMemento(), () => null, null);
		handlers._workspaceRoot = () => dir;
		handlers._pickSaveFile = async () => ({ fsPath: target });

		const panel = makePanel({ _queryFiles: handlers });

		try {
			await panel._handleMessage({
				command: 'saveSqlFileAs',
				content: 'SELECT 1\nSELECT 2\n',
				suggestedName: 'copy.sql',
				encoding: 'utf8',
				eol: 'crlf'
			});

			assert.strictEqual(fs.readFileSync(target, 'utf8'), 'SELECT 1\r\nSELECT 2\r\n',
				'a CRLF file must not be rewritten with LF line ends');
			assert.ok(posts.some(p => p.command === 'sqlFileSavedAs' && p.success === true),
				'the save must be reported');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('Save As keeps the LF line ends of a LF file', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlwayfarer-saveas-'));
		const target = path.join(dir, 'copy.sql');
		const handlers = new QueryFileHandlers(() => {}, makeMemento(), () => null, null);
		handlers._workspaceRoot = () => dir;
		handlers._pickSaveFile = async () => ({ fsPath: target });

		const panel = makePanel({ _queryFiles: handlers });

		try {
			await panel._handleMessage({
				command: 'saveSqlFileAs',
				content: 'SELECT 1\nSELECT 2\n',
				suggestedName: 'copy.sql',
				encoding: 'utf8',
				eol: 'lf'
			});

			assert.strictEqual(fs.readFileSync(target, 'utf8'), 'SELECT 1\nSELECT 2\n');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

suite('L7 - the tab to restore does not stay pending', () => {
	test('a failed list of the databases does not freeze the tab of the session', async () => {
		const panel = makePanel();
		panel._pageFresh = true;
		// The list of the databases fails: the panel is told, but the pending
		// restore must not survive it.
		panel._db = {
			handleGetDatabases: async () => {
				panel.post({ command: 'error', message: 'Failed to get databases: the read failed' });
			}
		};

		// What this connection was showing before the page was rebuilt.
		await panel._panelState.set('srv:1433:sa', { database: 'Db', tab: 'explorer' });

		await panel._connectNow();

		assert.strictEqual(panel._pendingTabRestore, null,
			'a failed list of the databases must not leave the tab restore pending');

		// The webview reports the tab the user opened: it must be remembered.
		await panel._handleMessage({ command: 'setActiveTab', tab: 'explorer' });
		assert.strictEqual(panel._activeTab, 'explorer',
			'the tab of the user must be remembered for the session');
	});
});

suite('L8 - the estimated plan always leaves the session as it found it', () => {
	test('the error of the query survives a failing SHOWPLAN_XML OFF', async () => {
		const posts = [];
		const conn = makePlanConn(sql => {
			if (/^SET SHOWPLAN_XML OFF/.test(sql)) return new Error('The connection was closed.');
			if (/^SET SHOWPLAN_XML ON/.test(sql)) return null;
			if (/^USE /.test(sql)) return null;
			return new Error("Invalid column name 'x'.");
		});
		const handlers = new QueryHandlers(m => posts.push(m), makeConnManager(conn), makeMemento());

		await handlers.handleGetEstimatedPlan('MyDb', 'SELECT x FROM t');

		const failure = posts.find(p => p.command === 'queryError');
		assert.ok(failure, 'the failure must be reported');
		assert.ok(/Invalid column name/.test(failure.message),
			'the error of the query must survive: ' + failure.message);
		assert.ok(!/connection was closed/.test(failure.message),
			'the failure of the OFF must not replace the error of the query: ' + failure.message);
		assert.ok(conn.released,
			'the connection must be dropped: it may still be in plan-only mode');
	});

	test('the plan mode is turned off even when the ON failed', async () => {
		const posts = [];
		const conn = makePlanConn(sql => {
			if (/^SET SHOWPLAN_XML ON/.test(sql)) return new Error('The plan mode could not be set.');
			return null;
		});
		const handlers = new QueryHandlers(m => posts.push(m), makeConnManager(conn), makeMemento());

		await handlers.handleGetEstimatedPlan('MyDb', 'SELECT 1');

		assert.ok(conn.sent.some(s => /^SET SHOWPLAN_XML OFF/.test(s)),
			'the plan mode must always be turned off: ' + conn.sent.join(' | '));
		const failure = posts.find(p => p.command === 'queryError');
		assert.ok(failure && /plan mode could not be set/.test(failure.message),
			'the failure must be reported: ' + (failure ? failure.message : 'nothing was posted'));
	});

	test('a plan that goes well comes back, and the plan mode is turned off', async () => {
		const posts = [];
		const conn = makePlanConn(sql => {
			if (/^SET SHOWPLAN_XML/.test(sql)) return null;
			if (/^USE /.test(sql)) return null;
			return { recordset: [{ ShowPlanXML: '<ShowPlanXML>plan</ShowPlanXML>' }] };
		});
		const handlers = new QueryHandlers(m => posts.push(m), makeConnManager(conn), makeMemento());

		await handlers.handleGetEstimatedPlan('MyDb', 'SELECT 1');

		const result = posts.find(p => p.command === 'planResult');
		assert.ok(result, 'the plan must be posted');
		assert.strictEqual(result.planXmls[0], '<ShowPlanXML>plan</ShowPlanXML>');
		assert.ok(conn.sent.some(s => /^SET SHOWPLAN_XML OFF/.test(s)),
			'the plan mode must be turned off');
	});
});

suite('L9 - the details of an object are read in parallel', () => {
	test('the three reads of an object run at the same time', async () => {
		const started = [];
		let openTheGate;
		const gate = new Promise(resolve => { openTheGate = resolve; });
		const read = name => async () => {
			started.push(name);
			// The three reads only end when all of them have started: read one
			// after the other, the first one waits for a gate that never opens.
			if (started.length === 3) openTheGate();
			await gate;
			return { name };
		};
		const databaseService = { getObjectInfo: read('info'), getObjectDefinition: read('definition') };
		const dependencyService = { getDependencies: read('dependencies') };
		const posts = [];
		const handlers = new DatabaseHandlers(m => posts.push(m), databaseService, dependencyService, null, () => null);

		let timer;
		const timeout = new Promise((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error('the three reads did not run at the same time')), 1000);
		});
		try {
			await Promise.race([handlers.handleGetObjectDetails('Db', 'dbo.Proc', 'Procedure'), timeout]);
		} finally {
			clearTimeout(timer);
		}

		assert.deepStrictEqual(started.slice().sort(), ['definition', 'dependencies', 'info'],
			'the three reads must start together');
		const loaded = posts.find(p => p.command === 'objectDetailsLoaded');
		assert.ok(loaded, 'the details must be posted');
	});
});
