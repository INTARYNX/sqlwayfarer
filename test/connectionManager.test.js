const assert = require('assert');
const sql = require('mssql');
const ConnectionManager = require('../database/ConnectionManager');

function manager(storedPassword = null) {
	return new ConnectionManager({
		getConnectionPassword: async () => storedPassword,
		getConnection: () => null
	});
}

suite('ConnectionManager.buildConnectionConfig', () => {
	test('SQL login: user and password passed through', async () => {
		const config = await manager().buildConnectionConfig({
			server: 'srv', username: 'sa', password: 'pw'
		});
		assert.strictEqual(config.user, 'sa');
		assert.strictEqual(config.password, 'pw');
		assert.strictEqual(config.domain, undefined);
	});

	test('the SSMS forms of the local machine, and a bracketed IPv6, become what the Node driver resolves', async () => {
		const server = async address => (await manager().buildConnectionConfig({ server: address, username: 'sa', password: 'pw' })).server;
		assert.strictEqual(await server('.'), 'localhost');
		assert.strictEqual(await server('(local)'), 'localhost');
		assert.strictEqual(await server('.\\SQLEXPRESS'), 'localhost\\SQLEXPRESS');
		assert.strictEqual(await server('[::1]'), '::1');
		assert.strictEqual(await server('prod-sql'), 'prod-sql');
	});

	test('an address with its port, as SSMS writes it', async () => {
		const build = server => manager().buildConnectionConfig({ name: 'A', server, username: 'sa', password: 'x', port: '1500' });
		for (const text of ['localhost,1433', 'tcp:localhost,1433', 'localhost , 1433']) {
			const config = await build(text);
			assert.deepStrictEqual([config.server, config.port], ['localhost', 1433], text);
		}
		assert.strictEqual((await build('localhost')).port, 1500);
	});

	test('the language of the login is kept: the driver is not allowed to force its own', async () => {
		const { options } = await manager().buildConnectionConfig({ name: 'A', server: 's', username: 'sa', password: 'x' });
		assert.deepStrictEqual([options.language, options.dateFormat, options.datefirst], [null, null, null]);
	});

	test('with the Windows helper the address is left as written (SqlClient understands it)', async () => {
		const config = await manager().buildConnectionConfig({ server: '(local)', authType: 'windows' });
		assert.strictEqual(config.server, '(local)');
	});

	test('Windows login: DOMAIN\\user is split so tedious uses NTLM', async () => {
		const config = await manager().buildConnectionConfig({
			server: 'srv', username: 'CONTOSO\\nicolas', password: 'pw'
		});
		assert.strictEqual(config.domain, 'CONTOSO');
		assert.strictEqual(config.user, 'nicolas');
		assert.strictEqual(config.password, 'pw');
	});

	test('username without domain separator sets no domain', async () => {
		const config = await manager().buildConnectionConfig({
			server: 'srv', username: 'nicolas', password: 'pw'
		});
		assert.strictEqual(config.domain, undefined);
		assert.strictEqual(config.user, 'nicolas');
	});

	test('port is converted to a number', async () => {
		const config = await manager().buildConnectionConfig({
			server: 'srv', port: '1434'
		});
		assert.strictEqual(config.port, 1434);
	});

	test('Windows authentication: no login, no password, no secret lookup', async () => {
		let asked = false;
		const manager = new ConnectionManager({
			getConnectionPassword: async () => { asked = true; return null; },
			getConnection: () => null
		});
		const config = await manager.buildConnectionConfig({
			server: 'srv', authType: 'windows', name: 'saved', isLoadedConnection: true, username: 'stale'
		});
		assert.strictEqual(config.integratedSecurity, true);
		assert.strictEqual(config.user, undefined);
		assert.strictEqual(config.password, undefined);
		assert.strictEqual(asked, false);
	});

	test('Windows authentication needs the helper', async () => {
		await assert.rejects(manager().testConnection({ server: 'srv', authType: 'windows' }), /not available/);
	});

	test('requestTimeout overrides the 15s mssql default', async () => {
		const config = await manager().buildConnectionConfig({ server: 'srv' });
		assert.strictEqual(config.requestTimeout, 300000);
	});

	test('encrypt and trustServerCertificate land in options', async () => {
		const config = await manager().buildConnectionConfig({
			server: 'srv', encrypt: false, trustServerCertificate: true
		});
		assert.strictEqual(config.options.encrypt, false);
		assert.strictEqual(config.options.trustServerCertificate, true);
	});
});

