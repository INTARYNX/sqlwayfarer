'use strict';

const sql = require('mssql');
const { bracketIdentifier } = require('./sqlIdentifier');
const { explainPermission } = require('./permissionErrors');
const { EntraTokenSource } = require('./entraToken');
const { SspiPool } = require('./SspiPool');
const { serverForDriver, parseServerAddress } = require('./serverAddress');
const { parseConnectionString, certificateDefaults } = require('./connectionString');
const { POOL_MAX } = require('./poolLimits');
const { readExactValues } = require('./exactValues');

readExactValues();

// "Lock request time out period exceeded."
const LOCK_TIMEOUT_ERROR = 1222;

class ConnectionManager {
    // How long the reset of the context of the pool may wait for a connection
    // of the pool: tarn has no timeout of its own, so an exhausted pool would
    // be waited for forever.
    static RESET_POOL_TIMEOUT_MS = 5000;
    // How long a screen waits for a lock (see executeQuery()). The queries of the editor wait like
    // the ones of any program.
    static LOCK_TIMEOUT_MS = 10000;

    // tokenFetcher: see entraToken.js. Without one, Entra ID connections are
    // refused with a clear message instead of failing obscurely.
    // sspiHelperPath: SqlWayfarerSspi.exe, which carries the Windows
    // integrated authentication (see SspiPool.js).
    constructor(connectionStorage, tokenFetcher = null, sspiHelperPath = null) {
        this._connectionStorage = connectionStorage;
        this._tokenFetcher = tokenFetcher;
        this._sspiHelperPath = sspiHelperPath;
        // Token source of each config built for an Entra ID connection, so
        // connect() can keep the token of the live connection fresh.
        this._tokenSources = new WeakMap();
        // For each pool, how to give back the connections that are held out of
        // it (see acquireConnection() and _closePool()).
        this._held = new WeakMap();
        this._activeTokenSource = null;
        this._activeConnection = null;
        this._activeConfig = null;
        // Survives disconnect (unlike _activeConfig, cleared on dispose) so
        // getServerName() stays correct for whoever's mid-reconnect instead of
        // falling back to 'unknown' - see IndexService._getIndexFilePath, which
        // keys the on-disk cache by server name.
        this._lastKnownServer = null;
        // Two numbers that order the connection attempts:
        //  - the ticket: every request for a connection gets one. When two of
        //    them are in flight (the user clicks another server before the
        //    first one answered), the LAST request wins, not the last to
        //    answer - otherwise the tab ends up on a server the user left.
        //  - the generation: bumped by dispose(). A connection that was still
        //    opening when the panel was closed (or was reset for a reconnect)
        //    opens nothing at all.
        this._connectTicket = 0;
        this._activeTicket = 0;
        this._generation = 0;
    }

    // Native mssql config object instead of a hand-concatenated connection
    // string - a password containing ';' or '=' would otherwise inject
    // connection parameters.
    async buildConnectionConfig(connectionConfig) {
        const effective = ConnectionManager.effectiveConnectionConfig(connectionConfig);
        const isEntra = effective.authType === 'entra';
        const isWindows = effective.authType === 'windows';
        let password = effective.password;
        if (!isEntra && !isWindows && !password && effective.name) {
            password = await this._connectionStorage.getConnectionPassword(effective.name);
            if (effective.isLoadedConnection && !password) {
                throw new Error('Password not found in secure storage');
            }
        }

        // The language, the date format and the first day of the week of the login stay: the driver would
        // force us_english, where '05/10/2025' is another day than in SSMS and in the application.
        const options = { language: null, dateFormat: null, datefirst: null };
        if (effective.encrypt !== undefined) options.encrypt = effective.encrypt;
        if (effective.trustServerCertificate !== undefined) options.trustServerCertificate = effective.trustServerCertificate;

        // The 15s mssql/tedious default kills the long queries (indexing a
        // large database). A query of the editor has its own limit
        // (sqlwayfarer.query.timeout, see QueryHandlers).
        const config = { server: effective.server, options, requestTimeout: 300000, pool: { max: POOL_MAX } };
        // The Windows helper (SqlClient) takes SSMS's own forms of the address; the Node driver needs real host names.
        if (effective.authType !== 'windows') {
            // "host,1433" and "tcp:host" are how SSMS writes an address: the port in it wins, it was typed with it.
            const address = parseServerAddress(effective.server);
            config.server = serverForDriver(address.server || effective.server);
            if (address.port) config.port = Number(address.port);
        }
        if (effective.port && !config.port) config.port = Number(effective.port);
        if (effective.database) config.database = effective.database;
        if (isEntra) {
            await this._applyEntraAuthentication(config, options);
        } else if (isWindows) {
            // The OS token is used: no login, no password.
            config.integratedSecurity = true;
        } else if (effective.username && password) {
            // 'DOMAIN\user' must become { domain, user }: tedious only switches
            // to NTLM (Windows account) when config.domain is set, the way the
            // mssql connection string parser did before the move to the native
            // object.
            const domainUser = /^(.*)\\(.*)$/.exec(effective.username);
            if (domainUser && domainUser[1]) {
                config.domain = domainUser[1];
                config.user = domainUser[2];
            } else {
                config.user = effective.username;
            }
            config.password = password;
        }

        return config;
    }

