/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const crypto = require('crypto');
const GroupPaths = require('../webview/groupPaths');

// === Writing a registered servers file (.regsrvr) ===
//
// The file SSMS exports and imports: one document per group and per server, each pointing
// at its parent by path. In a path a name has its '_' and its '/' escaped with a '_'. The
// passwords are not written: SSMS asks for them.

const ROOT = '/RegisteredServersStore/ServerGroup/DatabaseEngineServerGroup';
const NS = 'xmlns:RegisteredServers="http://schemas.microsoft.com/sqlserver/RegisteredServers/2007/08" xmlns:sfc="http://schemas.microsoft.com/sqlserver/sfc/serialization/2007/08" xmlns:sml="http://schemas.serviceml.org/sml/2007/02" xmlns:xs="http://www.w3.org/2001/XMLSchema"';

// The control characters have no place in XML 1.0.
const xml = text => String(text).replace(/[^\t\n\r\u0020-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const realName = name => name.replace(/∕/g, '/');
const inPath = name => realName(name).replace(/[_/]/g, '_$&');
const groupUri = path => ROOT + (path ? path.split('/').map(name => `/ServerGroup/${inPath(name)}`).join('') : '');
const serverUri = connection => `${groupUri(connection.group || '')}/RegisteredServer/${inPath(connection.name)}`;

const reference = uri => `<sfc:Reference sml:ref="true"><sml:Uri>${xml(uri)}</sml:Uri></sfc:Reference>`;
const collection = (name, uris) => uris.length ? `<RegisteredServers:${name}><sfc:Collection>${uris.map(reference).join('')}</sfc:Collection></RegisteredServers:${name}>` : '';
const element = (name, type, value) => value === '' ? '' : `<RegisteredServers:${name} type="${type}">${xml(value)}</RegisteredServers:${name}>`;

function documentOf(uri, kind, content) {
    return `<document><docinfo><aliases><alias>${xml(uri)}</alias></aliases><sfc:version DomainVersion="1" /></docinfo><data><RegisteredServers:${kind} ${NS}>${content}</RegisteredServers:${kind}></data></document>`;
}

const quoted = value => /[;"'=]|^\s|\s$/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

function connectionStringOf(connection) {
    const parts = [`data source=${quoted(addressOf(connection))}`];
    if (connection.database) parts.push(`initial catalog=${quoted(connection.database)}`);
    if (connection.authType === 'windows') parts.push('integrated security=True');
    else if (connection.authType === 'entra') parts.push('authentication="Active Directory Interactive"');
    else if (connection.username) parts.push(`user id=${quoted(connection.username)}`);
    parts.push('pooling=False');
    if (connection.encrypt !== undefined) parts.push(`encrypt=${connection.encrypt ? 'True' : 'False'}`);
    if (connection.trustServerCertificate !== undefined) parts.push(`trustservercertificate=${connection.trustServerCertificate ? 'True' : 'False'}`);
    return parts.join(';');
}

const addressOf = connection => (connection.server || '') + (connection.port ? `,${connection.port}` : '');

// connections: the saved ones. groups: [{ path, description }], those without a server included.
function buildRegisteredServersFile(connections, groups = []) {
    const descriptions = new Map(groups.map(group => [group.path, group.description || '']));
    const paths = new Set(['']);
    for (const path of [...descriptions.keys(), ...connections.map(c => c.group || '')]) GroupPaths.chain(path).forEach(part => paths.add(part));

    const documents = [...paths].map(path => documentOf(groupUri(path), 'ServerGroup',
        collection('RegisteredServers', connections.filter(c => (c.group || '') === path).map(serverUri))
        + collection('ServerGroups', [...paths].filter(other => other && GroupPaths.parent(other) === path).map(groupUri))
        + `<RegisteredServers:Parent>${reference(path ? groupUri(GroupPaths.parent(path)) : '/RegisteredServersStore')}</RegisteredServers:Parent>`
        + element('Name', 'string', path ? realName(GroupPaths.leaf(path)) : 'DatabaseEngineServerGroup')
        + element('Description', 'string', descriptions.get(path) || '')
        + element('ServerType', 'ServerType', 'DatabaseEngine')));
    for (const connection of connections) {
        documents.push(documentOf(serverUri(connection), 'RegisteredServer',
            `<RegisteredServers:Parent>${reference(groupUri(connection.group || ''))}</RegisteredServers:Parent>`
            + element('Name', 'string', realName(connection.name))
            + element('Description', 'string', connection.description || '')
            + element('ServerName', 'string', addressOf(connection))
            + element('ServerType', 'ServerType', 'DatabaseEngine')
            + element('ConnectionStringWithEncryptedPassword', 'string', connectionStringOf(connection))
            + element('CredentialPersistenceType', 'CredentialPersistenceType', 'PersistLoginName')));
    }

    const anything = kind => `<xs:element name="${kind}"><xs:complexType><xs:sequence><xs:any namespace="http://schemas.microsoft.com/sqlserver/RegisteredServers/2007/08" processContents="skip" minOccurs="0" maxOccurs="unbounded" /></xs:sequence></xs:complexType></xs:element>`;
    return `<?xml version="1.0"?>
<model xmlns="http://schemas.serviceml.org/smlif/2007/02">
<identity><name>urn:uuid:${crypto.randomUUID()}</name><baseURI>http://documentcollection/</baseURI></identity>
<xs:bufferSchema xmlns:xs="http://www.w3.org/2001/XMLSchema"><definitions xmlns:sfc="http://schemas.microsoft.com/sqlserver/sfc/serialization/2007/08">
<document><docinfo><aliases><alias>/system/schema/RegisteredServers</alias></aliases><sfc:version DomainVersion="1" /></docinfo>
<data><xs:schema targetNamespace="http://schemas.microsoft.com/sqlserver/RegisteredServers/2007/08" xmlns:sfc="http://schemas.microsoft.com/sqlserver/sfc/serialization/2007/08" xmlns:sml="http://schemas.serviceml.org/sml/2007/02" xmlns:xs="http://www.w3.org/2001/XMLSchema" elementFormDefault="qualified">
${anything('ServerGroup')}${anything('RegisteredServer')}
<RegisteredServers:bufferData xmlns:RegisteredServers="http://schemas.microsoft.com/sqlserver/RegisteredServers/2007/08"><instances xmlns:sfc="http://schemas.microsoft.com/sqlserver/sfc/serialization/2007/08">
${documents.join('\n')}
</instances></RegisteredServers:bufferData></xs:schema></data></document>
</definitions></xs:bufferSchema>
</model>
`;
}

module.exports = { buildRegisteredServersFile };
