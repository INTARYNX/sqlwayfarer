'use strict';

const { id, literal, text, required, integer, optionalInteger, choice, warning, databaseName, fromMaster, yes, lines, word, options, splitObjectName, qualifiedObject, folderPath } = require('./kit');

// === The database: filegroups, files, options, change capture ... ===========

const nameOf = path => String(path).slice(Math.max(String(path).lastIndexOf('\\'), String(path).lastIndexOf('/')) + 1);
const fileNamePart = name => name.replace(/[<>:"/\\|?*]/g, '_');
const exclusive = db => `ALTER DATABASE ${db} SET SINGLE_USER WITH ROLLBACK IMMEDIATE;`;

const scripts = {
    B34: {
        scope: 'named',
        build(p, database) {
            const db = databaseName(database);
            const group = id(required(p.fileGroup, 'Filegroup'));
            switch (choice(p.mode, 'Action', ['ADD', 'DEFAULT', 'READ_ONLY', 'READ_WRITE', 'AUTOGROW_ALL', 'AUTOGROW_SINGLE', 'REMOVE'], 'ADD')) {
                case 'ADD': return `ALTER DATABASE ${db} ADD FILEGROUP ${group}${{ ROWS: '', FILESTREAM: ' CONTAINS FILESTREAM', MEMORY_OPTIMIZED: ' CONTAINS MEMORY_OPTIMIZED_DATA' }[choice(p.kind, 'Kind', ['ROWS', 'FILESTREAM', 'MEMORY_OPTIMIZED'], 'ROWS')]};\n-- Then add a file to it.`;
                case 'DEFAULT': return `-- Where the new tables and indexes go.\nALTER DATABASE ${db} MODIFY FILEGROUP ${group} DEFAULT;`;
                case 'READ_ONLY': return fromMaster(warning('needs the database for itself.', `${exclusive(db)}\nALTER DATABASE ${db} MODIFY FILEGROUP ${group} READ_ONLY;\nALTER DATABASE ${db} SET MULTI_USER;`));
                case 'READ_WRITE': return fromMaster(warning('needs the database for itself.', `${exclusive(db)}\nALTER DATABASE ${db} MODIFY FILEGROUP ${group} READ_WRITE;\nALTER DATABASE ${db} SET MULTI_USER;`));
                case 'AUTOGROW_ALL': return fromMaster(`-- The files of the filegroup grow together, and stay of the same size. Needs the database for itself.\n${exclusive(db)}\nALTER DATABASE ${db} MODIFY FILEGROUP ${group} AUTOGROW_ALL_FILES;\nALTER DATABASE ${db} SET MULTI_USER;`);
                case 'AUTOGROW_SINGLE': return fromMaster(`${exclusive(db)}\nALTER DATABASE ${db} MODIFY FILEGROUP ${group} AUTOGROW_SINGLE_FILE;\nALTER DATABASE ${db} SET MULTI_USER;`);
                default: return warning('its files must be removed first.', `ALTER DATABASE ${db} REMOVE FILEGROUP ${group};`);
            }
        }
    },
    B36: {
        scope: 'database',
        build(p) {
            const option = word(p.option, 'Option').toUpperCase();
            const raw = required(p.value, 'Value');
            const value = /^(\d+|[A-Za-z_]+)$/.test(raw) ? raw.toUpperCase() : literal(raw);
            return `ALTER DATABASE SCOPED CONFIGURATION ${yes(p.secondary) ? 'FOR SECONDARY ' : ''}SET ${option} = ${value};`;
        }
    },
    B37: {
        scope: 'server',
        build(p) {
            const name = required(p.newName, 'Database name');
            const db = id(name);
            const size = optionalInteger(p.sizeMb, 'Data size', 8, 16777216) || 256;
            const log = optionalInteger(p.logMb, 'Log size', 8, 2097152) || 128;
            const growth = optionalInteger(p.growthMb, 'Growth', 1, 1048576) || 64;
            const collation = text(p.collation);
            const file = fileNamePart(name);
            const files = text(p.dataFolder) || text(p.logFolder);
            return lines(
                `CREATE DATABASE ${db}`,
                files && `ON PRIMARY (NAME = ${literal(name)}, FILENAME = ${literal(folderPath(required(p.dataFolder, 'Data folder'), `${file}.mdf`))}, SIZE = ${size}MB, FILEGROWTH = ${growth}MB)\nLOG ON (NAME = ${literal(`${name}_log`)}, FILENAME = ${literal(folderPath(text(p.logFolder) || p.dataFolder, `${file}_log.ldf`))}, SIZE = ${log}MB, FILEGROWTH = ${growth}MB)`,
                collation && `COLLATE ${word(collation, 'Collation')}`,
                ';\nGO',
                `ALTER DATABASE ${db} SET RECOVERY ${choice(p.recovery, 'Recovery', ['FULL', 'SIMPLE', 'BULK_LOGGED'], 'FULL')};`,
                yes(p.snapshot) && `ALTER DATABASE ${db} SET READ_COMMITTED_SNAPSHOT ON;`,
                yes(p.queryStore) && `ALTER DATABASE ${db} SET QUERY_STORE = ON (OPERATION_MODE = READ_WRITE, QUERY_CAPTURE_MODE = AUTO);`,
                text(p.owner) && `ALTER AUTHORIZATION ON DATABASE::${db} TO ${id(p.owner)};`,
                '-- In FULL, the log is only cleared by its backups: take a full backup, then plan them.'
            );
        }
    },
    B41: {
        scope: 'named',
        async context(reader, database) {
            return { files: await reader.rows(database, 'SELECT f.name, f.physical_name, f.type FROM sys.database_files f ORDER BY f.type, f.file_id') };
        },
        build(p, database, c) {
            const db = databaseName(database);
            const data = text(p.dataFolder);
            const log = text(p.logFolder);
            if (!data && !log) throw new Error('Give the new folder of the data, of the log, or both.');
            const moved = (c.files || []).map(file => ({ ...file, folder: Number(file.type) === 1 ? log : data })).filter(file => file.folder);
            return fromMaster(lines(
                '-- 1. The new places, taken into account when the database comes back online.',
                moved.map(file => `ALTER DATABASE ${db} MODIFY FILE (NAME = ${literal(file.name)}, FILENAME = ${literal(folderPath(file.folder, nameOf(file.physical_name)))});`),
                `GO\n-- 2. Its users are disconnected.\nALTER DATABASE ${db} SET OFFLINE WITH ROLLBACK IMMEDIATE;\nGO`,
                '-- 3. Move the files on the server, and let the account of the service read and write them:',
                moved.map(file => `--    ${file.physical_name}  ->  ${folderPath(file.folder, nameOf(file.physical_name))}`),
                `-- 4. Then run this:\n-- ALTER DATABASE ${db} SET ONLINE;`
            ));
        }
    },
    B42: {
        scope: 'named',
        build(p, database) {
            const db = databaseName(database);
            const mode = choice(p.mode, 'Action', ['EMERGENCY', 'REPAIR_REBUILD', 'REPAIR_ALLOW_DATA_LOSS', 'ONLINE'], 'EMERGENCY');
            if (mode === 'EMERGENCY') return fromMaster(`-- Read-only access for the sysadmins, to save what can be read of a suspect database.\nALTER DATABASE ${db} SET EMERGENCY;\nGO\nDBCC CHECKDB (${literal(database)}) WITH NO_INFOMSGS, ALL_ERRORMSGS;`);
            if (mode === 'ONLINE') return fromMaster(`ALTER DATABASE ${db} SET ONLINE;\nALTER DATABASE ${db} SET MULTI_USER;`);
            const loss = mode === 'REPAIR_ALLOW_DATA_LOSS';
            return fromMaster(warning(loss ? 'the last resort: the damaged pages are thrown away with their rows. A restore from a good backup is always better; copy the files of the database first.' : 'repairs what can be without losing data (nonclustered indexes...). Take a backup first.', lines(
                loss && `ALTER DATABASE ${db} SET EMERGENCY;`,
                exclusive(db),
                `DBCC CHECKDB (${literal(database)}, ${mode}) WITH NO_INFOMSGS, ALL_ERRORMSGS;\nGO`,
                `ALTER DATABASE ${db} SET MULTI_USER;\nGO`,
                `-- What the foreign keys say after a repair:\nUSE ${db};\nDBCC CHECKCONSTRAINTS WITH ALL_CONSTRAINTS;`)));
        }
    },
    B43: {
        scope: 'database',
        build(p) {
            const query = integer(p.queryId, 'Query id', 1, 2147483647);
            if (choice(p.mode, 'Action', ['SET', 'CLEAR'], 'SET') === 'CLEAR') return `EXEC sys.sp_query_store_clear_hints @query_id = ${query};`;
            const hints = required(p.hints, 'Hints');
            return lines(
                '-- The hints apply without touching the code of the application, until they are cleared.',
                `EXEC sys.sp_query_store_set_hints @query_id = ${query}, @query_hints = ${literal(/^OPTION\s*\(/i.test(hints) ? hints : `OPTION (${hints})`)};`,
                `SELECT query_hint_id, query_id, query_hint_text, last_query_hint_failure_reason_desc FROM sys.query_store_query_hints WHERE query_id = ${query};`);
        }
    },
    B44: {
        scope: 'database',
        build(p) {
            const number = label => integer(p.objectId, label, 1, 2147483647);
            switch (choice(p.mode, 'Action', ['FLUSH', 'REMOVE_QUERY', 'REMOVE_PLAN', 'RESET_STATISTICS'], 'FLUSH')) {
                case 'FLUSH': return '-- Writes to the disk what is still in memory.\nEXEC sys.sp_query_store_flush_db;';
                case 'REMOVE_QUERY': return warning('its plans and statistics go with it.', `EXEC sys.sp_query_store_remove_query @query_id = ${number('Query id')};`);
                case 'REMOVE_PLAN': return `EXEC sys.sp_query_store_remove_plan @plan_id = ${number('Plan id')};`;
                default: return `EXEC sys.sp_query_store_reset_exec_stats @plan_id = ${number('Plan id')};`;
            }
        }
    },
    B47: {
        scope: 'database',
        build(p) {
            const mode = choice(p.mode, 'Action', ['ENABLE_DATABASE', 'ENABLE_TABLE', 'DISABLE_TABLE', 'DISABLE_DATABASE', 'RETENTION'], 'ENABLE_TABLE');
            const table = () => { const { schema, name } = splitObjectName(p.tableName, 'Table'); return `@source_schema = ${literal(schema)}, @source_name = ${literal(name)}`; };
            switch (mode) {
                case 'ENABLE_DATABASE': return 'EXEC sys.sp_cdc_enable_db;';
                case 'ENABLE_TABLE': return lines('-- The Agent runs the capture. The changes are read with cdc.fn_cdc_get_all_changes_<schema>_<table>.',
                    'IF NOT EXISTS (SELECT 1 FROM sys.databases WHERE database_id = DB_ID() AND is_cdc_enabled = 1)\n    EXEC sys.sp_cdc_enable_db;\nGO',
                    `EXEC sys.sp_cdc_enable_table ${table()}, @role_name = ${text(p.roleName) ? literal(p.roleName) : 'NULL'}, @supports_net_changes = ${yes(p.netChanges) ? 1 : 0};`);
                case 'DISABLE_TABLE': return warning('the changes already captured are lost.', `EXEC sys.sp_cdc_disable_table ${table()}, @capture_instance = N'all';`);
                case 'RETENTION': return `EXEC sys.sp_cdc_change_job @job_type = N'cleanup', @retention = ${integer(p.minutes, 'Keep', 1, 52494800)};`;
                default: return warning('every captured change and the jobs are removed.', 'EXEC sys.sp_cdc_disable_db;');
            }
        }
    },
    B48: {
        scope: 'database',
        build(p, database) {
            const db = databaseName(database);
            switch (choice(p.mode, 'Action', ['ENABLE_DATABASE', 'ENABLE_TABLE', 'DISABLE_TABLE', 'DISABLE_DATABASE'], 'ENABLE_DATABASE')) {
                case 'ENABLE_DATABASE': return `ALTER DATABASE ${db} SET CHANGE_TRACKING = ON (CHANGE_RETENTION = ${optionalInteger(p.days, 'Keep', 1, 365) || 2} DAYS, AUTO_CLEANUP = ON);`;
                case 'ENABLE_TABLE': return `-- The table needs a primary key.\nALTER TABLE ${qualifiedObject(p.tableName, 'Table')} ENABLE CHANGE_TRACKING WITH (TRACK_COLUMNS_UPDATED = ${yes(p.columns) ? 'ON' : 'OFF'});`;
                case 'DISABLE_TABLE': return `ALTER TABLE ${qualifiedObject(p.tableName, 'Table')} DISABLE CHANGE_TRACKING;`;
                default: return `-- Every table must be disabled first.\nALTER DATABASE ${db} SET CHANGE_TRACKING = OFF;`;
            }
        }
    },
    B50: {
        scope: 'named',
        async context(reader, database) {
            return { files: await reader.rows(database, 'SELECT f.name, f.physical_name FROM sys.database_files f WHERE f.type = 0 ORDER BY f.file_id') };
        },
        build(p, database, c) {
            const name = required(p.snapshotName, 'Snapshot name');
            const folder = text(p.folder);
            const place = file => {
                const own = `${fileNamePart(name)}_${fileNamePart(String(file.name))}.ss`;
                return folder ? folderPath(folder, own) : String(file.physical_name).slice(0, String(file.physical_name).length - nameOf(file.physical_name).length) + own;
            };
            return fromMaster(`CREATE DATABASE ${id(name)} ON\n${(c.files || []).map(file => `    (NAME = ${literal(file.name)}, FILENAME = ${literal(place(file))})`).join(',\n')}\nAS SNAPSHOT OF ${databaseName(database)};`);
        }
    },
    B51: {
        scope: 'named',
        build(p, database) {
            const snapshot = required(p.snapshot, 'Snapshot');
            if (choice(p.mode, 'Action', ['REVERT', 'DROP'], 'REVERT') === 'DROP') return fromMaster(`DROP DATABASE ${id(snapshot)};`);
            const db = databaseName(database);
            return fromMaster(warning('everything written since the snapshot is lost, and the chain of the log backups is broken: take a full backup afterwards. The other snapshots of the database must be dropped first.',
                `${exclusive(db)}\nRESTORE DATABASE ${db} FROM DATABASE_SNAPSHOT = ${literal(snapshot)};\nALTER DATABASE ${db} SET MULTI_USER;`));
        }
    },
    B53: {
        scope: 'named',
        build(p, database) {
            const db = databaseName(database);
            switch (choice(p.mode, 'Action', ['PARTIAL', 'NONE', 'MIGRATE_USER'], 'PARTIAL')) {
                case 'PARTIAL': return fromMaster(lines('-- The users of a contained database sign in to it, without a login of the server.',
                    "EXEC sp_configure N'contained database authentication', 1;\nRECONFIGURE;\nGO", `ALTER DATABASE ${db} SET CONTAINMENT = PARTIAL WITH ROLLBACK IMMEDIATE;`));
                case 'NONE': return fromMaster(warning('the users with a password in the database must be removed first.', `ALTER DATABASE ${db} SET CONTAINMENT = NONE WITH ROLLBACK IMMEDIATE;`));
                default: return `USE ${db};\nGO\nEXEC sp_migrate_user_to_contained @username = ${literal(required(p.userName, 'User'))}, @rename = N'keep_name', @disablelogin = N'do_not_disable_login';`;
            }
        }
    },
    B54: {
        scope: 'named',
        build(p, database) {
            const with_ = [yes(p.statistics) ? null : 'NO_STATISTICS', yes(p.queryStore) ? null : 'NO_QUERYSTORE', 'VERIFY_CLONEDB'].filter(Boolean).join(', ');
            return fromMaster(`-- The schema${yes(p.statistics) ? ', the statistics' : ''}${yes(p.queryStore) ? ' and Query Store' : ''}, without a row: enough to study the plans elsewhere. The copy is read-only.\nDBCC CLONEDATABASE (${databaseName(database)}, ${id(required(p.cloneName, 'Name of the clone'))}) WITH ${with_};`);
        }
    },
    B55: {
        scope: 'named',
        build(p, database) {
            const db = databaseName(database);
            return fromMaster(warning('only the default of the new columns changes: the existing ones keep their collation (ALTER TABLE ... ALTER COLUMN). Checks, computed columns and functions bound to the schema that depend on it stop the change.',
                `${exclusive(db)}\nALTER DATABASE ${db} COLLATE ${word(p.collation, 'Collation')};\nGO\nALTER DATABASE ${db} SET MULTI_USER;`));
        }
    },
    B57: {
        scope: 'database',
        build(p) {
            const name = required(p.name, 'Name');
            const queue = `dbo.${id(`${name}Queue`)}`;
            switch (choice(p.mode, 'Action', ['CREATE', 'QUEUE_ON', 'QUEUE_OFF', 'ACTIVATION', 'ROUTE', 'DROP'], 'CREATE')) {
                case 'CREATE': return lines(
                    `CREATE MESSAGE TYPE ${id(`${name}Message`)} VALIDATION = WELL_FORMED_XML;`,
                    `CREATE CONTRACT ${id(`${name}Contract`)} (${id(`${name}Message`)} SENT BY ANY);`,
                    `CREATE QUEUE ${queue} WITH STATUS = ON, POISON_MESSAGE_HANDLING (STATUS = ON);`,
                    `CREATE SERVICE ${id(`${name}Service`)} ON QUEUE ${queue} (${id(`${name}Contract`)});`);
                case 'QUEUE_ON': return `-- A queue is turned off by five rollbacks in a row on the same message.\nALTER QUEUE ${queue} WITH STATUS = ON;`;
                case 'QUEUE_OFF': return `ALTER QUEUE ${queue} WITH STATUS = OFF;`;
                case 'ACTIVATION': return `ALTER QUEUE ${queue} WITH ACTIVATION (STATUS = ON, PROCEDURE_NAME = ${qualifiedObject(p.procedure, 'Procedure')}, MAX_QUEUE_READERS = ${optionalInteger(p.readers, 'Readers', 1, 32767) || 1}, EXECUTE AS OWNER);`;
                case 'ROUTE': return `CREATE ROUTE ${id(`${name}Route`)} WITH SERVICE_NAME = ${literal(`${name}Service`)}, ADDRESS = ${literal(required(p.address, 'Address'))};`;
                default: return warning('the messages of the queue are lost.', lines(`DROP SERVICE ${id(`${name}Service`)};`, `DROP QUEUE ${queue};`, `DROP CONTRACT ${id(`${name}Contract`)};`, `DROP MESSAGE TYPE ${id(`${name}Message`)};`));
            }
        }
    },
    B58: {
        scope: 'database',
        build(p) {
            const name = id(required(p.name, 'Name'));
            switch (choice(p.mode, 'Action', ['DATA_SOURCE', 'FILE_FORMAT', 'DROP_DATA_SOURCE', 'DROP_FILE_FORMAT'], 'DATA_SOURCE')) {
                case 'DATA_SOURCE': return `-- The credential is one of the database (Security, "Credential of the database").\nCREATE EXTERNAL DATA SOURCE ${name}\nWITH (LOCATION = ${literal(required(p.location, 'Location'))}${text(p.credential) ? `, CREDENTIAL = ${id(p.credential)}` : ''});`;
                case 'FILE_FORMAT': {
                    const kind = choice(p.format, 'Format', ['PARQUET', 'CSV', 'DELTA'], 'PARQUET');
                    if (kind === 'CSV') return `CREATE EXTERNAL FILE FORMAT ${name}\nWITH (FORMAT_TYPE = DELIMITEDTEXT, FORMAT_OPTIONS (FIELD_TERMINATOR = ',', STRING_DELIMITER = '"', FIRST_ROW = 2));`;
                    return `CREATE EXTERNAL FILE FORMAT ${name}\nWITH (FORMAT_TYPE = ${kind});`;
                }
                case 'DROP_FILE_FORMAT': return `DROP EXTERNAL FILE FORMAT ${name};`;
                default: return `-- The external tables that use it must be dropped first.\nDROP EXTERNAL DATA SOURCE ${name};`;
            }
        }
    },
    B59: {
        scope: 'database',
        build(p) {
            if (choice(p.mode, 'Action', ['DIGEST', 'VERIFY'], 'DIGEST') === 'DIGEST') return '-- Keep the answer outside the server: it proves later that nothing was altered.\nEXEC sys.sp_generate_database_ledger_digest;';
            return `-- Snapshot isolation must be on. An error is raised when the ledger does not match the digests.\nEXEC sys.sp_verify_database_ledger ${literal(required(p.digests, 'Digests'))};`;
        }
    }
};

// === Reports ================================================================

const reports = {
    B33: {
        scope: 'database',
        sections: [
            { title: 'Filegroups', columns: 'name type_desc is_default is_read_only is_autogrow_all_files files size_mb used_mb', sql: `SELECT g.name, g.type_desc, g.is_default, g.is_read_only, g.is_autogrow_all_files, COUNT(f.file_id) AS files,
       CAST(SUM(CAST(f.size AS bigint)) / 128.0 AS decimal(18, 1)) AS size_mb, CAST(SUM(CAST(FILEPROPERTY(f.name, 'SpaceUsed') AS bigint)) / 128.0 AS decimal(18, 1)) AS used_mb
FROM sys.filegroups g LEFT JOIN sys.database_files f ON f.data_space_id = g.data_space_id
GROUP BY g.name, g.type_desc, g.is_default, g.is_read_only, g.is_autogrow_all_files, g.data_space_id ORDER BY g.data_space_id` },
            { title: 'Largest objects of each filegroup', columns: 'filegroup object_name index_name partitions size_mb', sql: `SELECT TOP (200) g.name AS filegroup, SCHEMA_NAME(o.schema_id) + '.' + o.name AS object_name, ISNULL(i.name, '(heap)') AS index_name,
       COUNT(*) AS partitions, CAST(SUM(a.total_pages) / 128.0 AS decimal(18, 1)) AS size_mb
FROM sys.allocation_units a
JOIN sys.filegroups g ON g.data_space_id = a.data_space_id
JOIN sys.partitions p ON p.partition_id = a.container_id OR p.hobt_id = a.container_id
JOIN sys.objects o ON o.object_id = p.object_id AND o.is_ms_shipped = 0
JOIN sys.indexes i ON i.object_id = p.object_id AND i.index_id = p.index_id
GROUP BY g.name, o.schema_id, o.name, i.name ORDER BY SUM(a.total_pages) DESC` }
        ]
    },
    B35: {
        scope: 'database',
        sections: [{ title: 'Scoped configurations', columns: 'name value value_for_secondary changed', sql: `SELECT name, CAST(value AS nvarchar(200)) AS value, CAST(value_for_secondary AS nvarchar(200)) AS value_for_secondary,
       CASE WHEN is_value_default = 0 THEN 'YES' ELSE '' END AS changed
FROM sys.database_scoped_configurations ORDER BY is_value_default, name` }]
    },
    B45: {
        scope: 'database',
        sections: [
            { title: 'Waits by query', columns: 'query_id plan_id wait_category total_wait_ms avg_wait_ms last_seen query_text', sql: p => `SELECT TOP (${optionalInteger(p.top, 'Top', 1, 200) || 50}) pl.query_id, w.plan_id, w.wait_category_desc AS wait_category, SUM(w.total_query_wait_time_ms) AS total_wait_ms,
       CAST(AVG(w.avg_query_wait_time_ms) AS decimal(18, 1)) AS avg_wait_ms, CONVERT(varchar(19), MAX(i.end_time), 120) AS last_seen, LEFT(MAX(t.query_sql_text), 1000) AS query_text
FROM sys.query_store_wait_stats w
JOIN sys.query_store_runtime_stats_interval i ON i.runtime_stats_interval_id = w.runtime_stats_interval_id
JOIN sys.query_store_plan pl ON pl.plan_id = w.plan_id
JOIN sys.query_store_query q ON q.query_id = pl.query_id
JOIN sys.query_store_query_text t ON t.query_text_id = q.query_text_id
WHERE i.end_time >= DATEADD(HOUR, -${optionalInteger(p.hours, 'Last hours', 1, 8760) || 24}, SYSUTCDATETIME())
GROUP BY pl.query_id, w.plan_id, w.wait_category_desc ORDER BY total_wait_ms DESC` },
            { title: 'Hints in place', minVersion: 16, optional: true, columns: 'query_id query_hint_text last_failure', sql: 'SELECT query_id, query_hint_text, last_query_hint_failure_reason_desc AS last_failure FROM sys.query_store_query_hints ORDER BY query_id' },
            { title: 'Tuning recommendations', optional: true, columns: 'name type reason score state', sql: "SELECT name, type, reason, score, JSON_VALUE(state, '$.currentValue') AS state FROM sys.dm_db_tuning_recommendations ORDER BY score DESC" }
        ],
        note: sections => (sections[0].rows.length ? null : 'Query Store holds no wait of that period: it must be on, with WAIT_STATS_CAPTURE_MODE.')
    },
    B46: {
        scope: 'database',
        sections: [
            { title: 'Database', columns: 'is_cdc_enabled change_tracking retention auto_cleanup', sql: `SELECT d.is_cdc_enabled, CASE WHEN t.database_id IS NULL THEN 'OFF' ELSE 'ON' END AS change_tracking,
       CAST(t.retention_period AS varchar(20)) + ' ' + t.retention_period_units_desc AS retention, t.is_auto_cleanup_on AS auto_cleanup
FROM sys.databases d LEFT JOIN sys.change_tracking_databases t ON t.database_id = d.database_id WHERE d.database_id = DB_ID()` },
            { title: 'Tables with change data capture', columns: 'table_name', sql: "SELECT SCHEMA_NAME(schema_id) + '.' + name AS table_name FROM sys.tables WHERE is_tracked_by_cdc = 1 ORDER BY 1" },
            { title: 'Tables with change tracking', columns: 'table_name is_track_columns_updated_on min_valid_version begin_version', sql: `SELECT OBJECT_SCHEMA_NAME(t.object_id) + '.' + OBJECT_NAME(t.object_id) AS table_name, t.is_track_columns_updated_on, t.min_valid_version, t.begin_version
FROM sys.change_tracking_tables t ORDER BY 1` },
            { title: 'Last capture sessions', columns: 'session_id start_time duration scan_phase tran_count latency error_count', sql: `SELECT TOP (20) session_id, CONVERT(varchar(19), start_time, 120) AS start_time, duration, scan_phase, tran_count, latency, error_count
FROM sys.dm_cdc_log_scan_sessions ORDER BY session_id DESC` },
            { title: 'Capture errors', columns: 'entry_time error_number error_message', sql: 'SELECT TOP (20) CONVERT(varchar(19), entry_time, 120) AS entry_time, error_number, error_message FROM sys.dm_cdc_errors ORDER BY entry_time DESC' }
        ]
    },
    B49: {
        scope: 'server',
        instance: true,
        sections: [{ title: 'Snapshots', columns: 'snapshot_name source_database created state_desc size_on_disk_mb', sql: `SELECT d.name AS snapshot_name, DB_NAME(d.source_database_id) AS source_database, CONVERT(varchar(19), d.create_date, 120) AS created, d.state_desc,
       (SELECT CAST(SUM(v.size_on_disk_bytes) / 1048576.0 AS decimal(18, 1)) FROM sys.dm_io_virtual_file_stats(d.database_id, NULL) v) AS size_on_disk_mb
FROM sys.databases d WHERE d.source_database_id IS NOT NULL ORDER BY d.create_date DESC` }],
        note: sections => (sections[0].rows.length ? 'A snapshot grows with what is changed in its source, and disappears when its disk is full. It is not a backup.' : 'No database snapshot on this server.')
    },
    B56: {
        scope: 'database',
        sections: [
            { title: 'Queues', columns: 'queue_name is_receive_enabled is_enqueue_enabled is_activation_enabled activation_procedure max_readers messages', sql: `SELECT SCHEMA_NAME(q.schema_id) + '.' + q.name AS queue_name, q.is_receive_enabled, q.is_enqueue_enabled, q.is_activation_enabled, q.activation_procedure, q.max_readers,
       (SELECT SUM(p.rows) FROM sys.internal_tables t JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id = 1 WHERE t.parent_object_id = q.object_id) AS messages
FROM sys.service_queues q WHERE q.is_ms_shipped = 0 ORDER BY 1` },
            { title: 'Services', columns: 'service_name queue_name contracts', sql: `SELECT s.name AS service_name, q.name AS queue_name,
       STUFF((SELECT ', ' + c.name FROM sys.service_contract_usages u JOIN sys.service_contracts c ON c.service_contract_id = u.service_contract_id WHERE u.service_id = s.service_id FOR XML PATH('')), 1, 2, '') AS contracts
FROM sys.services s JOIN sys.service_queues q ON q.object_id = s.service_queue_id WHERE q.is_ms_shipped = 0 ORDER BY s.name` },
            { title: 'Conversations', columns: 'state_desc far_service conversations oldest_end', sql: 'SELECT state_desc, far_service, COUNT(*) AS conversations, CONVERT(varchar(19), MIN(lifetime), 120) AS oldest_end FROM sys.conversation_endpoints GROUP BY state_desc, far_service ORDER BY conversations DESC' },
            { title: 'Messages that cannot be sent', columns: 'to_service_name transmission_status messages', sql: 'SELECT to_service_name, transmission_status, COUNT(*) AS messages FROM sys.transmission_queue GROUP BY to_service_name, transmission_status ORDER BY messages DESC' },
            { title: 'Routes', columns: 'name remote_service_name address', sql: 'SELECT name, remote_service_name, address FROM sys.routes ORDER BY name' }
        ]
    },
    B60: {
        scope: 'database',
        sections: [
            { title: 'External data sources', columns: 'name type_desc location', sql: 'SELECT name, type_desc, location FROM sys.external_data_sources ORDER BY name' },
            { title: 'External file formats', columns: 'name format_type field_terminator', sql: 'SELECT name, format_type, field_terminator FROM sys.external_file_formats ORDER BY name' },
            { title: 'External tables', columns: 'table_name data_source location', sql: `SELECT SCHEMA_NAME(t.schema_id) + '.' + t.name AS table_name, s.name AS data_source, t.location
FROM sys.external_tables t LEFT JOIN sys.external_data_sources s ON s.data_source_id = t.data_source_id ORDER BY 1` }
        ]
    }
};

const lists = {
    fileGroups: { scope: 'database', read: async (reader, database) => options(await reader.rows(database, 'SELECT name FROM sys.filegroups ORDER BY data_space_id')) },
    scopedConfigurations: { scope: 'database', read: async (reader, database) => options(await reader.rows(database, 'SELECT name, CAST(value AS nvarchar(200)) AS value FROM sys.database_scoped_configurations ORDER BY name'), row => `${row.name} (current: ${row.value})`) },
    databaseSnapshots: { scope: 'database', read: async (reader, database) => options(await reader.rows(null, 'SELECT name FROM sys.databases WHERE source_database_id = DB_ID(@database) ORDER BY create_date DESC', { database })) }
};

module.exports = { scripts, reports, lists };
