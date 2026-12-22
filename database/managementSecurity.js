'use strict';

const { section } = require('./reportHelpers');
const { classificationCandidates } = require('./dataClassification');

// === Security reports of the Management tab =================================
// Orphaned users, where a login has a user, and the encryption (TDE) state.
// Read-only SELECT / catalog queries on the tab's connection. `reports` is the
// ManagementReports instance: it runs the queries.

const SECURITY_REPORTS = new Set(['SEC14', 'SEC16', 'SEC18', 'SEC19']);
const INSTANCE_SECURITY = new Set(['SEC18']);

// Reading the user of a login in every database is one query per database.
const MAX_DATABASES = 200;

function firstLine(message) {
    return String(message || '').split(/\r?\n/)[0];
}

async function run(reports, action, database, p) {
    if (INSTANCE_SECURITY.has(action)) await reports.requireInstance(`Report ${action}`);
    switch (action) {
        case 'SEC14': return orphanedUsers(reports, reports.requireDatabase(database));
        case 'SEC16': return loginMapping(reports, p);
        case 'SEC18': return encryption(reports);
        case 'SEC19': return dataClassification(reports, reports.requireDatabase(database));
        default: throw new Error(`Unknown security report '${action}'.`);
    }
}

// === SEC14 Orphaned users ===================================================

async function orphanedUsers(reports, db) {
    // A user of the database whose SID is that of no login of the server: it cannot connect.
    // Contained users (they authenticate in the database) and the built-in users are not orphans.
    // The name of the login and the name of the user are compared in the
    // collation of the database: the server and the database can have
    // different ones, and the comparison of the two would fail.
    const sql = `SELECT dp.name AS user_name, dp.type_desc, dp.default_schema_name,
       CONVERT(varchar(200), dp.sid, 1) AS sid,
       CONVERT(varchar(19), dp.create_date, 120) AS created,
       (SELECT TOP (1) sp2.name FROM sys.server_principals sp2 WHERE sp2.name COLLATE DATABASE_DEFAULT = dp.name AND sp2.type IN ('S', 'U', 'G')) AS login_with_same_name
FROM sys.database_principals dp
WHERE dp.type IN ('S', 'U', 'G') AND dp.principal_id > 4 AND dp.name NOT LIKE '##%'
  AND dp.authentication_type_desc = 'INSTANCE'
  AND dp.sid IS NOT NULL AND dp.sid <> 0x01
  AND NOT EXISTS (SELECT 1 FROM sys.server_principals sp WHERE sp.sid = dp.sid)
ORDER BY dp.name`;
    const rows = await reports.rows(db, sql);
    return {
        sections: [section('Orphaned users', ['user_name', 'type_desc', 'default_schema_name', 'sid', 'created', 'login_with_same_name'], rows)],
        sql,
        note: rows.length
            ? `${rows.length} orphaned user${rows.length === 1 ? '' : 's'}: the login they belonged to is gone, or is another login with the same name (typical after a restore on another server). "Script fix an orphaned user" writes ALTER USER … WITH LOGIN, or the CREATE LOGIN with the same SID.`
            : 'No orphaned user in this database.'
    };
}

// === SEC16 Where a login has a user =========================================

async function loginMapping(reports, p) {
    const login = String(p.loginName == null ? '' : p.loginName).trim();
    if (!login) throw new Error('Login is required.');
    const found = await reports.rows(null, 'SELECT CONVERT(varchar(200), SUSER_SID(@login), 1) AS sid, SUSER_ID(@login) AS principal_id', { login });
    if (!found[0] || !found[0].sid) throw new Error(`The login ${login} does not exist on this server.`);
    const roles = await reports.rows(null, `SELECT r.name AS server_role
FROM sys.server_role_members m
JOIN sys.server_principals r ON r.principal_id = m.role_principal_id
WHERE m.member_principal_id = SUSER_ID(@login)
ORDER BY r.name`, { login });
    const databases = await reports.rows(null, 'SELECT name FROM sys.databases WHERE state = 0 ORDER BY name');
    const userSql = `SELECT DB_NAME() AS database_name, dp.name AS user_name, dp.type_desc, dp.default_schema_name,
       ISNULL(STUFF((SELECT ', ' + r.name FROM sys.database_role_members m
                     JOIN sys.database_principals r ON r.principal_id = m.role_principal_id
                     WHERE m.member_principal_id = dp.principal_id ORDER BY r.name
                     FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, ''), '') AS roles,
       CASE WHEN EXISTS (SELECT 1 FROM sys.database_permissions x WHERE x.grantee_principal_id = dp.principal_id AND x.type = 'CO' AND x.state IN ('G', 'W')) THEN 'YES' ELSE '' END AS can_connect
FROM sys.database_principals dp
WHERE dp.sid = SUSER_SID(@login) AND dp.type IN ('S', 'U', 'G')`;
    const users = [];
    const unreadable = [];
    for (const entry of databases.slice(0, MAX_DATABASES)) {
        try {
            users.push(...await reports.rows(entry.name, userSql, { login }));
        } catch (error) {
            unreadable.push({ database_name: entry.name, reason: firstLine(error.message) });
        }
    }
    return {
        sections: [
            section('Server roles', ['server_role'], roles),
            section('Users in the databases', ['database_name', 'user_name', 'type_desc', 'default_schema_name', 'roles', 'can_connect'], users),
            section('Databases not readable', ['database_name', 'reason'], unreadable)
        ],
        sql: userSql.replace(/@login/g, `N'${login.replace(/'/g, "''")}'`),
        note: `The databases where ${login} has a user, with the database roles of that user. The query to open runs in the current database: run it in each one.`
            + (databases.length > MAX_DATABASES ? ` Only the first ${MAX_DATABASES} databases were read.` : '')
    };
}

