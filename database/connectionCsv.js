/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const { parseServerAddress } = require('./serverAddress');
const { parseDelimited } = require('./csvImport');
const GroupPaths = require('../webview/groupPaths');

// === Registered servers as CSV ===
//
// One line per server, the columns in any order, found by their title. Only the server is
// needed: a file with a single column is a list of servers, with or without a title. A
// column of passwords is never read. What is exported here can be imported again.

// Column -> the titles it is known by, without case, accents, spaces or punctuation.
const COLUMNS = {
    server: ['server', 'servername', 'serveraddress', 'address', 'host', 'hostname', 'instance', 'instancename', 'sqlinstance', 'datasource', 'serveur', 'nomduserveur', 'adresse'],
    name: ['name', 'registeredservername', 'registeredname', 'displayname', 'connectionname', 'connection', 'alias', 'nom', 'libelle'],
    port: ['port', 'tcpport'],
    group: ['group', 'groups', 'servergroup', 'grouppath', 'folder', 'path', 'groupe', 'dossier'],
    database: ['database', 'databasename', 'initialcatalog', 'defaultdatabase', 'db', 'base', 'basededonnees'],
    authentication: ['authentication', 'authenticationtype', 'auth', 'authtype', 'authentification'],
    login: ['login', 'loginname', 'user', 'username', 'userid', 'uid', 'sqllogin', 'utilisateur', 'identifiant'],
    encrypt: ['encrypt', 'encryption', 'encrypted', 'chiffrement'],
    trustServerCertificate: ['trustservercertificate', 'trustcertificate', 'trustcert', 'trust'],
    production: ['production', 'isproduction', 'prod'],
    description: ['description', 'registeredserverdescription', 'comment', 'comments', 'notes', 'commentaire']
};
const PASSWORD_TITLES = ['password', 'pwd', 'motdepasse', 'mdp', 'secret'];
const EXPORTED = ['name', 'server', 'port', 'group', 'database', 'authentication', 'login', 'encrypt', 'trustServerCertificate', 'production', 'description'];

const key = text => String(text || '').normalize('NFD').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
const columnOf = title => Object.keys(COLUMNS).find(column => COLUMNS[column].includes(key(title)));

const TRUE_VALUES = ['true', 'yes', 'y', '1', 'x', 'on', 'oui', 'o', 'vrai', 'mandatory', 'strict'];
const FALSE_VALUES = ['false', 'no', 'n', '0', 'off', 'non', 'faux', 'optional'];
const AUTHENTICATIONS = {
    windows: ['windows', 'windowsauthentication', 'integrated', 'integratedsecurity', 'sspi', 'trusted', 'authentificationwindows'],
    sql: ['sql', 'sqlserver', 'sqlserverauthentication', 'sqllogin', 'sqlpassword', 'login', 'authentificationsqlserver'],
    entra: ['entra', 'entraid', 'microsoftentra', 'microsoftentraid', 'aad', 'azuread', 'azure', 'azureactivedirectory', 'activedirectory', 'activedirectoryinteractive', 'microsoftentramfa']
};

function flag(title, value) {
    if (value === '') return undefined;
    if (TRUE_VALUES.includes(key(value))) return true;
    if (FALSE_VALUES.includes(key(value))) return false;
    throw new Error(`${title}: '${value}' is neither yes nor no`);
}

