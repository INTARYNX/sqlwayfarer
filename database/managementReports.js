'use strict';

const ScriptGeneratorService = require('./ScriptGeneratorService');
const { splitObjectName, qualified, literal } = require('./managementScripts');
const { readRecentChanges, buildRecentChangesQuery } = require('./recentChanges');
const { setFromHeader, planRestores, buildRestoreScript } = require('./backupPlanner');
const diagnostics = require('./managementDiagnostics');
const overview = require('./managementOverview');
const security = require('./managementSecurity');
const availability = require('./managementAvailability');
const management = require('./management');

const {
    cleanRows,
    rowsFromResult,
    rowsetsFromResult,
    section,
    columnsOf,
    field,
    toMb,
    intParam,
    choiceParam,
    paramHeader,
    sqlWithParams,
    tableFilter,
    propertyRows
} = require('./reportHelpers');

// SERVERPROPERTY('EngineEdition') of Azure SQL Database.
const AZURE_SQL_DATABASE = 5;
// The reports that read sys.master_files or msdb.
const INSTANCE_ONLY_REPORTS = new Set(['S2', 'S3', 'B9', 'B11', 'B21', 'B25', 'S22', 'HA1', 'HA2']);

// === Backup folder (B21) ====================================================
// The files of a folder, the way xp_dirtree lists them: a row per entry, depth first,
// `depth` counting from 1 under the folder. This rebuilds the full path of each file.
const BACKUP_EXTENSIONS = /\.(bak|trn|dif|diff|bkp|bck)$/i;
// The files whose header is read: a folder of years of backups is a long scan.
const MAX_BACKUP_FILES = 500;
const MAX_RESTORE_PLANS = 60;

function folderFiles(folder, entries) {
    const separator = folder.includes('/') && !folder.includes('\\') ? '/' : '\\';
    const base = folder.replace(/[\\/]+$/, '');
    const stack = [];
    const files = [];
    for (const entry of entries) {
        const depth = Number(field(entry, 'depth')) || 1;
        const name = String(field(entry, 'subdirectory') || '');
        stack.length = Math.min(stack.length, depth - 1);
        if (Number(field(entry, 'file')) === 1) {
            if (BACKUP_EXTENSIONS.test(name)) files.push([base, ...stack, name].join(separator));
        } else {
            stack.push(name);
        }
    }
    return files;
}

function firstLine(message) {
    return String(message || '').split(/\r?\n/)[0];
}

// The stop-at instant of the webview ('yyyy-mm-ddThh:mm:ss' or with a space), or '' when empty.
function stopAtParam(value) {
    const raw = String(value == null ? '' : value).trim().replace('T', ' ');
    if (!raw) return '';
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)) throw new Error('Stop at must be yyyy-mm-dd hh:mm:ss.');
    return raw;
}

// === Management reports =====================================================
// Every report is a read-only SELECT / DMV query run on the tab's own connection.
// A report answers { sections, sql, ... }: the sections are rendered in the
// Management tab, `sql` is the text to open in a query tab.
class ManagementReports {
    constructor({ connectionManager, databaseService }) {
        this._connectionManager = connectionManager;
        this._databaseService = databaseService;
    }

    requireDatabase(database) {
        if (!database) throw new Error('Select a database in the toolbar first.');
        return database;
    }

    async rows(database, sql, params) {
        const result = database
            ? await this._connectionManager.executeQueryInDatabase(database, sql, params || null)
            : await this._connectionManager.executeQuery(sql, params || null);
        return rowsFromResult(result);
    }

    async rowsets(database, sql, params) {
        const result = database
            ? await this._connectionManager.executeQueryInDatabase(database, sql, params || null)
            : await this._connectionManager.executeQuery(sql, params || null);
        return rowsetsFromResult(result);
    }

    // Azure SQL Database has no instance-level catalog (sys.master_files) and no msdb:
    // the reports built on them say so instead of failing with an object error.
    // A failing probe lets the report run: the server then explains itself.
    async requireInstance(label) {
        let engine = null;
        try {
            const rows = await this.rows(null, "SELECT CAST(SERVERPROPERTY('EngineEdition') AS int) AS engine_edition");
            engine = rows[0] ? Number(rows[0].engine_edition) : null;
        } catch {
            return;
        }
        if (engine === AZURE_SQL_DATABASE) {
            throw new Error(`${label} is not available on Azure SQL Database: it reads the instance catalog or msdb.`);
        }
    }

    // The restore chains of a list of backup sets, with the script of each: shared by the folder
    // (B21) and the msdb history (B25). Options: target, replace, recovery, stopAt, databaseFilter.
    async restorePlans(sets, options) {
        const { target, replace, recovery, stopAt, databaseFilter } = options;
        const databases = planRestores(sets, { database: databaseFilter });
        let paths = null;
        const fileLists = new Map();
        const planRows = [];
        const scripts = {};
        for (const database of databases) {
            for (const plan of database.plans) {
                if (planRows.length >= MAX_RESTORE_PLANS) break;
                const name = `Plan ${planRows.length + 1}`;
                let script;
                try {
                    let listing = null;
                    if (target && target.toLowerCase() !== plan.database.toLowerCase()) {
                        if (!paths) {
                            const defaults = await this.rows(null, `SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(260)) AS data_path,
       CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS nvarchar(260)) AS log_path`);
                            paths = { data: defaults[0] && defaults[0].data_path, log: defaults[0] && defaults[0].log_path };
                        }
                        const full = plan.steps[0];
                        const key = `${full.file}|${full.position}`;
                        if (!fileLists.has(key)) {
                            const list = await this.rows(null, 'RESTORE FILELISTONLY FROM DISK = @path WITH FILE = @position', { path: full.file, position: full.position });
                            fileLists.set(key, list.map(row => ({ logicalName: field(row, 'LogicalName'), physicalName: field(row, 'PhysicalName'), type: field(row, 'Type') })));
                        }
                        listing = fileLists.get(key);
                    }
                    script = buildRestoreScript(plan, { target, replace, recovery, stopAt, files: listing, paths });
                } catch (error) {
                    script = `-- This path cannot be scripted: ${firstLine(error.message)}`;
                }
                scripts[name] = script;
                planRows.push({
                    plan: name,
                    database: plan.database,
                    chain: plan.text,
                    restore_from: plan.from,
                    restore_to: plan.to,
                    size_mb: plan.sizeMb,
                    warnings: plan.warnings.join(' ')
                });
            }
        }
        const found = [];
        for (const database of databases) {
            const own = sets.filter(item => item.database.toLowerCase() === database.name.toLowerCase());
            own.sort((a, b) => (b.finish || '') < (a.finish || '') ? -1 : 1);
            for (const set of own) {
                found.push({
                    database: set.database,
                    type: set.typeLabel,
                    backup_start: set.start,
                    backup_finish: set.finish,
                    size_mb: Math.round(set.sizeBytes / 1048576 * 100) / 100,
                    copy_only: set.copyOnly ? 'YES' : '',
                    file: set.file,
                    part: set.familyCount > 1 ? `${set.familyNumber} of ${set.familyCount}` : '',
                    position: set.position
                });
            }
        }
        return { databases, planRows, scripts, found };
    }

    // B25: the same restore chains, from the msdb history of the selected database instead of
    // the headers of files: the files the history names may have been moved or deleted since.
    async restoreHistory(database, p) {
        const db = this.requireDatabase(database);
        const days = intParam(p.days, 'Days', 1, 3650, 30);
        const replace = choiceParam(p.replace, 'Replace existing', ['NO', 'YES'], 'NO') === 'YES';
        const recovery = choiceParam(p.recovery, 'Recovery', ['RECOVERY', 'NORECOVERY'], 'RECOVERY');
        const stopAt = stopAtParam(p.stopAt);
        const target = String(p.target == null ? '' : p.target).trim();
        const sql = `SELECT bs.database_name AS DatabaseName,
       CASE bs.type WHEN 'D' THEN 1 WHEN 'L' THEN 2 WHEN 'I' THEN 5 ELSE 0 END AS BackupType,
       bs.position AS Position, bs.first_lsn AS FirstLSN, bs.last_lsn AS LastLSN, bs.checkpoint_lsn AS CheckpointLSN,
       bs.differential_base_lsn AS DifferentialBaseLSN, bs.backup_start_date AS BackupStartDate,
       bs.backup_finish_date AS BackupFinishDate, ISNULL(bs.compressed_backup_size, bs.backup_size) AS BackupSize,
       bs.is_copy_only AS IsCopyOnly, bmf.physical_device_name AS PhysicalDeviceName,
       bs.backup_set_uuid AS BackupSetGUID, bs.differential_base_guid AS DifferentialBaseGUID,
       bs.first_recovery_fork_guid AS FirstRecoveryForkID, bs.last_recovery_fork_guid AS RecoveryForkID, bs.fork_point_lsn AS ForkPointLSN,
       bmf.family_sequence_number AS FamilySequenceNumber,
       (SELECT COUNT(DISTINCT f.family_sequence_number) FROM msdb.dbo.backupmediafamily f WHERE f.media_set_id = bs.media_set_id) AS FamilyCount
FROM msdb.dbo.backupset bs
JOIN msdb.dbo.backupmediafamily bmf ON bmf.media_set_id = bs.media_set_id
WHERE bs.database_name = @database AND bs.type IN ('D', 'I', 'L') AND bmf.device_type = 2
  AND bs.backup_finish_date >= DATEADD(DAY, -${days}, GETDATE())
ORDER BY bs.backup_finish_date, bs.backup_set_id, bmf.mirror, bmf.family_sequence_number`;
        const history = await this.rows(null, sql, { database: db });
        const sets = history.map(row => setFromHeader(String(row.PhysicalDeviceName), row));
        const { databases, planRows, scripts, found } = await this.restorePlans(sets, { target, replace, recovery, stopAt, databaseFilter: db });
        const notes = [`Disk backups of ${db} of the last ${days} day${days === 1 ? '' : 's'} in the msdb history; the files may have been moved or deleted since, nothing is checked on disk (the folder report reads the files themselves).`];
        for (const entry of databases) notes.push(...entry.warnings.map(text => `${entry.name}: ${text}`));
        if (sets.length === 0) notes.push('The history holds no disk backup of this database in that period.');
        if (planRows.length >= MAX_RESTORE_PLANS) notes.push(`Only the first ${MAX_RESTORE_PLANS} restore paths are listed.`);
        notes.push('Nothing is restored: click a plan to open its script in a new query tab, and read it before running it.');
        return {
            sections: [
                section('Restore paths', ['plan', 'database', 'chain', 'restore_from', 'restore_to', 'size_mb', 'warnings'], planRows),
                section('Backups in the history', ['database', 'type', 'backup_start', 'backup_finish', 'size_mb', 'copy_only', 'file', 'part', 'position'], found)
            ],
            sql: sqlWithParams(sql, { database: db }),
            note: notes.join(' '),
            rowLink: { kind: 'openScript', column: 'plan', scripts }
        };
    }

