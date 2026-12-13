const assert = require('assert');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const sql = require('mssql');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const IndexService = require('../database/IndexServices');
const { SspiPool } = require('../database/SspiPool');
const { isConnectionLostMessage } = require('../database/connectionLoss');
const { cleanTableKey } = require('../database/sqlParseHelpers');
const { splitBatches } = require('../database/sqlBatches');

// The Low findings of AUDIT_BUGS.md this file covers: L13, L14, L15, L16,
// L17, L18 and L20. Every test fails before the fix it covers and passes
// after it.

function manager() {
	return new ConnectionManager({
		getConnectionPassword: async () => 'pw',
		getConnection: () => null
	});
}

async function exists(file) {
	try { await fs.access(file); return true; } catch { return false; }
}

// Runs a function with console.error silenced: gives back what it returned
// and what it wrote. The console of the extension host has an accessor for
// error: assigning to it changes nothing, so the property itself is replaced -
// and put back as it was afterwards.
async function withSilentErrors(fn) {
	const written = [];
	const descriptor = Object.getOwnPropertyDescriptor(console, 'error');
	Object.defineProperty(console, 'error', {
		configurable: true,
		writable: true,
		value: (...args) => { written.push(args.map(arg => String(arg)).join(' ')); }
	});
	try {
		const value = await fn();
		return { value, written };
	} finally {
		if (descriptor) Object.defineProperty(console, 'error', descriptor);
		else delete console.error;
	}
}

// The pool that was closing was still the active one: a request that started
// at that moment was sent to it, and the driver answered "Connection is
// closing" - a message nothing recognized as a lost connection.
suite('audit: the pool that is closing is not the active one (L13)', () => {
	let originalConnect;

	setup(() => {
		originalConnect = sql.ConnectionPool.prototype.connect;
	});

	teardown(() => {
		sql.ConnectionPool.prototype.connect = originalConnect;
	});

	// A pool that answers "Connection is closing" to a request, the way the
	// driver does once it is closed.
	function closingPool(onClose) {
		return {
			close: async () => { onClose(); },
			request: () => ({ query: async () => { throw new Error('Connection is closing'); } })
		};
	}

	test('a request that starts while the replaced pool is closing does not reach it', async () => {
		const cm = manager();
		let duringClose = null;
		const first = closingPool(async () => {
			// The pool is closing: the request must not be sent to it.
			try {
				await cm.executeQuery('SELECT 1');
				duringClose = 'the request was sent to the pool that was closing';
			} catch (error) {
				duringClose = error.message;
			}
		});
		sql.ConnectionPool.prototype.connect = function () { return Promise.resolve(first); };
		await cm.connect({ server: 'first-server', username: 'sa', password: 'pw' });

		sql.ConnectionPool.prototype.connect = function () { return Promise.resolve({ close: async () => {} }); };
		await cm.connect({ server: 'second-server', username: 'sa', password: 'pw' });

		assert.strictEqual(duringClose, 'No active connection',
			'the request did not reach the pool that was closing');
		assert.strictEqual(cm.getServerName(), 'second-server');
	});

	test('a request that starts while the pool is disposed does not reach it', async () => {
		const cm = manager();
		let duringClose = null;
		cm._activeConnection = closingPool(async () => {
			try {
				await cm.executeQuery('SELECT 1');
				duringClose = 'the request was sent to the pool that was closing';
			} catch (error) {
				duringClose = error.message;
			}
		});

		await cm.dispose();

		assert.strictEqual(duringClose, 'No active connection',
			'the request did not reach the pool that was closing');
		assert.strictEqual(cm.isConnected(), false);
	});

	test('the "Connection is closing" message is a lost connection', () => {
		assert.strictEqual(isConnectionLostMessage('Connection is closing'), true);
		assert.strictEqual(isConnectionLostMessage('Failed to get objects: Connection is closing.'), true);
	});
});

// getObjectDefinition swallowed every error: a connection that was gone was
// reported as an object without definition, and the panel never offered to
// reconnect.
suite('audit: a lost connection is reported when a definition is read (L14)', () => {
	function serviceThatFails(error) {
		return new DatabaseService({
			isConnected: () => true,
			executeQueryInDatabase: async () => { throw error; }
		});
	}

	test('the loss of the connection reaches the caller', async () => {
		const service = serviceThatFails(new Error('Connection is closed.'));
		await assert.rejects(() => service.getObjectDefinition('Db', 'dbo.Orders'), /Connection is closed/);
	});

	test('an expired login reaches the caller', async () => {
		const service = serviceThatFails(new Error("Login failed for user 'sa'."));
		await assert.rejects(() => service.getObjectDefinition('Db', 'dbo.Orders'), /Login failed/);
	});

	test('an object whose definition cannot be read simply has none', async () => {
		const error = new Error("Invalid object name 'dbo.Orders'.");
		error.number = 208;
		const service = serviceThatFails(error);
		const { value } = await withSilentErrors(() => service.getObjectDefinition('Db', 'dbo.Orders'));
		assert.strictEqual(value, null, 'the object has no definition');
	});
});

