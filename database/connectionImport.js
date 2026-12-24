/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const { serverForDriver } = require('./serverAddress');
const { DEFAULT_PORT } = require('./connectionIdentity');
const { isAzureHost } = require('./connectionString');

// === Importing connections ===
//
// Turns what a CMS or a registered servers file lists into saved connections,
// and says beforehand which ones are already saved. A CMS lists no login: SSMS
// connects to its servers with the Windows account, so does the import unless
// the entry says otherwise. No password is ever imported.

// A group path: the names joined with '/'. A '/' inside a name would pass for
// a level, so it becomes the look-alike '∕'.
function groupPath(names) {
    return names.map(name => String(name).replace(/\//g, '∕')).join('/');
}

// The name a saved connection gets. Two entries with one name (the same name
// in two groups) are told apart by their group, then by a number.
function uniqueNames(entries) {
    const taken = new Set();
    const counts = new Map();
    for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) || 0) + 1);
    return entries.map(entry => {
        let name = entry.name;
        if (counts.get(entry.name) > 1 && entry.group) name = `${entry.name} (${entry.group})`;
        let candidate = name;
        for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${name} (${n})`;
        taken.add(candidate.toLowerCase());
        return candidate;
    });
}

// The saved-connection shape of an entry.
function toSavedConnection(entry, name) {
    const config = {
        name,
        useConnectionString: false,
        authType: entry.authType || 'windows',
        server: entry.server,
        port: entry.port || '',
        database: entry.database || '',
        username: entry.authType === 'sql' ? entry.username || '' : '',
        // Not said: encrypted, with the certificate trusted - what the form
        // starts with, the way SSMS opens a new connection. An Azure host is
        // the exception: its certificate is signed by a public authority, so
        // it is validated instead of trusted. What the entry says stays as it
        // is.
        encrypt: entry.encrypt !== undefined ? entry.encrypt : true,
        trustServerCertificate: entry.trustServerCertificate !== undefined ? entry.trustServerCertificate : !isAzureHost(entry.server)
    };
    if (entry.group) config.group = entry.group;
    if (entry.description) config.description = entry.description;
    if (entry.production) config.production = true;
    return config;
}

// An entry over a connection of the same name: the server, the port and the
// group are the entry's; what it does not say (login, database, encryption, the
// way of signing in) stays as the user saved it, and so does the password.
function mergeIntoExisting(existing, entry) {
    const merged = Object.assign({}, existing);
    delete merged.password;
    if (entry.group) merged.group = entry.group;
    if (entry.description) merged.description = entry.description;
    if (entry.production !== undefined) merged.production = entry.production;
    if (existing.useConnectionString) return merged;
    merged.server = entry.server;
    merged.port = entry.port || '';
    if (entry.authType) {
        merged.authType = entry.authType;
        merged.username = entry.authType === 'sql' ? entry.username || existing.username || '' : '';
    }
    if (entry.database) merged.database = entry.database;
    if (entry.encrypt !== undefined) merged.encrypt = entry.encrypt;
    if (entry.trustServerCertificate !== undefined) merged.trustServerCertificate = entry.trustServerCertificate;
    return merged;
}

// The same target: the server the driver resolves, the port it will use
// (no port means the default one), the database, the way of signing in, and
// the login when both sides name it - two entries of the same server with
// two different logins are two connections, not one.
const sameTarget = (a, b) => {
    const serverA = serverForDriver(a.server || '').trim().toLowerCase();
    const serverB = serverForDriver(b.server || '').trim().toLowerCase();
    if (serverA !== serverB) return false;
    const portA = String(a.port || '').trim() || String(DEFAULT_PORT);
    const portB = String(b.port || '').trim() || String(DEFAULT_PORT);
    if (portA !== portB) return false;
    if ((a.database || '').toLowerCase() !== (b.database || '').toLowerCase()) return false;
    if ((a.authType || 'sql') !== (b.authType || 'sql')) return false;
    // The login only when both sides name one: an entry that does not say how
    // it signs in matches any login of that server.
    const userA = (a.username || '').trim().toLowerCase();
    const userB = (b.username || '').trim().toLowerCase();
    if (userA && userB && userA !== userB) return false;
    return true;
};

// Each entry with the connection it would save, and whether that is already
// there: `sameName` (it would overwrite) or `sameTarget` (another connection
// already reaches that server the same way).
function planConnectionImport(existing, entries) {
    const names = uniqueNames(entries);
    const byName = new Map(existing.map(c => [c.name.toLowerCase(), c]));
    return entries.map((entry, index) => {
        let config = toSavedConnection(entry, names[index]);
        const sameName = byName.get(config.name.toLowerCase()) || null;
        if (sameName) config = mergeIntoExisting(sameName, entry);
        const twin = existing.find(c => sameTarget(c, config)) || null;
        return { entry, config, sameName: sameName ? sameName.name : null, sameTarget: !sameName && twin ? twin.name : null };
    });
}

module.exports = { planConnectionImport, toSavedConnection, mergeIntoExisting, groupPath, uniqueNames, sameTarget };