suite('ConnectionManager.buildConnectionConfig (Entra ID)', () => {
	function entraManager(tokens) {
		let i = 0;
		const fetcher = async () => tokens[Math.min(i++, tokens.length - 1)];
		return new ConnectionManager({
			getConnectionPassword: async () => { throw new Error('no password lookup for Entra ID'); },
			getConnection: () => null
		}, fetcher);
	}

	test('uses an access token, no user and no password, and forces encryption', async () => {
		const config = await entraManager(['tok']).buildConnectionConfig({
			server: 'x.database.windows.net', authType: 'entra', encrypt: false, name: 'prod', isLoadedConnection: true
		});
		assert.strictEqual(config.authentication.type, 'azure-active-directory-access-token');
		assert.deepStrictEqual(config.authentication.options, { token: 'tok' });
		assert.strictEqual(config.user, undefined);
		assert.strictEqual(config.password, undefined);
		assert.strictEqual(config.options.encrypt, true);
	});

	test('the pool reads the renewed token each time it builds a connection config', async () => {
		const manager = entraManager(['tok1']);
		const config = await manager.buildConnectionConfig({ server: 'srv', authType: 'entra' });
		const source = manager._tokenSources.get(config);
		const pool = manager._createEntraPool(config, source);
		assert.strictEqual(pool._config().authentication.options.token, 'tok1');
		source._token = 'tok2';
		assert.strictEqual(pool._config().authentication.options.token, 'tok2');
		assert.strictEqual(pool._config().authentication.type, 'azure-active-directory-access-token');
	});

	test('the token of the live connection is renewed in the background until the connection is disposed', async () => {
		const cm = entraManager(['tok']);
		cm._openPool = async () => ({ close: async () => {} });
		await cm.connect({ server: 'srv', authType: 'entra' });
		const source = cm._activeTokenSource;
		assert.ok(source, 'an Entra ID connection keeps its token source');
		assert.ok(source._timer, 'the renewal timer runs');
		await cm.dispose();
		assert.strictEqual(source._timer, null);
	});

	test('without a token fetcher the connection is refused with a clear message', async () => {
		const m = new ConnectionManager({ getConnectionPassword: async () => null, getConnection: () => null });
		await assert.rejects(() => m.buildConnectionConfig({ server: 'srv', authType: 'entra' }), /Entra ID/);
	});

	test('a SQL login is not affected by the Entra ID path', async () => {
		const config = await manager().buildConnectionConfig({ server: 'srv', authType: 'sql', username: 'sa', password: 'pw' });
		assert.strictEqual(config.authentication, undefined);
		assert.strictEqual(config.user, 'sa');
	});
});

suite('ConnectionManager.connect', () => {
	// Each connection is a pool of its own (never mssql's global one): the pool's connect() is what is faked.
	let originalConnect;
	// The fake is given the server of the pool it opens, so a test can make
	// one connection answer before the other.
	const stubConnect = fn => { sql.ConnectionPool.prototype.connect = function () { return fn(this.config && this.config.server); }; };

	setup(() => {
		originalConnect = sql.ConnectionPool.prototype.connect;
	});

	teardown(() => {
		sql.ConnectionPool.prototype.connect = originalConnect;
	});

	test('a failed reconnect leaves the previous connection active instead of none at all', async () => {
		const cm = manager();
		const firstConnection = { close: async () => {} };
		stubConnect(async () => firstConnection);
		await cm.connect({ server: 'first-server', username: 'sa', password: 'pw' });
		assert.strictEqual(cm.getServerName(), 'first-server');

		stubConnect(async () => { throw new Error('ELOGIN: wrong password'); });
		await assert.rejects(() => cm.connect({ server: 'second-server', username: 'sa', password: 'bad' }));

		// The old connection must still be the active one - connect() closes it
		// only after the new one succeeds, never before attempting it.
		assert.strictEqual(cm.isConnected(), true);
		assert.strictEqual(cm.getServerName(), 'first-server');
	});

	test('reconnecting closes the previous connection only after the new one succeeds', async () => {
		const cm = manager();
		let closed = false;
		const firstConnection = { close: async () => { closed = true; } };
		stubConnect(async () => firstConnection);
		await cm.connect({ server: 'first-server' });

		let secondConnectStartedBeforeClose = null;
		stubConnect(async () => {
			secondConnectStartedBeforeClose = !closed;
			return { close: async () => {} };
		});
		await cm.connect({ server: 'second-server' });

		assert.strictEqual(secondConnectStartedBeforeClose, true, 'the new connect() must be attempted before the old one is closed');
		assert.strictEqual(closed, true, 'the old connection is still closed once the new one is up');
		assert.strictEqual(cm.getServerName(), 'second-server');
	});

	test('getServerName survives a disconnect, instead of falling back to "unknown"', async () => {
		const cm = manager();
		stubConnect(async () => ({ close: async () => {} }));
		await cm.connect({ server: 'my-server' });

		await cm.dispose();

		assert.strictEqual(cm.isConnected(), false);
		assert.strictEqual(cm.getServerName(), 'my-server', 'the index cache key must stay stable through a reconnect gap');
	});

	test('two connections in flight: the last one asked for wins, not the last to answer', async () => {
		const cm = manager();
		const closed = [];
		// The first server answers slowly, the second one quickly: the second
		// one is the last request, so it must be the one that stays, even
		// though the first one answers last.
		stubConnect(async server => {
			await new Promise(resolve => setTimeout(resolve, server === 'slow-server' ? 60 : 5));
			return { close: async () => { closed.push(server); } };
		});

		await Promise.all([
			cm.connect({ server: 'slow-server' }),
			cm.connect({ server: 'fast-server' })
		]);

		assert.strictEqual(cm.getServerName(), 'fast-server', 'the last connection asked for is the one that stays');
		assert.ok(closed.includes('slow-server'), 'the connection that lost is closed, not left open');
	});

	test('a newer connection that fails leaves the older one active', async () => {
		const cm = manager();
		stubConnect(async server => {
			if (server === 'bad-server') throw new Error('ELOGIN: wrong password');
			await new Promise(resolve => setTimeout(resolve, 40));
			return { close: async () => {} };
		});

		const slow = cm.connect({ server: 'good-server' });
		const failing = cm.connect({ server: 'bad-server' });

		await assert.rejects(() => failing);
		await slow;

		// The connection that answered is still the best the user has: the
		// failed attempt must not leave the tab with no connection at all.
		assert.strictEqual(cm.isConnected(), true);
		assert.strictEqual(cm.getServerName(), 'good-server');
	});

	test('a connection that opens after the panel was closed is closed at once', async () => {
		const cm = manager();
		let closed = false;
		stubConnect(async () => {
			await new Promise(resolve => setTimeout(resolve, 40));
			return { close: async () => { closed = true; } };
		});

		const connecting = cm.connect({ server: 'my-server' });
		await cm.dispose();
		await connecting;

		assert.strictEqual(closed, true, 'the pool that opened after the panel was closed must not stay open');
		assert.strictEqual(cm.isConnected(), false);
	});
});