    // A connection entered as an ADO.NET connection string is parsed into the same fields the form uses.
    static effectiveConnectionConfig(connectionConfig) {
        if (!connectionConfig || !connectionConfig.useConnectionString) return connectionConfig;
        const parsed = parseConnectionString(connectionConfig.connectionString || connectionConfig.server || '');
        const merged = { ...connectionConfig, ...parsed };
        // Values explicitly stored alongside the string win only when the string does not give them.
        if (parsed.server === undefined) merged.server = connectionConfig.server || '';
        if (parsed.port === undefined && connectionConfig.port) merged.port = connectionConfig.port;
        if (parsed.database === undefined) merged.database = connectionConfig.database || '';
        if (parsed.username === undefined) merged.username = connectionConfig.username || '';
        if (parsed.password === undefined) merged.password = connectionConfig.password || '';
        // What the string says about the certificate wins. What it does not
        // say is the default of the extension - encrypted, with the
        // certificate trusted - the same one the form applies, unless the
        // saved connection states it.
        const defaults = certificateDefaults(merged.server);
        if (parsed.encrypt === undefined) merged.encrypt = connectionConfig.encrypt !== undefined ? connectionConfig.encrypt : defaults.encrypt;
        if (parsed.trustServerCertificate === undefined) merged.trustServerCertificate = connectionConfig.trustServerCertificate !== undefined ? connectionConfig.trustServerCertificate : defaults.trustServerCertificate;
        return merged;
    }

    // Azure SQL only accepts encrypted connections.
    async _applyEntraAuthentication(config, options) {
        if (!this._tokenFetcher) throw new Error('Microsoft Entra ID sign-in is not available in this environment');
        const source = new EntraTokenSource(this._tokenFetcher);
        await source.acquire();
        options.encrypt = true;
        config.authentication = {
            type: 'azure-active-directory-access-token',
            options: { token: source.current }
        };
        this._tokenSources.set(config, source);
    }

    // mssql copies the config when it creates a pool, then opens every new
    // physical connection (idle ones are closed after 30 s) with the token it
    // copied - which has expired an hour later. The pool therefore has to read
    // the token again from its source each time it builds the configuration
    // of a connection. `_config` is mssql's own hook for that, which is why
    // the tests check it against the installed mssql.
    _createEntraPool(config, source) {
        const pool = new sql.ConnectionPool(config);
        const buildConfig = pool._config.bind(pool);
        pool._config = () => {
            const tediousConfig = buildConfig();
            tediousConfig.authentication.options = { token: source.current };
            return tediousConfig;
        };
        return pool;
    }

    async _openPool(config) {
        if (config.integratedSecurity) {
            if (!this._sspiHelperPath) throw new Error('Windows authentication is not available in this environment');
            return new SspiPool(config, this._sspiHelperPath).connect();
        }
        const source = this._tokenSources.get(config);
        // Its own pool: sql.connect() would share mssql's one global pool between every connection.
        const pool = source ? this._createEntraPool(config, source) : new sql.ConnectionPool(config);
        const reasons = [];
        pool.config.beforeConnect = connection => connection.on('errorMessage', token => reasons.push(token));
        try {
            return await pool.connect();
        } catch (error) {
            throw ConnectionManager._explainLogin(error, reasons, config);
        }
    }

