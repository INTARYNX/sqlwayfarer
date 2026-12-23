/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';


// === Catalog ================================================================
// One row per management function of the inventory, grouped by object. A
// report runs a read-only SELECT / DMV and shows its rows in this tab; a
// script only writes T-SQL to a new query tab - nothing is run from here.

// Engine editions that rebuild an index online: Enterprise (and Developer), Azure SQL.
const ONLINE_EDITIONS = [3, 5, 8];

// What the three backups have in common. A full or a differential replaces the file of the same
// name; a log backup is added to it.
function BACKUP_PARAMS(existing) {
    return [
        { name: 'existing', label: 'If the file exists', type: 'select', value: existing, options: ['OVERWRITE', 'APPEND'] },
        { name: 'files', label: 'Split over (files)', type: 'number', min: 1, max: 64, step: 1, value: '1' },
        { name: 'verify', label: 'Verify after', type: 'select', value: 'NO', options: ['NO', 'YES'] },
        { name: 'certificate', label: 'Encrypt with', type: 'select', source: 'serverCertificates', emptyLabel: '(not encrypted)' }
    ];
}

const MANAGEMENT_GROUPS = [
    {
        id: 'server',
        label: 'Server',
        actions: [
            { id: 'S0', label: 'Overview', kind: 'report', priority: 'P1', description: 'What needs a look now: health findings, backups, disks, processor, blocked sessions, failed jobs. Each one leads to its fix.' },
            { id: 'S1', label: 'Server properties', kind: 'report', priority: 'P1', description: 'Version, edition, collation, CPU, memory, machine, paths, start time.' },
            { id: 'S2', notOnAzureSql: true, label: 'Databases on the instance', kind: 'report', priority: 'P1', description: 'State, recovery model, compatibility level and size of every database. Click a name to select it in the toolbar.' },
            { id: 'S3', notOnAzureSql: true, label: 'Disk usage (instance)', kind: 'report', priority: 'P2', description: 'Files of every database and the volumes they sit on.' },
            { id: 'S4', label: 'Top expensive queries', kind: 'report', priority: 'P1', description: 'Cached queries ranked by CPU, duration, reads or executions.', params: [
                { name: 'top', label: 'Top', placeholder: '20', value: '20' },
                { name: 'sort', label: 'Sort by', type: 'select', value: 'CPU', options: ['CPU', 'DURATION', 'READS', 'EXECUTIONS'] }
            ] },
            { id: 'S5', label: 'Server configuration (read)', kind: 'report', priority: 'P2', description: 'sys.configurations, advanced options included.' },
            { id: 'S6', notOnAzureSql: true, label: 'Change a server option', kind: 'script', priority: 'P3', description: 'sp_configure + RECONFIGURE, to review and run yourself.', params: [
                { name: 'option', label: 'Option', placeholder: 'max degree of parallelism', required: true },
                { name: 'value', label: 'Value', placeholder: '4', required: true }
            ] },
            { id: 'S7', label: 'Sessions and active requests', kind: 'report', priority: 'P2', description: 'Sessions, logins, host, program, database and current query.' },
            { id: 'S8', label: 'Blocking and waits', kind: 'report', priority: 'P2', description: 'Blocking chains, waiting tasks and locks.' },
            { id: 'S9', label: 'Linked servers', kind: 'report', priority: 'P3', description: 'Linked servers registered on the instance.' },
            { id: 'S21', notOnAzureSql: true, label: 'Activity monitor (real time)', kind: 'live', priority: 'P1', description: 'Samples the server every few seconds: CPU, batches per second, disk and waiting tasks as curves, then the processes (with Kill and the text of their query), what they wait for and the disk by file. Read-only; Kill only writes a script.' },
            { id: 'S18', notOnAzureSql: true, label: 'Script CREATE linked server', kind: 'script', priority: 'P2', description: 'sp_addlinkedserver and the login mapping: each login with its own credentials, or one remote SQL login with a password placeholder.', params: [
                { name: 'name', label: 'Linked server', placeholder: 'REMOTE01', required: true },
                { name: 'dataSource', label: 'Data source', placeholder: 'remote-host\\instance', required: true },
                { name: 'provider', label: 'Provider', type: 'select' },
                { name: 'auth', label: 'Login', type: 'select', value: 'CURRENT', options: ['CURRENT', 'SQL'] },
                { name: 'remoteUser', label: 'Remote login', placeholder: 'remote_user' },
                { name: 'rpcOut', label: 'RPC out', type: 'select', value: 'NO', options: ['NO', 'YES'] }
            ] },
            { id: 'S19', notOnAzureSql: true, label: 'Test a linked server', kind: 'script', priority: 'P2', description: 'sp_testlinkedserver in a TRY / CATCH that answers one row with the result.', params: [
                { name: 'name', label: 'Linked server', required: true }
            ] },
            { id: 'S20', notOnAzureSql: true, label: 'Script DROP linked server', kind: 'script', priority: 'P3', description: 'sp_dropserver with its login mappings.', params: [
                { name: 'name', label: 'Linked server', required: true }
            ] },
            { id: 'S10', notOnAzureSql: true, label: 'Deadlocks (system_health)', kind: 'report', priority: 'P2', description: 'The deadlocks the system_health session recorded: who was the victim, the resource and the statement of each session.', params: [
                { name: 'top', label: 'Rows', placeholder: '200', value: '200' }
            ] },
            { id: 'S11', label: 'Kill a session', kind: 'script', priority: 'P3', description: 'KILL <spid>; the session and its transaction are ended when you run it.', params: [
                { name: 'spid', label: 'SPID', placeholder: '62', required: true }
            ] },
            { id: 'S12', notOnAzureSql: true, label: 'Health check', kind: 'report', priority: 'P1', description: 'What needs a look: backups too old or missing, no log backup in FULL recovery, no recent CHECKDB, AUTO_CLOSE / AUTO_SHRINK, PAGE_VERIFY, virtual log files, default memory and parallelism settings.' },
            { id: 'S13', label: 'SQL Server error log', kind: 'report', priority: 'P1', description: 'Reads the error log (sp_readerrorlog): the last hours, an archive number, a word to look for. Needs the right to read the log.', params: [
                { name: 'hours', label: 'Last hours (0 = all)', placeholder: '24', value: '24' },
                { name: 'log', label: 'Log number (0 = current)', placeholder: '0', value: '0' },
                { name: 'search', label: 'Containing', placeholder: '(any text)' }
            ] },
            { id: 'S14', label: 'Wait statistics', kind: 'report', priority: 'P1', description: 'What the server waits for since it started, without the idle waits, with a short reading of the usual ones.', params: [
                { name: 'top', label: 'Top', placeholder: '20', value: '20' }
            ] },
            { id: 'S15', notOnAzureSql: true, label: 'File I/O latency', kind: 'report', priority: 'P1', description: 'Reads, writes and average latency of every database file since the restart.' },
            { id: 'S16', label: 'Memory', kind: 'report', priority: 'P2', description: 'Operating system and SQL Server memory, page life expectancy, memory grants and the largest memory clerks.' },
            { id: 'S17', notOnAzureSql: true, label: 'tempdb usage', kind: 'report', priority: 'P2', description: 'Space by kind (user objects, internal objects, version store), tempdb files and the sessions that hold space.' },
            { id: 'S22', notOnAzureSql: true, label: 'Database Mail', kind: 'report', priority: 'P2', description: 'Profiles, accounts, SMTP servers, settings and the recent log of Database Mail (msdb).' },
            { id: 'S23', notOnAzureSql: true, label: 'Script Database Mail profile', kind: 'script', priority: 'P3', description: 'Enable Database Mail XPs, add a profile and an SMTP account (optional authentication), link them and optionally make the profile the default.', params: [
                { name: 'profileName', label: 'Profile name', placeholder: 'Default Profile', required: true },
                { name: 'accountName', label: 'Account name', placeholder: 'MailAccount', required: true },
                { name: 'emailAddress', label: 'Reply-to address', placeholder: 'sql@example.com', required: true },
                { name: 'displayName', label: 'Display name', placeholder: 'SQL Server (optional)' },
                { name: 'mailServer', label: 'SMTP server', placeholder: 'smtp.example.com', required: true },
                { name: 'port', label: 'Port', placeholder: '25', value: '25' },
                { name: 'username', label: 'Username (optional)', placeholder: '(anonymous SMTP)' },
                { name: 'useDefaultProfile', label: 'Default profile', type: 'select', value: 'NO', options: ['NO', 'YES'] }
            ] },
        ]
    },
    {
        id: 'availability',
        label: 'High availability',
        actions: [
            { id: 'HA1', notOnAzureSql: true, label: 'Availability groups', kind: 'report', priority: 'P1', description: 'Always On dashboard: availability groups and their health, replicas with role, state and synchronization, database replicas with queues and lag, and listeners.' },
            { id: 'HA2', notOnAzureSql: true, label: 'Log shipping', kind: 'report', priority: 'P2', description: 'Log shipping monitor: primary and secondary databases with their last backup, copy and restore, latency, thresholds and the recent monitor errors.' }
        ]
    },
    {
        id: 'database',
        label: 'Database',
        actions: [
            { id: 'B1', label: 'Database properties', kind: 'report', priority: 'P1', description: 'Owner, dates, state, collation, compatibility, recovery, options and files.' },
            { id: 'B2', label: 'Database options (ALTER DATABASE SET)', kind: 'script', priority: 'P1', description: 'One option and its value, and what to do with the sessions that hold the database.', params: [
                { name: 'option', label: 'Option', placeholder: 'RECOVERY', required: true },
                { name: 'value', label: 'Value', placeholder: 'SIMPLE', required: true },
                { name: 'termination', label: 'Open transactions', type: 'select', value: 'WAIT', options: [{ value: 'WAIT', label: 'wait for them' }, { value: 'ROLLBACK_IMMEDIATE', label: 'roll them back' }, { value: 'NO_WAIT', label: 'give up if there are any' }] }
            ] },
            { id: 'B3', label: 'Database disk usage', kind: 'report', priority: 'P1', description: 'Per file: size, used, free, free percent and autogrowth.' },
            { id: 'B4', notOnAzureSql: true, label: 'Full backup', kind: 'script', priority: 'P1', description: 'BACKUP DATABASE … WITH COMPRESSION (in the editions that have it), CHECKSUM: copy-only, on several files, encrypted, verified.', params: [
                { name: 'path', label: 'Backup file', placeholder: 'D:\\Backups\\MyDb_full.bak', required: true },
                ...BACKUP_PARAMS('OVERWRITE'),
                { name: 'copyOnly', label: 'Copy only', type: 'select', value: 'NO', options: ['NO', 'YES'] }
            ] },
            { id: 'B5', notOnAzureSql: true, label: 'Differential backup', kind: 'script', priority: 'P2', description: 'BACKUP DATABASE … WITH DIFFERENTIAL.', params: [
                { name: 'path', label: 'Backup file', placeholder: 'D:\\Backups\\MyDb_diff.bak', required: true },
                ...BACKUP_PARAMS('OVERWRITE')
            ] },
            { id: 'B6', notOnAzureSql: true, label: 'Transaction log backup', kind: 'script', priority: 'P2', description: 'BACKUP LOG … added to the file, never over the log backups it holds (a lost one breaks the restore chain). Tail of the log: the database is left restoring.', params: [
                { name: 'path', label: 'Backup file', placeholder: 'D:\\Backups\\MyDb_log.trn', required: true },
                ...BACKUP_PARAMS('APPEND'),
                { name: 'tail', label: 'Tail of the log', type: 'select', value: 'NO', options: ['NO', 'YES'] }
            ] },
            { id: 'B7', notOnAzureSql: true, label: 'Restore database (full)', kind: 'script', priority: 'P1', description: 'RESTORE DATABASE target FROM DISK …; WITH REPLACE (overwrite) only when you choose it.', params: [
                { name: 'target', label: 'Target database', placeholder: 'MyDb_copy', required: true },
                { name: 'path', label: 'Backup file', placeholder: 'D:\\Backups\\MyDb_full.bak', required: true },
                { name: 'recovery', label: 'Recovery', type: 'select', value: 'RECOVERY', options: ['RECOVERY', 'NORECOVERY'] },
                { name: 'replace', label: 'Replace existing', type: 'select', value: 'NO', options: ['NO', 'YES'] }
            ] },
            { id: 'B8', notOnAzureSql: true, label: 'Restore with file moves', kind: 'script', priority: 'P1', description: 'RESTORE DATABASE … WITH MOVE. The other files of the backup, when it holds more, are moved next to the data file.', params: [
                { name: 'target', label: 'Target database', placeholder: 'MyDb_copy', required: true },
                { name: 'path', label: 'Backup file', placeholder: 'D:\\Backups\\MyDb_full.bak', required: true },
                { name: 'logicalData', label: 'Data logical name', placeholder: 'MyDb' },
                { name: 'dataPath', label: 'Data path', placeholder: 'D:\\Data\\MyDb_copy.mdf' },
                { name: 'logicalLog', label: 'Log logical name', placeholder: 'MyDb_log' },
                { name: 'logPath', label: 'Log path', placeholder: 'D:\\Data\\MyDb_copy_log.ldf' },
                { name: 'recovery', label: 'Recovery', type: 'select', value: 'RECOVERY', options: ['RECOVERY', 'NORECOVERY'] },
                { name: 'replace', label: 'Replace existing', type: 'select', value: 'NO', options: ['NO', 'YES'] }
            ] },
            { id: 'B9', notOnAzureSql: true, label: 'Read a backup file', kind: 'report', priority: 'P1', description: 'RESTORE HEADERONLY and FILELISTONLY on a .bak file (metadata only). VERIFYONLY reads the whole file, so it is opt-in.', params: [
                { name: 'path', label: 'Backup file', placeholder: 'D:\\Backups\\MyDb_full.bak', required: true },
                { name: 'verify', label: 'Verify the whole backup', type: 'select', value: 'NO', options: ['NO', 'YES'] }
            ] },
            { id: 'B10', notOnAzureSql: true, label: 'Restore log to a point in time', kind: 'script', priority: 'P3', description: 'RESTORE LOG … WITH STOPAT.', params: [
                { name: 'target', label: 'Target database', placeholder: 'MyDb_copy', required: true },
                { name: 'path', label: 'Log backup', placeholder: 'D:\\Backups\\MyDb_log.trn', required: true },
                { name: 'position', label: 'Backup in the file', type: 'number', min: 1, max: 100000, step: 1, value: '1' },
                { name: 'stopAt', label: 'Stop at', placeholder: '2026-01-31T18:00:00', required: true },
                { name: 'recovery', label: 'Recovery', type: 'select', value: 'RECOVERY', options: ['RECOVERY', 'NORECOVERY', 'STANDBY'] },
                { name: 'standbyFile', label: 'Standby file', placeholder: 'D:\\Backups\\MyDb_standby.tuf' }
            ] },
            { id: 'B11', notOnAzureSql: true, label: 'Backup history', kind: 'report', priority: 'P2', description: 'msdb backup sets of this database: type, dates, size, media.' },
            { id: 'B21', notOnAzureSql: true, label: 'Restore paths from a backup folder', kind: 'report', priority: 'P1', description: 'Reads the headers of the backup files of a folder (subfolders too) and lists the restore chains they allow: full, differential, then the log backups without a gap. Click a plan to open its script.', params: [
                { name: 'folder', label: 'Backup folder', placeholder: 'D:\\Backups', required: true },
                { name: 'recursive', label: 'Subfolders', type: 'select', value: 'YES', options: ['YES', 'NO'] },
                { name: 'databaseFilter', label: 'Only this database', placeholder: '(every database found)' },
                { name: 'target', label: 'Restore as', placeholder: '(same name)' },
                { name: 'stopAt', label: 'Stop at', placeholder: 'yyyy-mm-dd hh:mm:ss' },
                { name: 'recovery', label: 'Recovery', type: 'select', value: 'RECOVERY', options: ['RECOVERY', 'NORECOVERY'] },
                { name: 'replace', label: 'Replace existing', type: 'select', value: 'NO', options: ['NO', 'YES'] }
            ] },
            { id: 'B12', label: 'Restrict access', kind: 'script', priority: 'P2', description: 'SINGLE_USER or RESTRICTED_USER with ROLLBACK IMMEDIATE, and MULTI_USER to open it again.', params: [
                { name: 'mode', label: 'Mode', type: 'select', value: 'SINGLE_USER', options: ['SINGLE_USER', 'RESTRICTED_USER', 'MULTI_USER'] }
            ] },
            { id: 'B13', label: 'Offline / online', kind: 'script', priority: 'P3', description: 'Take the database offline or bring it online.', params: [
                { name: 'mode', label: 'State', type: 'select', value: 'OFFLINE', options: ['OFFLINE', 'ONLINE'] }
            ] },
            { id: 'B14', notOnAzureSql: true, label: 'Detach database', kind: 'script', priority: 'P2', description: 'sp_detach_db, with the SINGLE_USER reminder in comments.', params: [
                { name: 'skipChecks', label: 'Skip checks', type: 'select', value: 'false', options: ['false', 'true'] }
            ] },
            { id: 'B15', notOnAzureSql: true, label: 'Attach database', kind: 'script', priority: 'P2', description: 'CREATE DATABASE … FOR ATTACH or FOR ATTACH_REBUILD_LOG.', params: [
                { name: 'databaseName', label: 'Database name', placeholder: 'MyDb', required: true },
                { name: 'mode', label: 'Mode', type: 'select', value: 'ATTACH', options: ['ATTACH', 'ATTACH_REBUILD_LOG'] },
                { name: 'mdfPath', label: 'MDF file', placeholder: 'D:\\Data\\MyDb.mdf', required: true },
                { name: 'ldfPath', label: 'LDF file', placeholder: 'D:\\Data\\MyDb_log.ldf' },
                { name: 'otherFiles', label: 'Other files (one path per line)', type: 'textarea' }
            ] },
            { id: 'B16', label: 'Recent schema changes', kind: 'report', priority: 'P2', description: 'Objects created or altered during the last N minutes (same source as Compare > Modified since…).', params: [
                { name: 'minutes', label: 'Minutes', placeholder: '60', value: '60' }
            ] },
            { id: 'B17', label: 'Rename database', kind: 'script', priority: 'P3', description: 'ALTER DATABASE … MODIFY NAME.', params: [
                { name: 'newName', label: 'New name', required: true }
            ] },
            { id: 'B18', label: 'Change database owner', kind: 'script', priority: 'P3', description: 'ALTER AUTHORIZATION ON DATABASE::… TO login.', params: [
                { name: 'login', label: 'Login', placeholder: 'sa', required: true }
            ] },
            { id: 'B19', label: 'Drop database', kind: 'script', priority: 'P3', description: 'SINGLE_USER then DROP DATABASE; review before running.' },
            { id: 'B20', label: 'Script CREATE DATABASE', kind: 'script', priority: 'P3', description: 'CREATE DATABASE with the current files, filegroups and options, without data.' },
            { id: 'B29', label: 'Script the whole database', kind: 'script', priority: 'P2', description: 'Every schema, type, table, key, index, constraint, module, synonym and sequence, as re-entrant T-SQL.' },
            { id: 'B25', notOnAzureSql: true, label: 'Restore paths from the backup history', kind: 'report', priority: 'P1', description: 'The restore chains of this database, from the msdb backup history: full, differential, then the log backups without a gap. Click a plan to open its script.', params: [
                { name: 'days', label: 'Last days', placeholder: '30', value: '30' },
                { name: 'target', label: 'Restore as', placeholder: '(same name)' },
                { name: 'stopAt', label: 'Stop at', placeholder: 'yyyy-mm-dd hh:mm:ss' },
                { name: 'recovery', label: 'Recovery', type: 'select', value: 'RECOVERY', options: ['RECOVERY', 'NORECOVERY'] },
                { name: 'replace', label: 'Replace existing', type: 'select', value: 'NO', options: ['NO', 'YES'] }
            ] },
            { id: 'B22', label: 'Query Store', kind: 'report', priority: 'P1', description: 'State of Query Store, the costliest queries of the last hours and the plans of the queries that have several (SQL Server 2016+).', params: [
                { name: 'hours', label: 'Last hours', placeholder: '24', value: '24' },
                { name: 'sort', label: 'Sort by', type: 'select', value: 'DURATION', options: ['DURATION', 'CPU', 'READS', 'EXECUTIONS'] },
                { name: 'top', label: 'Top', placeholder: '20', value: '20' }
            ] },
            { id: 'B23', label: 'Query Store: enable, disable, clear', kind: 'script', priority: 'P2', description: 'ALTER DATABASE … SET QUERY_STORE: turn it on with its limits, off, or clear what it holds.', params: [
                { name: 'mode', label: 'Action', type: 'select', value: 'ENABLE', options: ['ENABLE', 'READ_ONLY', 'DISABLE', 'CLEAR'] },
                { name: 'captureMode', label: 'Capture mode', type: 'select', value: 'AUTO', options: ['AUTO', 'ALL', 'NONE', { value: 'CUSTOM', minVersion: 15 }] },
                { name: 'maxStorageMb', label: 'Max storage (MB)', placeholder: '1000', value: '1000' },
                { name: 'staleDays', label: 'Keep (days)', placeholder: '30', value: '30' }
            ] },
            { id: 'B26', label: 'Add a database file', kind: 'script', priority: 'P2', description: 'ALTER DATABASE … ADD FILE (a data file in a filegroup) or ADD LOG FILE, with size, maximum and growth.', params: [
                { name: 'kind', label: 'Kind', type: 'select', value: 'DATA', options: ['DATA', 'LOG'] },
                { name: 'logicalName', label: 'Logical name', placeholder: 'MyDb_2', required: true },
                { name: 'path', label: 'File path', placeholder: 'D:\\Data\\MyDb_2.ndf', required: true },
                { name: 'sizeMb', label: 'Size (MB)', placeholder: '256', value: '256' },
                { name: 'maxSizeMb', label: 'Max size (MB)', placeholder: '(unlimited)' },
                { name: 'growthMb', label: 'Growth (MB)', placeholder: '256', value: '256' },
                { name: 'fileGroup', label: 'Filegroup', placeholder: 'PRIMARY' }
            ] },
            { id: 'B27', label: 'Modify a database file', kind: 'script', priority: 'P2', description: 'ALTER DATABASE … MODIFY FILE: size, maximum size, autogrowth (MB or %), or logical name.', params: [
                { name: 'logicalName', label: 'Logical file', required: true },
                { name: 'property', label: 'Property', type: 'select', value: 'FILEGROWTH', options: ['SIZE', 'MAXSIZE', 'FILEGROWTH', 'NEWNAME'] },
                { name: 'value', label: 'Value', placeholder: '256 (MB), 10% or UNLIMITED', required: true }
            ] },
            { id: 'B28', label: 'Remove a database file', kind: 'script', priority: 'P3', description: 'ALTER DATABASE … REMOVE FILE, with the EMPTYFILE step in comments.', params: [
                { name: 'logicalName', label: 'Logical file', required: true }
            ] },
            { id: 'B24', label: 'Query Store: force or unforce a plan', kind: 'script', priority: 'P2', description: 'sp_query_store_force_plan / sp_query_store_unforce_plan for a query and a plan of the Query Store report.', params: [
                { name: 'mode', label: 'Action', type: 'select', value: 'FORCE', options: ['FORCE', 'UNFORCE'] },
                { name: 'queryId', label: 'Query id', placeholder: '12', required: true },
                { name: 'planId', label: 'Plan id', placeholder: '34', required: true }
            ] }
        ]
    },
    {
        id: 'table',
        label: 'Table',
        actions: [
            { id: 'T1', label: 'Table properties', kind: 'report', priority: 'P1', description: 'Columns, indexes, constraints, dates, owner, rows and space.', params: [{ name: 'objectName', label: 'Table', placeholder: 'dbo.Orders', required: true }] },
            { id: 'T2', label: 'Script CREATE TABLE', kind: 'script', priority: 'P1', description: 'Script Table as > CREATE To.', params: [{ name: 'objectName', label: 'Table', placeholder: 'dbo.Orders', required: true }] },
            { id: 'T3', label: 'Script SELECT', kind: 'script', priority: 'P1', description: 'Script Table as > SELECT To.', params: [{ name: 'objectName', label: 'Table', placeholder: 'dbo.Orders', required: true }] },
            { id: 'T4', label: 'Script INSERT template', kind: 'script', priority: 'P3', description: 'Script Table as > INSERT To.', params: [{ name: 'objectName', label: 'Table', placeholder: 'dbo.Orders', required: true }] },
            { id: 'T5', label: 'Script UPDATE template', kind: 'script', priority: 'P3', description: 'Script Table as > UPDATE To.', params: [{ name: 'objectName', label: 'Table', placeholder: 'dbo.Orders', required: true }] },
            { id: 'T6', label: 'Script DELETE template', kind: 'script', priority: 'P2', description: 'DELETE with a WHERE placeholder: never a DELETE without a condition.', params: [{ name: 'objectName', label: 'Table', placeholder: 'dbo.Orders', required: true }] },
            { id: 'T7', label: 'Script DROP TABLE', kind: 'script', priority: 'P2', description: 'DROP TABLE IF EXISTS, with the pre-2016 form in comment.', params: [{ name: 'objectName', label: 'Table', placeholder: 'dbo.Orders', required: true }] },
            { id: 'T8', label: 'Rename table', kind: 'script', priority: 'P3', description: 'sp_rename on the table.', params: [
                { name: 'objectName', label: 'Table', placeholder: 'dbo.Orders', required: true },
                { name: 'newName', label: 'New name', required: true }
            ] },
            { id: 'T9', label: 'Table size and rows', kind: 'report', priority: 'P2', description: 'Rows, data, index and reserved space for every table.' },
            { id: 'T10', label: 'Table statistics (metadata)', kind: 'report', priority: 'P2', description: 'Statistics names, columns, last update, rows and sample.', params: [{ name: 'objectName', label: 'Table', placeholder: 'dbo.Orders', required: true }] }
        ]
    },
    {
        id: 'view',
        label: 'View',
        actions: [
            { id: 'V1', label: 'View properties', kind: 'report', priority: 'P1', description: 'Columns, definition, dates, schema binding, indexes and triggers.', params: [{ name: 'objectName', label: 'View', placeholder: 'dbo.vOrders', required: true }] },
            { id: 'V2', label: 'Script SELECT', kind: 'script', priority: 'P1', description: 'Script View as > SELECT To.', params: [{ name: 'objectName', label: 'View', placeholder: 'dbo.vOrders', required: true }] },
            { id: 'V3', label: 'Script CREATE', kind: 'script', priority: 'P1', description: 'Script View as > CREATE To.', params: [{ name: 'objectName', label: 'View', placeholder: 'dbo.vOrders', required: true }] },
            { id: 'V4', label: 'Script DROP and CREATE', kind: 'script', priority: 'P2', description: 'Script View as > DROP and CREATE To.', params: [{ name: 'objectName', label: 'View', placeholder: 'dbo.vOrders', required: true }] },
            { id: 'V5', label: 'Script DROP VIEW', kind: 'script', priority: 'P2', description: 'DROP VIEW IF EXISTS.', params: [{ name: 'objectName', label: 'View', placeholder: 'dbo.vOrders', required: true }] },
            { id: 'V6', label: 'Refresh view', kind: 'script', priority: 'P2', description: 'sp_refreshview to update the view metadata.', params: [{ name: 'objectName', label: 'View', placeholder: 'dbo.vOrders', required: true }] },
            { id: 'V7', label: 'Rename view', kind: 'script', priority: 'P3', description: 'sp_rename on the view.', params: [
                { name: 'objectName', label: 'View', placeholder: 'dbo.vOrders', required: true },
                { name: 'newName', label: 'New name', required: true }
            ] }
        ]
    },
    {
        id: 'module',
        label: 'Procedure / Function / Trigger',
        actions: [
            { id: 'P1', label: 'Procedure or function properties', kind: 'report', priority: 'P1', description: 'Type, schema, parameters, dates, encryption and definition.', params: [{ name: 'objectName', label: 'Object', placeholder: 'dbo.usp_Load', required: true }] },
            { id: 'P2', label: 'Script EXEC (procedure)', kind: 'script', priority: 'P1', description: 'Script Stored Procedure as > Execute To.', params: [{ name: 'objectName', label: 'Procedure', placeholder: 'dbo.usp_Load', required: true }] },
            { id: 'P3', label: 'Script SELECT call (function)', kind: 'script', priority: 'P1', description: 'Script Function as > SELECT To.', params: [{ name: 'objectName', label: 'Function', placeholder: 'dbo.fnTotal', required: true }] },
            { id: 'P4', label: 'Script CREATE (procedure / function)', kind: 'script', priority: 'P1', description: 'Script Stored Procedure / Function as > CREATE To.', params: [{ name: 'objectName', label: 'Object', placeholder: 'dbo.usp_Load', required: true }] },
            { id: 'P5', label: 'Script DROP and CREATE', kind: 'script', priority: 'P2', description: 'Script Stored Procedure / Function as > DROP and CREATE To.', params: [{ name: 'objectName', label: 'Object', placeholder: 'dbo.usp_Load', required: true }] },
            { id: 'P6', label: 'Script DROP (procedure / function)', kind: 'script', priority: 'P2', description: 'DROP PROCEDURE / FUNCTION IF EXISTS.', params: [{ name: 'objectName', label: 'Object', placeholder: 'dbo.usp_Load', required: true }] },
            { id: 'P7', label: 'Refresh module', kind: 'script', priority: 'P3', description: 'sp_refreshsqlmodule.', params: [{ name: 'objectName', label: 'Object', placeholder: 'dbo.usp_Load', required: true }] },
            { id: 'P8', label: 'Rename procedure / function', kind: 'script', priority: 'P3', description: 'sp_rename on the module.', params: [
                { name: 'objectName', label: 'Object', placeholder: 'dbo.usp_Load', required: true },
                { name: 'newName', label: 'New name', required: true }
            ] },
            { id: 'P9', label: 'Table triggers', kind: 'report', priority: 'P2', description: 'DML triggers of the table, or of the whole database when no table is given.', params: [{ name: 'tableName', label: 'Table', placeholder: 'dbo.Orders (empty: all DML triggers)' }] },
            { id: 'P10', label: 'Script CREATE / DROP trigger', kind: 'script', priority: 'P2', description: 'CREATE from OBJECT_DEFINITION, or DROP TRIGGER IF EXISTS.', params: [
                { name: 'objectName', label: 'Trigger', placeholder: 'dbo.trgOrders', required: true },
                { name: 'mode', label: 'Mode', type: 'select', value: 'CREATE', options: ['CREATE', 'DROP'] }
            ] },
            { id: 'P11', label: 'Enable / disable trigger', kind: 'script', priority: 'P2', description: 'ENABLE or DISABLE TRIGGER on its table.', params: [
                { name: 'triggerName', label: 'Trigger', placeholder: 'trgOrders', required: true },
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Orders', required: true },
                { name: 'mode', label: 'Mode', type: 'select', value: 'DISABLE', options: ['DISABLE', 'ENABLE'] }
            ] },
            { id: 'P12', label: 'Database DDL triggers', kind: 'report', priority: 'P3', description: 'Database-level triggers and their events.' }
        ]
    },
    {
        id: 'index',
        label: 'Index',
        actions: [
            { id: 'I1', label: 'List indexes', kind: 'report', priority: 'P2', description: 'Keys, included columns, filter, fill factor, disabled, compression.', params: [{ name: 'tableName', label: 'Table', placeholder: 'dbo.Orders (empty: all tables)' }] },
            { id: 'I2', label: 'Index usage statistics', kind: 'report', priority: 'P2', description: 'Seeks, scans, lookups, updates, last use and lock waits.' },
            { id: 'I3', label: 'Index fragmentation', kind: 'report', priority: 'P2', description: 'Fragmentation and pages. LIMITED is fast; SAMPLED also reads density but is heavy on a whole database.', params: [
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Orders (empty: all tables)' },
                { name: 'mode', label: 'Scan mode', type: 'select', value: 'LIMITED', options: ['LIMITED', 'SAMPLED'] }
            ] },
            { id: 'I4', label: 'Missing indexes', kind: 'report', priority: 'P2', description: 'Missing index hints with their estimated improvement.' },
            { id: 'I5', label: 'Script CREATE INDEX', kind: 'script', priority: 'P2', description: 'Rebuilds CREATE INDEX from sys.indexes.', params: [
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Orders', required: true },
                { name: 'indexName', label: 'Index', placeholder: 'IX_Orders_Date', required: true }
            ] },
            { id: 'I6', label: 'Script DROP INDEX', kind: 'script', priority: 'P2', description: 'DROP INDEX on its table, or DROP CONSTRAINT when the index is the one of a primary key or a unique constraint.', params: [
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Orders', required: true },
                { name: 'indexName', label: 'Index', placeholder: 'IX_Orders_Date', required: true }
            ] },
            { id: 'I7', label: 'Disable / enable index', kind: 'script', priority: 'P3', description: 'ALTER INDEX … DISABLE, or REBUILD to enable it again.', params: [
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Orders', required: true },
                { name: 'indexName', label: 'Index', placeholder: 'IX_Orders_Date', required: true },
                { name: 'mode', label: 'Mode', type: 'select', value: 'DISABLE', options: ['DISABLE', 'ENABLE'] }
            ] },
            { id: 'I8', label: 'Unused indexes', kind: 'report', priority: 'P1', description: 'Nonclustered indexes no query has read since the instance started, with their size and the writes they cost.' },
            { id: 'I9', label: 'Duplicate and overlapping indexes', kind: 'report', priority: 'P1', description: 'Indexes whose keys are the same as, or the start of, the keys of another index on the same table.' },
            { id: 'I10', label: 'Foreign keys without an index', kind: 'report', priority: 'P1', description: 'Foreign keys no index starts with, and the CREATE INDEX that would serve them (Open in query).' },
            { id: 'I11', label: 'Full-text catalogs and indexes', kind: 'report', priority: 'P2', description: 'The full-text catalogs of the database and the tables with a full-text index: key columns, catalog, change tracking and last crawl.' },
            { id: 'I12', label: 'Script full-text index', kind: 'script', priority: 'P2', description: 'CREATE FULLTEXT CATALOG and CREATE FULLTEXT INDEX on a table (its primary key or unique index is the key, its text columns are indexed), or DROP FULLTEXT INDEX.', params: [
                { name: 'mode', label: 'Action', type: 'select', value: 'CREATE', options: ['CREATE', 'DROP'] },
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Documents', required: true },
                { name: 'catalogName', label: 'Catalog', placeholder: 'FT_Documents', required: true, when: { param: 'mode', equals: ['CREATE'] } },
                { name: 'changeTracking', label: 'Change tracking', type: 'select', value: 'AUTO', options: ['AUTO', 'MANUAL', 'OFF'], when: { param: 'mode', equals: ['CREATE'] } }
            ] }
        ]
    },
    {
        id: 'security',
        label: 'Security',
        actions: [
            { id: 'SEC1', label: 'Server logins', kind: 'report', priority: 'P2', description: 'Logins, type, state, default database and server roles.' },
            { id: 'SEC2', label: 'Script CREATE LOGIN', kind: 'script', priority: 'P2', description: 'SQL or Windows login; the password is a placeholder you replace.', params: [
                { name: 'loginName', label: 'Login', placeholder: 'app_login', required: true },
                { name: 'authType', label: 'Authentication', type: 'select', value: 'SQL', options: ['SQL', 'WINDOWS', { value: 'EXTERNAL', label: 'EXTERNAL (Microsoft Entra ID)', minVersion: 16 }, 'CERTIFICATE'] },
                { name: 'certificate', label: 'Certificate of master', required: true, when: { param: 'authType', equals: ['CERTIFICATE'] } },
                { name: 'defaultDatabase', label: 'Default database', placeholder: 'master', when: { param: 'authType', equals: ['SQL', 'WINDOWS', 'EXTERNAL'] } },
                { name: 'mustChange', label: 'Must change the password', type: 'select', value: 'NO', options: ['NO', 'YES'], when: { param: 'authType', equals: ['SQL'] } }
            ] },
            { id: 'SEC3', label: 'Script ALTER LOGIN', kind: 'script', priority: 'P3', description: 'Enable, unlock, rename, default database and language, password policy, password placeholder.', params: [
                { name: 'loginName', label: 'Login', placeholder: 'app_login', required: true },
                { name: 'mode', label: 'Action', type: 'select', value: 'ENABLE', options: ['ENABLE', 'DISABLE', 'DEFAULT_DATABASE', 'CHECK_POLICY_ON', 'CHECK_POLICY_OFF', 'CHANGE_PASSWORD', 'MUST_CHANGE', 'UNLOCK', 'EXPIRATION_ON', 'EXPIRATION_OFF', 'LANGUAGE', 'RENAME'] },
                { name: 'value', label: 'Value', placeholder: 'database name (DEFAULT_DATABASE only)' },
                { name: 'language', label: 'Language', placeholder: 'us_english, Français', required: true, when: { param: 'mode', equals: ['LANGUAGE'] } },
                { name: 'newName', label: 'New name', mask: 'identifier', required: true, when: { param: 'mode', equals: ['RENAME'] } }
            ] },
            { id: 'SEC4', label: 'Script DROP LOGIN', kind: 'script', priority: 'P3', description: 'Drops the login if it exists.', params: [{ name: 'loginName', label: 'Login', placeholder: 'app_login', required: true }] },
            { id: 'SEC5', label: 'Database users', kind: 'report', priority: 'P1', description: 'Users, mapped login, default schema, dates.' },
            { id: 'SEC6', label: 'Database roles and members', kind: 'report', priority: 'P1', description: 'Fixed and custom roles and their members.' },
            { id: 'SEC7', label: 'Database permissions', kind: 'report', priority: 'P2', description: 'Explicit GRANT / DENY permissions and their grantees.' },
            { id: 'SEC8', label: 'Script CREATE USER', kind: 'script', priority: 'P2', description: 'For a login, with a password (contained database), without a login, or from Microsoft Entra ID.', params: [
                { name: 'userName', label: 'User', placeholder: 'app_user', required: true },
                { name: 'kind', label: 'Kind', type: 'select', value: 'LOGIN', options: ['LOGIN', { value: 'CONTAINED', label: 'CONTAINED (its own password)' }, 'WITHOUT_LOGIN', { value: 'EXTERNAL', label: 'EXTERNAL (Microsoft Entra ID)', minVersion: 16 }] },
                { name: 'loginName', label: 'Login', placeholder: 'app_login', required: true, when: { param: 'kind', equals: ['LOGIN'] } },
                { name: 'defaultSchema', label: 'Default schema', placeholder: 'dbo', value: 'dbo' }
            ] },
            { id: 'SEC9', label: 'Script CREATE ROLE / ADD MEMBER', kind: 'script', priority: 'P2', description: 'Creates a database role, adds a member to it or takes one out.', params: [
                { name: 'mode', label: 'Mode', type: 'select', value: 'CREATE_ROLE', options: ['CREATE_ROLE', 'ADD_MEMBER', 'DROP_MEMBER'] },
                { name: 'roleName', label: 'Role', placeholder: 'app_reader', required: true },
                { name: 'memberName', label: 'Member', placeholder: 'app_user (ADD_MEMBER only)' }
            ] },
            { id: 'SEC10', label: 'Script GRANT / DENY / REVOKE', kind: 'script', priority: 'P2', description: 'One permission on an object, some columns, a schema, the database or the server.', params: [
                { name: 'state', label: 'State', type: 'select', value: 'GRANT', options: ['GRANT', 'DENY', 'REVOKE'] },
                { name: 'level', label: 'On', type: 'select', value: 'OBJECT', options: ['OBJECT', 'COLUMN', 'SCHEMA', 'DATABASE', { value: 'SERVER', notOnAzureSql: true }] },
                { name: 'permission', label: 'Permission', placeholder: 'SELECT', required: true },
                { name: 'target', label: 'Target object', placeholder: 'dbo.Orders', required: true },
                { name: 'columns', label: 'Columns', placeholder: 'Id, Total', required: true, when: { param: 'level', equals: ['COLUMN'] } },
                { name: 'principal', label: 'Principal', placeholder: 'app_user', required: true },
                { name: 'grantOption', label: 'May give it to others', type: 'select', value: 'NO', options: ['NO', 'YES'], when: { param: 'state', equals: ['GRANT', 'REVOKE'] } }
            ] },
            { id: 'SEC11', label: 'Server roles and members', kind: 'report', priority: 'P3', description: 'Fixed and user-defined server roles and their members.' },
            { id: 'SEC12', label: 'Script ALTER SERVER ROLE member', kind: 'script', priority: 'P3', description: 'Adds or drops a login in a server role.', params: [
                { name: 'mode', label: 'Mode', type: 'select', value: 'ADD', options: ['ADD', 'DROP'] },
                { name: 'roleName', label: 'Server role', placeholder: 'sysadmin', required: true },
                { name: 'loginName', label: 'Login', placeholder: 'app_login', required: true }
            ] },
            { id: 'SEC13', label: 'Script DROP USER / ROLE', kind: 'script', priority: 'P3', description: 'Drops a database user or role, once its schemas are given to dbo and the members of the role are taken out.', params: [
                { name: 'kind', label: 'Kind', type: 'select', value: 'USER', options: ['USER', 'ROLE'] },
                { name: 'principalName', label: 'Name', placeholder: 'app_user', required: true }
            ] },
            { id: 'SEC14', label: 'Orphaned users', kind: 'report', priority: 'P1', description: 'Users of the database whose login is gone (typical after a restore on another server), and the login of the same name if there is one.' },
            { id: 'SEC15', label: 'Script fix an orphaned user', kind: 'script', priority: 'P1', description: 'ALTER USER … WITH LOGIN to link the user to a login, or CREATE LOGIN with the SID the user already holds.', params: [
                { name: 'mode', label: 'Action', type: 'select', value: 'MAP', options: ['MAP', 'CREATE_LOGIN'] },
                { name: 'userName', label: 'User', placeholder: 'app_user', required: true },
                { name: 'loginName', label: 'Login', placeholder: 'app_login' }
            ] },
            { id: 'SEC16', label: 'Where a login has a user', kind: 'report', priority: 'P2', description: 'The server roles of a login and its user, with database roles, in every database.', params: [
                { name: 'loginName', label: 'Login', placeholder: 'app_login', required: true }
            ] },
            { id: 'SEC17', label: 'Script effective permissions', kind: 'script', priority: 'P2', description: 'EXECUTE AS USER … fn_my_permissions … REVERT: what a user can really do in the database, and on one object.', params: [
                { name: 'userName', label: 'User', placeholder: 'app_user', required: true },
                { name: 'objectName', label: 'Object', placeholder: 'dbo.Orders (optional)' }
            ] },
            { id: 'SEC18', notOnAzureSql: true, label: 'Encryption (TDE)', kind: 'report', priority: 'P2', description: 'Which databases are encrypted, the state, the key and the certificate with its expiry and the last backup of its private key.' },
            { id: 'SEC19', label: 'Data classification', kind: 'report', priority: 'P2', description: 'Columns classified with a sensitivity label and information type, and the unclassified columns whose name looks like personal data. Click a candidate to open the script that classifies it.' },
            { id: 'SEC20', minVersion: 15, label: 'Script data classification', kind: 'script', priority: 'P3', description: 'ADD SENSITIVITY CLASSIFICATION TO a column with its label, information type and rank, or DROP it (SQL Server 2019+).', params: [
                { name: 'mode', label: 'Action', type: 'select', value: 'ADD', options: ['ADD', 'DROP'] },
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Customers', required: true },
                { name: 'columnName', label: 'Column', placeholder: 'Email', required: true },
                { name: 'label', label: 'Label', type: 'select', value: 'Confidential', options: ['General', 'Confidential', 'Highly Confidential'], when: { param: 'mode', equals: ['ADD'] } },
                { name: 'informationType', label: 'Information type', type: 'select', value: 'Contact Info', options: ['Contact Info', 'Credential', 'Credit Card', 'Banking', 'SSN', 'Name', 'Email', 'Phone', 'Address', 'Birth Date', 'Other'], when: { param: 'mode', equals: ['ADD'] } },
                { name: 'rank', label: 'Rank', type: 'select', value: '(none)', options: ['(none)', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'], when: { param: 'mode', equals: ['ADD'] } }
            ] }
        ]
    },
    {
        id: 'maintenance',
        label: 'Maintenance',
        actions: [
            { id: 'M1', label: 'Rebuild indexes', kind: 'script', priority: 'P2', description: 'One index, a table, or every table of the database; online, resumable, one partition.', params: [
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Orders (empty: all tables)' },
                { name: 'indexName', label: 'Index', placeholder: 'IX_Orders_Date (optional)' },
                { name: 'online', label: 'Online', type: 'select', value: 'NO', options: ['NO', { value: 'YES', editions: ONLINE_EDITIONS }] },
                { name: 'resumable', label: 'Resumable', type: 'select', value: 'NO', options: ['NO', 'YES'], when: { param: 'online', equals: ['YES'] } },
                { name: 'waitMinutes', label: 'Wait at low priority (minutes)', type: 'number', min: 0, max: 71582, step: 1, when: { param: 'online', equals: ['YES'] } },
                { name: 'partition', label: 'Partition (empty: all)', type: 'number', min: 1, max: 15000, step: 1 },
                { name: 'maxdop', label: 'MAXDOP', type: 'number', min: 0, max: 64, step: 1 }
            ] },
            { id: 'M2', label: 'Reorganize indexes', kind: 'script', priority: 'P2', description: 'ALTER INDEX ALL (or one index) … REORGANIZE.', params: [
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Orders', required: true },
                { name: 'indexName', label: 'Index', placeholder: 'IX_Orders_Date (optional)' }
            ] },
            { id: 'M3', label: 'Update statistics', kind: 'script', priority: 'P2', description: 'Table, statistic, or every table; FULLSCAN, SAMPLE or RESAMPLE.', params: [
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Orders (empty: all tables)' },
                { name: 'statisticName', label: 'Statistic', placeholder: 'optional' },
                { name: 'mode', label: 'Mode', type: 'select', value: 'FULLSCAN', options: ['FULLSCAN', 'SAMPLE', 'RESAMPLE'] },
                { name: 'samplePercent', label: 'Sample %', placeholder: '50', value: '50' },
                { name: 'persist', label: 'Keep this sample', type: 'select', value: 'NO', options: ['NO', 'YES'], when: { param: 'mode', equals: ['FULLSCAN', 'SAMPLE'] } }
            ] },
            { id: 'M4', label: 'DBCC CHECKDB', kind: 'script', priority: 'P2', description: 'The whole check of the database, a faster physical one, or a deeper one.', params: [
                { name: 'check', label: 'Check', type: 'select', value: 'FULL', options: ['FULL', 'PHYSICAL_ONLY', 'DATA_PURITY', 'EXTENDED_LOGICAL_CHECKS', 'NOINDEX', 'ESTIMATEONLY'] },
                { name: 'tablock', label: 'Locks instead of a snapshot', type: 'select', value: 'NO', options: ['NO', 'YES'] },
                { name: 'maxdop', label: 'MAXDOP', type: 'number', min: 0, max: 64, step: 1 }
            ] },
            { id: 'M5', label: 'DBCC CHECKTABLE', kind: 'script', priority: 'P3', description: 'DBCC CHECKTABLE on a table.', params: [{ name: 'tableName', label: 'Table', placeholder: 'dbo.Orders', required: true }] },
            { id: 'M6', label: 'DBCC UPDATEUSAGE', kind: 'script', priority: 'P3', description: 'DBCC UPDATEUSAGE (current database) WITH COUNT_ROWS.' },
            { id: 'M7', label: 'DBCC FREEPROCCACHE', kind: 'script', priority: 'P3', description: 'Clears the plan cache of the server, or one plan; warning in comments.', params: [
                { name: 'scope', label: 'Plans of', type: 'select', value: 'SERVER', options: ['SERVER', 'PLAN'] },
                { name: 'handle', label: 'Plan handle', placeholder: '0x0600...', required: true, when: { param: 'scope', equals: ['PLAN'] } }
            ] },
            { id: 'M8', label: 'DBCC SHRINKDATABASE', kind: 'script', priority: 'P2', description: 'Shrink the current database, optional target percent.', params: [
                { name: 'mode', label: 'Mode', type: 'select', value: 'SHRINK', options: ['SHRINK', 'TRUNCATEONLY', 'NOTRUNCATE'] },
                { name: 'targetPercent', label: 'Target %', placeholder: '10 (optional)', when: { param: 'mode', equals: ['SHRINK', 'NOTRUNCATE'] } }
            ] },
            { id: 'M9', label: 'DBCC SHRINKFILE', kind: 'script', priority: 'P2', description: 'Shrink a logical file, optional target size in MB.', params: [
                { name: 'logicalName', label: 'Logical file', placeholder: 'MyDb_log', required: true },
                { name: 'mode', label: 'Mode', type: 'select', value: 'SIZE', options: ['SIZE', { value: 'STEPS', label: 'SIZE, by steps' }, 'TRUNCATEONLY', 'EMPTYFILE'] },
                { name: 'targetSizeMb', label: 'Target MB', placeholder: '100 (optional)', when: { param: 'mode', equals: ['SIZE', 'STEPS'] } },
                { name: 'stepMb', label: 'Step (MB)', type: 'number', min: 1, max: 1048576, step: 1, value: '1024', when: { param: 'mode', equals: ['STEPS'] } }
            ] },
            { id: 'M10', label: 'Show statistics histogram', kind: 'report', priority: 'P3', description: 'DBCC SHOW_STATISTICS: header, density and histogram.', params: [
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Orders', required: true },
                { name: 'statisticName', label: 'Statistic', placeholder: 'IX_Orders_Date', required: true }
            ] },
            { id: 'M11', label: 'Index maintenance by fragmentation', kind: 'report', priority: 'P1', description: 'The indexes above a fragmentation threshold, and the ALTER INDEX that fits each one: reorganize or rebuild (Open in query).', params: [
                { name: 'tableName', label: 'Table', placeholder: 'dbo.Orders (empty: all tables)' },
                { name: 'reorganizeAbove', label: 'Reorganize above (%)', placeholder: '5', value: '5' },
                { name: 'rebuildAbove', label: 'Rebuild above (%)', placeholder: '30', value: '30' },
                { name: 'minPages', label: 'Minimum pages', placeholder: '1000', value: '1000' },
                { name: 'online', label: 'Rebuild online', type: 'select', value: 'NO', options: ['NO', { value: 'YES', editions: ONLINE_EDITIONS }] }
            ] }
        ]
    }
];


// The actions described by subject (webview/managementActions.js) take their place in the group,
// after the action they go with.
const MANAGEMENT_ADDED = (typeof module !== 'undefined' && module.exports)
    ? require('./managementActions').MANAGEMENT_ACTIONS
    : MANAGEMENT_ACTIONS;
const MANAGEMENT_CURRENT_FIELDS = (typeof module !== 'undefined' && module.exports)
    ? require('./managementActions').MANAGEMENT_CURRENT
    : MANAGEMENT_CURRENT;

for (const [groupId, added] of Object.entries(MANAGEMENT_ADDED)) {
    const { actions } = MANAGEMENT_GROUPS.find(group => group.id === groupId);
    for (const { after, ...action } of added) {
        const index = after ? actions.findIndex(item => item.id === after) : actions.length - 1;
        if (index < 0) throw new Error('Management catalogue: ' + action.id + ' goes after an unknown action');
        actions.splice(index + 1, 0, action);
    }
}
for (const action of MANAGEMENT_GROUPS.flatMap(group => group.actions)) {
    if (MANAGEMENT_CURRENT_FIELDS[action.id]) action.current = MANAGEMENT_CURRENT_FIELDS[action.id];
}

// === Parameter controls ====================================================
// Each parameter declares the control that matches its nature: a server-fed
// select, a closed list, a native file picker path, a number or a date/time.
// The catalogue above stays the source of truth; the table below adds or
// adjusts the control metadata.

const B2_OPTION_VALUES = {
    RECOVERY: { options: ['FULL', 'SIMPLE', 'BULK_LOGGED'], value: 'FULL' },
    // The first one the server knows is its own level.
    COMPATIBILITY_LEVEL: { options: [{ value: '170', minVersion: 17 }, { value: '160', minVersion: 16 }, { value: '150', minVersion: 15 }, '140', '130', '120', '110', '100'], value: null },
    READ_COMMITTED_SNAPSHOT: { options: ['ON', 'OFF'], value: 'ON' },
    AUTO_CLOSE: { options: ['OFF', 'ON'], value: 'OFF' },
    AUTO_SHRINK: { options: ['OFF', 'ON'], value: 'OFF' },
    UPDATEABILITY: { options: ['READ_ONLY', 'READ_WRITE'], value: 'READ_WRITE' },
    TARGET_RECOVERY_TIME: { options: ['60', '30', '120', '0'], value: '60' },
    AUTO_UPDATE_STATISTICS_ASYNC: { options: ['ON', 'OFF'], value: 'OFF' },
    AUTOMATIC_TUNING: { options: ['ON', 'OFF'], value: 'ON' },
    SERVICE_BROKER: { options: ['ENABLE_BROKER', 'DISABLE_BROKER', 'NEW_BROKER', 'ERROR_BROKER_CONVERSATIONS'], value: 'ENABLE_BROKER' },
    DB_CHAINING: { options: ['OFF', 'ON'], value: 'OFF' },
    MIXED_PAGE_ALLOCATION: { options: ['OFF', 'ON'], value: 'OFF' },
    DATE_CORRELATION_OPTIMIZATION: { options: ['OFF', 'ON'], value: 'OFF' },
    TEMPORAL_HISTORY_RETENTION: { options: ['ON', 'OFF'], value: 'ON' },
    MEMORY_OPTIMIZED_ELEVATE_TO_SNAPSHOT: { options: ['ON', 'OFF'], value: 'ON' },
    CURSOR_DEFAULT: { options: ['LOCAL', 'GLOBAL'], value: 'GLOBAL' },
    CURSOR_CLOSE_ON_COMMIT: { options: ['OFF', 'ON'], value: 'OFF' },
    ANSI_NULL_DEFAULT: { options: ['OFF', 'ON'], value: 'OFF' },
    ANSI_NULLS: { options: ['ON', 'OFF'], value: 'OFF' },
    ANSI_PADDING: { options: ['ON', 'OFF'], value: 'OFF' },
    ANSI_WARNINGS: { options: ['ON', 'OFF'], value: 'OFF' },
    ARITHABORT: { options: ['ON', 'OFF'], value: 'OFF' },
    CONCAT_NULL_YIELDS_NULL: { options: ['ON', 'OFF'], value: 'OFF' },
    NUMERIC_ROUNDABORT: { options: ['OFF', 'ON'], value: 'OFF' },
    QUOTED_IDENTIFIER: { options: ['ON', 'OFF'], value: 'OFF' },
    PAGE_VERIFY: { options: ['CHECKSUM', 'TORN_PAGE_DETECTION', 'NONE'], value: 'CHECKSUM' },
    TRUSTWORTHY: { options: ['OFF', 'ON'], value: 'OFF' },
    AUTO_CREATE_STATISTICS: { options: ['ON', 'OFF'], value: 'ON' },
    AUTO_UPDATE_STATISTICS: { options: ['ON', 'OFF'], value: 'ON' },
    RECURSIVE_TRIGGERS: { options: ['OFF', 'ON'], value: 'OFF' },
    ALLOW_SNAPSHOT_ISOLATION: { options: ['ON', 'OFF'], value: 'ON' },
    PARAMETERIZATION: { options: ['SIMPLE', 'FORCED'], value: 'SIMPLE' },
    DELAYED_DURABILITY: { options: ['DISABLED', 'ALLOWED', 'FORCED'], value: 'DISABLED' },
    ACCELERATED_DATABASE_RECOVERY: { options: ['ON', 'OFF'], value: 'ON' },
    OPTIMIZED_LOCKING: { options: ['ON', 'OFF'], value: 'ON' }
};

const PARAM_CONTROLS = {
    'S4.top': { type: 'number', min: 1, max: 100, step: 1 },
    'S6.option': { type: 'select', source: 'serverOptions' },
    'S6.value': { type: 'number', min: -2147483648, max: 2147483647, step: 1 },
    'S11.spid': { type: 'number', min: 1, max: 32767, step: 1 },

    'B2.option': {
        type: 'select', value: 'RECOVERY',
        options: [
            { value: 'RECOVERY', notOnAzureSql: true }, 'COMPATIBILITY_LEVEL', 'READ_COMMITTED_SNAPSHOT', { value: 'AUTO_CLOSE', notOnAzureSql: true }, 'AUTO_SHRINK',
            { value: 'PAGE_VERIFY', notOnAzureSql: true }, { value: 'TRUSTWORTHY', notOnAzureSql: true }, 'AUTO_CREATE_STATISTICS', 'AUTO_UPDATE_STATISTICS',
            'RECURSIVE_TRIGGERS', 'ALLOW_SNAPSHOT_ISOLATION', 'PARAMETERIZATION', 'DELAYED_DURABILITY',
            { value: 'ACCELERATED_DATABASE_RECOVERY', minVersion: 15, notOnAzureSql: true }, { value: 'OPTIMIZED_LOCKING', minVersion: 17, notOnAzureSql: true },
            'UPDATEABILITY', { value: 'TARGET_RECOVERY_TIME', notOnAzureSql: true }, 'AUTO_UPDATE_STATISTICS_ASYNC', { value: 'AUTOMATIC_TUNING', editions: ONLINE_EDITIONS },
            { value: 'SERVICE_BROKER', notOnAzureSql: true }, { value: 'DB_CHAINING', notOnAzureSql: true }, 'MIXED_PAGE_ALLOCATION', 'DATE_CORRELATION_OPTIMIZATION', 'TEMPORAL_HISTORY_RETENTION',
            'MEMORY_OPTIMIZED_ELEVATE_TO_SNAPSHOT', 'CURSOR_DEFAULT', 'CURSOR_CLOSE_ON_COMMIT', 'ANSI_NULL_DEFAULT', 'ANSI_NULLS', 'ANSI_PADDING', 'ANSI_WARNINGS', 'ARITHABORT',
            'CONCAT_NULL_YIELDS_NULL', 'NUMERIC_ROUNDABORT', 'QUOTED_IDENTIFIER'
        ]
    },
    'B2.value': {
        type: 'select', options: ['FULL', 'SIMPLE', 'BULK_LOGGED'], value: 'FULL',
        variants: { by: 'option', cases: B2_OPTION_VALUES }
    },
    'B4.path': { file: { mode: 'save', filters: { 'Backup files': ['bak'] }, defaultDir: 'backup', defaultName: '{database}_full.bak' } },
    'B5.path': { file: { mode: 'save', filters: { 'Backup files': ['bak'] }, defaultDir: 'backup', defaultName: '{database}_diff.bak' } },
    'B6.path': { file: { mode: 'save', filters: { 'Backup files': ['trn'] }, defaultDir: 'backup', defaultName: '{database}_log_{timestamp}.trn' } },
    'B7.path': { file: { mode: 'open', filters: { 'Backup files': ['bak', 'trn'] }, defaultDir: 'backup' } },
    'B8.path': { file: { mode: 'open', filters: { 'Backup files': ['bak', 'trn'] }, defaultDir: 'backup' } },
    'B8.logicalData': { required: true },
    'B8.dataPath': { required: true, file: { mode: 'save', filters: { 'Database files': ['mdf'] }, defaultDir: 'data', defaultName: '{target}.mdf' } },
    'B8.logPath': { file: { mode: 'save', filters: { 'Log files': ['ldf'] }, defaultDir: 'log', defaultName: '{target}_log.ldf', needs: 'logicalLog' } },
    'B9.path': { file: { mode: 'open', filters: { 'Backup files': ['bak', 'trn'] }, defaultDir: 'backup' } },
    'B10.path': { file: { mode: 'open', filters: { 'Backup files': ['trn', 'bak'] }, defaultDir: 'backup' } },
    'B10.stopAt': { mask: 'datetime', placeholder: 'yyyy-mm-dd hh:mm:ss' },
    'B21.folder': { file: { mode: 'folder', defaultDir: 'backup' } },
    'B21.stopAt': { mask: 'datetime', placeholder: 'yyyy-mm-dd hh:mm:ss' },
    'B25.days': { type: 'number', min: 1, max: 3650, step: 1 },
    'B25.stopAt': { mask: 'datetime', placeholder: 'yyyy-mm-dd hh:mm:ss' },
    'B10.standbyFile': {
        required: true,
        when: { param: 'recovery', equals: ['STANDBY'] },
        file: { mode: 'save', filters: { 'Standby files': ['tuf'] }, defaultDir: 'backup', defaultName: '{database}_standby.tuf' }
    },
    'B15.mdfPath': { file: { mode: 'open', filters: { 'Database files': ['mdf', 'ndf'] }, defaultDir: 'data' } },
    'B15.ldfPath': { required: true, when: { param: 'mode', equals: ['ATTACH'] }, file: { mode: 'open', filters: { 'Log files': ['ldf'] }, defaultDir: 'log' } },
    'B16.minutes': { type: 'number', min: 1, max: 525600, step: 1 },
    'B18.login': { type: 'select', source: 'logins' },

    'T1.objectName': { type: 'select', source: 'tables' },
    'T2.objectName': { type: 'select', source: 'tables' },
    'T3.objectName': { type: 'select', source: 'tables' },
    'T4.objectName': { type: 'select', source: 'tables' },
    'T5.objectName': { type: 'select', source: 'tables' },
    'T6.objectName': { type: 'select', source: 'tables' },
    'T7.objectName': { type: 'select', source: 'tables' },
    'T8.objectName': { type: 'select', source: 'tables' },
    'T10.objectName': { type: 'select', source: 'tables' },

    'V1.objectName': { type: 'select', source: 'views' },
    'V2.objectName': { type: 'select', source: 'views' },
    'V3.objectName': { type: 'select', source: 'views' },
    'V4.objectName': { type: 'select', source: 'views' },
    'V5.objectName': { type: 'select', source: 'views' },
    'V6.objectName': { type: 'select', source: 'views' },
    'V7.objectName': { type: 'select', source: 'views' },

    'P1.objectName': { type: 'select', source: 'modules' },
    'P2.objectName': { type: 'select', source: 'procedures' },
    'P3.objectName': { type: 'select', source: 'functions' },
    'P4.objectName': { type: 'select', source: 'modules' },
    'P5.objectName': { type: 'select', source: 'modules' },
    'P6.objectName': { type: 'select', source: 'modules' },
    'P7.objectName': { type: 'select', source: 'modules' },
    'P8.objectName': { type: 'select', source: 'modules' },
    'P9.tableName': { type: 'select', source: 'tables', emptyLabel: '(all tables)' },
    'P10.objectName': { type: 'select', source: 'triggers' },
    'P11.triggerName': { type: 'select', source: 'tableTriggers', dependsOn: 'tableName' },
    'P11.tableName': { type: 'select', source: 'tables' },

    'I1.tableName': { type: 'select', source: 'tables', emptyLabel: '(all tables)' },
    'I3.tableName': { type: 'select', source: 'tables', emptyLabel: '(all tables)' },
    'I5.tableName': { type: 'select', source: 'tables' },
    'I5.indexName': { type: 'select', source: 'indexes', dependsOn: 'tableName' },
    'I6.tableName': { type: 'select', source: 'tables' },
    'I6.indexName': { type: 'select', source: 'indexes', dependsOn: 'tableName' },
    'I7.tableName': { type: 'select', source: 'tables' },
    'I12.tableName': { type: 'select', source: 'tables' },
    'I12.catalogName': { mask: 'identifier' },
    'I7.indexName': { type: 'select', source: 'indexes', dependsOn: 'tableName' },

    'SEC2.defaultDatabase': { type: 'select', source: 'databases', value: 'master', emptyLabel: '(server default)' },
    'SEC3.loginName': { type: 'select', source: 'logins' },
    'SEC3.value': {
        type: 'select', source: 'databases', label: 'Database', required: true, defaultToCurrentDatabase: true,
        when: { param: 'mode', equals: ['DEFAULT_DATABASE'] }
    },
    'SEC4.loginName': { type: 'select', source: 'logins' },
    'SEC8.loginName': { type: 'select', source: 'logins' },
    'SEC8.defaultSchema': { type: 'select', source: 'schemas', value: 'dbo', emptyLabel: '(default: dbo)' },
    'SEC9.roleName': {
        variants: { by: 'mode', cases: { ADD_MEMBER: { type: 'select', source: 'databaseRoles' }, DROP_MEMBER: { type: 'select', source: 'databaseRoles' } } }
    },
    'SEC9.memberName': {
        type: 'select', source: 'databaseUsers', required: true,
        when: { param: 'mode', equals: ['ADD_MEMBER', 'DROP_MEMBER'] }
    },
    'SEC10.permission': {
        type: 'select', source: 'objectPermissions', value: 'SELECT',
        variants: { by: 'level', cases: { SCHEMA: { source: 'schemaPermissions' }, DATABASE: { source: 'databasePermissions', value: 'CONNECT' }, SERVER: { source: 'serverPermissions', value: 'VIEW SERVER STATE' } } }
    },
    'SEC10.target': {
        type: 'select', source: 'objects', when: { param: 'level', equals: ['OBJECT', 'COLUMN', 'SCHEMA'] },
        variants: { by: 'level', cases: { SCHEMA: { source: 'schemas', label: 'Schema' } } }
    },
    'SEC10.principal': { type: 'select', source: 'databasePrincipals', variants: { by: 'level', cases: { SERVER: { source: 'logins', label: 'Login' } } } },
    'SEC2.certificate': { type: 'select', source: 'serverCertificates' },
    'S23.port': { type: 'number', min: 1, max: 65535, step: 1, value: '25' },
    'S18.name': { mask: 'identifier' },
    // The providers installed on the server, the one to use first.
    'S18.provider': { source: 'oledbProviders', required: true, defaultToFirst: true },
    'S18.remoteUser': { required: true, when: { param: 'auth', equals: ['SQL'] } },
    'S19.name': { type: 'select', source: 'linkedServers' },
    'S20.name': { type: 'select', source: 'linkedServers' },
    'SEC15.userName': { type: 'select', source: 'databaseUsers' },
    'SEC15.loginName': { type: 'select', source: 'logins', required: true, when: { param: 'mode', equals: ['MAP'] } },
    'SEC16.loginName': { type: 'select', source: 'logins' },
    'SEC17.userName': { type: 'select', source: 'databaseUsers' },
    'SEC17.objectName': { type: 'select', source: 'objects', emptyLabel: '(database only)' },
    'SEC12.roleName': { type: 'select', source: 'serverRoles' },
    'SEC12.loginName': { type: 'select', source: 'logins' },
    'SEC13.principalName': {
        type: 'select', source: 'databaseUsers',
        variants: { by: 'kind', cases: { ROLE: { source: 'userDefinedRoles' } } }
    },
    'SEC20.tableName': { type: 'select', source: 'tables' },
    'SEC20.columnName': { mask: 'identifier' },

    'M1.tableName': { type: 'select', source: 'tables', emptyLabel: '(all tables)' },
    'M1.indexName': { type: 'select', source: 'indexes', dependsOn: 'tableName', emptyLabel: '(all indexes)' },
    'M2.tableName': { type: 'select', source: 'tables' },
    'M2.indexName': { type: 'select', source: 'indexes', dependsOn: 'tableName', emptyLabel: '(all indexes)' },
    'M3.tableName': { type: 'select', source: 'tables', emptyLabel: '(all tables)' },
    'M3.statisticName': { type: 'select', source: 'statistics', dependsOn: 'tableName', emptyLabel: '(all statistics)' },
    'M3.samplePercent': { type: 'number', min: 1, max: 100, step: 1, value: '50', when: { param: 'mode', equals: ['SAMPLE'] } },
    'M5.tableName': { type: 'select', source: 'tables' },
    'S10.top': { type: 'number', min: 1, max: 1000, step: 1 },
    'S13.hours': { type: 'number', min: 0, max: 8760, step: 1 },
    'S13.log': { type: 'number', min: 0, max: 99, step: 1 },
    'S14.top': { type: 'number', min: 1, max: 100, step: 1 },
    'B22.hours': { type: 'number', min: 1, max: 8760, step: 1 },
    'B22.top': { type: 'number', min: 1, max: 100, step: 1 },
    'B23.maxStorageMb': { type: 'number', min: 10, max: 1048576, step: 1, when: { param: 'mode', equals: ['ENABLE'] } },
    'B23.staleDays': { type: 'number', min: 1, max: 365, step: 1, when: { param: 'mode', equals: ['ENABLE'] } },
    'B23.captureMode': { when: { param: 'mode', equals: ['ENABLE'] } },
    'B24.queryId': { type: 'number', min: 1, max: 2147483647, step: 1 },
    'B24.planId': { type: 'number', min: 1, max: 2147483647, step: 1 },
    'M11.tableName': { type: 'select', source: 'tables', emptyLabel: '(all tables)' },
    'M11.reorganizeAbove': { type: 'number', min: 1, max: 100, step: 1 },
    'M11.rebuildAbove': { type: 'number', min: 1, max: 100, step: 1 },
    'M11.minPages': { type: 'number', min: 1, max: 2147483647, step: 1 },
    'M8.targetPercent': { type: 'number', min: 0, max: 100, step: 1 },
    'B26.path': {
        file: { mode: 'save', filters: { 'Database files': ['ndf'] }, defaultDir: 'data', defaultName: '{database}_2.ndf' },
        variants: { by: 'kind', cases: { LOG: { file: { mode: 'save', filters: { 'Log files': ['ldf'] }, defaultDir: 'log', defaultName: '{database}_2_log.ldf' } } } }
    },
    'B26.sizeMb': { type: 'number', min: 1, max: 16777216, step: 1 },
    'B26.maxSizeMb': { type: 'number', min: 1, max: 16777216, step: 1 },
    'B26.growthMb': { type: 'number', min: 0, max: 1048576, step: 1 },
    'B26.fileGroup': { when: { param: 'kind', equals: ['DATA'] } },
    'B27.logicalName': { type: 'select', source: 'databaseFiles' },
    'B28.logicalName': { type: 'select', source: 'databaseFiles' },
    'M9.logicalName': { type: 'select', source: 'databaseFiles' },
    'M9.targetSizeMb': { type: 'number', min: 0, max: 2147483647, step: 1 },
    'M10.tableName': { type: 'select', source: 'tables' },
    'M10.statisticName': { type: 'select', source: 'statistics', dependsOn: 'tableName' }
};

for (const group of MANAGEMENT_GROUPS) {
    for (const action of group.actions) {
        for (const param of action.params || []) {
            const control = PARAM_CONTROLS[action.id + '.' + param.name];
            if (control) Object.assign(param, control);
        }
    }
}

// === Input masks ===========================================================
// A mask keeps a field to what its parameter can hold while it is typed:
// 'integer' (digits, and a leading minus when the range goes below zero),
// 'datetime' (yyyy-mm-dd hh:mm:ss, the separators are put in), 'identifier'
// (a SQL Server name: 128 characters at most, no control character) and 'path'
// (a file path, checked when the action is run). A `type: 'number'` is an
// 'integer' and a `file` parameter a 'path'; the names below are 'identifier'.

const IDENTIFIER_PARAMS = [
    'B7.target', 'B8.target', 'B10.target', 'B21.target', 'B21.databaseFilter', 'B25.target', 'B26.logicalName', 'B26.fileGroup', 'B8.logicalData', 'B8.logicalLog', 'B15.databaseName',
    'B17.newName', 'T8.newName', 'V7.newName', 'P8.newName', 'SEC2.loginName', 'SEC8.userName', 'SEC9.roleName'
];

for (const key of IDENTIFIER_PARAMS) {
    const [id, name] = key.split('.');
    const action = MANAGEMENT_GROUPS.flatMap(group => group.actions).find(item => item.id === id);
    const param = action && (action.params || []).find(item => item.name === name);
    if (!param) throw new Error('Management catalogue: unknown parameter ' + key);
    param.mask = 'identifier';
}

// === Categories ============================================================
// The catalogue is grouped by object (Server, Database, Table...). Each action
// also belongs to a category - what it is for - so the tab can be read by
// category (Configuration, Backup & restore...) as well as by object or by type
// (report / script).

const MANAGEMENT_CATEGORIES = [
    { id: 'config', label: 'Configuration' },
    { id: 'monitoring', label: 'Monitoring & performance' },
    { id: 'backup', label: 'Backup & restore' },
    { id: 'maintenance', label: 'Maintenance' },
    { id: 'security', label: 'Security' },
    { id: 'schema', label: 'Schema & objects' }
];

const CATEGORY_MEMBERS = {
    config: ['S1', 'S5', 'S6', 'S9', 'S18', 'S19', 'S20', 'S22', 'S23', 'B1', 'B2', 'B12', 'B13', 'B17', 'B18', 'B23', 'B24', 'P11', 'I7'],
    monitoring: ['S0', 'S2', 'S3', 'S4', 'S7', 'S8', 'S10', 'S12', 'S13', 'S14', 'S15', 'S16', 'S17', 'S21', 'B3', 'B16', 'B22', 'T9', 'T10', 'I2', 'I3', 'I4', 'I8', 'I9', 'I10', 'I11', 'M10', 'HA1', 'HA2'],
    backup: ['B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11', 'B14', 'B15', 'B21', 'B25'],
    maintenance: ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9', 'M11', 'B26', 'B27', 'B28', 'V6', 'P7']
};

// What is not listed above: the SEC actions are security, the rest is the schema.
for (const group of MANAGEMENT_GROUPS) {
    for (const action of group.actions) {
        const listed = Object.keys(CATEGORY_MEMBERS).find(category => CATEGORY_MEMBERS[category].includes(action.id));
        action.category = action.category || listed || (action.id.startsWith('SEC') ? 'security' : 'schema');
    }
}

// === Reports and the selected database =====================================
// A `serverLevel` report reads the instance: it does not change with the database of the
// toolbar. A `heavy` one can take minutes: it is only read when the user asks for it, or
// for an auto refresh, never because the tab is shown again.

const SERVER_LEVEL_REPORTS = ['B9', 'B21', 'SEC1', 'SEC11', 'SEC16', 'SEC18'];
const HEAVY_REPORTS = ['B9', 'B21', 'I3', 'M11', 'S12', 'S13'];

for (const group of MANAGEMENT_GROUPS) {
    for (const action of group.actions) {
        action.serverLevel = !!action.serverLevel || ['server', 'availability'].includes(group.id) || SERVER_LEVEL_REPORTS.includes(action.id);
        action.heavy = !!action.heavy || HEAVY_REPORTS.includes(action.id);
    }
}

// Allow unit tests to require() this file; in the webview `module` is undefined.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { MANAGEMENT_GROUPS, MANAGEMENT_CATEGORIES, PARAM_CONTROLS };
}