suite('ConnectionManager: one pool per connection', () => {
	test('two managers never share a pool, so closing one leaves the other alone', async () => {
		const original = sql.ConnectionPool.prototype.connect;
		const pools = [];
		sql.ConnectionPool.prototype.connect = function () { pools.push(this); return Promise.resolve(this); };
		try {
			const a = manager();
			const b = manager();
			await a.connect({ server: 'one', username: 'sa', password: 'pw' });
			await b.connect({ server: 'two', username: 'sa', password: 'pw' });
			assert.strictEqual(pools.length, 2);
			assert.notStrictEqual(pools[0], pools[1]);
			assert.deepStrictEqual(pools.map(p => p.config.server), ['one', 'two']);
		} finally {
			sql.ConnectionPool.prototype.connect = original;
		}
	});
});

suite('ConnectionManager.acquireConnection', () => {
	// Pins one physical connection for a caller that runs several statements
	// in sequence (GO-separated batches, or SET SHOWPLAN_XML ON/plan/OFF) and
	// needs them all to land on the exact same session.
	test('pins one connection and releases the exact same one back to the pool', async () => {
		const cm = manager();
		const fakeConnection = { id: 'conn-1' };
		let released = null;
		cm._activeConnection = {
			config: { server: 'srv' },
			collation: 'SQL_Latin1_General_CP1_CI_AS',
			acquire: async () => fakeConnection,
			release: (c) => { released = c; }
		};

		const conn = await cm.acquireConnection();
		assert.strictEqual(typeof conn.createRequest, 'function');
		assert.strictEqual(typeof conn.release, 'function');

		conn.release();
		assert.strictEqual(released, fakeConnection, 'release() must hand back the exact connection acquire() returned');
	});

	test('createRequest() can be called multiple times, each sharing the same pinned connection', async () => {
		const cm = manager();
		const fakeConnection = { id: 'conn-1' };
		let acquireCalls = 0;
		cm._activeConnection = {
			config: {}, collation: null,
			acquire: async () => { acquireCalls++; return fakeConnection; },
			release: () => {}
		};

		const conn = await cm.acquireConnection();
		const req1 = conn.createRequest();
		const req2 = conn.createRequest();

		assert.strictEqual(acquireCalls, 1, 'only one physical connection should ever be acquired from the pool');
		assert.ok(req1 && req2 && req1 !== req2, 'each createRequest() call returns its own Request, sharing the one connection');
	});

	test('rejects when there is no active connection', async () => {
		const cm = manager();
		await assert.rejects(() => cm.acquireConnection(), /No active connection/);
	});
});