    // B21: lists the backup files of a folder (the server reads its own disks), reads the header
    // of each and answers the restore chains they allow, with the T-SQL of each chain.
    async backupPaths(p) {
        const folder = String(p.folder == null ? '' : p.folder).trim();
        if (!folder) throw new Error('Backup folder is required.');
        const recursive = choiceParam(p.recursive, 'Subfolders', ['YES', 'NO'], 'YES') === 'YES';
        const replace = choiceParam(p.replace, 'Replace existing', ['NO', 'YES'], 'NO') === 'YES';
        const recovery = choiceParam(p.recovery, 'Recovery', ['RECOVERY', 'NORECOVERY'], 'RECOVERY');
        const stopAt = stopAtParam(p.stopAt);
        const target = String(p.target == null ? '' : p.target).trim();
        const databaseFilter = String(p.databaseFilter == null ? '' : p.databaseFilter).trim();

        let entries;
        try {
            entries = await this.rows(null, 'EXEC master.sys.xp_dirtree @folder, @depth, 1', { folder, depth: recursive ? 0 : 1 });
        } catch (error) {
            throw new Error(`The folder cannot be listed: ${firstLine(error.message)}`);
        }
        const allFiles = folderFiles(folder, entries);
        const files = allFiles.slice(0, MAX_BACKUP_FILES);
        const sets = [];
        const skipped = [];
        for (const file of files) {
            try {
                const headers = await this.rows(null, 'RESTORE HEADERONLY FROM DISK = @path', { path: file });
                // Whether the backup was written on this file alone, or on several at once.
                const [label = {}] = await this.rows(null, 'RESTORE LABELONLY FROM DISK = @path', { path: file });
                const media = { FamilyCount: field(label, 'FamilyCount'), FamilySequenceNumber: field(label, 'FamilySequenceNumber') };
                for (const header of headers) sets.push(setFromHeader(file, { ...header, ...media }));
            } catch (error) {
                skipped.push({ file, reason: firstLine(error.message) });
            }
        }

        const { databases, planRows, scripts, found } = await this.restorePlans(sets, { target, replace, recovery, stopAt, databaseFilter });

        const notes = [];
        if (allFiles.length === 0) notes.push('No backup file (.bak, .trn, .dif, .diff, .bkp, .bck) was found: the folder may not exist, or the SQL Server service account cannot read it. The folder is read by the server, not by this machine.');
        if (allFiles.length > files.length) notes.push(`Only the first ${MAX_BACKUP_FILES} of ${allFiles.length} files were read: give a narrower folder.`);
        for (const database of databases) notes.push(...database.warnings.map(text => `${database.name}: ${text}`));
        if (databaseFilter && databases.length === 0 && sets.length > 0) notes.push(`No backup of the database ${databaseFilter} was found among the ${sets.length} backup set(s) read.`);
        if (planRows.length >= MAX_RESTORE_PLANS) notes.push(`Only the first ${MAX_RESTORE_PLANS} restore paths are listed.`);
        notes.push('Nothing is restored: click a plan to open its script in a new query tab, and read it before running it.');

        const statements = [`EXEC master.sys.xp_dirtree ${literal(folder)}, ${recursive ? 0 : 1}, 1;`];
        for (const file of files.slice(0, 20)) statements.push(`RESTORE HEADERONLY FROM DISK = ${literal(file)};`, `RESTORE LABELONLY FROM DISK = ${literal(file)};`);
        return {
            sections: [
                section('Restore paths', ['plan', 'database', 'chain', 'restore_from', 'restore_to', 'size_mb', 'warnings'], planRows),
                section('Backups found', ['database', 'type', 'backup_start', 'backup_finish', 'size_mb', 'copy_only', 'file', 'part', 'position'], found),
                section('Files skipped', ['file', 'reason'], skipped)
            ],
            sql: statements.join('\n'),
            note: notes.join(' '),
            rowLink: { kind: 'openScript', column: 'plan', scripts }
        };
    }

