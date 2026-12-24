'use strict';

const { serverForDriver, parseServerAddress } = require('./serverAddress');

// The port the driver uses when the connection names none: the mssql driver
// falls back on 1433 (node_modules/mssql/lib/base/connection-pool.js).
const DEFAULT_PORT = 1433;

// Stable key for "the same connection", used to refuse opening it in two
// tabs at once and to scope per-connection state (query history, drafts).
// Deliberately server+port+login only, not the database: switching database
// doesn't open a new physical connection (see ConnectionManager), so two
// tabs differing only by starting database are still the same connection.
// Works the same whether the connection was saved or typed ad-hoc - both
// end up as a plain {server, port, username} shaped object by the time this
// runs (a saved connection's stored config, or the raw form input).
function connectionIdentity(config) {
    const server = (config && config.server || '').trim().toLowerCase();
    if (!server) return null;
    const port = config.port ? String(config.port).trim() : 'default';
    return `${server}:${port}:${connectionUser(config)}`;
}

// The same connection, seen as the server it reaches: the address the driver
// resolves and the port it will really use. Two spellings of the same target
// ('.' and 'localhost', no port and 1433) give the same key, so a second tab
// is refused instead of opening a second pool on the same server.
//
// The key the stored state uses (connectionIdentity) is left alone: it names
// what the user saved, and changing it would orphan the query history and the
// drafts of every connection saved without a port.
function connectionTarget(config) {
    const address = parseServerAddress((config && config.server) || '');
    const server = serverForDriver(address.server || (config && config.server) || '').trim().toLowerCase();
    if (!server) return null;
    const port = address.port || (config.port ? String(config.port).trim() : String(DEFAULT_PORT));
    return `${server}:${port}:${connectionUser(config)}`;
}

// Who signs in, as the key names it.
function connectionUser(config) {
    if (config.authType === 'entra') return '(entra)';
    if (config.authType === 'windows') return '(windows auth)';
    return (config.username || '').trim().toLowerCase() || '(windows auth)';
}

module.exports = { connectionIdentity, connectionTarget, DEFAULT_PORT };
