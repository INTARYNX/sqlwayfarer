/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === ADO.NET / SSMS connection string parsing ==============================
//
// Parses the key=value; form pasted from SSMS, .NET or a connection string
// snippet into the fields the connection form and ConnectionManager use.
// Passwords are moved out of the connection string before it is stored.

const { parseServerAddress } = require('./serverAddress');

const isOdbc = text => /(?:^|;)\s*driver\s*=/i.test(text);

// The "}" that closes the value opened at `open`, when it ends the value; -1 otherwise.
function closingBrace(text, open) {
    for (let i = open + 1; i < text.length; i++) {
        if (text[i] !== '}') continue;
        if (text[i + 1] === '}') { i++; continue; }
        return /^\s*(?:;|$)/.test(text.slice(i + 1)) ? i : -1;
    }
    return -1;
}

function splitSegments(text) {
    const source = String(text || '');
    const segments = [];
    let current = '';
    let quote = null;
    const odbc = isOdbc(source);
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        // ODBC quotes a value with braces: Pwd={a;b}. Only a "}" that is doubled is in the value.
        if (!quote && ch === '{' && /=\s*$/.test(current)) {
            const end = closingBrace(source, i);
            if (end > 0 && (odbc || source.slice(i, end).includes(';'))) {
                current += source.slice(i, end + 1);
                i = end;
                continue;
            }
        }
        if (quote) {
            current += ch;
            if (ch === quote) {
                // A doubled quote inside a quoted value is an escaped quote.
                if (source[i + 1] === quote) { current += source[i + 1]; i++; }
                else quote = null;
            }
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
        } else if (ch === ';') {
            segments.push(current);
            current = '';
        } else {
            current += ch;
        }
    }
    if (current !== '') segments.push(current);
    return segments;
}

function unquote(value, odbc = false) {
    const text = String(value || '').trim();
    if (text.startsWith('{') && text.endsWith('}') && (odbc || text.includes(';'))) return text.slice(1, -1).replace(/}}/g, '}');
    if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
        const q = text[0];
        return text.slice(1, -1).replace(new RegExp(q + q, 'g'), q);
    }
    return text;
}

function normalizeKey(key) {
    return String(key || '').trim().toLowerCase().replace(/[\s_]+/g, '');
}

function parseBool(value) {
    const text = String(value || '').trim().toLowerCase();
    if (['true', 'yes', '1', 'on', 'mandatory', 'sspi'].includes(text)) return true;
    if (['false', 'no', '0', 'off'].includes(text)) return false;
    return undefined;
}

function parseConnectionString(text) {
    const raw = {};
    for (const segment of splitSegments(text)) {
        const eq = segment.indexOf('=');
        if (eq <= 0) continue;
        raw[normalizeKey(segment.slice(0, eq))] = unquote(segment.slice(eq + 1), isOdbc(String(text || '')));
    }
    const result = {};
    const server = raw['server'] !== undefined ? raw['server']
        : raw['datasource'] !== undefined ? raw['datasource']
        : raw['address'] !== undefined ? raw['address']
        : raw['addr'] !== undefined ? raw['addr'] : raw['networkaddress'];
    if (server !== undefined) {
        const parsed = parseServerAddress(server);
        result.server = parsed.server;
        if (parsed.port) result.port = parsed.port;
    }
    const port = raw['port'];
    if (port && /^\d{1,5}$/.test(port)) result.port = port;
    const database = raw['database'] !== undefined ? raw['database'] : raw['initialcatalog'];
    if (database !== undefined) result.database = database;
    const user = raw['userid'] !== undefined ? raw['userid']
        : raw['uid'] !== undefined ? raw['uid']
        : raw['user'] !== undefined ? raw['user'] : raw['username'];
    if (user !== undefined) result.username = user;
    const password = raw['password'] !== undefined ? raw['password'] : raw['pwd'];
    if (password !== undefined) result.password = password;

    const integrated = parseBool(raw['integratedsecurity'] !== undefined ? raw['integratedsecurity'] : raw['trustedconnection']);
    if (integrated === true) result.authType = 'windows';
    else if (integrated === false && result.authType === undefined) result.authType = 'sql';
    const authentication = String(raw['authentication'] || '').trim().toLowerCase();
    if (authentication) {
        if (authentication.includes('integrated')) result.authType = 'windows';
        else if (authentication.includes('password')) result.authType = 'sql';
        else if (authentication.includes('active directory') || authentication.includes('entra')) result.authType = 'entra';
        else if (authentication.includes('sql')) result.authType = 'sql';
    }
    if (!result.authType) result.authType = result.username ? 'sql' : 'windows';

    const encrypt = raw['encrypt'];
    if (encrypt !== undefined) {
        const parsed = parseBool(encrypt);
        if (parsed !== undefined) result.encrypt = parsed;
        else if (String(encrypt).trim().toLowerCase() === 'strict') { result.encrypt = true; result.strict = true; }
    }
    const trust = parseBool(raw['trustservercertificate'] !== undefined ? raw['trustservercertificate'] : raw['trustservercert']);
    if (trust !== undefined) result.trustServerCertificate = trust;
    return result;
}

// === What the extension decides about the certificate ===
//
// A connection that says nothing about the certificate gets the default of
// the extension: encrypted, with the certificate trusted - what the form
// starts with, the way SSMS opens a new connection. An Azure host is the
// exception: its certificate is signed by a public authority, so it is
// validated instead of trusted.

// The Azure SQL hosts (and Azure Synapse), without the instance or port part.
const AZURE_HOST = /\.(?:database\.windows\.net|database\.usgovcloudapi\.net|database\.chinacloudapi\.cn|database\.cloudapi\.de|sql\.azuresynapse\.net)$/i;

function isAzureHost(server) {
    return AZURE_HOST.test(String(server || '').split(/[\\,]/)[0].trim());
}

// The certificate policy of a host: what a connection that says nothing
// about the certificate gets.
function certificateDefaults(server) {
    return { encrypt: true, trustServerCertificate: !isAzureHost(server) };
}

// The same string without the password segment, safe to store in settings.
function removePassword(text) {
    const kept = [];
    for (const segment of splitSegments(text)) {
        const eq = segment.indexOf('=');
        const key = eq > 0 ? normalizeKey(segment.slice(0, eq)) : '';
        if (key === 'password' || key === 'pwd') continue;
        if (segment.trim() !== '') kept.push(segment);
    }
    return kept.map(part => part.trim()).join(';');
}

// The stored/used form of a connection typed as a connection string: its fields
// are filled from the string, the password is taken out of the string (kept in
// secret storage instead) and the remaining string is kept password-free.
function normalizeConnectionConfig(config) {
    if (!config || !config.useConnectionString) return config;
    const raw = config.connectionString || config.server || '';
    const parsed = parseConnectionString(raw);
    return {
        ...config,
        ...parsed,
        connectionString: removePassword(raw),
        server: parsed.server !== undefined ? parsed.server : (config.server || ''),
        database: parsed.database !== undefined ? parsed.database : (config.database || ''),
        username: parsed.username !== undefined ? parsed.username : (config.username || ''),
        password: parsed.password !== undefined ? parsed.password : (config.password || ''),
        encrypt: parsed.encrypt !== undefined ? parsed.encrypt : config.encrypt,
        trustServerCertificate: parsed.trustServerCertificate !== undefined ? parsed.trustServerCertificate : config.trustServerCertificate
    };
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { parseConnectionString, removePassword, normalizeConnectionConfig, splitSegments, isAzureHost, certificateDefaults };
}