// === SEC18 Encryption (TDE) =================================================

async function encryption(reports) {
    const sql = `SELECT d.name AS database_name, d.is_encrypted,
       -- encryption_state_desc only exists since SQL Server 2019
       CASE k.encryption_state WHEN 1 THEN 'UNENCRYPTED' WHEN 2 THEN 'ENCRYPTION_IN_PROGRESS' WHEN 3 THEN 'ENCRYPTED'
            WHEN 4 THEN 'ENCRYPTION_KEY_CHANGE_IN_PROGRESS' WHEN 5 THEN 'DECRYPTION_IN_PROGRESS'
            WHEN 6 THEN 'PROTECTION_CHANGE_IN_PROGRESS' ELSE 'NOT ENCRYPTED' END AS encryption_state,
       k.percent_complete, k.key_algorithm, k.key_length, k.encryptor_type,
       c.name AS certificate_name,
       CONVERT(varchar(19), c.expiry_date, 120) AS certificate_expiry,
       CONVERT(varchar(19), c.pvt_key_last_backup_date, 120) AS private_key_last_backup
FROM sys.databases d
LEFT JOIN sys.dm_database_encryption_keys k ON k.database_id = d.database_id
LEFT JOIN master.sys.certificates c ON c.thumbprint = k.encryptor_thumbprint
ORDER BY CASE WHEN d.is_encrypted = 1 THEN 0 ELSE 1 END, d.name`;
    const rows = await reports.rows(null, sql);
    const encrypted = rows.filter(row => Number(row.is_encrypted) === 1);
    const unsaved = encrypted.filter(row => row.certificate_name && !row.private_key_last_backup);
    return {
        sections: [section('Transparent data encryption', ['database_name', 'is_encrypted', 'encryption_state', 'percent_complete', 'key_algorithm', 'key_length', 'encryptor_type', 'certificate_name', 'certificate_expiry', 'private_key_last_backup'], rows)],
        sql,
        note: `${encrypted.length} encrypted database${encrypted.length === 1 ? '' : 's'}.`
            + (unsaved.length ? ` The certificate of ${unsaved.map(row => row.database_name).join(', ')} has no recorded backup of its private key: without it a backup of the database cannot be restored elsewhere.` : '')
    };
}

// === SEC19 Data classification ==============================================

async function dataClassification(reports, db) {
    const classifiedSql = `SELECT s.name AS schema_name, t.name AS table_name, c.name AS column_name,
       sc.label, sc.information_type, sc.label_id, sc.information_type_id
FROM sys.sensitivity_classifications sc
JOIN sys.tables t ON t.object_id = sc.major_id
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.columns c ON c.object_id = sc.major_id AND c.column_id = sc.minor_id
ORDER BY s.name, t.name, c.name`;
    const columnsSql = `SELECT s.name AS schema_name, t.name AS table_name, c.name AS column_name, ty.name AS data_type
FROM sys.columns c
JOIN sys.tables t ON t.object_id = c.object_id
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.types ty ON ty.user_type_id = c.user_type_id
WHERE t.is_ms_shipped = 0 AND c.is_computed = 0
ORDER BY s.name, t.name, c.column_id`;
    let classified = [];
    let unsupported = '';
    try {
        classified = await reports.rows(db, classifiedSql);
    } catch (error) {
        // sys.sensitivity_classifications only exists on SQL Server 2019+ and Azure SQL Database.
        unsupported = firstLine(error.message);
    }
    const columns = await reports.rows(db, columnsSql);
    const { rows, scripts } = classificationCandidates(columns, classified);
    const note = unsupported
        ? `Data classification is not available on this server: ${unsupported}`
        : `${classified.length} classified column${classified.length === 1 ? '' : 's'}, ${rows.length} unclassified candidate${rows.length === 1 ? '' : 's'} (column names that look like personal data). Click a candidate to open the script that classifies it.`;
    return {
        sections: [
            section('Classified columns', ['schema_name', 'table_name', 'column_name', 'label', 'information_type', 'label_id', 'information_type_id'], classified),
            section('Candidate columns', ['column_path', 'schema_name', 'table_name', 'column_name', 'data_type', 'suggested_label', 'suggested_information_type'], rows)
        ],
        sql: classifiedSql + ';\n' + columnsSql + ';',
        rowLink: { kind: 'openScript', column: 'column_path', scripts },
        note
    };
}

module.exports = { SECURITY_REPORTS, run };