// A line, as { column: text }, to an entry of the import (see connectionImport.js).
function entryOf(row) {
    const address = parseServerAddress(row.server);
    if (!row.server) throw new Error('no server');
    if (!address.server) throw new Error(`address '${row.server}' cannot be used`);
    const port = row.port || address.port;
    if (port && !(/^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) < 65536)) throw new Error(`port '${port}' is not a port`);

    const entry = {
        name: row.name || row.server,
        server: address.server,
        port,
        database: row.database,
        // Windows people write Production\Europe.
        group: GroupPaths.clean(row.group.replace(/\\/g, '/')),
        description: row.description
    };
    if (row.authentication) {
        entry.authType = Object.keys(AUTHENTICATIONS).find(type => AUTHENTICATIONS[type].includes(key(row.authentication)));
        if (!entry.authType) throw new Error(`authentication '${row.authentication}' is not windows, sql or entra`);
    } else if (row.login) entry.authType = 'sql';
    if (entry.authType === 'sql') entry.username = row.login;
    for (const name of ['encrypt', 'trustServerCertificate', 'production']) {
        const value = flag(name, row[name]);
        if (value !== undefined) entry[name] = value;
    }
    return entry;
}

// { entries, skipped: [{ name, reason }], errors: [message], passwords: whether a column of them was left out }
function parseServersCsv(text) {
    const result = { entries: [], skipped: [], errors: [], passwords: false };
    let { rows } = parseDelimited(text);
    if (rows.length === 0) { result.errors.push('The file is empty.'); return result; }
    // A single column: "host,1433" is a server and its port, not two columns.
    const lines = String(text).replace(/^\uFEFF/, '').split(/\r\n|\r|\n/).map(line => line.trim()).filter(Boolean);
    const list = lines.every(line => /^"?[^,;\t|"]+(?:,\s*\d{1,5})?"?$/.test(line));
    if (list) rows = lines.map(line => [line.replace(/^"|"$/g, '')]);

    let columns = rows[0].map(columnOf);
    let first = 1;
    if (!columns.includes('server')) {
        if (!list || columns.some(Boolean)) {
            result.errors.push(`No column for the server. The first line must hold the titles of the columns: ${EXPORTED.join(', ')} (only server is needed).`);
            return result;
        }
        columns = ['server'];
        first = 0;
    }
    result.passwords = rows[0].some(title => PASSWORD_TITLES.includes(key(title)));
    rows.slice(first).forEach((cells, index) => {
        const row = Object.fromEntries(Object.keys(COLUMNS).map(column => {
            const at = columns.indexOf(column);
            return [column, at < 0 ? '' : String(cells[at] || '').trim()];
        }));
        try {
            result.entries.push(entryOf(row));
        } catch (error) {
            result.skipped.push({ name: row.name || row.server || `line ${index + first + 1}`, reason: error.message });
        }
    });
    if (result.entries.length === 0 && result.skipped.length === 0) result.errors.push('No server in the file: only its titles.');
    return result;
}

const cell = value => /[",;\t\r\n]|^\s|\s$/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
const yesNo = value => value === undefined ? '' : value ? 'yes' : 'no';

function buildServersCsv(connections) {
    const lines = connections.map(c => [
        c.name, c.server || '', c.port ? String(c.port) : '', c.group || '', c.database || '', c.authType || 'sql',
        c.authType === 'windows' || c.authType === 'entra' ? '' : c.username || '',
        yesNo(c.encrypt), yesNo(c.trustServerCertificate), c.production ? 'yes' : '', c.description || ''
    ].map(value => cell(String(value))).join(','));
    // The mark tells Excel the text is UTF-8.
    return '\uFEFF' + [EXPORTED.join(','), ...lines].join('\r\n') + '\r\n';
}

// A file to start from, with one line per way of signing in.
const CSV_TEMPLATE = buildServersCsv([
    { name: 'ERP production', server: 'erp-sql\\PROD', group: 'Production/Europe', database: 'Erp', authType: 'windows', encrypt: true, trustServerCertificate: true, production: true, description: 'The ERP' },
    { name: 'Reporting', server: 'report-sql', port: '14330', group: 'Production', authType: 'sql', username: 'reader', encrypt: true, trustServerCertificate: true },
    { name: 'Azure sales', server: 'contoso.database.windows.net', group: 'Cloud', database: 'Sales', authType: 'entra', encrypt: true, trustServerCertificate: false }
]);

module.exports = { parseServersCsv, buildServersCsv, CSV_TEMPLATE };
