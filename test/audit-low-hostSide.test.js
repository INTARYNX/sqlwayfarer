const assert = require('assert');
const path = require('path');
const Module = require('module');

const ConnectionHandlers = require('../panels/handlers/ConnectionHandlers');

const repoRoot = path.join(__dirname, '..');

// A module that asks for `vscode` when it is loaded gets a stand-in instead:
// this suite runs without VS Code (npm run test:unit). The entry of the
// module cache is put back afterwards, so the extension itself keeps the
// real `vscode` when the whole suite runs inside VS Code.
function loadWithVscodeStub(request, vscodeStub) {
	const key = require.resolve(request);
	const cached = require.cache[key];
	const original = Module._load;
	Module._load = function (loaded, ...rest) {
		return loaded === 'vscode' ? vscodeStub : original.call(this, loaded, ...rest);
	};
	try {
		delete require.cache[key];
		return require(request);
	} finally {
		Module._load = original;
		if (cached) require.cache[key] = cached;
		else delete require.cache[key];
	}
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Runs the body with console.error captured, and gives back what it printed.
// The console of the extension host has an accessor for error: assigning to it
// changes nothing, so the property itself is replaced - and put back as it was
// afterwards.
async function captureErrors(body) {
	const printed = [];
	const descriptor = Object.getOwnPropertyDescriptor(console, 'error');
	Object.defineProperty(console, 'error', {
		configurable: true,
		writable: true,
		value: (...args) => printed.push(args)
	});
	try {
		await body();
	} finally {
		if (descriptor) Object.defineProperty(console, 'error', descriptor);
		else delete console.error;
	}
	return printed;
}

// L10 - panels/SnippetSidebarProvider.js: the dispatch of the commands was an
// async callback without a try/catch, so a failing handler rejected the
// promise in the extension host and the action did nothing at all.
suite('L10 - a failing action of the snippet sidebar is never silent', () => {
	function setup(globalState) {
		const shown = { errors: [], warnings: [] };
		const vscode = {
			Uri: {
				joinPath: (base, ...parts) => ({
					fsPath: path.join(base.fsPath, ...parts),
					toString: () => path.join(base.fsPath, ...parts)
				})
			},
			window: {
				showErrorMessage: async message => { shown.errors.push(message); },
				showWarningMessage: async message => { shown.warnings.push(message); }
			},
			commands: { executeCommand: async () => undefined },
			authentication: { getSession: async () => null }
		};
		const SnippetSidebarProvider = loadWithVscodeStub('../panels/SnippetSidebarProvider', vscode);

		let onMessage = null;
		const webviewView = {
			webview: {
				options: {},
				html: '',
				cspSource: 'vscode-resource:',
				postMessage: () => Promise.resolve(true),
				asWebviewUri: uri => uri,
				onDidReceiveMessage: handler => { onMessage = handler; return { dispose() { } }; }
			},
			onDidDispose: () => ({ dispose() { } }),
			onDidChangeVisibility: () => ({ dispose() { } })
		};
		const panelRegistry = {
			register: () => { },
			unregister: () => { },
			broadcast: () => { },
			openConnectionNames: () => [],
			renameConnection: () => { }
		};
		const connectionStorage = {
			getConnection: () => null,
			getSavedConnections: () => [],
			getLastConnectionName: () => null,
			getGroups: () => [],
			onDidChange: () => ({ dispose() { } })
		};
		const provider = new SnippetSidebarProvider({ fsPath: repoRoot }, { globalState }, panelRegistry, connectionStorage);
		provider.resolveWebviewView(webviewView);
		return { send: message => onMessage(message), shown };
	}

	test('a failing command is reported instead of doing nothing', async () => {
		const globalState = {
			get: () => { throw new Error('the snippet storage is broken'); },
			update: async () => { }
		};
		const { send, shown } = setup(globalState);

		const printed = await captureErrors(async () => {
			// Before the fix this rejected: the rejection was unhandled in the
			// extension host and the user saw nothing happen at all.
			await send({ command: 'getSnippets' });
		});

		assert.strictEqual(shown.errors.length, 1, 'the user is told the action failed');
		assert.ok(shown.errors[0].includes('the snippet storage is broken'), shown.errors[0]);
		assert.ok(printed.length > 0, 'the error is logged');
	});

	test('an unknown command is still only a warning', async () => {
		const { send, shown } = setup({ get: () => [], update: async () => { } });

		await send({ command: 'somethingElse' });

		assert.deepStrictEqual(shown.errors, []);
	});
});

// L11 - panels/handlers/ConnectionHandlers.js: remembering the name of the
// connection was in the same try as the connection itself, so a failure there
// reported "Failed to connect" while the connection was alive.
suite('L11 - remembering the connection name cannot fail the connection', () => {
	function setup(setLastConnectionName, connectWithSaved = async () => { }) {
		const posts = [];
		const changed = [];
		const storage = {
			getConnection: () => ({ server: 'srv', port: 1433, username: 'sa' }),
			setLastConnectionName
		};
		const panelController = {
			findDuplicate: () => null,
			reveal: () => { },
			onConnectionChanged: (identity, label) => changed.push({ identity, label })
		};
		const handlers = new ConnectionHandlers(m => posts.push(m), { connectWithSaved }, storage, panelController);
		return { handlers, posts, changed };
	}

	test('the connection stays alive when the name cannot be remembered', async () => {
		const { handlers, posts, changed } = setup(async () => { throw new Error('the workspace state is full'); });

		const printed = await captureErrors(async () => {
			const ok = await handlers.handleConnectWithSaved('Prod');
			assert.strictEqual(ok, true, 'the connection succeeded');
		});

		const status = posts.pop();
		assert.strictEqual(status.success, true, status.message);
		assert.ok(!status.message.includes('Failed to connect'), status.message);
		assert.deepStrictEqual(changed, [{ identity: 'srv:1433:sa', label: 'Prod' }]);
		assert.ok(printed.length > 0, 'the secondary failure is logged');
	});

	test('a connection that really fails still says so', async () => {
		const { handlers, posts } = setup(async () => { }, async () => { throw new Error('Login failed'); });

		await captureErrors(async () => {
			const ok = await handlers.handleConnectWithSaved('Prod');
			assert.strictEqual(ok, false);
		});

		const status = posts.pop();
		assert.strictEqual(status.success, false);
		assert.ok(status.message.includes('Login failed'), status.message);
	});
});

// L12 - panels/handlers/IndexHandlers.js: the timer of the "Retry" button was
// neither kept nor cancelled, so it outlived the panel and started a build on
// a service that was already disposed.
suite('L12 - the retry of a failed build does not outlive the panel', () => {
	function setup(getIndex) {
		const prompts = [];
		const vscode = {
			window: {
				showWarningMessage: async (message, ...choices) => {
					prompts.push({ message, choices });
					return 'Retry';
				}
			}
		};
		const IndexHandlers = loadWithVscodeStub('../panels/handlers/IndexHandlers', vscode);
		const posts = [];
		const service = { requestCancelAll: () => { }, getIndex };
		const handlers = new IndexHandlers(m => posts.push(m), service, {}, () => 'Db');
		// The retry waits two seconds in production; a test does not.
		handlers._retryDelayMs = 100;
		return { handlers, posts, prompts };
	}

	test('the timer is kept and cancelled when the panel closes', async () => {
		let builds = 0;
		const { handlers } = setup(async () => {
			builds++;
			// The next build succeeds: a build that re-arms its retry timer
			// forever would keep the test process alive.
			if (builds === 1) throw new Error('the build failed');
			return { database: 'Db', objects: {} };
		});

		await captureErrors(async () => {
			await handlers.handleGetIndex('Db');
			await tick();

			assert.ok(handlers._retryTimer, 'the timer of the retry is kept on the handler');
			handlers.cancel();
			assert.strictEqual(handlers._retryTimer, null, 'the timer is cancelled when the panel closes');

			await sleep(300);
			assert.strictEqual(builds, 1, 'no build is started on a disposed service');
		});
	});

	test('a new retry replaces the one that was waiting', async () => {
		let builds = 0;
		const { handlers } = setup(async () => {
			builds++;
			if (builds <= 2) throw new Error('the build failed');
			return { database: 'Db', objects: {} };
		});

		await captureErrors(async () => {
			await handlers.handleGetIndex('Db');
			await tick();
			const first = handlers._retryTimer;
			assert.ok(first, 'the first retry is waiting');

			await handlers.handleGetIndex('Db');
			await tick();
			assert.notStrictEqual(handlers._retryTimer, first, 'the waiting retry is dropped');

			await sleep(300);
			assert.strictEqual(builds, 3, 'only one build is queued');
		});
	});
});
