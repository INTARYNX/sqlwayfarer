'use strict';

const { id, literal, text, required, optionalInteger, choice, warning, databaseName, fromMaster, yes, lines, splitObjectName, qualifiedObject, qualified, databaseList, options, folderPath } = require('./kit');

// === The security: keys, audits, transfer of logins, row and column rules ===

const PASSWORD_NOTE = '-- Replace <password>: this tool never asks for or stores it. Keep the files and the password away from the server.';
const AES = ['AES_256', 'AES_192', 'AES_128'];

function keyFiles(folder, name) {
    const path = folderPath(required(folder, 'Folder'), name.replace(/[<>:"/\\|?*]/g, '_'));
    return { cer: literal(`${path}.cer`), pvk: literal(`${path}.pvk`), key: literal(`${path}.key`) };
}

function backupCertificate(name, folder) {
    const files = keyFiles(folder, name);
    return `BACKUP CERTIFICATE ${id(name)} TO FILE = ${files.cer}\nWITH PRIVATE KEY (FILE = ${files.pvk}, ENCRYPTION BY PASSWORD = '<password>');`;
}

const LOGINS_SQL = `SELECT sp.name, sp.type, CONVERT(varchar(200), sp.sid, 1) AS sid, sp.default_database_name, sp.default_language_name, sp.is_disabled, l.is_policy_checked, l.is_expiration_checked,
       CONVERT(varchar(600), CAST(LOGINPROPERTY(sp.name, 'PasswordHash') AS varbinary(256)), 1) AS password_hash,
       (SELECT r.name FROM sys.server_role_members m JOIN sys.server_principals r ON r.principal_id = m.role_principal_id WHERE m.member_principal_id = sp.principal_id FOR JSON PATH) AS roles,
       (SELECT p.state_desc, p.permission_name FROM sys.server_permissions p WHERE p.grantee_principal_id = sp.principal_id AND p.class = 100 AND p.permission_name <> 'CONNECT SQL' FOR JSON PATH) AS permissions
FROM sys.server_principals sp LEFT JOIN sys.sql_logins l ON l.principal_id = sp.principal_id
WHERE sp.type IN ('S', 'U', 'G') AND sp.sid <> 0x01 AND sp.name NOT LIKE '##%' AND sp.name NOT LIKE 'NT SERVICE\\%' AND sp.name NOT LIKE 'NT AUTHORITY\\%' AND (LEN(@login) = 0 OR sp.name = @login)
ORDER BY sp.name`;

const PERMISSIONS_SQL = `SELECT p.state_desc, p.permission_name, p.class, COL_NAME(CASE p.class WHEN 1 THEN p.major_id END, NULLIF(p.minor_id, 0)) AS column_name,
       CASE p.class WHEN 1 THEN QUOTENAME(OBJECT_SCHEMA_NAME(p.major_id)) + '.' + QUOTENAME(OBJECT_NAME(p.major_id)) WHEN 3 THEN 'SCHEMA::' + QUOTENAME(SCHEMA_NAME(p.major_id))
            WHEN 4 THEN (SELECT CASE type WHEN 'R' THEN 'ROLE::' WHEN 'A' THEN 'APPLICATION ROLE::' ELSE 'USER::' END + QUOTENAME(name) FROM sys.database_principals WHERE principal_id = p.major_id)
            WHEN 6 THEN (SELECT 'TYPE::' + QUOTENAME(SCHEMA_NAME(schema_id)) + '.' + QUOTENAME(name) FROM sys.types WHERE user_type_id = p.major_id) END AS target, p.class_desc
FROM sys.database_permissions p WHERE p.grantee_principal_id = DATABASE_PRINCIPAL_ID(@name) AND NOT (p.class = 1 AND OBJECT_NAME(p.major_id) IS NULL) ORDER BY p.class, target, p.permission_name`;

function permission(row, principal) {
    const verb = row.state_desc === 'GRANT_WITH_GRANT_OPTION' ? 'GRANT' : row.state_desc;
    return `${verb} ${row.permission_name}${row.column_name ? ` (${id(row.column_name)})` : ''}${row.target ? ` ON ${row.target}` : ''} TO ${principal}${row.state_desc === 'GRANT_WITH_GRANT_OPTION' ? ' WITH GRANT OPTION' : ''};`;
}

const COLUMN_TYPE_SQL = `SELECT TYPE_NAME(c.system_type_id) + CASE WHEN TYPE_NAME(c.system_type_id) IN ('nvarchar', 'nchar') THEN '(' + CASE c.max_length WHEN -1 THEN 'max' ELSE CAST(c.max_length / 2 AS varchar(10)) END + ')'
       WHEN TYPE_NAME(c.system_type_id) IN ('varchar', 'char', 'varbinary', 'binary') THEN '(' + CASE c.max_length WHEN -1 THEN 'max' ELSE CAST(c.max_length AS varchar(10)) END + ')'
       WHEN TYPE_NAME(c.system_type_id) IN ('decimal', 'numeric') THEN '(' + CAST(c.precision AS varchar(10)) + ', ' + CAST(c.scale AS varchar(10)) + ')' ELSE '' END AS data_type
FROM sys.columns c WHERE c.object_id = OBJECT_ID(@table) AND c.name = @column`;

const scripts = {
    SEC21: {
        scope: 'named',
        build(p, database) {
            const db = databaseName(database);
            const mode = choice(p.mode, 'Action', ['ENABLE', 'SUSPEND', 'RESUME', 'NEW_KEY', 'NEW_CERTIFICATE', 'DISABLE'], 'ENABLE');
            if (mode === 'SUSPEND' || mode === 'RESUME') return `-- The scan that encrypts the pages stops, or goes on from where it was (SQL Server 2019 or later).\nALTER DATABASE ${db} SET ENCRYPTION ${mode};`;
            if (mode === 'NEW_KEY') return `-- Every page is encrypted again with the new key.\nUSE ${db};\nGO\nALTER DATABASE ENCRYPTION KEY REGENERATE WITH ALGORITHM = ${choice(p.algorithm, 'Algorithm', AES, 'AES_256')};`;
            if (mode === 'DISABLE') {
                return warning('the data goes back to clear text on the disk. Keep the certificate: the backups made until now need it.', lines(
                    `ALTER DATABASE ${db} SET ENCRYPTION OFF;\nGO`,
                    `WHILE EXISTS (SELECT 1 FROM sys.dm_database_encryption_keys WHERE database_id = DB_ID(${literal(database)}) AND encryption_state <> 1)\n    WAITFOR DELAY '00:00:05';\nGO`,
                    `USE ${db};\nGO\nDROP DATABASE ENCRYPTION KEY;`
                ));
            }
            const name = required(p.certificate, 'Certificate');
            const certificate = lines(
                PASSWORD_NOTE,
                `USE [master];\nGO\nIF NOT EXISTS (SELECT 1 FROM sys.symmetric_keys WHERE name = '##MS_DatabaseMasterKey##')\n    CREATE MASTER KEY ENCRYPTION BY PASSWORD = '<password>';`,
                `IF CERT_ID(${literal(id(name))}) IS NULL\n    CREATE CERTIFICATE ${id(name)} WITH SUBJECT = ${literal(`TDE ${database}`)}, EXPIRY_DATE = '20991231';\nGO`,
                `-- Without this backup, no backup of the database can be restored on another server.\n${backupCertificate(name, p.folder)}\nGO`
            );
            if (mode === 'NEW_CERTIFICATE') return lines(certificate, `USE ${db};\nGO\nALTER DATABASE ENCRYPTION KEY ENCRYPTION BY SERVER CERTIFICATE ${id(name)};`);
            return lines(certificate, `USE ${db};\nGO\nCREATE DATABASE ENCRYPTION KEY WITH ALGORITHM = ${choice(p.algorithm, 'Algorithm', AES, 'AES_256')}\nENCRYPTION BY SERVER CERTIFICATE ${id(name)};\nGO\nALTER DATABASE ${db} SET ENCRYPTION ON;\n-- The report "Encryption (TDE)" follows the scan. tempdb is encrypted too, until the server restarts.`);
        }
    },
    SEC23: {
        scope: 'database',
        build(p) {
            const mode = choice(p.mode, 'Action', ['CREATE', 'BACKUP', 'RESTORE', 'DROP'], 'CREATE');
            const name = required(p.certificate, 'Certificate');
            switch (mode) {
                case 'CREATE': return `-- Protected by the master key of the database: "Master key" creates it.\nCREATE CERTIFICATE ${id(name)}\nWITH SUBJECT = ${literal(text(p.subject) || name)}, EXPIRY_DATE = '${/^\d{8}$/.test(text(p.expiry)) ? p.expiry : '20991231'}';`;
                case 'BACKUP': return `${PASSWORD_NOTE}\n${backupCertificate(name, p.folder)}`;
                case 'RESTORE': {
                    const files = keyFiles(p.folder, name);
                    return `-- The password is the one of the backup of the certificate.\nCREATE CERTIFICATE ${id(name)} FROM FILE = ${files.cer}\nWITH PRIVATE KEY (FILE = ${files.pvk}, DECRYPTION BY PASSWORD = '<password>');`;
                }
                default: return warning('what was encrypted with it, backups included, cannot be read any more without a copy.', `DROP CERTIFICATE ${id(name)};`);
            }
        }
    },
    SEC24: {
        scope: 'database',
        build(p, database) {
            const mode = choice(p.mode, 'Action', ['CREATE', 'BACKUP', 'OPEN', 'REGENERATE', 'BACKUP_SERVICE_KEY'], 'CREATE');
            const files = mode.startsWith('BACKUP') ? keyFiles(p.folder, mode === 'BACKUP' ? `${database}_master` : 'service_master') : null;
            switch (mode) {
                case 'CREATE': return `${PASSWORD_NOTE}\nCREATE MASTER KEY ENCRYPTION BY PASSWORD = '<password>';`;
                case 'BACKUP': return `${PASSWORD_NOTE}\nBACKUP MASTER KEY TO FILE = ${files.key} ENCRYPTION BY PASSWORD = '<password>';`;
                case 'OPEN': return "-- After a restore on another server: its service key protects the master key again.\nOPEN MASTER KEY DECRYPTION BY PASSWORD = '<password>';\nALTER MASTER KEY ADD ENCRYPTION BY SERVICE MASTER KEY;\nCLOSE MASTER KEY;";
                case 'REGENERATE': return warning('every key it protects is decrypted and encrypted again.', `${PASSWORD_NOTE}\nALTER MASTER KEY REGENERATE WITH ENCRYPTION BY PASSWORD = '<password>';`);
                default: return fromMaster(`${PASSWORD_NOTE}\nBACKUP SERVICE MASTER KEY TO FILE = ${files.key} ENCRYPTION BY PASSWORD = '<password>';`);
            }
        }
    },
    SEC25: {
        scope: 'server',
        context: async (reader, _database, p) => ({ logins: await reader.rows(null, LOGINS_SQL, { login: text(p.loginName) }) }),
        build(p, _database, c) {
            const logins = c.logins || [];
            if (!logins.length) throw new Error('No login to transfer.');
            const blocks = logins.map(login => {
                const name = id(login.name);
                const known = `DEFAULT_DATABASE = ${id(login.default_database_name || 'master')}${login.default_language_name ? `, DEFAULT_LANGUAGE = ${id(login.default_language_name)}` : ''}`;
                const create = login.type === 'S'
                    ? (login.password_hash ? `CREATE LOGIN ${name} WITH PASSWORD = ${login.password_hash} HASHED, SID = ${login.sid},\n        ${known}, CHECK_POLICY = ${login.is_policy_checked ? 'ON' : 'OFF'}, CHECK_EXPIRATION = ${login.is_expiration_checked ? 'ON' : 'OFF'};` : null)
                    : `CREATE LOGIN ${name} FROM WINDOWS WITH ${known};`;
                if (!create) return `-- ${login.name.replace(/[\r\n]+/g, ' ')}: the hash of its password cannot be read (CONTROL SERVER is needed).`;
                return lines(
                    `IF SUSER_ID(${literal(login.name)}) IS NULL\n    ${create}`,
                    login.is_disabled && `ALTER LOGIN ${name} DISABLE;`,
                    ...JSON.parse(login.roles || '[]').map(role => `ALTER SERVER ROLE ${id(role.name)} ADD MEMBER ${name};`),
                    ...JSON.parse(login.permissions || '[]').map(row => permission(row, name))
                );
            });
            return `-- To run on the other server. The SID is kept: the users of the restored databases find their login.\n-- Warning: the hashes of the passwords are in this script; do not leave it anywhere.\nUSE [master];\nGO\n${blocks.join('\nGO\n')}`;
        }
    },
    SEC26: {
        scope: 'database',
        context: async (reader, database, p) => ({
            roles: await reader.rows(database, 'SELECT r.name FROM sys.database_role_members m JOIN sys.database_principals r ON r.principal_id = m.role_principal_id WHERE m.member_principal_id = DATABASE_PRINCIPAL_ID(@name) ORDER BY r.name', { name: text(p.principal) }),
            permissions: await reader.rows(database, PERMISSIONS_SQL, { name: text(p.principal) })
        }),
        build(p, _database, c) {
            const source = required(p.principal, 'User or role');
            const target = text(p.newUser) || source;
            const known = (c.permissions || []).filter(row => row.target || row.class === 0);
            const skipped = (c.permissions || []).filter(row => !row.target && row.class !== 0);
            return lines(
                target === source ? `-- The roles and the permissions of ${source.replace(/[\r\n]+/g, ' ')}.` : `-- Gives ${target.replace(/[\r\n]+/g, ' ')} what ${source.replace(/[\r\n]+/g, ' ')} has. It must exist.`,
                (c.roles || []).map(role => `ALTER ROLE ${id(role.name)} ADD MEMBER ${id(target)};`),
                known.map(row => permission(row, id(target))),
                skipped.map(row => `-- Not scripted: ${row.state_desc} ${row.permission_name} (${row.class_desc}).`),
                !(c.roles || []).length && !known.length && '-- Nothing was given directly.'
            );
        }
    },
    SEC28: {
        scope: 'server',
        build(p) {
            const name = id(required(p.auditName, 'Name'));
            const to = choice(p.destination, 'Written to', ['FILE', 'APPLICATION_LOG', 'SECURITY_LOG'], 'FILE');
            const size = optionalInteger(p.maxSizeMb, 'File size', 2, 2097151) || 100;
            const files = optionalInteger(p.files, 'Files kept', 1, 2147483647) || 10;
            return fromMaster(lines(
                p.onFailure === 'SHUTDOWN' && '-- Warning: the server stops when the audit cannot be written.',
                `CREATE SERVER AUDIT ${name}`,
                to === 'FILE' ? `TO FILE (FILEPATH = ${literal(required(p.folder, 'Folder'))}, MAXSIZE = ${size} MB, MAX_ROLLOVER_FILES = ${files})` : `TO ${to}`,
                `WITH (QUEUE_DELAY = 1000, ON_FAILURE = ${choice(p.onFailure, 'When it cannot be written', ['CONTINUE', 'FAIL_OPERATION', 'SHUTDOWN'], 'CONTINUE')})${text(p.filter) ? `\nWHERE ${text(p.filter)}` : ''};`,
                `ALTER SERVER AUDIT ${name} WITH (STATE = ON);`,
                '-- Then "Audit specification" says what is written.'
            ));
        }
    },
    SEC29: {
        scope: 'database',
        build(p) {
            const server = choice(p.level, 'Of', ['SERVER', 'DATABASE'], 'SERVER') === 'SERVER';
            const actions = String(p.actions || '').split(/\r?\n/).map(line => line.trim().replace(/,$/, '')).filter(Boolean);
            if (!actions.length) throw new Error('What is written is required.');
            for (const action of actions) {
                const group = /^\w+_GROUP$/i.test(action);
                if (!group && (server || !/^[A-Z, ]+ ON .+ BY .+$/i.test(action))) throw new Error(`"${action}" must be a group of actions (FAILED_LOGIN_GROUP)${server ? '' : ', or SELECT ON dbo.Orders BY public'}.`);
            }
            const sql = `CREATE ${server ? 'SERVER' : 'DATABASE'} AUDIT SPECIFICATION ${id(required(p.specification, 'Name'))}\nFOR SERVER AUDIT ${id(required(p.audit, 'Audit'))}\n    ${actions.map(action => `ADD (${action})`).join(',\n    ')}\nWITH (STATE = ON);`;
            return server ? fromMaster(sql) : sql;
        }
    },
    SEC30: {
        scope: 'database',
        build(p) {
            const kind = choice(p.kind, 'Kind', ['AUDIT', 'SERVER_SPECIFICATION', 'DATABASE_SPECIFICATION'], 'AUDIT');
            const target = `${{ AUDIT: 'SERVER AUDIT', SERVER_SPECIFICATION: 'SERVER AUDIT SPECIFICATION', DATABASE_SPECIFICATION: 'DATABASE AUDIT SPECIFICATION' }[kind]} ${id(required(p.name, 'Name'))}`;
            const mode = choice(p.mode, 'Action', ['ENABLE', 'DISABLE', 'DROP'], 'ENABLE');
            const sql = mode === 'DROP' ? warning('nothing is written any more; the files stay.', `ALTER ${target} WITH (STATE = OFF);\nDROP ${target};`) : `ALTER ${target} WITH (STATE = ${mode === 'ENABLE' ? 'ON' : 'OFF'});`;
            return kind === 'DATABASE_SPECIFICATION' ? sql : fromMaster(sql);
        }
    },
    SEC32: {
        scope: 'database',
        build(p) {
            const user = `ALTER USER ${id(required(p.userName, 'User'))} WITH`;
            switch (choice(p.option, 'Change', ['DEFAULT_SCHEMA', 'NAME', 'LOGIN', 'PASSWORD'], 'DEFAULT_SCHEMA')) {
                case 'DEFAULT_SCHEMA': return `${user} DEFAULT_SCHEMA = ${id(required(p.value, 'Value'))};`;
                case 'NAME': return `${user} NAME = ${id(required(p.value, 'Value'))};`;
                case 'LOGIN': return `${user} LOGIN = ${id(required(p.value, 'Value'))};`;
                default: return `-- For a user of a contained database. Replace <password>.\n${user} PASSWORD = '<password>';`;
            }
        }
    },
    SEC33: {
        scope: 'server',
        build(p) {
            const mode = choice(p.mode, 'Action', ['CREATE', 'GRANT', 'REVOKE', 'DROP'], 'CREATE');
            const role = id(required(p.roleName, 'Role'));
            if (mode === 'CREATE') return fromMaster(`CREATE SERVER ROLE ${role};`);
            if (mode === 'DROP') return fromMaster(warning('its members must be taken out first.', `DROP SERVER ROLE ${role};`));
            const name = required(p.permission, 'Permission').toUpperCase();
            if (!/^[A-Z][A-Z ]*$/.test(name)) throw new Error('Permission must be a permission name, for example VIEW SERVER STATE.');
            return fromMaster(`${mode} ${name} ${mode === 'GRANT' ? 'TO' : 'FROM'} ${role};`);
        }
    },
    SEC35: {
        scope: 'database',
        build(p) {
            const schema = id(required(p.schemaName, 'Schema'));
            switch (choice(p.mode, 'Action', ['CREATE', 'OWNER', 'DROP'], 'CREATE')) {
                case 'CREATE': return `CREATE SCHEMA ${schema} AUTHORIZATION ${id(text(p.owner) || 'dbo')};`;
                case 'OWNER': return `ALTER AUTHORIZATION ON SCHEMA::${schema} TO ${id(text(p.owner) || 'dbo')};`;
                default: return warning('the schema must be empty.', `DROP SCHEMA IF EXISTS ${schema};`);
            }
        }
    },
    SEC37: {
        scope: 'database',
        context: async (reader, database, p) => (text(p.tableName) ? (await reader.rows(database, COLUMN_TYPE_SQL, { table: qualifiedObject(p.tableName, 'Table name'), column: text(p.columnName) }))[0] || {} : {}),
        build(p, _database, c) {
            const mode = choice(p.mode, 'Action', ['CREATE', 'ENABLE', 'DISABLE', 'DROP'], 'CREATE');
            if (mode !== 'CREATE') {
                const policy = qualifiedObject(p.policy, 'Policy');
                if (mode === 'DROP') return warning('everybody sees every row again.', `DROP SECURITY POLICY ${policy};`);
                return `${mode === 'DISABLE' ? '-- Warning: everybody sees every row while the policy is off.\n' : ''}ALTER SECURITY POLICY ${policy} WITH (STATE = ${mode === 'ENABLE' ? 'ON' : 'OFF'});`;
            }
            const table = splitObjectName(p.tableName, 'Table name');
            const column = id(required(p.columnName, 'Column'));
            const type = c.data_type || 'sysname';
            const session = choice(p.compare, 'The column holds', ['USER_NAME', 'SESSION_CONTEXT'], 'USER_NAME') === 'SESSION_CONTEXT';
            const key = required(p.key || 'Tenant', 'Key');
            const predicate = `${id(table.schema)}.${id(`fn_${table.name}_rows`)}`;
            const full = qualified(table.schema, table.name);
            return lines(
                session && `-- The application says who it is when it connects: EXEC sys.sp_set_session_context @key = ${literal(key)}, @value = ..., @read_only = 1;`,
                `CREATE FUNCTION ${predicate} (@value ${type})\nRETURNS TABLE\nWITH SCHEMABINDING\nAS\nRETURN SELECT 1 AS allowed\n    WHERE @value = ${session ? `CAST(SESSION_CONTEXT(${literal(key)}) AS ${type})` : 'USER_NAME()'}${yes(p.owners) ? "\n       OR IS_MEMBER('db_owner') = 1" : ''};\nGO`,
                `CREATE SECURITY POLICY ${id(table.schema)}.${id(`${table.name}_policy`)}\n    ADD FILTER PREDICATE ${predicate}(${column}) ON ${full}${yes(p.block) ? `,\n    ADD BLOCK PREDICATE ${predicate}(${column}) ON ${full}` : ''}\nWITH (STATE = ON);`
            );
        }
    },
    SEC38: {
        scope: 'database',
        build(p) {
            const mode = choice(p.mode, 'Action', ['ADD', 'DROP', 'GRANT_UNMASK', 'REVOKE_UNMASK'], 'ADD');
            if (mode.endsWith('UNMASK')) return `-- UNMASK shows every masked column of the database.\n${mode === 'GRANT_UNMASK' ? 'GRANT UNMASK TO' : 'REVOKE UNMASK FROM'} ${id(required(p.principal, 'User or role'))};`;
            const target = `ALTER TABLE ${qualifiedObject(p.tableName, 'Table name')} ALTER COLUMN ${id(required(p.columnName, 'Column'))}`;
            if (mode === 'DROP') return `${target} DROP MASKED;`;
            const first = optionalInteger(p.first, 'First', 0, 4000) || 0;
            const last = optionalInteger(p.last, 'Last', 0, 4000) || 0;
            const mask = {
                DEFAULT: () => 'default()', EMAIL: () => 'email()',
                PARTIAL: () => `partial(${first}, "xxxx", ${last})`,
                RANDOM: () => `random(${first}, ${Math.max(first, last)})`
            }[choice(p.mask, 'Mask', ['DEFAULT', 'EMAIL', 'PARTIAL', 'RANDOM'], 'DEFAULT')]();
            return `-- Hides the values from who has not UNMASK. It does not prevent guessing them with a WHERE.\n${target} ADD MASKED WITH (FUNCTION = '${mask}');`;
        }
    },
    SEC40: {
        scope: 'database',
        build(p) {
            const mode = choice(p.mode, 'Action', ['MASTER_KEY', 'COLUMN_KEY', 'DROP_COLUMN_KEY', 'DROP_MASTER_KEY'], 'MASTER_KEY');
            const name = id(required(p.name, 'Name'));
            if (mode === 'DROP_COLUMN_KEY') return warning('no column may use the key any more.', `DROP COLUMN ENCRYPTION KEY ${name};`);
            if (mode === 'DROP_MASTER_KEY') return `DROP COLUMN MASTER KEY ${name};`;
            if (mode === 'MASTER_KEY') return `-- Only says where the key is: the server never sees it.\nCREATE COLUMN MASTER KEY ${name}\nWITH (KEY_STORE_PROVIDER_NAME = ${literal(choice(p.store, 'Store', ['MSSQL_CERTIFICATE_STORE', 'AZURE_KEY_VAULT', 'MSSQL_CNG_STORE', 'MSSQL_CSP_PROVIDER'], 'MSSQL_CERTIFICATE_STORE'))}, KEY_PATH = ${literal(required(p.keyPath, 'Path of the key'))});`;
            const value = text(p.encryptedValue);
            if (value && !/^0x[0-9A-F]+$/i.test(value)) throw new Error('Encrypted value must be hexadecimal, 0x...');
            return `-- The value comes from the client: New-SqlColumnEncryptionKeyEncryptedValue (PowerShell, SqlServer module).\nCREATE COLUMN ENCRYPTION KEY ${name}\nWITH VALUES (COLUMN_MASTER_KEY = ${id(required(p.masterKey, 'Column master key'))}, ALGORITHM = 'RSA_OAEP', ENCRYPTED_VALUE = ${value || '0x00 /* replace by the encrypted value */'});`;
        }
    },
    SEC41: {
        scope: 'database',
        build(p) {
            const role = id(required(p.roleName, 'Application role'));
            switch (choice(p.mode, 'Action', ['CREATE', 'PASSWORD', 'DROP'], 'CREATE')) {
                case 'CREATE': return `-- Replace <password>. The application takes the role with sp_setapprole.\nCREATE APPLICATION ROLE ${role} WITH PASSWORD = '<password>', DEFAULT_SCHEMA = ${id(text(p.defaultSchema) || 'dbo')};`;
                case 'PASSWORD': return `ALTER APPLICATION ROLE ${role} WITH PASSWORD = '<password>';`;
                default: return `DROP APPLICATION ROLE ${role};`;
            }
        }
    },
    SEC42: {
        scope: 'database',
        build(p) {
            const server = choice(p.level, 'Of', ['DATABASE', 'SERVER'], 'DATABASE') === 'SERVER';
            const mode = choice(p.mode, 'Action', ['CREATE', 'ALTER', 'DROP'], 'CREATE');
            const name = `${server ? '' : 'DATABASE SCOPED '}CREDENTIAL ${id(required(p.name, 'Name'))}`;
            const body = mode === 'DROP' ? `DROP ${name};` : lines(
                !server && '-- The database needs a master key ("Master key").',
                `-- Replace <secret>.\n${mode} ${name}\nWITH IDENTITY = ${literal(required(p.identity, 'Identity'))}, SECRET = '<secret>';`
            );
            return server ? fromMaster(body) : body;
        }
    },
    SEC43: {
        scope: 'database',
        build(p) {
            const name = id(required(p.name, 'Name'));
            const symmetric = choice(p.kind, 'Kind', ['SYMMETRIC', 'ASYMMETRIC'], 'SYMMETRIC') === 'SYMMETRIC';
            if (choice(p.mode, 'Action', ['CREATE', 'DROP'], 'CREATE') === 'DROP') return warning('what was encrypted with the key cannot be read any more.', `DROP ${symmetric ? 'SYMMETRIC' : 'ASYMMETRIC'} KEY ${name};`);
            if (!symmetric) return `CREATE ASYMMETRIC KEY ${name} WITH ALGORITHM = ${choice(p.rsa, 'Size', ['RSA_2048', 'RSA_3072', 'RSA_4096'], 'RSA_2048')};`;
            const certificate = id(required(p.certificate, 'Certificate'));
            return lines(
                '-- With KEY_SOURCE and IDENTITY_VALUE the same key can be made again elsewhere: keep them.',
                `CREATE SYMMETRIC KEY ${name} WITH ALGORITHM = ${choice(p.algorithm, 'Algorithm', AES, 'AES_256')}, KEY_SOURCE = '<password>', IDENTITY_VALUE = '<another password>'\nENCRYPTION BY CERTIFICATE ${certificate};\nGO`,
                `-- To use it:\n-- OPEN SYMMETRIC KEY ${name} DECRYPTION BY CERTIFICATE ${certificate};\n-- SELECT EncryptByKey(Key_GUID(${literal(p.name)}), N'text'), CONVERT(nvarchar(100), DecryptByKey(EncryptedColumn)) ...\n-- CLOSE SYMMETRIC KEY ${name};`
            );
        }
    }
};

// === Reports ================================================================

const CERTIFICATES = (from, more) => `SELECT c.name, c.subject, CONVERT(varchar(10), c.expiry_date, 120) AS expires, DATEDIFF(DAY, SYSUTCDATETIME(), c.expiry_date) AS days_left, c.pvt_key_encryption_type_desc AS private_key,
       CONVERT(varchar(19), c.pvt_key_last_backup_date, 120) AS last_backup${more} FROM ${from}.certificates c WHERE c.name NOT LIKE '##%' ORDER BY c.name`;

const reports = {
    SEC22: {
        scope: 'database',
        sections: [
            { title: 'Certificates of the server (master)', columns: 'name subject expires days_left private_key last_backup used_by_tde', sql: CERTIFICATES('master.sys', ", STUFF((SELECT ', ' + DB_NAME(k.database_id) FROM sys.dm_database_encryption_keys k WHERE k.encryptor_thumbprint = c.thumbprint FOR XML PATH('')), 1, 2, '') AS used_by_tde"), optional: true },
            { title: 'Certificates of the database', columns: 'name subject expires days_left private_key last_backup', sql: CERTIFICATES('sys', '') },
            { title: 'Keys of the database', columns: 'name kind algorithm key_length created', sql: `SELECT name, 'SYMMETRIC' AS kind, algorithm_desc AS algorithm, key_length, CONVERT(varchar(19), create_date, 120) AS created FROM sys.symmetric_keys
UNION ALL SELECT name, 'ASYMMETRIC', algorithm_desc, key_length, NULL FROM sys.asymmetric_keys ORDER BY 1` },
            { title: 'Credentials', columns: 'level name identity_name modified', sql: `SELECT 'DATABASE' AS level, name, credential_identity AS identity_name, CONVERT(varchar(19), modify_date, 120) AS modified FROM sys.database_scoped_credentials
UNION ALL SELECT 'SERVER', name COLLATE DATABASE_DEFAULT, credential_identity COLLATE DATABASE_DEFAULT, CONVERT(varchar(19), modify_date, 120) FROM sys.credentials ORDER BY 1, 2`, optional: true }
        ],
        note: sections => (sections[0].rows.some(row => row.used_by_tde && !row.last_backup) ? 'A certificate encrypts a database and was never backed up: without it, no backup of this database can be restored elsewhere.' : null)
    },
    SEC27: {
        scope: 'database',
        sections: [
            { title: 'Audits', columns: 'name status written_to on_failure_desc filter audit_file_path', sql: `SELECT a.name, ISNULL(s.status_desc, 'STOPPED') AS status, a.type_desc AS written_to, a.on_failure_desc, a.predicate AS filter, s.audit_file_path
FROM sys.server_audits a LEFT JOIN sys.dm_server_audit_status s ON s.audit_id = a.audit_id ORDER BY a.name` },
            { title: 'What is written', columns: 'level specification audit is_on action on_object by_principal', sql: `SELECT 'SERVER' AS level, s.name COLLATE DATABASE_DEFAULT AS specification, a.name COLLATE DATABASE_DEFAULT AS audit, s.is_state_enabled AS is_on, d.audit_action_name COLLATE DATABASE_DEFAULT AS action, NULL AS on_object, NULL AS by_principal
FROM sys.server_audit_specifications s LEFT JOIN sys.server_audits a ON a.audit_guid = s.audit_guid JOIN sys.server_audit_specification_details d ON d.server_specification_id = s.server_specification_id
UNION ALL SELECT 'DATABASE', s.name COLLATE DATABASE_DEFAULT, a.name COLLATE DATABASE_DEFAULT, s.is_state_enabled, d.audit_action_name COLLATE DATABASE_DEFAULT, CASE d.class WHEN 1 THEN OBJECT_SCHEMA_NAME(d.major_id) + '.' + OBJECT_NAME(d.major_id) WHEN 3 THEN 'SCHEMA::' + SCHEMA_NAME(d.major_id) END, USER_NAME(NULLIF(d.audited_principal_id, 0))
FROM sys.database_audit_specifications s LEFT JOIN sys.server_audits a ON a.audit_guid = s.audit_guid JOIN sys.database_audit_specification_details d ON d.database_specification_id = s.database_specification_id ORDER BY 1 DESC, 2, 5` }
        ],
        note: sections => (sections[0].rows.length ? null : 'No audit on this server.')
    },
    SEC31: {
        scope: 'server',
        instance: true,
        async run(source, _database, p) {
            const audit = required(p.audit, 'Audit');
            const file = (await source.rows(null, "SELECT f.log_file_path AS folder, CAST(f.audit_guid AS varchar(36)) AS guid FROM sys.server_file_audits f WHERE f.name = @audit", { audit }))[0];
            if (!file) throw new Error('This audit writes to a log of Windows: read it with the event viewer.');
            const top = optionalInteger(p.top, 'Rows', 1, 5000) || 200;
            const hours = optionalInteger(p.hours, 'Last hours', 1, 87600) || 24;
            // The parameter is the whole pattern: one is never mixed with a literal, their collations may differ.
            const search = `%${text(p.search)}%`;
            const columns = 'event_time action_name succeeded login_name database_name object_name statement client_ip application_name';
            const sql = `SELECT TOP (${top}) CONVERT(varchar(23), f.event_time, 121) AS event_time, ISNULL(a.name COLLATE DATABASE_DEFAULT, f.action_id COLLATE DATABASE_DEFAULT) AS action_name, f.succeeded, f.server_principal_name AS login_name, f.database_name,
       NULLIF(f.schema_name + '.' + f.object_name, '.') AS object_name, LEFT(f.statement, 1000) AS statement, f.client_ip, f.application_name
FROM sys.fn_get_audit_file(@pattern, DEFAULT, DEFAULT) f LEFT JOIN (SELECT action_id, MIN(name) AS name FROM sys.dm_audit_actions GROUP BY action_id) a ON a.action_id COLLATE DATABASE_DEFAULT = f.action_id COLLATE DATABASE_DEFAULT
WHERE f.event_time >= DATEADD(HOUR, -${hours}, SYSUTCDATETIME()) AND (LEN(@search) <= 2 OR f.statement LIKE @search OR f.server_principal_name LIKE @search OR f.object_name LIKE @search)
ORDER BY f.event_time DESC, f.sequence_number`;
            const pattern = `${file.folder}*${file.guid}*.sqlaudit`;
            const rows = await source.rows(null, sql, { pattern, search });
            return { sections: [{ title: 'Events (UTC)', columns: columns.split(' '), rows }], sql: sql.replace('@pattern', literal(pattern)).replace(/@search/g, literal(search)), note: rows.length ? null : 'Nothing was written in that time.' };
        }
    },
    SEC34: {
        scope: 'server',
        sections: [
            { title: 'Server permissions', columns: 'grantee type_desc state_desc permission_name on_what grantor', sql: `SELECT g.name AS grantee, g.type_desc, p.state_desc, p.permission_name,
       CASE p.class WHEN 100 THEN 'SERVER' WHEN 101 THEN 'LOGIN::' + SUSER_NAME(p.major_id) WHEN 105 THEN 'ENDPOINT::' + (SELECT name FROM sys.endpoints WHERE endpoint_id = p.major_id) ELSE p.class_desc COLLATE DATABASE_DEFAULT END AS on_what, r.name AS grantor
FROM sys.server_permissions p JOIN sys.server_principals g ON g.principal_id = p.grantee_principal_id JOIN sys.server_principals r ON r.principal_id = p.grantor_principal_id
WHERE p.permission_name <> 'CONNECT SQL' AND g.name NOT LIKE '##%' ORDER BY g.name, p.permission_name` }
        ]
    },
    SEC36: {
        scope: 'database',
        sections: [
            { title: 'Row-level security', columns: 'policy_name is_enabled predicate_type operation table_name predicate', sql: `SELECT OBJECT_SCHEMA_NAME(p.object_id) + '.' + p.name AS policy_name, p.is_enabled, s.predicate_type_desc AS predicate_type, s.operation_desc AS operation,
       OBJECT_SCHEMA_NAME(s.target_object_id) + '.' + OBJECT_NAME(s.target_object_id) AS table_name, s.predicate_definition AS predicate
FROM sys.security_policies p LEFT JOIN sys.security_predicates s ON s.object_id = p.object_id ORDER BY 1, 5` },
            { title: 'Masked columns', columns: 'table_name column_name mask', sql: "SELECT OBJECT_SCHEMA_NAME(object_id) + '.' + OBJECT_NAME(object_id) AS table_name, name AS column_name, masking_function AS mask FROM sys.masked_columns WHERE is_masked = 1 ORDER BY 1, 2" },
            { title: 'Who sees through the masks', columns: 'name type_desc state_desc', sql: "SELECT g.name, g.type_desc, p.state_desc FROM sys.database_permissions p JOIN sys.database_principals g ON g.principal_id = p.grantee_principal_id WHERE p.permission_name = 'UNMASK' ORDER BY g.name" }
        ]
    },
    SEC39: {
        scope: 'database',
        sections: [
            { title: 'Encrypted columns', columns: 'table_name column_name encryption_type algorithm column_key', sql: `SELECT OBJECT_SCHEMA_NAME(c.object_id) + '.' + OBJECT_NAME(c.object_id) AS table_name, c.name AS column_name, c.encryption_type_desc AS encryption_type, c.encryption_algorithm_name AS algorithm, k.name AS column_key
FROM sys.columns c JOIN sys.column_encryption_keys k ON k.column_encryption_key_id = c.column_encryption_key_id ORDER BY 1, 2` },
            { title: 'Keys', columns: 'column_key master_key store key_path', sql: `SELECT k.name AS column_key, m.name AS master_key, m.key_store_provider_name AS store, m.key_path
FROM sys.column_master_keys m LEFT JOIN sys.column_encryption_key_values v ON v.column_master_key_id = m.column_master_key_id LEFT JOIN sys.column_encryption_keys k ON k.column_encryption_key_id = v.column_encryption_key_id ORDER BY 2, 1` }
        ]
    },
    SEC44: {
        scope: 'server',
        instance: true,
        sections: [
            { title: 'Logins to look at', columns: 'login_name problem', sql: `SELECT name AS login_name, problem FROM (
    SELECT name, 'The password is empty' AS problem FROM sys.sql_logins WHERE PWDCOMPARE('', password_hash) = 1
    UNION ALL SELECT name, 'The password is the name' FROM sys.sql_logins WHERE PWDCOMPARE(name, password_hash) = 1
    UNION ALL SELECT name, 'The password policy is not checked' FROM sys.sql_logins WHERE is_policy_checked = 0 AND is_disabled = 0
    UNION ALL SELECT name, 'sa is enabled' FROM sys.sql_logins WHERE sid = 0x01 AND is_disabled = 0
    UNION ALL SELECT name, 'Locked' FROM sys.sql_logins WHERE LOGINPROPERTY(name, 'IsLocked') = 1
    UNION ALL SELECT name, 'The password has expired' FROM sys.sql_logins WHERE LOGINPROPERTY(name, 'IsExpired') = 1
    UNION ALL SELECT p.name, 'Member of sysadmin' FROM sys.server_role_members m JOIN sys.server_principals p ON p.principal_id = m.member_principal_id WHERE m.role_principal_id = SUSER_ID('sysadmin') AND p.is_disabled = 0
    UNION ALL SELECT g.name, 'CONTROL SERVER' FROM sys.server_permissions p JOIN sys.server_principals g ON g.principal_id = p.grantee_principal_id WHERE p.permission_name = 'CONTROL SERVER' AND p.state IN ('G', 'W') AND g.name NOT LIKE '##%'
) x ORDER BY name, problem` },
            { title: 'Databases to look at', columns: 'database_name problem owner', sql: `SELECT d.name AS database_name, x.problem, SUSER_SNAME(d.owner_sid) AS owner FROM sys.databases d
CROSS APPLY (SELECT 'TRUSTWORTHY is on' AS problem WHERE d.is_trustworthy_on = 1 AND d.name <> 'msdb' UNION ALL SELECT 'Ownership chaining between databases' WHERE d.is_db_chaining_on = 1 AND d.database_id > 4 UNION ALL SELECT 'Its owner is not a login any more' WHERE SUSER_SNAME(d.owner_sid) IS NULL) x ORDER BY d.name` },
            { title: 'Options that open the server', columns: 'name value_in_use', sql: "SELECT name, CAST(value_in_use AS int) AS value_in_use FROM sys.configurations WHERE value_in_use = 1 AND name IN ('xp_cmdshell', 'Ole Automation Procedures', 'cross db ownership chaining', 'clr enabled', 'Ad Hoc Distributed Queries', 'remote access', 'external scripts enabled', 'Database Mail XPs', 'contained database authentication') ORDER BY name" },
            { title: 'Authentication', columns: 'mode', sql: "SELECT CASE SERVERPROPERTY('IsIntegratedSecurityOnly') WHEN 1 THEN 'Windows only' ELSE 'SQL Server and Windows' END AS mode" }
        ],
        note: 'What deserves a look, not always a mistake.'
    }
};

const serverList = sql => ({ scope: 'server', read: async reader => options(await reader.rows(null, sql)) });

const lists = {
    certificates: databaseList("SELECT name FROM sys.certificates WHERE name NOT LIKE '##%' ORDER BY name"),
    securityPolicies: databaseList("SELECT OBJECT_SCHEMA_NAME(object_id) + '.' + name AS name FROM sys.security_policies ORDER BY 1"),
    applicationRoles: databaseList("SELECT name FROM sys.database_principals WHERE type = 'A' ORDER BY name"),
    columnMasterKeys: databaseList('SELECT name FROM sys.column_master_keys ORDER BY name'),
    databaseAuditSpecifications: databaseList('SELECT name FROM sys.database_audit_specifications ORDER BY name'),
    serverAudits: serverList('SELECT name FROM sys.server_audits ORDER BY name'),
    serverAuditSpecifications: serverList('SELECT name FROM sys.server_audit_specifications ORDER BY name'),
    customServerRoles: serverList("SELECT name FROM sys.server_principals WHERE type = 'R' AND is_fixed_role = 0 AND name NOT LIKE '##%' AND name <> 'public' ORDER BY name")
};

module.exports = { scripts, reports, lists };