    // A database that does not exist or cannot be opened ends as "Login failed for user", the last
    // of the two errors of the server: the first one is the reason. A port nobody listens on ends as
    // "Could not connect (sequence)", which is a word of the driver.
    static _explainLogin(error, reasons, config) {
        const reason = reasons.find(token => token.number !== 18456 && token.class > 10);
        if (error.code === 'ELOGIN' && reason) error.message = `${reason.message} ${error.message}`;
        else if (/Could not connect \(sequence\)/.test(error.message)) error.message = `Nothing answers at ${config.server}${config.port ? `, port ${config.port}` : ''}: check the name, the port, the firewall, and that TCP/IP is enabled for this instance.`;
        return error;
    }

    // Starts renewing the token of the connection that just became the active
    // one, and stops renewing the one it replaces.
    _adoptTokenSource(config) {
        if (this._activeTokenSource) this._activeTokenSource.stop();
        this._activeTokenSource = this._tokenSources.get(config) || null;
        if (this._activeTokenSource) this._activeTokenSource.start();
    }

    // The live connection as a tool written for SqlClient takes it (SqlPackage): a connection
    // string on `database`, and the token of an Entra ID account beside it.
    async clientConnection(database) {
        if (!this._activeConfig) throw new Error('No active database connection');
        const config = ConnectionManager.effectiveConnectionConfig(this._activeConfig);
        const server = config.port && !String(config.server).includes(',') ? `${config.server},${config.port}` : config.server;
        const values = { 'Data Source': server, 'Initial Catalog': database, 'Application Name': 'SQL Wayfarer' };
        let accessToken = null;
        if (config.authType === 'entra') {
            accessToken = this._activeTokenSource && this._activeTokenSource.current;
            if (!accessToken) throw new Error('The Microsoft Entra ID sign-in of this connection is over: connect again.');
        } else if (config.authType === 'windows') {
            values['Integrated Security'] = 'True';
        } else {
            if (/\\/.test(config.username || '')) throw new Error('SqlPackage cannot sign in with the name and the password of a Windows account: use Windows authentication, or a SQL login.');
            values['User ID'] = config.username || '';
            values.Password = config.password || (config.name && await this._connectionStorage.getConnectionPassword(config.name)) || '';
        }
        // Encrypted unless the connection says otherwise, as the driver of the extension does.
        values.Encrypt = config.encrypt === false && !accessToken ? 'False' : 'True';
        values['Trust Server Certificate'] = config.trustServerCertificate ? 'True' : 'False';
        const quoted = value => `'${String(value).replace(/'/g, "''")}'`;
        return { connectionString: Object.entries(values).map(([key, value]) => `${key}=${quoted(value)}`).join(';'), accessToken };
    }

    async testConnection(connectionConfig) {
        const conn = await this._openPool(await this.buildConnectionConfig(connectionConfig));
        await conn.close();
    }

    async connect(connectionConfig) {
        // Connect the new one first - if it fails (bad password, unreachable
        // server), the old connection stays usable instead of leaving the
        // extension with none at all.
        const ticket = ++this._connectTicket;
        const generation = this._generation;
        const poolConfig = await this.buildConnectionConfig(connectionConfig);
        const newConnection = await this._openPool(poolConfig);

        // The panel was closed (or the connection was reset for a reconnect)
        // while this pool was opening: it is of no use to anyone any more.
        if (generation !== this._generation) {
            await newConnection.close().catch(() => { /* already gone */ });
            return;
        }

        // A newer connection already took over: this one is not the one the
        // user asked for last, so it is closed. A newer one that FAILED is a
        // different matter - this connection is then still the best the user
        // has, and it stays.
        if (this._activeTicket > ticket) {
            await newConnection.close().catch(() => { /* already gone */ });
            return;
        }

        // The pool that is replaced is detached before it is closed: a
        // request that starts while it is closing would be sent to a pool that
        // is going away, and the driver answers "Connection is closing".
        const previous = this._activeConnection;
        if (previous) {
            this._activeConnection = null;
            await this._closePool(previous).catch(() => { /* already gone */ });
        }
        this._activeConnection = newConnection;
        this._activeConfig = connectionConfig;
        this._activeTicket = ticket;
        this._adoptTokenSource(poolConfig);
        this._lastKnownServer = connectionConfig.server;
    }

