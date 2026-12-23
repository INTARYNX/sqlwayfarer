'use strict';

const { id, literal, text, integer, optionalInteger, choice, warning, databaseName, required, lines, qualified, qualifiedObject } = require('./kit');

// === The maintenance: log, pages, statistics, versions, checks ==============

const staleSql = p => `SELECT TOP (500) OBJECT_SCHEMA_NAME(s.object_id) AS schema_name, OBJECT_NAME(s.object_id) AS table_name, s.name AS statistic_name, CONVERT(varchar(19), sp.last_updated, 120) AS last_updated,
       sp.rows, sp.modification_counter AS changes, CAST(100.0 * sp.modification_counter / NULLIF(sp.rows, 0) AS decimal(18, 1)) AS changed_pct, CAST(100.0 * sp.rows_sampled / NULLIF(sp.rows, 0) AS decimal(5, 1)) AS sampled_pct, s.no_recompute
FROM sys.stats s JOIN sys.objects o ON o.object_id = s.object_id AND o.is_ms_shipped = 0 CROSS APPLY sys.dm_db_stats_properties(s.object_id, s.stats_id) sp
WHERE sp.modification_counter > 0 AND 100.0 * sp.modification_counter / NULLIF(sp.rows, 0) >= ${optionalInteger(p.changedPct, 'Changed rows', 0, 100) ?? 10}
ORDER BY changed_pct DESC, sp.modification_counter DESC`;