// resetPoolContext waited for a connection of the pool forever: tarn has no
// timeout of its own.
suite('audit: the reset of the context of the pool is bounded in time (L15)', () => {
	let originalTimeout;

	setup(() => {
		originalTimeout = ConnectionManager.RESET_POOL_TIMEOUT_MS;
	});

	teardown(() => {
		ConnectionManager.RESET_POOL_TIMEOUT_MS = originalTimeout;
	});

	test('a pool that cannot hand out a connection does not block the reset forever', async () => {
		ConnectionManager.RESET_POOL_TIMEOUT_MS = 100;
		const cm = manager();
		cm._activeConnection = {
			available: 1,
			config: {}, collation: null,
			acquire: () => new Promise(() => { /* never resolves */ }),
			release: () => {}
		};

		const started = Date.now();
		await assert.rejects(() => cm.resetPoolContext(), /did not hand out a connection/);
		assert.ok(Date.now() - started < 5000, 'the reset failed instead of waiting forever');
	});

	test('the idle connections are still taken and given back', async () => {
		const cm = manager();
		const helper = {
			alive: true,
			nextId: () => 1,
			cancel: () => {},
			request: async message => ({ id: message.id, end: true })
		};
		const pool = new SspiPool({ server: 'srv', requestTimeout: 1000 }, 'unused', () => {}, 'win32');
		pool._helper = helper;
		pool._sessions = [{ id: 1, busy: false, helper }];
		cm._activeConnection = pool;

		await cm.resetPoolContext();

		assert.strictEqual(pool._sessions[0].busy, false, 'the connection is handed back to the pool');
	});
});

// The stdout of the helper had no error handler: an error on it was lost,
suite('audit: the stdout of the Windows authentication helper has an error handler (L16)', () => {
	// A child process that never answers: only its streams matter here.
	function fakeChild() {
		const child = new EventEmitter();
		child.stdout = new PassThrough();
		child.stderr = new PassThrough();
		child.stdin = new PassThrough();
		child.stdin.write = () => { setImmediate(() => child.emit('exit', 0)); return true; };
		return child;
	}

	test('an error on the stdout is logged, not lost', async () => {
		const child = fakeChild();
		const pool = new SspiPool({ server: 'srv', requestTimeout: 1000 }, 'unused', () => child, 'win32');
		pool._startHelper();

		let thrown = null;
		const { written } = await withSilentErrors(() => {
			try {
				child.stdout.emit('error', new Error('the pipe is broken'));
			} catch (error) {
				thrown = error;
			}
		});

		await pool.close();

		assert.strictEqual(thrown, null, 'the error of the stdout does not escape');
		assert.ok(written.some(line => /stdout/.test(line) && /the pipe is broken/.test(line)),
			`the error is logged: ${JSON.stringify(written)}`);
	});
});

// The old cache file was named "<server>_<database>.json": the server "A_B"
// with the database "C" and the server "A" with the database "B_C" landed
// on the same file, and the index of one could be installed for the other.
suite('audit: the legacy index file is only moved to the database it holds (L17)', () => {
	let tempDir;

	setup(async () => {
		tempDir = path.join(os.tmpdir(), `sqlwayfarer-audit-low-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		await fs.mkdir(tempDir, { recursive: true });
	});

	teardown(async () => {
		await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
	});

	function indexOf(database, server) {
		return { database, server, formatVersion: 13, schemaChecksum: 'x', totalObjects: 1, objects: {} };
	}

	test('the index of another database is not installed', async () => {
		const service = new IndexService({ getServerName: () => 'A' }, null);
		service._indexDir = tempDir;

		// The file of the server "A_B" with the database "C" - the same name
		// as the file of the server "A" with the database "B_C".
		const legacy = path.join(tempDir, 'A_B_C.json');
		await fs.writeFile(legacy, JSON.stringify(indexOf('C', 'A_B')), 'utf8');

		await service._migrateLegacyIndexFile('B_C', 'A');

		assert.ok(!await exists(path.join(tempDir, 'A', 'B_C.json')),
			'the index of another database is not installed');
		assert.ok(await exists(legacy), 'the file stays where it is');
	});

	test('the index of the database is moved to its new place', async () => {
		const service = new IndexService({ getServerName: () => 'A_B' }, null);
		service._indexDir = tempDir;

		const legacy = path.join(tempDir, 'A_B_C.json');
		await fs.writeFile(legacy, JSON.stringify(indexOf('C', 'A_B')), 'utf8');

		await service._migrateLegacyIndexFile('C', 'A_B');

		assert.ok(await exists(path.join(tempDir, 'A_B', 'C.json')),
			'the index of the database is migrated');
		assert.ok(!await exists(legacy), 'the old file is gone');
	});
});

// cleanTableKey removed the double quotes of the name as well as the ones
// that delimit it: the key of the parser was not the key of the index for a
// name that holds a quote.
suite('audit: the key of a name that holds a quote (L18)', () => {
	test('the quote of the name is kept', () => {
		assert.strictEqual(cleanTableKey('"my""table"'), 'my"table');
	});

	test('the schema and the table keep their own quotes', () => {
		assert.strictEqual(cleanTableKey('"dbo"."my""table"'), 'dbo.my"table');
	});

	test('the ordinary names are unchanged', () => {
		assert.strictEqual(cleanTableKey('"dbo"."Users"'), 'dbo.users');
		assert.strictEqual(cleanTableKey('[dbo].[Users]'), 'dbo.users');
		assert.strictEqual(cleanTableKey('dbo.Users'), 'dbo.users');
	});
});

// "GO 0" ran the batch once (the count was clamped to 1): the batch the user
// had turned off was executed.
suite('audit: a batch that the user turned off is not run (L20)', () => {
	test('"GO 0" does not run the batch', () => {
		const batches = splitBatches('SELECT 1\nGO 0\nSELECT 2');
		assert.strictEqual(batches.length, 1, 'the batch that was turned off is not there');
		assert.strictEqual(batches[0].sql.trim(), 'SELECT 2');
	});

	test('a negative count does not run the batch either', () => {
		assert.strictEqual(splitBatches('SELECT 1\nGO -1').length, 0);
	});

	test('"GO 3" still runs the batch three times', () => {
		const batches = splitBatches('SELECT 1\nGO 3');
		assert.strictEqual(batches.length, 1);
		assert.strictEqual(batches[0].repeat, 3);
	});
});