    async connectWithSaved(connectionName) {
        const savedConnection = this._connectionStorage.getConnection(connectionName);
        if (!savedConnection) throw new Error(`Connection '${connectionName}' not found`);

        // An Entra ID or Windows connection has no password: the sign-in is the secret.
        if (savedConnection.authType === 'entra' || savedConnection.authType === 'windows') {
            await this.connect({ ...savedConnection, isLoadedConnection: true });
            return;
        }

        const password = await this._connectionStorage.getConnectionPassword(connectionName);
        if (!password) throw new Error(`Password not found for connection '${connectionName}'`);

        await this.connect({ ...savedConnection, password, isLoadedConnection: true });
    }

    isConnected() {
        return this._activeConnection !== null;
    }

    getServerName() {
        return this._activeConfig?.server || this._lastKnownServer || 'unknown';
    }

    // Expose a raw request so callers can stream results or cancel a long query.
    createRequest() {
        if (!this._activeConnection) throw new Error('No active connection');
        return this._activeConnection.request();
    }

    // Expose the pool itself for callers that need several requests pinned to
    // the exact same physical connection (e.g. a Transaction), not just any
    // connection the pool happens to hand out per-request.
    getPool() {
        if (!this._activeConnection) throw new Error('No active connection');
        return this._activeConnection;
    }