    async run(action, database, params) {
        const p = params || {};
        if (management.reports[action]) return management.runReport(this, action, database, p);
        if (action === 'S0') return overview.run(this);
        if (diagnostics.DIAGNOSTIC_REPORTS.has(action)) return diagnostics.run(this, action, database, p);
        if (security.SECURITY_REPORTS.has(action)) return security.run(this, action, database, p);
        if (availability.AVAILABILITY_REPORTS.has(action)) return availability.run(this, action, database, p);
        if (INSTANCE_ONLY_REPORTS.has(action)) await this.requireInstance(`Report ${action}`);
        switch (action) {
            // === Server =========================================================
            case 'S1': {
                const propsSql = `SELECT CAST(SERVERPROPERTY('ServerName') AS nvarchar(128)) AS server_name,
       CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS product_version,
       CAST(SERVERPROPERTY('ProductLevel') AS nvarchar(128)) AS product_level,
       CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS edition,
       CAST(SERVERPROPERTY('EngineEdition') AS int) AS engine_edition,
       CAST(SERVERPROPERTY('Collation') AS nvarchar(128)) AS collation_name,
       CAST(SERVERPROPERTY('MachineName') AS nvarchar(128)) AS machine_name,
       CAST(SERVERPROPERTY('InstanceName') AS nvarchar(128)) AS instance_name,
       CAST(SERVERPROPERTY('IsClustered') AS int) AS is_clustered,
       CAST(SERVERPROPERTY('IsIntegratedSecurityOnly') AS int) AS integrated_security_only,
       CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(260)) AS default_data_path,
       CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS nvarchar(260)) AS default_log_path,
       CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS nvarchar(260)) AS default_backup_path,
       @@VERSION AS version_text`;
                const sysSql = `SELECT cpu_count, hyperthread_ratio,
       CAST(physical_memory_kb / 1024.0 AS decimal(18,1)) AS physical_memory_mb,
       CAST(committed_kb / 1024.0 AS decimal(18,1)) AS committed_mb,
       CAST(committed_target_kb / 1024.0 AS decimal(18,1)) AS committed_target_mb,
       CONVERT(varchar(19), sqlserver_start_time, 120) AS sqlserver_start_time,
       affinity_type_desc
FROM sys.dm_os_sys_info`;
                const properties = await this.rows(null, propsSql);
                const system = await this.rows(null, sysSql);
                const row = properties[0] || {};
                const propertyList = propertyRows([
                    ['Server name', row.server_name],
                    ['Product version', row.product_version],
                    ['Product level', row.product_level],
                    ['Edition', row.edition],
                    ['Engine edition', row.engine_edition],
                    ['Collation', row.collation_name],
                    ['Machine', row.machine_name],
                    ['Instance', row.instance_name],
                    ['Clustered', row.is_clustered],
                    ['Integrated security only', row.integrated_security_only],
                    ['Default data path', row.default_data_path],
                    ['Default log path', row.default_log_path],
                    ['Default backup path', row.default_backup_path]
                ]);
                return {
                    sections: [
                        section('Server', ['property', 'value'], propertyList),
                        section('System', ['cpu_count', 'hyperthread_ratio', 'physical_memory_mb', 'committed_mb', 'committed_target_mb', 'sqlserver_start_time', 'affinity_type_desc'], system),
                        section('Version', ['version'], row.version_text ? [{ version: row.version_text }] : [])
                    ],
                    sql: propsSql + ';\n' + sysSql + ';'
                };
            }
            case 'S2': {
                const sql = `SELECT d.name,
       d.state_desc,
       d.recovery_model_desc,
       d.compatibility_level,
       d.collation_name,
       CAST(ISNULL(SUM(CASE WHEN mf.type = 0 THEN mf.size ELSE 0 END), 0) * 8.0 / 1024 AS decimal(18,2)) AS data_mb,
       CAST(ISNULL(SUM(CASE WHEN mf.type = 1 THEN mf.size ELSE 0 END), 0) * 8.0 / 1024 AS decimal(18,2)) AS log_mb,
       d.is_read_only
FROM sys.databases d
LEFT JOIN sys.master_files mf ON mf.database_id = d.database_id
GROUP BY d.database_id, d.name, d.state_desc, d.recovery_model_desc, d.compatibility_level, d.collation_name, d.create_date, d.is_read_only
ORDER BY CASE WHEN d.database_id <= 4 THEN 0 ELSE 1 END, d.name`;
                const rows = await this.rows(null, sql);
                return {
                    sections: [section('Databases', ['name', 'state_desc', 'recovery_model_desc', 'compatibility_level', 'collation_name', 'data_mb', 'log_mb', 'is_read_only'], rows)],
                    sql,
                    rowLink: { kind: 'selectDatabase', column: 'name' }
                };
            }
            case 'S3': {
                const sql = `SELECT d.name AS database_name, mf.name AS logical_name, mf.type_desc, mf.physical_name,
       CAST(mf.size * 8.0 / 1024 AS decimal(18,2)) AS file_size_mb,
       CASE WHEN mf.max_size = -1 THEN 'UNLIMITED' ELSE CAST(CAST(mf.max_size * 8.0 / 1024 AS decimal(18,2)) AS varchar(32)) END AS max_size_mb,
       CASE WHEN mf.is_percent_growth = 1 THEN CAST(mf.growth AS varchar(10)) + '%'
            ELSE CAST(CAST(mf.growth * 8.0 / 1024 AS decimal(18,2)) AS varchar(32)) + ' MB' END AS growth,
       vs.volume_mount_point,
       CAST(vs.total_bytes / 1048576.0 AS decimal(18,2)) AS volume_size_mb,
       CAST((vs.total_bytes - vs.available_bytes) / 1048576.0 AS decimal(18,2)) AS volume_used_mb,
       CAST(vs.available_bytes / 1048576.0 AS decimal(18,2)) AS volume_free_mb,
       CAST(vs.available_bytes * 100.0 / NULLIF(vs.total_bytes, 0) AS decimal(5,2)) AS volume_free_pct
FROM sys.master_files mf
JOIN sys.databases d ON d.database_id = mf.database_id
OUTER APPLY sys.dm_os_volume_stats(mf.database_id, mf.file_id) vs
ORDER BY d.name, mf.file_id`;
                const rows = await this.rows(null, sql);
                return {
                    sections: [section('Files', ['database_name', 'logical_name', 'type_desc', 'physical_name', 'file_size_mb', 'max_size_mb', 'growth', 'volume_mount_point', 'volume_size_mb', 'volume_used_mb', 'volume_free_mb', 'volume_free_pct'], rows)],
                    sql
                };
            }
            case 'S4': {
                const top = intParam(p.top, 'Top', 1, 100, 20);
                const sort = choiceParam(p.sort, 'Sort', ['CPU', 'DURATION', 'READS', 'EXECUTIONS'], 'CPU');
                const order = { CPU: 'qs.total_worker_time', DURATION: 'qs.total_elapsed_time', READS: 'qs.total_logical_reads', EXECUTIONS: 'qs.execution_count' }[sort];
                const sql = `SELECT TOP (${top}) qs.execution_count,
       CAST(qs.total_worker_time / 1000.0 AS decimal(18,2)) AS total_cpu_ms,
       CAST(qs.total_worker_time / NULLIF(qs.execution_count, 0) / 1000.0 AS decimal(18,2)) AS avg_cpu_ms,
       CAST(qs.total_elapsed_time / 1000.0 AS decimal(18,2)) AS total_duration_ms,
       CAST(qs.total_elapsed_time / NULLIF(qs.execution_count, 0) / 1000.0 AS decimal(18,2)) AS avg_duration_ms,
       qs.total_logical_reads,
       CAST(qs.total_logical_reads / NULLIF(qs.execution_count, 0) AS decimal(18,2)) AS avg_logical_reads,
       CONVERT(varchar(19), qs.last_execution_time, 120) AS last_execution_time,
       DB_NAME(st.dbid) AS database_name,
       CASE WHEN st.objectid IS NOT NULL THEN OBJECT_SCHEMA_NAME(st.objectid, st.dbid) + '.' + OBJECT_NAME(st.objectid, st.dbid) END AS object_name,
       SUBSTRING(st.text, (qs.statement_start_offset / 2) + 1,
           ((CASE qs.statement_end_offset WHEN -1 THEN DATALENGTH(st.text) ELSE qs.statement_end_offset END - qs.statement_start_offset) / 2) + 1) AS query_text
FROM sys.dm_exec_query_stats qs
CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st
ORDER BY ${order} DESC`;
                const rows = await this.rows(null, sql);
                return {
                    sections: [section('Queries', ['execution_count', 'total_cpu_ms', 'avg_cpu_ms', 'total_duration_ms', 'avg_duration_ms', 'total_logical_reads', 'avg_logical_reads', 'last_execution_time', 'database_name', 'object_name', 'query_text'], rows)],
                    sql
                };
            }
            case 'S5': {
                const sql = `SELECT name, value, value_in_use, minimum, maximum, is_dynamic, is_advanced, description
FROM sys.configurations ORDER BY name`;
                const rows = await this.rows(null, sql);
                return {
                    sections: [section('Configuration', ['name', 'value', 'value_in_use', 'minimum', 'maximum', 'is_dynamic', 'is_advanced', 'description'], rows)],
                    sql
                };
            }
            case 'S7': {
                const sql = `SELECT s.session_id, s.login_name, s.host_name, s.program_name,
       DB_NAME(s.database_id) AS database_name, s.status, s.cpu_time, s.open_transaction_count,
       r.command, r.blocking_session_id, r.wait_type, r.wait_time, r.cpu_time AS request_cpu_time,
       SUBSTRING(t.text, (r.statement_start_offset / 2) + 1,
           ((CASE r.statement_end_offset WHEN -1 THEN DATALENGTH(t.text) ELSE r.statement_end_offset END - r.statement_start_offset) / 2) + 1) AS current_query
FROM sys.dm_exec_sessions s
LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
WHERE s.is_user_process = 1
ORDER BY s.session_id`;
                const rows = await this.rows(null, sql);
                return {
                    sections: [section('Sessions', ['session_id', 'login_name', 'host_name', 'program_name', 'database_name', 'status', 'cpu_time', 'open_transaction_count', 'command', 'blocking_session_id', 'wait_type', 'wait_time', 'request_cpu_time', 'current_query'], rows)],
                    sql
                };
            }
            case 'S8': {
                const blockingSql = `SELECT r.session_id AS blocked_session_id, r.blocking_session_id,
       s.login_name AS blocked_login, bs.login_name AS blocking_login,
       DB_NAME(r.database_id) AS database_name, r.wait_type, r.wait_time,
       r.command AS blocked_command, br.command AS blocking_command,
       SUBSTRING(t.text, (r.statement_start_offset / 2) + 1,
           ((CASE r.statement_end_offset WHEN -1 THEN DATALENGTH(t.text) ELSE r.statement_end_offset END - r.statement_start_offset) / 2) + 1) AS blocked_query,
       SUBSTRING(bt.text, (br.statement_start_offset / 2) + 1,
           ((CASE br.statement_end_offset WHEN -1 THEN DATALENGTH(bt.text) ELSE br.statement_end_offset END - br.statement_start_offset) / 2) + 1) AS blocking_query
FROM sys.dm_exec_requests r
JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id
LEFT JOIN sys.dm_exec_sessions bs ON bs.session_id = r.blocking_session_id
LEFT JOIN sys.dm_exec_requests br ON br.session_id = r.blocking_session_id
OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
OUTER APPLY sys.dm_exec_sql_text(br.sql_handle) bt
WHERE r.blocking_session_id <> 0 OR EXISTS (SELECT 1 FROM sys.dm_exec_requests x WHERE x.blocking_session_id = r.session_id)
ORDER BY r.session_id`;
                const waitingSql = `SELECT wt.session_id, s.login_name, wt.wait_type, wt.wait_duration_ms, wt.blocking_session_id, wt.resource_description
FROM sys.dm_os_waiting_tasks wt
JOIN sys.dm_exec_sessions s ON s.session_id = wt.session_id
WHERE s.is_user_process = 1
ORDER BY wt.wait_duration_ms DESC`;
                const locksSql = `SELECT l.request_session_id AS session_id, s.login_name, DB_NAME(l.resource_database_id) AS database_name,
       l.resource_type, l.request_mode, l.request_status, l.resource_description
FROM sys.dm_tran_locks l
JOIN sys.dm_exec_sessions s ON s.session_id = l.request_session_id
WHERE s.is_user_process = 1
ORDER BY l.request_session_id, l.resource_type`;
                const blocking = await this.rows(null, blockingSql);
                const waiting = await this.rows(null, waitingSql);
                const locks = await this.rows(null, locksSql);
                return {
                    sections: [
                        section('Blocking', ['blocked_session_id', 'blocking_session_id', 'blocked_login', 'blocking_login', 'database_name', 'wait_type', 'wait_time', 'blocked_command', 'blocking_command', 'blocked_query', 'blocking_query'], blocking),
                        section('Waiting tasks', ['session_id', 'login_name', 'wait_type', 'wait_duration_ms', 'blocking_session_id', 'resource_description'], waiting),
                        section('Locks', ['session_id', 'login_name', 'database_name', 'resource_type', 'request_mode', 'request_status', 'resource_description'], locks)
                    ],
                    sql: [blockingSql, waitingSql, locksSql].join(';\n')
                };
            }
            case 'S9': {
                const sql = `SELECT name, product, provider, data_source, catalog, collation_name,
       is_linked, is_data_access_enabled, is_collation_compatible
FROM sys.servers WHERE is_linked = 1 ORDER BY name`;
                const rows = await this.rows(null, sql);
                return {
                    sections: [section('Linked servers', ['name', 'product', 'provider', 'data_source', 'catalog', 'collation_name', 'is_linked', 'is_data_access_enabled', 'is_collation_compatible'], rows)],
                    sql
                };
            }

            // === Server: Database Mail (msdb) ===================================
            case 'S22': {
                const xpsSql = "SELECT CAST(value_in_use AS int) AS xps_enabled FROM sys.configurations WHERE name = 'Database Mail XPs'";
                const profilesSql = `SELECT p.name AS profile_name, p.description,
       ISNULL(STUFF((SELECT ', ' + a.name
                     FROM msdb.dbo.sysmail_profileaccount pa
                     JOIN msdb.dbo.sysmail_account a ON a.account_id = pa.account_id
                     WHERE pa.profile_id = p.profile_id
                     ORDER BY pa.sequence_number
                     FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, ''), '') AS accounts,
       CONVERT(varchar(19), p.last_mod_datetime, 120) AS last_modified
FROM msdb.dbo.sysmail_profile p
ORDER BY p.name`;
                const accountsSql = `SELECT a.name AS account_name, a.email_address, a.display_name, a.replyto_address,
       s.servername AS mail_server, s.port, s.username, s.enable_ssl, s.use_default_credentials, s.timeout
FROM msdb.dbo.sysmail_account a
LEFT JOIN msdb.dbo.sysmail_server s ON s.account_id = a.account_id
ORDER BY a.name, s.servername`;
                const configurationSql = `SELECT paramname, paramvalue, description
FROM msdb.dbo.sysmail_configuration
ORDER BY paramname`;
                const logSql = `SELECT TOP (50) CONVERT(varchar(19), l.log_date, 120) AS log_date, l.event_type, l.mailitem_id, l.account_id, l.description
FROM msdb.dbo.sysmail_log l
ORDER BY l.log_date DESC, l.log_id DESC`;
                const xps = await this.rows(null, xpsSql);
                const profiles = await this.rows(null, profilesSql);
                const accounts = await this.rows(null, accountsSql);
                const configuration = await this.rows(null, configurationSql);
                const log = await this.rows(null, logSql);
                const enabled = xps[0] && Number(xps[0].xps_enabled) === 1;
                return {
                    sections: [
                        section('Profiles', ['profile_name', 'description', 'accounts', 'last_modified'], profiles),
                        section('Accounts and mail servers', ['account_name', 'email_address', 'display_name', 'replyto_address', 'mail_server', 'port', 'username', 'enable_ssl', 'use_default_credentials', 'timeout'], accounts),
                        section('Configuration', ['paramname', 'paramvalue', 'description'], configuration),
                        section('Recent log', ['log_date', 'event_type', 'mailitem_id', 'account_id', 'description'], log)
                    ],
                    sql: [xpsSql, profilesSql, accountsSql, configurationSql, logSql].join(';\n') + ';',
                    note: (enabled ? 'Database Mail XPs is enabled on this server.' : 'Database Mail XPs is disabled: "Script Database Mail profile" enables it in its script.')
                        + (profiles.length ? ` ${profiles.length} profile${profiles.length === 1 ? '' : 's'} and ${accounts.length} account${accounts.length === 1 ? '' : 's'}.` : ' No profile is configured yet.')
                };
            }

            // === Index: full-text ===============================================
            case 'I11': {
                const db = this.requireDatabase(database);
                const catalogsSql = `SELECT fc.fulltext_catalog_id, fc.name AS catalog_name, fc.is_default, fc.is_accent_sensitivity_on,
       fc.path AS catalog_path, fc.is_importing
FROM sys.fulltext_catalogs fc
ORDER BY fc.name`;
                const indexesSql = `SELECT s.name AS schema_name, t.name AS table_name, fc.name AS catalog_name, fi.is_enabled,
       fi.change_tracking_state_desc, fi.crawl_type_desc, fi.has_crawl_completed, fi.stoplist_id,
       CONVERT(varchar(19), fi.crawl_start_date, 120) AS crawl_start,
       CONVERT(varchar(19), fi.crawl_end_date, 120) AS crawl_end,
       ISNULL(STUFF((SELECT ', ' + c.name
                     FROM sys.fulltext_index_columns fic
                     JOIN sys.columns c ON c.object_id = fic.object_id AND c.column_id = fic.column_id
                     WHERE fic.object_id = fi.object_id
                     ORDER BY c.column_id
                     FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, ''), '') AS columns
FROM sys.fulltext_indexes fi
JOIN sys.tables t ON t.object_id = fi.object_id
JOIN sys.schemas s ON s.schema_id = t.schema_id
LEFT JOIN sys.fulltext_catalogs fc ON fc.fulltext_catalog_id = fi.fulltext_catalog_id
ORDER BY s.name, t.name`;
                const catalogs = await this.rows(db, catalogsSql);
                const indexes = await this.rows(db, indexesSql);
                return {
                    sections: [
                        section('Full-text catalogs', ['fulltext_catalog_id', 'catalog_name', 'is_default', 'is_accent_sensitivity_on', 'catalog_path', 'is_importing'], catalogs),
                        section('Full-text indexes', ['schema_name', 'table_name', 'catalog_name', 'is_enabled', 'change_tracking_state_desc', 'crawl_type_desc', 'has_crawl_completed', 'stoplist_id', 'crawl_start', 'crawl_end', 'columns'], indexes)
                    ],
                    sql: catalogsSql + ';\n' + indexesSql + ';',
                    note: (catalogs.length || indexes.length)
                        ? `${catalogs.length} full-text catalog${catalogs.length === 1 ? '' : 's'} and ${indexes.length} full-text index${indexes.length === 1 ? '' : 'es'}.`
                        : 'No full-text catalog or index in this database. "Script full-text index" creates one on a table that has a primary key or a unique index.'
                };
            }

            // === Database ========================================================
            case 'B1': {
                const db = this.requireDatabase(database);
                const infoSql = `SELECT d.name, SUSER_SNAME(d.owner_sid) AS owner_name, CONVERT(varchar(19), d.create_date, 120) AS created,
       d.state_desc, d.collation_name, d.compatibility_level, d.recovery_model_desc,
       d.is_read_only, d.is_auto_close_on, d.is_auto_shrink_on, d.page_verify_option_desc,
       d.is_read_committed_snapshot_on, d.snapshot_isolation_state_desc,
       d.is_trustworthy_on, d.is_db_chaining_on, d.is_auto_update_stats_on, d.is_auto_create_stats_on,
       d.containment_desc
FROM sys.databases d WHERE d.name = DB_NAME()`;
                const filesSql = `SELECT f.name AS logical_name, f.type_desc, f.physical_name,
       CAST(f.size * 8.0 / 1024 AS decimal(18,2)) AS size_mb,
       CAST(ISNULL(CAST(FILEPROPERTY(f.name, 'SpaceUsed') AS bigint), 0) * 8.0 / 1024 AS decimal(18,2)) AS used_mb,
       CAST((f.size - ISNULL(CAST(FILEPROPERTY(f.name, 'SpaceUsed') AS bigint), 0)) * 8.0 / 1024 AS decimal(18,2)) AS free_mb,
       CASE WHEN f.max_size = -1 THEN 'UNLIMITED' ELSE CAST(CAST(f.max_size * 8.0 / 1024 AS decimal(18,2)) AS varchar(32)) END AS max_size_mb,
       CASE WHEN f.is_percent_growth = 1 THEN CAST(f.growth AS varchar(10)) + '%'
            ELSE CAST(CAST(f.growth * 8.0 / 1024 AS decimal(18,2)) AS varchar(32)) + ' MB' END AS growth
FROM sys.database_files f ORDER BY f.file_id`;
                const info = await this.rows(db, infoSql);
                const files = await this.rows(db, filesSql);
                const row = info[0] || {};
                const properties = propertyRows([
                    ['Name', row.name], ['Owner', row.owner_name], ['Created', row.created], ['State', row.state_desc],
                    ['Collation', row.collation_name], ['Compatibility level', row.compatibility_level],
                    ['Recovery model', row.recovery_model_desc], ['Read-only', row.is_read_only],
                    ['Auto close', row.is_auto_close_on], ['Auto shrink', row.is_auto_shrink_on],
                    ['Page verify', row.page_verify_option_desc], ['Read committed snapshot', row.is_read_committed_snapshot_on],
                    ['Snapshot isolation', row.snapshot_isolation_state_desc], ['Trustworthy', row.is_trustworthy_on],
                    ['DB chaining', row.is_db_chaining_on], ['Auto update statistics', row.is_auto_update_stats_on],
                    ['Auto create statistics', row.is_auto_create_stats_on], ['Containment', row.containment_desc]
                ]);
                return {
                    sections: [
                        section('Database', ['property', 'value'], properties),
                        section('Files', ['logical_name', 'type_desc', 'physical_name', 'size_mb', 'used_mb', 'free_mb', 'max_size_mb', 'growth'], files)
                    ],
                    sql: infoSql + ';\n' + filesSql + ';'
                };
            }
            case 'B3': {
                const db = this.requireDatabase(database);
                const sql = `SELECT f.name AS logical_name, f.type_desc, f.physical_name,
       CAST(f.size * 8.0 / 1024 AS decimal(18,2)) AS size_mb,
       CAST(ISNULL(CAST(FILEPROPERTY(f.name, 'SpaceUsed') AS bigint), 0) * 8.0 / 1024 AS decimal(18,2)) AS used_mb,
       CAST((f.size - ISNULL(CAST(FILEPROPERTY(f.name, 'SpaceUsed') AS bigint), 0)) * 8.0 / 1024 AS decimal(18,2)) AS free_mb,
       CAST((f.size - ISNULL(CAST(FILEPROPERTY(f.name, 'SpaceUsed') AS bigint), 0)) * 100.0 / NULLIF(f.size, 0) AS decimal(5,2)) AS free_pct,
       CASE WHEN f.max_size = -1 THEN 'UNLIMITED' ELSE CAST(CAST(f.max_size * 8.0 / 1024 AS decimal(18,2)) AS varchar(32)) END AS max_size_mb,
       CASE WHEN f.is_percent_growth = 1 THEN CAST(f.growth AS varchar(10)) + '%'
            ELSE CAST(CAST(f.growth * 8.0 / 1024 AS decimal(18,2)) AS varchar(32)) + ' MB' END AS growth
FROM sys.database_files f ORDER BY f.file_id`;
                const rows = await this.rows(db, sql);
                return {
                    sections: [section('Files', ['logical_name', 'type_desc', 'physical_name', 'size_mb', 'used_mb', 'free_mb', 'free_pct', 'max_size_mb', 'growth'], rows)],
                    sql
                };
            }
            case 'B9': {
                const path = String(p.path == null ? '' : p.path).trim();
                if (!path) throw new Error('Backup file is required.');
                const display = literal(path);
                // VERIFYONLY reads the whole backup: on a big file it runs for a long time, so it is
                // opt-in, and its failure is a finding of the report, not a failure of the report.
                const verifyRequested = String(p.verify == null ? '' : p.verify).trim().toUpperCase() === 'YES';
                const header = await this.rows(null, 'RESTORE HEADERONLY FROM DISK = @path', { path });
                const files = await this.rows(null, 'RESTORE FILELISTONLY FROM DISK = @path', { path });
                let verifyRows = [];
                let verifyColumns = ['verification'];
                if (verifyRequested) {
                    try {
                        const verify = await this.rows(null, 'RESTORE VERIFYONLY FROM DISK = @path', { path });
                        verifyRows = verify.length ? cleanRows(verify) : [{ verification: 'Backup set is valid.' }];
                        if (verify.length) verifyColumns = Object.keys(verify[0]);
                    } catch (error) {
                        verifyRows = [{ verification: `The backup set is not valid: ${error.message}` }];
                    }
                }
                const headerRows = header.map(row => ({
                    backup_name: field(row, 'BackupName'),
                    database_name: field(row, 'DatabaseName'),
                    backup_type: field(row, 'BackupType'),
                    backup_start: field(row, 'BackupStartDate'),
                    backup_finish: field(row, 'BackupFinishDate'),
                    backup_size_mb: toMb(field(row, 'BackupSize')),
                    compressed: field(row, 'Compressed'),
                    position: field(row, 'Position'),
                    server_name: field(row, 'ServerName'),
                    compatibility_level: field(row, 'CompatibilityLevel')
                }));
                const fileRows = files.map(row => ({
                    logical_name: field(row, 'LogicalName'),
                    physical_name: field(row, 'PhysicalName'),
                    type: field(row, 'Type'),
                    filegroup_name: field(row, 'FileGroupName'),
                    size_mb: toMb(field(row, 'Size'))
                }));
                const statements = [
                    'RESTORE HEADERONLY FROM DISK = ' + display + ';',
                    'RESTORE FILELISTONLY FROM DISK = ' + display + ';'
                ];
                const sections = [
                    section('Headers', ['backup_name', 'database_name', 'backup_type', 'backup_start', 'backup_finish', 'backup_size_mb', 'compressed', 'position', 'server_name', 'compatibility_level'], headerRows),
                    section('Files', ['logical_name', 'physical_name', 'type', 'filegroup_name', 'size_mb'], fileRows)
                ];
                if (verifyRequested) {
                    statements.push('RESTORE VERIFYONLY FROM DISK = ' + display + ';');
                    sections.push(section('Verification', verifyColumns, verifyRows));
                }
                return {
                    sections,
                    sql: statements.join('\n'),
                    note: 'These statements only read the backup file; no database is restored.'
                        + (verifyRequested ? '' : ' Verify reads the whole backup: choose it for a file you want checked.')
                };
            }
            case 'B21':
                return this.backupPaths(p);
            case 'B25':
                return this.restoreHistory(database, p);
            case 'B11': {
                const db = this.requireDatabase(database);
                const sql = `SELECT TOP (200) bs.database_name, bs.type AS backup_type_code,
       CASE bs.type WHEN 'D' THEN 'Full' WHEN 'I' THEN 'Differential' WHEN 'L' THEN 'Log'
            WHEN 'F' THEN 'File/Filegroup' WHEN 'G' THEN 'Differential file' WHEN 'P' THEN 'Partial'
            WHEN 'Q' THEN 'Differential partial' ELSE bs.type END AS backup_type,
       CONVERT(varchar(19), bs.backup_start_date, 120) AS backup_start,
       CONVERT(varchar(19), bs.backup_finish_date, 120) AS backup_finish,
       CAST(bs.backup_size / 1048576.0 AS decimal(18,2)) AS backup_size_mb,
       CAST(CASE WHEN bs.compressed_backup_size IS NULL THEN bs.backup_size ELSE bs.compressed_backup_size END / 1048576.0 AS decimal(18,2)) AS compressed_size_mb,
       bs.is_copy_only, bmf.physical_device_name AS media, bs.position
FROM msdb.dbo.backupset bs
LEFT JOIN msdb.dbo.backupmediafamily bmf ON bmf.media_set_id = bs.media_set_id
WHERE bs.database_name = @database
ORDER BY bs.backup_finish_date DESC`;
                const lookup = { database: db };
                const rows = await this.rows(null, sql, lookup);
                return {
                    sections: [section('Backups', ['database_name', 'backup_type_code', 'backup_type', 'backup_start', 'backup_finish', 'backup_size_mb', 'compressed_size_mb', 'is_copy_only', 'media', 'position'], rows)],
                    sql: sqlWithParams(sql, lookup)
                };
            }
            case 'B16': {
                const db = this.requireDatabase(database);
                const minutes = intParam(p.minutes, 'Minutes', 1, 525600, 60);
                const data = await readRecentChanges(this._connectionManager, db, minutes);
                const rows = data.items.map(item => ({
                    kind: item.kind, schema: item.schema, name: item.name, status: item.status,
                    created: item.created, modified: item.modified, parent: item.parent
                }));
                return {
                    sections: [section('Changes', ['kind', 'schema', 'name', 'status', 'created', 'modified', 'parent'], rows)],
                    sql: buildRecentChangesQuery(data.minutes),
                    compareLink: true,
                    note: `Since ${data.since || ''} (server time ${data.serverTime || ''})${data.truncated ? ' · list truncated' : ''}.`
                };
            }

            // === Table ==========================================================
            case 'T1': {
                const db = this.requireDatabase(database);
                const tableRaw = String(p.objectName == null ? '' : p.objectName).trim();
                if (!tableRaw) throw new Error('Table name is required.');
                const details = await this._databaseService.getTableDetails(db, tableRaw);
                const rowCount = await this._databaseService.getTableRowCount(db, tableRaw);
                const table = splitObjectName(tableRaw, 'Table name');
                const lookup = { schema: table.schema, table: table.name };
                const infoSql = `SELECT s.name AS schema_name, t.name AS table_name, dp.name AS owner,
       CONVERT(varchar(19), t.create_date, 120) AS created,
       CONVERT(varchar(19), t.modify_date, 120) AS modified,
       CAST(ISNULL(sp.data_mb, 0) AS decimal(18,2)) AS data_mb,
       CAST(ISNULL(sp.index_mb, 0) AS decimal(18,2)) AS index_mb,
       CAST(ISNULL(sp.reserved_mb, 0) AS decimal(18,2)) AS reserved_mb
FROM sys.tables t
JOIN sys.schemas s ON s.schema_id = t.schema_id
LEFT JOIN sys.database_principals dp ON dp.principal_id = COALESCE(t.principal_id, s.principal_id)
OUTER APPLY (
    SELECT SUM(CASE WHEN ps.index_id IN (0, 1) THEN ps.used_page_count ELSE 0 END) * 8.0 / 1024 AS data_mb,
           SUM(CASE WHEN ps.index_id > 1 THEN ps.used_page_count ELSE 0 END) * 8.0 / 1024 AS index_mb,
           SUM(ps.reserved_page_count) * 8.0 / 1024 AS reserved_mb
    FROM sys.dm_db_partition_stats ps WHERE ps.object_id = t.object_id
) sp
WHERE s.name = @schema AND t.name = @table`;
                const info = await this.rows(db, infoSql, lookup);
                const row = info[0] || {};
                const properties = propertyRows([
                    ['Schema', row.schema_name], ['Table', row.table_name], ['Owner', row.owner],
                    ['Created', row.created], ['Modified', row.modified], ['Rows', rowCount],
                    ['Data MB', row.data_mb], ['Index MB', row.index_mb], ['Reserved MB', row.reserved_mb]
                ]);
                const columns = (details.columns || []).map(c => ({
                    column: c.COLUMN_NAME,
                    type: ScriptGeneratorService.formatColumnType(c),
                    nullable: c.IS_NULLABLE === 'YES' ? 'YES' : 'NO',
                    identity: Number(c.IS_IDENTITY) === 1 ? 'YES' : '',
                    default: c.COLUMN_DEFAULT || '',
                    computed: Number(c.IS_COMPUTED) === 1 ? (c.COMPUTED_DEFINITION || 'YES') : ''
                }));
                const indexes = (details.indexes || []).map(ix => ({
                    name: ix.index_name, type: ix.type_desc,
                    unique: Number(ix.is_unique) === 1 ? 'YES' : '',
                    primary_key: Number(ix.is_primary_key) === 1 ? 'YES' : '',
                    columns: ix.columns || '', included: ix.included_columns || '',
                    filter: ix.filter_definition || '', fill_factor: ix.fill_factor == null ? '' : ix.fill_factor
                }));
                const checks = (details.checkConstraints || []).map(ck => ({ name: ck.check_name, definition: ck.definition }));
                const foreignKeys = (details.foreignKeys || []).map(fk => ({
                    name: fk.fk_name, column: fk.column_name, referenced_table: fk.referenced_table,
                    referenced_column: fk.referenced_column, on_delete: fk.delete_referential_action_desc,
                    on_update: fk.update_referential_action_desc
                }));
                const sql = sqlWithParams(infoSql, lookup) + '\nSELECT COUNT_BIG(*) AS row_count FROM ' + qualified(table.schema, table.name) + ';';
                return {
                    sections: [
                        section('Table', ['property', 'value'], properties),
                        section('Columns', ['column', 'type', 'nullable', 'identity', 'default', 'computed'], columns),
                        section('Indexes', ['name', 'type', 'unique', 'primary_key', 'columns', 'included', 'filter', 'fill_factor'], indexes),
                        section('Check constraints', ['name', 'definition'], checks),
                        section('Foreign keys', ['name', 'column', 'referenced_table', 'referenced_column', 'on_delete', 'on_update'], foreignKeys)
                    ],
                    sql
                };
            }
            case 'T9': {
                const db = this.requireDatabase(database);
                const sql = `SELECT s.name AS schema_name, t.name AS table_name,
       SUM(CASE WHEN p.index_id IN (0, 1) THEN p.row_count ELSE 0 END) AS row_count,
       CAST(SUM(CASE WHEN p.index_id IN (0, 1) THEN p.used_page_count ELSE 0 END) * 8.0 / 1024 AS decimal(18,2)) AS data_mb,
       CAST(SUM(CASE WHEN p.index_id > 1 THEN p.used_page_count ELSE 0 END) * 8.0 / 1024 AS decimal(18,2)) AS index_mb,
       CAST(SUM(p.reserved_page_count) * 8.0 / 1024 AS decimal(18,2)) AS reserved_mb
FROM sys.tables t
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.dm_db_partition_stats p ON p.object_id = t.object_id
WHERE t.is_ms_shipped = 0
GROUP BY s.name, t.name
ORDER BY reserved_mb DESC, s.name, t.name`;
                const rows = await this.rows(db, sql);
                return {
                    sections: [section('Tables', ['schema_name', 'table_name', 'row_count', 'data_mb', 'index_mb', 'reserved_mb'], rows)],
                    sql
                };
            }
            case 'T10': {
                const db = this.requireDatabase(database);
                const table = splitObjectName(p.objectName, 'Table name');
                const lookup = { schema: table.schema, table: table.name };
                const sql = `SELECT st.name AS statistic_name,
       STUFF((SELECT ', ' + c.name FROM sys.stats_columns sc
              JOIN sys.columns c ON c.object_id = sc.object_id AND c.column_id = sc.column_id
              WHERE sc.object_id = st.object_id AND sc.stats_id = st.stats_id
              ORDER BY sc.stats_column_id FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, '') AS columns,
       CONVERT(varchar(19), STATS_DATE(st.object_id, st.stats_id), 120) AS last_updated,
       sp.rows, sp.rows_sampled, sp.steps, sp.modification_counter,
       st.auto_created, st.user_created, st.no_recompute, st.has_filter, st.filter_definition
FROM sys.stats st
JOIN sys.objects o ON o.object_id = st.object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
OUTER APPLY sys.dm_db_stats_properties(st.object_id, st.stats_id) sp
WHERE s.name = @schema AND o.name = @table AND o.type IN ('U', 'V')
ORDER BY st.name`;
                const rows = await this.rows(db, sql, lookup);
                return {
                    sections: [section('Statistics', ['statistic_name', 'columns', 'last_updated', 'rows', 'rows_sampled', 'steps', 'modification_counter', 'auto_created', 'user_created', 'no_recompute', 'has_filter', 'filter_definition'], rows)],
                    sql: sqlWithParams(sql, lookup)
                };
            }

            // === View ===========================================================
            case 'V1': {
                const db = this.requireDatabase(database);
                const viewRaw = String(p.objectName == null ? '' : p.objectName).trim();
                if (!viewRaw) throw new Error('View name is required.');
                const view = splitObjectName(viewRaw, 'View name');
                const lookup = { schema: view.schema, name: view.name };
                const infoSql = `SELECT s.name AS schema_name, v.name AS view_name,
       CONVERT(varchar(19), v.create_date, 120) AS created,
       CONVERT(varchar(19), v.modify_date, 120) AS modified,
       OBJECTPROPERTY(v.object_id, 'IsSchemaBound') AS is_schema_bound,
       OBJECTPROPERTY(v.object_id, 'IsEncrypted') AS is_encrypted,
       CASE WHEN m.definition IS NULL THEN 0 ELSE 1 END AS has_definition
FROM sys.views v
JOIN sys.schemas s ON s.schema_id = v.schema_id
LEFT JOIN sys.sql_modules m ON m.object_id = v.object_id
WHERE s.name = @schema AND v.name = @name`;
                const indexSql = `SELECT i.name AS index_name, i.type_desc, i.is_unique, i.is_primary_key, i.is_disabled, i.filter_definition
FROM sys.indexes i
JOIN sys.views v ON v.object_id = i.object_id
JOIN sys.schemas s ON s.schema_id = v.schema_id
WHERE s.name = @schema AND v.name = @name AND i.type > 0 AND i.name IS NOT NULL
ORDER BY i.name`;
                const triggerSql = `SELECT tr.name AS trigger_name,
       CASE WHEN tr.is_instead_of_trigger = 1 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
       tr.is_disabled,
       (SELECT STRING_AGG(te.type_desc, ', ') FROM sys.trigger_events te WHERE te.object_id = tr.object_id) AS events,
       CONVERT(varchar(19), tr.create_date, 120) AS created,
       CONVERT(varchar(19), tr.modify_date, 120) AS modified
FROM sys.triggers tr
JOIN sys.views v ON v.object_id = tr.parent_id
JOIN sys.schemas s ON s.schema_id = v.schema_id
WHERE tr.parent_class = 1 AND s.name = @schema AND v.name = @name
ORDER BY tr.name`;
                const [info, indexes, triggers, columns, definition] = await Promise.all([
                    this.rows(db, infoSql, lookup),
                    this.rows(db, indexSql, lookup),
                    this.rows(db, triggerSql, lookup),
                    this._databaseService.getObjectColumns(db, viewRaw),
                    this._databaseService.getObjectDefinition(db, viewRaw)
                ]);
                const row = info[0] || {};
                const properties = propertyRows([
                    ['Schema', row.schema_name], ['View', row.view_name], ['Created', row.created],
                    ['Modified', row.modified], ['Schema bound', row.is_schema_bound],
                    ['Encrypted', row.is_encrypted], ['Definition available', row.has_definition]
                ]);
                const sections = [
                    section('View', ['property', 'value'], properties),
                    section('Columns', ['column', 'type', 'nullable', 'identity'], (columns || []).map(c => ({ column: c.name, type: c.type, nullable: c.nullable ? 'YES' : 'NO', identity: c.isIdentity ? 'YES' : '' }))),
                    section('Indexes', ['index_name', 'type_desc', 'is_unique', 'is_primary_key', 'is_disabled', 'filter_definition'], indexes),
                    section('Triggers', ['trigger_name', 'timing', 'is_disabled', 'events', 'created', 'modified'], triggers)
                ];
                if (definition && definition.trim()) {
                    sections.push(section('Definition', ['definition'], [{ definition: definition.trim() }]));
                }
                return {
                    sections,
                    sql: paramHeader(lookup) + [infoSql, indexSql, triggerSql].join(';\n') + ';'
                };
            }

            // === Procedure / function / trigger =================================
            case 'P1': {
                const db = this.requireDatabase(database);
                const objectRaw = String(p.objectName == null ? '' : p.objectName).trim();
                if (!objectRaw) throw new Error('Object name is required.');
                const object = splitObjectName(objectRaw, 'Object name');
                const lookup = { schema: object.schema, objectName: object.name };
                const infoSql = `SELECT s.name AS schema_name, o.name AS object_name, o.type_desc,
       CONVERT(varchar(19), o.create_date, 120) AS created,
       CONVERT(varchar(19), o.modify_date, 120) AS modified,
       OBJECTPROPERTY(o.object_id, 'IsEncrypted') AS is_encrypted,
       CASE WHEN m.definition IS NULL THEN 0 ELSE 1 END AS has_definition
FROM sys.objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
LEFT JOIN sys.sql_modules m ON m.object_id = o.object_id
WHERE s.name = @schema AND o.name = @objectName AND o.type IN ('P', 'FN', 'IF', 'TF')`;
                const paramSql = `SELECT p.name AS parameter_name, TYPE_NAME(p.user_type_id) AS data_type,
       p.max_length, p.precision, p.scale, p.is_output
FROM sys.parameters p
WHERE p.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@objectName)) AND p.parameter_id > 0
ORDER BY p.parameter_id`;
                const [info, parameters, definition] = await Promise.all([
                    this.rows(db, infoSql, lookup),
                    this._databaseService.getObjectParameters(db, objectRaw),
                    this._databaseService.getObjectDefinition(db, objectRaw)
                ]);
                const row = info[0] || {};
                const properties = propertyRows([
                    ['Schema', row.schema_name], ['Object', row.object_name], ['Type', row.type_desc],
                    ['Created', row.created], ['Modified', row.modified], ['Encrypted', row.is_encrypted],
                    ['Definition available', row.has_definition]
                ]);
                const sections = [
                    section('Object', ['property', 'value'], properties),
                    section('Parameters', ['name', 'type', 'default', 'output'], (parameters || []).map(param => ({
                        name: param.name, type: param.type, default: param.default == null ? '' : param.default,
                        output: param.isOutput ? 'OUTPUT' : ''
                    })))
                ];
                if (definition && definition.trim()) {
                    sections.push(section('Definition', ['definition'], [{ definition: definition.trim() }]));
                }
                return {
                    sections,
                    sql: paramHeader(lookup) + infoSql + ';\n' + paramSql + ';'
                };
            }
            case 'P9': {
                const db = this.requireDatabase(database);
                const tableRaw = String(p.tableName == null ? '' : p.tableName).trim();
                let lookup = { schema: null, tableName: null };
                if (tableRaw) {
                    const table = splitObjectName(tableRaw, 'Table name');
                    lookup = { schema: table.schema, tableName: table.name };
                }
                const sql = `SELECT s.name AS schema_name, par.name AS table_name, tr.name AS trigger_name,
       CASE WHEN tr.is_instead_of_trigger = 1 THEN 'YES' ELSE 'NO' END AS instead_of,
       tr.is_disabled,
       (SELECT STRING_AGG(te.type_desc, ', ') FROM sys.trigger_events te WHERE te.object_id = tr.object_id) AS events,
       CONVERT(varchar(19), tr.create_date, 120) AS created,
       CONVERT(varchar(19), tr.modify_date, 120) AS modified
FROM sys.triggers tr
JOIN sys.objects par ON par.object_id = tr.parent_id
JOIN sys.schemas s ON s.schema_id = par.schema_id
WHERE tr.parent_class = 1 AND tr.is_ms_shipped = 0
  AND (@schema IS NULL OR tr.parent_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@tableName)))
ORDER BY s.name, par.name, tr.name`;
                const rows = await this.rows(db, sql, lookup);
                return {
                    sections: [section('Triggers', ['schema_name', 'table_name', 'trigger_name', 'instead_of', 'is_disabled', 'events', 'created', 'modified'], rows)],
                    sql: sqlWithParams(sql, lookup)
                };
            }
            case 'P12': {
                const db = this.requireDatabase(database);
                const sql = `SELECT tr.name AS trigger_name, tr.is_disabled,
       (SELECT STRING_AGG(te.type_desc, ', ') FROM sys.trigger_events te WHERE te.object_id = tr.object_id) AS events,
       CONVERT(varchar(19), tr.create_date, 120) AS created,
       CONVERT(varchar(19), tr.modify_date, 120) AS modified
FROM sys.triggers tr
WHERE tr.parent_class = 0 AND tr.is_ms_shipped = 0
ORDER BY tr.name`;
                const rows = await this.rows(db, sql);
                return {
                    sections: [section('DDL triggers', ['trigger_name', 'is_disabled', 'events', 'created', 'modified'], rows)],
                    sql
                };
            }

            // === Index ==========================================================
            case 'I1': {
                const db = this.requireDatabase(database);
                const filter = tableFilter(p);
                const sql = `SELECT s.name AS schema_name, t.name AS table_name, i.name AS index_name, i.type_desc,
       CASE WHEN i.is_unique = 1 THEN 'YES' ELSE 'NO' END AS is_unique,
       CASE WHEN i.is_primary_key = 1 THEN 'YES' ELSE 'NO' END AS is_primary_key,
       STUFF((SELECT ', ' + c.name FROM sys.index_columns ic
              JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
              WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
              ORDER BY ic.key_ordinal, ic.index_column_id FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, '') AS key_columns,
       STUFF((SELECT ', ' + c.name FROM sys.index_columns ic
              JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
              WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 1
              ORDER BY ic.index_column_id FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, '') AS included_columns,
       i.has_filter, i.filter_definition, i.fill_factor, i.is_disabled,
       (SELECT TOP 1 p.data_compression_desc FROM sys.partitions p WHERE p.object_id = i.object_id AND p.index_id = i.index_id) AS compression
FROM sys.indexes i
JOIN sys.tables t ON t.object_id = i.object_id
JOIN sys.schemas s ON s.schema_id = t.schema_id
WHERE i.type > 0 AND i.name IS NOT NULL AND t.is_ms_shipped = 0
  AND ${filter.clause}
ORDER BY s.name, t.name, i.name`;
                const rows = await this.rows(db, sql, filter.params);
                return {
                    sections: [section('Indexes', ['schema_name', 'table_name', 'index_name', 'type_desc', 'is_unique', 'is_primary_key', 'key_columns', 'included_columns', 'has_filter', 'filter_definition', 'fill_factor', 'is_disabled', 'compression'], rows)],
                    sql: sqlWithParams(sql, filter.params)
                };
            }
            case 'I2': {
                const db = this.requireDatabase(database);
                const sql = `SELECT s.name AS schema_name, t.name AS table_name, i.name AS index_name, i.type_desc,
       ISNULL(u.user_seeks, 0) AS user_seeks,
       ISNULL(u.user_scans, 0) AS user_scans,
       ISNULL(u.user_lookups, 0) AS user_lookups,
       ISNULL(u.user_updates, 0) AS user_updates,
       CONVERT(varchar(19), u.last_user_seek, 120) AS last_user_seek,
       CONVERT(varchar(19), u.last_user_scan, 120) AS last_user_scan,
       CONVERT(varchar(19), u.last_user_lookup, 120) AS last_user_lookup,
       CONVERT(varchar(19), u.last_user_update, 120) AS last_user_update,
       ISNULL(o.row_lock_wait_count, 0) AS row_lock_wait_count,
       ISNULL(o.row_lock_wait_in_ms, 0) AS row_lock_wait_in_ms,
       ISNULL(o.page_io_latch_wait_count, 0) AS page_io_latch_wait_count
FROM sys.indexes i
JOIN sys.tables t ON t.object_id = i.object_id
JOIN sys.schemas s ON s.schema_id = t.schema_id
LEFT JOIN sys.dm_db_index_usage_stats u ON u.database_id = DB_ID() AND u.object_id = i.object_id AND u.index_id = i.index_id
OUTER APPLY (
    SELECT SUM(row_lock_wait_count) AS row_lock_wait_count, SUM(row_lock_wait_in_ms) AS row_lock_wait_in_ms,
           SUM(page_io_latch_wait_count) AS page_io_latch_wait_count
    FROM sys.dm_db_index_operational_stats(DB_ID(), i.object_id, i.index_id, NULL)
) o
WHERE t.is_ms_shipped = 0 AND i.type > 0 AND i.name IS NOT NULL
ORDER BY (ISNULL(u.user_seeks, 0) + ISNULL(u.user_scans, 0) + ISNULL(u.user_lookups, 0)) DESC, s.name, t.name, i.name`;
                const rows = await this.rows(db, sql);
                return {
                    sections: [section('Index usage', ['schema_name', 'table_name', 'index_name', 'type_desc', 'user_seeks', 'user_scans', 'user_lookups', 'user_updates', 'last_user_seek', 'last_user_scan', 'last_user_lookup', 'last_user_update', 'row_lock_wait_count', 'row_lock_wait_in_ms', 'page_io_latch_wait_count'], rows)],
                    sql
                };
            }
            case 'I3': {
                const db = this.requireDatabase(database);
                // LIMITED reads only the pages above the leaf: the cheap default for a whole database.
                const mode = choiceParam(p.mode, 'Mode', ['LIMITED', 'SAMPLED'], 'LIMITED');
                const filter = tableFilter(p);
                const sql = `SELECT CAST(ips.avg_fragmentation_in_percent AS decimal(5,2)) AS fragmentation_percent, ips.page_count,
       s.name + N'.' + t.name AS table_name, i.name AS index_name, i.type_desc, ips.fragment_count,
       CAST(ips.avg_page_space_used_in_percent AS decimal(5,2)) AS page_fullness,
       ips.record_count
FROM sys.tables t
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.indexes i ON i.object_id = t.object_id AND i.type > 0 AND i.name IS NOT NULL AND i.is_disabled = 0
CROSS APPLY sys.dm_db_index_physical_stats(DB_ID(), t.object_id, i.index_id, NULL, '${mode}') ips
WHERE t.is_ms_shipped = 0 AND ips.index_level = 0
  AND ${filter.clause}
ORDER BY CASE WHEN ips.page_count >= 1000 THEN 0 ELSE 1 END, ips.avg_fragmentation_in_percent DESC, s.name, t.name, i.name`;
                const rows = await this.rows(db, sql, filter.params);
                return {
                    sections: [section('Fragmentation', ['fragmentation_percent', 'page_count', 'table_name', 'index_name', 'type_desc', 'fragment_count', 'page_fullness', 'record_count'], rows)],
                    note: `${rows.filter(row => Number(row.page_count) >= 1000).length} of ${rows.length} indexes have 1000 pages or more: they come first. Below that, fragmentation changes nothing.`,
                    sql: sqlWithParams(sql, filter.params)
                };
            }
            case 'I4': {
                const db = this.requireDatabase(database);
                const sql = `SELECT DB_NAME() AS database_name,
       OBJECT_SCHEMA_NAME(mid.object_id) AS schema_name,
       OBJECT_NAME(mid.object_id) AS table_name,
       migs.user_seeks, migs.user_scans, migs.avg_total_user_cost, migs.avg_user_impact,
       CAST((migs.avg_total_user_cost * migs.avg_user_impact) * (migs.user_seeks + migs.user_scans) AS decimal(18,2)) AS estimated_improvement,
       mid.equality_columns, mid.inequality_columns, mid.included_columns
FROM sys.dm_db_missing_index_details mid
JOIN sys.dm_db_missing_index_groups mig ON mig.index_handle = mid.index_handle
JOIN sys.dm_db_missing_index_group_stats migs ON migs.group_handle = mig.index_group_handle
WHERE mid.database_id = DB_ID()
ORDER BY estimated_improvement DESC`;
                const rows = await this.rows(db, sql);
                return {
                    sections: [section('Missing indexes', ['database_name', 'schema_name', 'table_name', 'user_seeks', 'user_scans', 'avg_total_user_cost', 'avg_user_impact', 'estimated_improvement', 'equality_columns', 'inequality_columns', 'included_columns'], rows)],
                    sql
                };
            }

            // === Security ========================================================
            case 'SEC1': {
                const sql = `SELECT sp.name AS login_name,
       CASE sp.type WHEN 'S' THEN 'SQL login' WHEN 'U' THEN 'Windows login' WHEN 'G' THEN 'Windows group' ELSE sp.type_desc END AS login_type,
       sp.is_disabled, sp.default_database_name,
       CONVERT(varchar(19), sp.create_date, 120) AS created,
       CONVERT(varchar(19), sp.modify_date, 120) AS modified,
       STUFF((SELECT ', ' + r.name FROM sys.server_role_members m
              JOIN sys.server_principals r ON r.principal_id = m.role_principal_id
              WHERE m.member_principal_id = sp.principal_id ORDER BY r.name FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, '') AS server_roles
FROM sys.server_principals sp
WHERE sp.type IN ('S', 'U', 'G') AND sp.name NOT LIKE '##%'
ORDER BY sp.name`;
                const rows = await this.rows(null, sql);
                return {
                    sections: [section('Logins', ['login_name', 'login_type', 'is_disabled', 'default_database_name', 'created', 'modified', 'server_roles'], rows)],
                    sql
                };
            }
            case 'SEC5': {
                const db = this.requireDatabase(database);
                const sql = `SELECT dp.name AS user_name, dp.type_desc, sp.name AS login_name,
       dp.default_schema_name,
       CONVERT(varchar(19), dp.create_date, 120) AS created,
       CONVERT(varchar(19), dp.modify_date, 120) AS modified
FROM sys.database_principals dp
LEFT JOIN sys.server_principals sp ON sp.sid = dp.sid
WHERE dp.type IN ('S', 'U', 'G', 'E', 'X') AND dp.principal_id > 4 AND dp.name NOT LIKE '##%'
ORDER BY dp.name`;
                const rows = await this.rows(db, sql);
                return {
                    sections: [section('Users', ['user_name', 'type_desc', 'login_name', 'default_schema_name', 'created', 'modified'], rows)],
                    sql
                };
            }
            case 'SEC6': {
                const db = this.requireDatabase(database);
                const rolesSql = `SELECT dp.name AS role_name,
       CASE WHEN dp.is_fixed_role = 1 THEN 'fixed' ELSE 'custom' END AS role_kind,
       CONVERT(varchar(19), dp.create_date, 120) AS created
FROM sys.database_principals dp
WHERE dp.type = 'R' AND dp.name <> 'public' AND dp.name NOT LIKE '##%'
ORDER BY dp.is_fixed_role DESC, dp.name`;
                const membersSql = `SELECT r.name AS role_name, m.name AS member_name, m.type_desc AS member_type
FROM sys.database_role_members rm
JOIN sys.database_principals r ON r.principal_id = rm.role_principal_id
JOIN sys.database_principals m ON m.principal_id = rm.member_principal_id
ORDER BY r.name, m.name`;
                const roles = await this.rows(db, rolesSql);
                const members = await this.rows(db, membersSql);
                return {
                    sections: [
                        section('Roles', ['role_name', 'role_kind', 'created'], roles),
                        section('Members', ['role_name', 'member_name', 'member_type'], members)
                    ],
                    sql: rolesSql + ';\n' + membersSql + ';'
                };
            }
            case 'SEC7': {
                const db = this.requireDatabase(database);
                const sql = `SELECT grantee.name AS grantee, grantee.type_desc AS grantee_type,
       p.class_desc, p.state_desc, p.permission_name,
       CASE p.class_desc
           WHEN 'OBJECT_OR_COLUMN' THEN OBJECT_SCHEMA_NAME(p.major_id) + '.' + OBJECT_NAME(p.major_id)
           WHEN 'SCHEMA' THEN SCHEMA_NAME(p.major_id)
           WHEN 'DATABASE' THEN DB_NAME()
           ELSE CAST(p.major_id AS varchar(20))
       END AS target
FROM sys.database_permissions p
JOIN sys.database_principals grantee ON grantee.principal_id = p.grantee_principal_id
WHERE grantee.name NOT IN ('INFORMATION_SCHEMA', 'sys')
ORDER BY grantee.name, p.class_desc, p.permission_name`;
                const rows = await this.rows(db, sql);
                return {
                    sections: [section('Permissions', ['grantee', 'grantee_type', 'class_desc', 'state_desc', 'permission_name', 'target'], rows)],
                    sql
                };
            }
            case 'SEC11': {
                const rolesSql = `SELECT sp.name AS role_name, sp.is_fixed_role,
       CONVERT(varchar(19), sp.create_date, 120) AS created
FROM sys.server_principals sp
WHERE sp.type = 'R' AND sp.name NOT LIKE '##%'
ORDER BY sp.name`;
                const membersSql = `SELECT r.name AS role_name, m.name AS member_name, m.type_desc AS member_type
FROM sys.server_role_members rm
JOIN sys.server_principals r ON r.principal_id = rm.role_principal_id
JOIN sys.server_principals m ON m.principal_id = rm.member_principal_id
ORDER BY r.name, m.name`;
                const roles = await this.rows(null, rolesSql);
                const members = await this.rows(null, membersSql);
                return {
                    sections: [
                        section('Server roles', ['role_name', 'is_fixed_role', 'created'], roles),
                        section('Members', ['role_name', 'member_name', 'member_type'], members)
                    ],
                    sql: rolesSql + ';\n' + membersSql + ';'
                };
            }

            // === Maintenance =====================================================
            case 'M10': {
                const db = this.requireDatabase(database);
                const table = splitObjectName(p.tableName, 'Table name');
                const statistic = String(p.statisticName == null ? '' : p.statisticName).trim();
                if (!statistic) throw new Error('Statistic name is required.');
                const tableName = qualified(table.schema, table.name);
                const sql = 'DBCC SHOW_STATISTICS (' + literal(tableName) + ', ' + literal(statistic) + ');';
                const rowsets = await this.rowsets(db, sql);
                const header = rowsets[0] || [];
                const density = rowsets[1] || [];
                const histogram = rowsets[2] || [];
                return {
                    sections: [
                        section('Header', columnsOf(header, ['Name', 'Updated', 'Rows', 'Rows Sampled', 'Steps', 'Density', 'Average Key Length']), header),
                        section('Density', columnsOf(density, ['All Density', 'Average Length', 'Columns']), density),
                        section('Histogram', columnsOf(histogram, ['RANGE_HI_KEY', 'RANGE_ROWS', 'EQ_ROWS', 'DISTINCT_RANGE_ROWS', 'AVG_RANGE_ROWS']), histogram)
                    ],
                    sql
                };
            }

            default:
                throw new Error(`Unknown management report '${action}'.`);
        }
    }
}

module.exports = ManagementReports;
module.exports.choiceParam = choiceParam;
module.exports.rowsFromResult = rowsFromResult;
module.exports.rowsetsFromResult = rowsetsFromResult;