const scripts = {
    M13: {
        scope: 'database',
        context: async (reader, database) => (await reader.rows(database, `SELECT TOP (1) f.name, CAST(f.size / 128.0 AS int) AS size_mb, (SELECT COUNT(*) FROM sys.dm_db_log_info(DB_ID())) AS vlfs,
       (SELECT recovery_model_desc FROM sys.databases WHERE database_id = DB_ID()) AS recovery FROM sys.database_files f WHERE f.type = 1 ORDER BY f.file_id`))[0] || {},
        build(p, database, c) {
            const size = optionalInteger(p.sizeMb, 'Size', 1, 2097152) || c.size_mb || 1024;
            const growth = optionalInteger(p.growthMb, 'Growth', 1, 2097152) || 64;
            const name = c.name || `${database}_log`;
            const file = literal(name);
            const db = databaseName(database);
            const steps = [];
            // 8 GB at a time keeps the parts of the log at 512 MB.
            for (let step = Math.min(8192, size); ; step = Math.min(step + 8192, size)) {
                steps.push(`ALTER DATABASE ${db} MODIFY FILE (NAME = ${file}, SIZE = ${step}MB);`);
                if (step >= size) break;
            }
            return lines(
                `-- ${c.vlfs === undefined ? 'Many' : c.vlfs} parts (VLF) in the log now. It is shrunk, then grown in large steps. Run it out of the busy hours.`,
                c.recovery === 'SIMPLE' ? 'CHECKPOINT;' : '-- Back up the log first ("Backup log"), and again if it does not shrink: only the part that is backed up is freed.',
                `DBCC SHRINKFILE (${file}, 1) WITH NO_INFOMSGS;\nGO`,
                steps,
                `ALTER DATABASE ${db} MODIFY FILE (NAME = ${file}, FILEGROWTH = ${growth}MB);`,
                'SELECT COUNT(*) AS vlfs FROM sys.dm_db_log_info(DB_ID());'
            );
        }
    },
    M17: {
        scope: 'database',
        context: async (reader, database, p) => ({ rows: await reader.rows(database, staleSql(p)) }),
        build(p, _database, c) {
            const rows = c.rows || [];
            const how = { FULLSCAN: ' WITH FULLSCAN', RESAMPLE: ' WITH RESAMPLE', DEFAULT: '' }[choice(p.scan, 'Scan', ['FULLSCAN', 'RESAMPLE', 'DEFAULT'], 'FULLSCAN')];
            if (!rows.length) return '-- No statistic is stale at this threshold.';
            return `-- The statistics whose rows changed, the most stale first.\n${rows.map(row => `UPDATE STATISTICS ${qualified(row.schema_name, row.table_name)} ${id(row.statistic_name)}${how}; -- ${row.changed_pct} %`).join('\n')}`;
        }
    },
    M19: {
        scope: 'named',
        build(p, database) {
            return choice(p.mode, 'Action', ['GHOSTS', 'VERSIONS'], 'GHOSTS') === 'VERSIONS'
                ? `-- Cleans the persistent version store of the database now (ADR). A long transaction keeps its versions.\nEXEC sys.sp_persistent_version_cleanup @dbname = ${literal(required(database, 'Database'))};`
                : `-- Frees the space of the rows already deleted.\nEXEC sys.sp_clean_db_free_space @dbname = ${literal(required(database, 'Database'))};`;
        }
    },
    M20: {
        scope: 'database',
        build(p, database) {
            const db = literal(required(database, 'Database'));
            switch (choice(p.check, 'Check', ['ALLOC', 'CATALOG', 'FILEGROUP', 'CONSTRAINTS'], 'ALLOC')) {
                case 'ALLOC': return `DBCC CHECKALLOC (${db}) WITH NO_INFOMSGS, ALL_ERRORMSGS;`;
                case 'CATALOG': return `DBCC CHECKCATALOG (${db}) WITH NO_INFOMSGS;`;
                case 'FILEGROUP': return `-- A very large database is checked one filegroup at a time.\nDBCC CHECKFILEGROUP (${literal(text(p.fileGroup) || 'PRIMARY')}) WITH NO_INFOMSGS, ALL_ERRORMSGS;`;
                default: return `-- Lists the rows that break a constraint, the disabled ones included.\nDBCC CHECKCONSTRAINTS${text(p.tableName) ? ` (${literal(qualifiedObject(p.tableName, 'Table name'))})` : ''} WITH ALL_CONSTRAINTS, NO_INFOMSGS;`;
            }
        }
    },
    M21: {
        scope: 'database',
        build(p, database) {
            switch (choice(p.mode, 'Action', ['CLEANTABLE', 'CHECKPOINT', 'DROP_BUFFERS', 'SYSTEM_CACHE'], 'CLEANTABLE')) {
                case 'CLEANTABLE': return `-- After a variable-length column was dropped: frees its space, a thousand rows at a time.\nDBCC CLEANTABLE (${literal(required(database, 'Database'))}, ${literal(qualifiedObject(p.tableName, 'Table name'))}, 1000) WITH NO_INFOMSGS;`;
                case 'CHECKPOINT': return 'CHECKPOINT;';
                case 'DROP_BUFFERS': return warning('empties the memory of the whole server: for a test, never in production.', 'CHECKPOINT;\nDBCC DROPCLEANBUFFERS WITH NO_INFOMSGS;');
                default: return warning('empties the unused entries of every cache of the server.', "DBCC FREESYSTEMCACHE ('ALL') WITH MARK_IN_USE_FOR_REMOVAL, NO_INFOMSGS;");
            }
        }
    },
    M22: {
        scope: 'database',
        context: async (reader, database) => ({ rows: await reader.rows(database, 'SELECT OBJECT_SCHEMA_NAME(t.object_id) AS schema_name, t.name FROM sys.tables t JOIN sys.indexes i ON i.object_id = t.object_id AND i.index_id = 0 WHERE t.is_ms_shipped = 0 AND t.is_external = 0 ORDER BY 1, 2') }),
        build(p, _database, c) {
            const heaps = (c.rows || []).map(row => qualified(row.schema_name, row.name));
            const wanted = text(p.tableName) ? [qualifiedObject(p.tableName, 'Table name')] : heaps;
            if (!wanted.length) return '-- Every table has a clustered index.';
            if (heaps.length && !wanted.every(table => heaps.includes(table))) throw new Error('This table has a clustered index: rebuild its indexes instead.');
            return `-- A heap keeps forwarded rows and empty pages until it is rebuilt. Its nonclustered indexes are rebuilt too.\n${wanted.map(table => `ALTER TABLE ${table} REBUILD${optionalInteger(p.maxdop, 'MAXDOP', 0, 64) === null ? '' : ` WITH (MAXDOP = ${integer(p.maxdop, 'MAXDOP', 0, 64)})`};`).join('\nGO\n')}`;
        }
    }
};