    // Pins one physical connection out of the pool and returns a factory for
    // Requests bound to it, so a caller running several statements in
    // sequence (e.g. a GO-separated multi-batch script, or SET SHOWPLAN_XML
    // ON/plan/OFF) sees them land on the exact same session - a `USE`, SET
    // option or #temp table from an earlier statement stays visible to a
    // later one, instead of silently vanishing if the pool happened to hand
    // out a different physical connection per request.
    async acquireConnection() {
        const pool = this.getPool();
        if (pool instanceof SspiPool) return pool.acquireSession();
        const connection = await pool.acquire();
        if (!this._held.has(pool)) this._held.set(pool, new Set());
        const held = this._held.get(pool);
        // Given back once only, by the caller or by the closing of the pool.
        const giveBack = () => { if (held.delete(giveBack)) pool.release(connection); };
        held.add(giveBack);
        // Minimal shape sql.Request's parent needs: acquire/release - always
        // hands back this one already-acquired connection instead of letting
        // the pool pick a different one per request - plus the handful of
        // properties mssql's Request reads directly off the parent outside
        // the acquire callback (this.stream/arrayRowMode via parent.config, a
        // parent.connected guard, parent.collation for parameterized queries).
        const pinned = {
            config: pool.config,
            connected: true,
            collation: pool.collation,
            acquire: (requester, cb) => cb(null, connection, pool.config),
            release: () => {}
        };
        // A plain SQL batch (not sp_executesql): a script that leaves a
        // transaction open is not reported as an error, and SET options such
        // as SHOWPLAN keep working.
        const batch = text => new sql.Request(pinned).batch(text);
        // A connection whose session state is not known any more - it may
        // still be in plan-only mode - is put back in a known state before the
        // pool hands it to someone else. The reset is best effort: a
        // connection that cannot be reset is closed, because a closed
        // connection fails loudly instead of answering with a plan.
        let trusted = true;
        const retire = async () => {
            if (trusted) return;
            try {
                await connection.createRequest().batch('SET SHOWPLAN_XML OFF');
            } catch {
                try { if (typeof connection.close === 'function') connection.close(); } catch { /* already gone */ }
            }
        };
        return {
            // overrides: { requestTimeout }, 0 for no limit.
            createRequest: overrides => new sql.Request(pinned, overrides),
            transactionCount: async () => (await batch('SELECT @@TRANCOUNT AS n')).recordset[0].n,
            endTransaction: action => batch(action === 'commit'
                ? 'WHILE @@TRANCOUNT > 0 COMMIT TRANSACTION'
                : 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION'),
            release: giveBack,
            // Closes the connection for good: the pool drops it instead of
            // handing its session state to someone else.
            discard: () => {
                try { connection.close(); } finally { giveBack(); }
            },
            // The session tells the connection it cannot be trusted any more.
            markUntrusted: () => { trusted = false; },
            // And the connection is put back in a known state before it goes
            // back to the pool.
            retire: async () => { await retire(); giveBack(); }
        };
    }

    // The driver's close() waits for every connection held out of the pool, and
    // the query tabs hold theirs for as long as they live: they are taken back
    // first, or closing (and so reconnecting) would never end.
    async _closePool(pool) {
        for (const giveBack of [...(this._held.get(pool) || [])]) giveBack();
        await pool.close();
    }

    // Puts the idle connections of the pool back in master. A pooled connection
    // that answered a query in a database stays in it, and a session in a database
    // is enough to keep it from being dropped (a snapshot that was browsed, say).
    async resetPoolContext() {
        const pool = this._activeConnection;
        if (!pool) return;
        const idle = pool instanceof SspiPool ? pool.idleCount() : pool.available;
        const taken = [];
        // The whole reset is bounded in time: tarn waits for a connection of an
        // exhausted pool forever, and the caller (the drop of a snapshot) must
        // not wait forever either.
        const deadline = Date.now() + ConnectionManager.RESET_POOL_TIMEOUT_MS;
        try {
            // (A connection that cannot be had now, with the pool full, is not waited for.)
            for (let i = 0; i < idle; i++) {
                try {
                    taken.push(await this._acquireConnectionWithin(deadline));
                } catch (error) {
                    // The pool did not hand out a connection in time: the reset
                    // fails with a clear message instead of waiting any longer.
                    if (error && error.code === 'POOL_ACQUIRE_TIMEOUT') throw error;
                    break;
                }
            }
            for (const connection of taken) {
                try { await connection.createRequest().batch('USE [master]'); } catch { /* the connection is gone, or USE is not allowed here */ }
            }
        } finally {
            for (const connection of taken) connection.release();
        }
    }

    // A connection of the pool, before the deadline of the reset of the context
    // of the pool. A connection that arrives after the deadline is handed back
    // to the pool right away: it must not stay out of it.
    async _acquireConnectionWithin(deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw ConnectionManager._poolAcquireTimeout();
        let timer;
        let expired = false;
        const pending = this.acquireConnection();
        const timeout = new Promise((resolve, reject) => {
            timer = setTimeout(() => {
                expired = true;
                reject(ConnectionManager._poolAcquireTimeout());
            }, remaining);
        });
        pending.then(connection => {
            if (expired) { try { connection.release(); } catch { /* already gone */ } }
        }, () => { /* the acquire failed on its own */ });
        try {
            return await Promise.race([pending, timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    // The error of a pool that did not hand out a connection in time.
    static _poolAcquireTimeout() {
        const error = new Error(`The connection pool did not hand out a connection within ${ConnectionManager.RESET_POOL_TIMEOUT_MS} ms: the context of the pool could not be reset.`);
        error.code = 'POOL_ACQUIRE_TIMEOUT';
        return error;
    }

    async executeQuery(query, params = null) {
        if (!this._activeConnection) throw new Error('No active connection');
        const request = this._activeConnection.request();
        if (params) {
            for (const [name, value] of Object.entries(params)) {
                request.input(name, value);
            }
        }
        // The screens read the catalog: one table being altered in an open transaction stops them all.
        // Like the Object Explorer of SSMS, they give up after ten seconds and say why. (Not before a
        // CREATE, which may have to be the first of its batch.)
        const bounded = /^\s*(?:create|alter)\b/i.test(query) ? query : `SET LOCK_TIMEOUT ${ConnectionManager.LOCK_TIMEOUT_MS}; ${query}`;
        try {
            return await request.query(bounded);
        } catch (error) {
            if (error && error.number === LOCK_TIMEOUT_ERROR) {
                error.message = 'Another session holds a lock on what has to be read here, probably a change of a table in a transaction that is still open. Try again once it is done; Management > Blocking says who it is.';
            }
            throw explainPermission(error);
        }
    }

    // Centralises the `USE [database];` repeated identically in almost every
    // service, so that no query forgets it and hits the wrong database.
    async executeQueryInDatabase(database, query, params = null) {
        // Doubled ']' to close the bracketed identifier properly when the name
        // contains one.
        return this.executeQuery(`USE ${bracketIdentifier(database)};\n${query}`, params);
    }

    async dispose() {
        // Any connection still opening now belongs to a panel that is gone.
        this._generation++;
        if (this._activeTokenSource) {
            this._activeTokenSource.stop();
            this._activeTokenSource = null;
        }
        if (this._activeConnection) {
            // Detached before the close: while the pool is closing it is not
            // the active one any more, so a request that starts now fails with
            // "No active connection" instead of "Connection is closing".
            const closing = this._activeConnection;
            this._activeConnection = null;
            this._activeConfig = null;
            try { await this._closePool(closing); } catch (error) {
                console.error('Error closing connection during dispose:', error);
            }
        }
    }
}

module.exports = ConnectionManager;
