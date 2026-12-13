const assert = require('assert');
const { connectionIdentity, connectionTarget } = require('../database/connectionIdentity');
const { sameTarget } = require('../database/connectionImport');
const { PanelStateStore } = require('../panels/panelState');

// Minimal Memento stand-in for workspaceState.
function makeMemento() {
	const store = new Map();
	return {
		get: (k, d) => (store.has(k) ? store.get(k) : d),
		update: async (k, v) => { store.set(k, v); }
	};
}

suite('the target of a connection', () => {
	test('a connection without a port reaches the default port', () => {
		assert.strictEqual(connectionTarget({ server: 'prod-sql', username: 'sa' }), 'prod-sql:1433:sa');
		assert.strictEqual(connectionTarget({ server: 'prod-sql', port: '1433', username: 'sa' }), 'prod-sql:1433:sa');
		assert.strictEqual(connectionTarget({ server: 'prod-sql', port: '', username: 'sa' }), 'prod-sql:1433:sa');
	});

	test('the local server is the same server, however it is written', () => {
		assert.strictEqual(connectionTarget({ server: '.', username: 'sa' }), connectionTarget({ server: 'localhost', username: 'sa' }));
		assert.strictEqual(connectionTarget({ server: '(local)', username: 'sa' }), connectionTarget({ server: 'localhost', username: 'sa' }));
	});

	test('two servers, two ports and two logins are two targets', () => {
		const base = connectionTarget({ server: 'srv', port: '1433', username: 'sa' });
		assert.notStrictEqual(connectionTarget({ server: 'other', port: '1433', username: 'sa' }), base);
		assert.notStrictEqual(connectionTarget({ server: 'srv', port: '1434', username: 'sa' }), base);
		assert.notStrictEqual(connectionTarget({ server: 'srv', port: '1433', username: 'bob' }), base);
	});

	test('the stored identity still names what the user saved', () => {
		// The state of a connection (panel state, history, drafts) is keyed by
		// the identity: it must not change, or the data of every connection
		// saved without a port would be orphaned.
		assert.strictEqual(connectionIdentity({ server: 'prod-sql', username: 'sa' }), 'prod-sql:default:sa');
		assert.strictEqual(connectionIdentity({ server: 'prod-sql', port: '1433', username: 'sa' }), 'prod-sql:1433:sa');
	});
});

suite('the import plan and the same target', () => {
	test('a connection without a port is the same target as one on the default port', () => {
		assert.strictEqual(sameTarget(
			{ server: 's', port: '', database: 'd', authType: 'sql' },
			{ server: 's', port: '1433', database: 'd', authType: 'sql' }
		), true);
	});

	test('the same server with two logins is not the same target', () => {
		assert.strictEqual(sameTarget(
			{ server: 's', port: '1433', database: 'd', authType: 'sql', username: 'bob' },
			{ server: 's', port: '1433', database: 'd', authType: 'sql', username: 'alice' }
		), false);
	});

	test('the local server is the same server, however it is written', () => {
		assert.strictEqual(sameTarget(
			{ server: '.', port: '', database: 'd', authType: 'windows' },
			{ server: 'localhost', port: '1433', database: 'd', authType: 'windows' }
		), true);
	});

	test('an entry that does not say how it signs in matches any login', () => {
		assert.strictEqual(sameTarget(
			{ server: 's', port: '1433', database: 'd', authType: 'windows' },
			{ server: 's', port: '1433', database: 'd', authType: 'windows', username: 'bob' }
		), true);
	});
});

suite('the panel state is written by every tab of the window', () => {
	test('two tabs saving at the same time do not lose an entry', async () => {
		const workspaceState = makeMemento();
		const first = new PanelStateStore(workspaceState);
		const second = new PanelStateStore(workspaceState);

		await Promise.all([
			first.set('srvA:1433:sa', { database: 'DbA' }),
			second.set('srvB:1433:sa', { database: 'DbB' })
		]);

		assert.deepStrictEqual(first.get('srvA:1433:sa'), { database: 'DbA' });
		assert.deepStrictEqual(second.get('srvB:1433:sa'), { database: 'DbB' });
	});
});