// === Reports ================================================================

const reports = {
    M12: {
        scope: 'database',
        sections: [
            { title: 'Logs of the server', columns: 'database_name recovery_model_desc log_reuse_wait_desc size_mb used_pct', sql: `SELECT d.name AS database_name, d.recovery_model_desc, d.log_reuse_wait_desc, CAST(s.cntr_value / 1024.0 AS decimal(18, 1)) AS size_mb, u.cntr_value AS used_pct
FROM sys.databases d LEFT JOIN sys.dm_os_performance_counters s ON s.instance_name = d.name AND s.counter_name LIKE 'Log File(s) Size (KB)%' AND s.object_name LIKE '%Databases%'
LEFT JOIN sys.dm_os_performance_counters u ON u.instance_name = d.name AND u.counter_name LIKE 'Percent Log Used%' AND u.object_name LIKE '%Databases%' ORDER BY s.cntr_value DESC`, optional: true },
            { title: 'Log of the database', columns: 'vlfs active_vlfs total_mb active_mb since_last_backup_mb last_log_backup holdup_reason', sql: `SELECT total_vlf_count AS vlfs, active_vlf_count AS active_vlfs, CAST(total_log_size_mb AS decimal(18, 1)) AS total_mb, CAST(active_log_size_mb AS decimal(18, 1)) AS active_mb,
       CAST(log_since_last_log_backup_mb AS decimal(18, 1)) AS since_last_backup_mb, CONVERT(varchar(19), NULLIF(log_backup_time, '19000101'), 120) AS last_log_backup, log_truncation_holdup_reason AS holdup_reason FROM sys.dm_db_log_stats(DB_ID())` },
            { title: 'Oldest open transaction', columns: 'session_id began minutes login_name program_name', sql: `SELECT TOP (1) st.session_id, CONVERT(varchar(19), t.database_transaction_begin_time, 120) AS began, DATEDIFF(MINUTE, t.database_transaction_begin_time, GETDATE()) AS minutes, s.login_name, s.program_name
FROM sys.dm_tran_database_transactions t JOIN sys.dm_tran_session_transactions st ON st.transaction_id = t.transaction_id JOIN sys.dm_exec_sessions s ON s.session_id = st.session_id
WHERE t.database_id = DB_ID() AND t.database_transaction_begin_time IS NOT NULL ORDER BY t.database_transaction_begin_time` }
        ],
        note: sections => ((sections[1].rows[0] || {}).vlfs > 1000 ? 'More than a thousand parts (VLF): the recovery and the restores are slower. "Reduce the parts of the log" makes fewer.' : null)
    },
    M14: {
        scope: 'server',
        instance: true,
        sections: [
            { title: 'Suspect pages', columns: 'database_name file_id page_id event error_count last_update', sql: `SELECT ISNULL(DB_NAME(database_id), CAST(database_id AS varchar(10))) AS database_name, file_id, page_id,
       CASE event_type WHEN 1 THEN 'Error 823 or 824' WHEN 2 THEN 'Bad checksum' WHEN 3 THEN 'Torn page' WHEN 4 THEN 'Restored' WHEN 5 THEN 'Repaired by CHECKDB' WHEN 7 THEN 'Deallocated by CHECKDB' END AS event, error_count, CONVERT(varchar(19), last_update_date, 120) AS last_update
FROM msdb.dbo.suspect_pages ORDER BY last_update_date DESC` },
            { title: 'Last good CHECKDB', columns: 'database_name last_good_check days', sql: `SELECT name AS database_name, CASE WHEN x.checked > '19000102' THEN CONVERT(varchar(19), x.checked, 120) ELSE 'never' END AS last_good_check, CASE WHEN x.checked > '19000102' THEN DATEDIFF(DAY, x.checked, GETDATE()) END AS days
FROM sys.databases CROSS APPLY (SELECT CAST(DATABASEPROPERTYEX(name, 'LastGoodCheckDbTime') AS datetime) AS checked) x WHERE state = 0 AND database_id <> 2 AND source_database_id IS NULL ORDER BY x.checked` }
        ],
        note: sections => (sections[0].rows.some(row => !['Restored', 'Repaired by CHECKDB', 'Deallocated by CHECKDB'].includes(row.event)) ? 'Damaged pages: run DBCC CHECKDB, then restore them ("Restore damaged pages").' : 'No damaged page was met.')
    },
    M15: {
        scope: 'server',
        sections: [{ title: 'Operations under way', columns: 'session_id command database_name percent_complete started minutes_left login_name', sql: `SELECT r.session_id, r.command, DB_NAME(r.database_id) AS database_name, CAST(r.percent_complete AS decimal(5, 1)) AS percent_complete, CONVERT(varchar(19), r.start_time, 120) AS started,
       CAST(r.estimated_completion_time / 60000.0 AS decimal(18, 1)) AS minutes_left, s.login_name
FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id
WHERE r.percent_complete > 0 OR r.command LIKE 'BACKUP%' OR r.command LIKE 'RESTORE%' OR r.command LIKE 'DBCC%' OR r.command LIKE 'ALTER INDEX%' OR r.command LIKE 'CREATE INDEX%' OR r.command LIKE '%ROLLBACK%' ORDER BY r.start_time` }],
        note: sections => (sections[0].rows.length ? null : 'No backup, restore, DBCC, index operation or rollback is running.')
    },
    M16: {
        scope: 'database',
        sections: [{ title: 'Stale statistics', columns: 'schema_name table_name statistic_name last_updated rows changes changed_pct sampled_pct no_recompute', sql: staleSql }],
        note: sections => (sections[0].rows.length ? null : 'No statistic is stale at this threshold.')
    },
    M18: {
        scope: 'server',
        sections: [
            { title: 'Versions in tempdb', columns: 'database_name reserved_mb', optional: true, sql: 'SELECT DB_NAME(database_id) AS database_name, CAST(reserved_space_kb / 1024.0 AS decimal(18, 1)) AS reserved_mb FROM sys.dm_tran_version_store_space_usage WHERE reserved_space_kb > 0 ORDER BY reserved_space_kb DESC' },
            { title: 'Persistent versions (ADR)', columns: 'database_name store_mb aborted_transactions oldest_aborted_cleaned', minVersion: 15, optional: true, sql: `SELECT DB_NAME(p.database_id) AS database_name, CAST(p.persistent_version_store_size_kb / 1024.0 AS decimal(18, 1)) AS store_mb, p.current_aborted_transaction_count AS aborted_transactions, CONVERT(varchar(19), p.aborted_version_cleaner_end_time, 120) AS oldest_aborted_cleaned
FROM sys.dm_tran_persistent_version_store_stats p JOIN sys.databases d ON d.database_id = p.database_id WHERE d.is_accelerated_database_recovery_on = 1 ORDER BY p.persistent_version_store_size_kb DESC` },
            { title: 'Transactions that keep the versions', columns: 'session_id seconds is_snapshot login_name program_name', sql: `SELECT TOP (20) t.session_id, t.elapsed_time_seconds AS seconds, t.is_snapshot, s.login_name, s.program_name
FROM sys.dm_tran_active_snapshot_database_transactions t JOIN sys.dm_exec_sessions s ON s.session_id = t.session_id WHERE s.is_user_process = 1 ORDER BY t.elapsed_time_seconds DESC` }
        ]
    }
};

module.exports = { scripts, reports, lists: {} };
