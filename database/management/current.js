'use strict';

const { text, splitObjectName, qualifiedObject } = require('./kit');

// === The current settings ===================================================
// What the server holds now for the object chosen in a form, so that the form starts from it.
// One reader per action: async (reader, database, params) => { field: value }. The fields each
// one depends on are in webview/managementActions.js (MANAGEMENT_CURRENT). Read-only.
// A null is an empty field; a field that is left out keeps the value the form proposes.

const onOff = value => (value === null || value === undefined ? undefined : (Number(value) ? 'ON' : 'OFF'));
const yesNo = value => (value === null || value === undefined ? undefined : (Number(value) ? 'YES' : 'NO'));
const upper = value => (value === null || value === undefined ? undefined : String(value).trim().toUpperCase().replace(/ /g, '_'));

const first = async (reader, database, sql, params) => (await reader.rows(database, sql, params))[0] || null;
// The value of the option chosen in the form, among all the ones that were read.
const only = (values, option) => (values[option] === undefined ? {} : { value: values[option] });
const table = p => ({ table: qualifiedObject(p.tableName, 'Table name') });

// 8 KB pages, -1 without a limit.
const pages = value => Math.round(Number(value) / 128);

// The options of B2 that are a bit of sys.databases.
const DATABASE_BITS = {
    READ_COMMITTED_SNAPSHOT: 'is_read_committed_snapshot_on', AUTO_CLOSE: 'is_auto_close_on', AUTO_SHRINK: 'is_auto_shrink_on', TRUSTWORTHY: 'is_trustworthy_on',
    AUTO_CREATE_STATISTICS: 'is_auto_create_stats_on', AUTO_UPDATE_STATISTICS: 'is_auto_update_stats_on', AUTO_UPDATE_STATISTICS_ASYNC: 'is_auto_update_stats_async_on',
    RECURSIVE_TRIGGERS: 'is_recursive_triggers_on', ACCELERATED_DATABASE_RECOVERY: 'is_accelerated_database_recovery_on', OPTIMIZED_LOCKING: 'is_optimized_locking_on',
    DB_CHAINING: 'is_db_chaining_on', MIXED_PAGE_ALLOCATION: 'is_mixed_page_allocation_on', DATE_CORRELATION_OPTIMIZATION: 'is_date_correlation_on',
    TEMPORAL_HISTORY_RETENTION: 'is_temporal_history_retention_enabled', MEMORY_OPTIMIZED_ELEVATE_TO_SNAPSHOT: 'is_memory_optimized_elevate_to_snapshot_on',
    CURSOR_CLOSE_ON_COMMIT: 'is_cursor_close_on_commit_on', ANSI_NULL_DEFAULT: 'is_ansi_null_default_on', ANSI_NULLS: 'is_ansi_nulls_on', ANSI_PADDING: 'is_ansi_padding_on',
    ANSI_WARNINGS: 'is_ansi_warnings_on', ARITHABORT: 'is_arithabort_on', CONCAT_NULL_YIELDS_NULL: 'is_concat_null_yields_null_on',
    NUMERIC_ROUNDABORT: 'is_numeric_roundabort_on', QUOTED_IDENTIFIER: 'is_quoted_identifier_on'
};
// The scoped configurations whose value is a number; the others are ON / OFF, or a word.
const SCOPED_NUMBERS = /MAXDOP|MINUTES|LEVEL|VERSION|SIZE|TIMEOUT|DURATION/i;

const renamed = field => async (_reader, _database, p) => ({ newName: splitObjectName(p[field], 'Name').name });

const readers = {
    // --- Server ---
    async S6(reader, _database, p) {
        const row = await first(reader, null, 'SELECT CAST(value AS bigint) AS value FROM sys.configurations WHERE name = @option', { option: text(p.option) });
        return row ? { value: row.value } : {};
    },
    async S36(reader, _database, p) {
        const row = await first(reader, null, 'SELECT * FROM sys.servers WHERE name = @name', { name: text(p.name) });
        const bit = column => (row[column] === undefined ? undefined : (row[column] ? 'TRUE' : 'FALSE'));
        return !row ? {} : only({
            'rpc out': bit('is_rpc_out_enabled'), rpc: bit('is_remote_login_enabled'), 'data access': bit('is_data_access_enabled'), 'collation compatible': bit('is_collation_compatible'),
            'use remote collation': bit('uses_remote_collation'), 'lazy schema validation': bit('lazy_schema_validation'),
            'remote proc transaction promotion': bit('is_remote_proc_transaction_promotion_enabled'), 'connect timeout': row.connect_timeout, 'query timeout': row.query_timeout
        }, p.option);
    },
    async S37(reader, _database, p) {
        const row = await first(reader, null, `SELECT l.remote_name FROM sys.linked_logins l JOIN sys.servers s ON s.server_id = l.server_id
WHERE s.name = @name AND l.local_principal_id = CASE WHEN LEN(@login) > 0 THEN COALESCE(SUSER_ID(@login), 0) ELSE 0 END`, { name: text(p.name), login: text(p.localLogin) });
        return row ? { remoteUser: row.remote_name } : {};
    },
    async S32(reader, _database, p) {
        if (p.mode !== 'ALTER') return {};
        const row = await first(reader, null, 'SELECT * FROM sys.resource_governor_resource_pools WHERE name = @name', { name: text(p.pool) });
        return !row ? {} : { minCpu: row.min_cpu_percent, maxCpu: row.max_cpu_percent, capCpu: row.cap_cpu_percent, minMemory: row.min_memory_percent, maxMemory: row.max_memory_percent, maxIops: row.max_iops_per_volume };
    },
    async S33(reader, _database, p) {
        if (p.mode !== 'ALTER') return {};
        const row = await first(reader, null, `SELECT g.importance, g.request_max_memory_grant_percent, g.request_max_cpu_time_sec, g.max_dop, g.group_max_requests, p.name AS pool
FROM sys.resource_governor_workload_groups g JOIN sys.resource_governor_resource_pools p ON p.pool_id = g.pool_id WHERE g.name = @name`, { name: text(p.group) });
        return !row ? {} : { pool: row.pool, importance: upper(row.importance), maxGrant: row.request_max_memory_grant_percent, maxCpuSeconds: row.request_max_cpu_time_sec, maxdop: row.max_dop, maxRequests: row.group_max_requests };
    },
    async S30(reader) {
        const row = await first(reader, null, 'SELECT MAX(size) AS size, MAX(CASE WHEN is_percent_growth = 0 THEN growth END) AS growth FROM tempdb.sys.database_files WHERE type = 0');
        return !row ? {} : { sizeMb: pages(row.size), growthMb: row.growth === null ? null : pages(row.growth) };
    },
    // The user name is left out: writing it again asks for its password.
    async S38(reader, _database, p) {
        const row = await first(reader, null, `SELECT a.email_address, a.display_name, s.servername, s.port, s.enable_ssl
FROM msdb.dbo.sysmail_account a JOIN msdb.dbo.sysmail_server s ON s.account_id = a.account_id WHERE a.name = @name`, { name: text(p.account) });
        return !row ? {} : { mailServer: row.servername, port: row.port, emailAddress: row.email_address, displayName: row.display_name, ssl: yesNo(row.enable_ssl) };
    },
    async S40(reader, _database, p) {
        const name = { ATTEMPTS: 'AccountRetryAttempts', MAX_SIZE: 'MaxFileSize' }[p.mode];
        const row = name && await first(reader, null, 'SELECT paramvalue FROM msdb.dbo.sysmail_configuration WHERE paramname = @name', { name });
        return row ? { value: row.paramvalue } : {};
    },
    async S47(reader, _database, p) {
        if (p.option === 'TEMPDB_METADATA') return { state: onOff((await first(reader, null, "SELECT CAST(SERVERPROPERTY('IsTempdbMetadataMemoryOptimized') AS int) AS state")).state) };
        if (p.option !== 'BUFFER_POOL_EXTENSION') return {};
        const row = await first(reader, null, 'SELECT state, path, current_size_in_kb AS kb FROM sys.dm_os_buffer_pool_extension_configuration');
        return row && row.path ? { state: Number(row.state) === 0 ? 'OFF' : 'ON', file: row.path, sizeGb: Math.round(Number(row.kb) / 1048576) || undefined } : {};
    },
    async S48(reader, _database, p) {
        const row = await first(reader, 'master', "SELECT OBJECTPROPERTY(OBJECT_ID(@name), 'ExecIsStartup') AS state", { name: qualifiedObject(p.procedure, 'Procedure') });
        return row ? { state: onOff(row.state) } : {};
    },

    // --- Availability ---
    async HA10(reader, _database, p) {
        const row = await first(reader, null, `SELECT ar.* FROM sys.availability_replicas ar JOIN sys.availability_groups ag ON ag.group_id = ar.group_id
WHERE ag.name = @group AND ar.replica_server_name = @replica`, { group: text(p.groupName), replica: text(p.replica) });
        return !row ? {} : only({
            AVAILABILITY_MODE: upper(row.availability_mode_desc), FAILOVER_MODE: upper(row.failover_mode_desc), SEEDING_MODE: upper(row.seeding_mode_desc),
            SECONDARY_CONNECTIONS: upper(row.secondary_role_allow_connections_desc), PRIMARY_CONNECTIONS: upper(row.primary_role_allow_connections_desc),
            BACKUP_PRIORITY: row.backup_priority, SESSION_TIMEOUT: row.session_timeout, ENDPOINT_URL: row.endpoint_url
        }, p.property);
    },
    async HA13(reader, _database, p) {
        if (p.mode === 'ADD') return {};
        const row = await first(reader, null, 'SELECT l.dns_name, l.port FROM sys.availability_group_listeners l JOIN sys.availability_groups ag ON ag.group_id = l.group_id WHERE ag.name = @group', { group: text(p.groupName) });
        return row ? { listener: row.dns_name, port: row.port } : {};
    },
    async HA14(reader, _database, p) {
        const rows = await reader.rows(null, `SELECT ar.read_only_routing_url AS url, target.replica_server_name AS target, l.routing_priority
FROM sys.availability_replicas ar JOIN sys.availability_groups ag ON ag.group_id = ar.group_id
LEFT JOIN sys.availability_read_only_routing_lists l ON l.replica_id = ar.replica_id
LEFT JOIN sys.availability_replicas target ON target.replica_id = l.read_only_replica_id
WHERE ag.name = @group AND ar.replica_server_name = @replica ORDER BY l.routing_priority, target.replica_server_name`, { group: text(p.groupName), replica: text(p.replica) });
        const routed = rows.filter(row => row.target);
        return !rows.length ? {} : { url: rows[0].url, routing: routed.map(row => row.target).join('\n'), balance: routed.length > 1 && new Set(routed.map(row => row.routing_priority)).size < routed.length ? 'YES' : 'NO' };
    },
    async HA15(reader, _database, p) {
        const row = await first(reader, null, 'SELECT * FROM sys.availability_groups WHERE name = @group', { group: text(p.groupName) });
        return !row ? {} : only({
            AUTOMATED_BACKUP_PREFERENCE: upper(row.automated_backup_preference_desc), FAILURE_CONDITION_LEVEL: row.failure_condition_level || undefined, HEALTH_CHECK_TIMEOUT: row.health_check_timeout || undefined,
            DB_FAILOVER: onOff(row.db_failover), DTC_SUPPORT: row.dtc_support ? 'PER_DB' : 'NONE', REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT: row.required_synchronized_secondaries_to_commit
        }, p.option);
    },
    async HA20(reader, database, p) {
        const name = { name: text(database) };
        if (p.mode === 'PRIMARY_THRESHOLD') {
            const row = await first(reader, null, 'SELECT backup_threshold AS threshold FROM msdb.dbo.log_shipping_monitor_primary WHERE primary_database = @name', name);
            return row ? { threshold: row.threshold } : {};
        }
        if (p.mode === 'SECONDARY_THRESHOLD') {
            const row = await first(reader, null, 'SELECT restore_threshold AS threshold FROM msdb.dbo.log_shipping_monitor_secondary WHERE secondary_database = @name', name);
            return row ? { threshold: row.threshold } : {};
        }
        const row = p.mode === 'REMOVE_PRIMARY' && await first(reader, null, `SELECT TOP (1) s.secondary_server, s.secondary_database FROM msdb.dbo.log_shipping_primary_secondaries s
JOIN msdb.dbo.log_shipping_primary_databases d ON d.primary_id = s.primary_id WHERE d.primary_database = @name`, name);
        return row ? { secondary: row.secondary_server, secondaryDatabase: row.secondary_database } : {};
    },

    // --- Database ---
    async B2(reader, database, p) {
        if (p.option === 'AUTOMATIC_TUNING') {
            const tuning = await first(reader, database, "SELECT actual_state_desc AS state FROM sys.database_automatic_tuning_options WHERE name = 'FORCE_LAST_GOOD_PLAN'");
            return tuning ? { value: upper(tuning.state) } : {};
        }
        const row = await first(reader, database, 'SELECT * FROM sys.databases WHERE database_id = DB_ID()');
        if (!row) return {};
        if (DATABASE_BITS[p.option]) return only({ [p.option]: onOff(row[DATABASE_BITS[p.option]]) }, p.option);
        return only({
            RECOVERY: upper(row.recovery_model_desc), COMPATIBILITY_LEVEL: row.compatibility_level, PAGE_VERIFY: upper(row.page_verify_option_desc),
            ALLOW_SNAPSHOT_ISOLATION: Number(row.snapshot_isolation_state) === 1 ? 'ON' : 'OFF', PARAMETERIZATION: row.is_parameterization_forced ? 'FORCED' : 'SIMPLE',
            DELAYED_DURABILITY: upper(row.delayed_durability_desc), UPDATEABILITY: row.is_read_only ? 'READ_ONLY' : 'READ_WRITE', TARGET_RECOVERY_TIME: row.target_recovery_time_in_seconds,
            SERVICE_BROKER: row.is_broker_enabled ? 'ENABLE_BROKER' : 'DISABLE_BROKER', CURSOR_DEFAULT: row.is_local_cursor_default ? 'LOCAL' : 'GLOBAL'
        }, p.option);
    },
    async B18(reader, database) {
        const row = await first(reader, database, 'SELECT SUSER_SNAME(owner_sid) AS owner FROM sys.databases WHERE database_id = DB_ID()');
        return row && row.owner ? { login: row.owner } : {};
    },
    async B17(_reader, database) {
        return { newName: text(database) };
    },
    async B23(reader, database, p) {
        if (p.mode !== 'ENABLE') return {};
        const row = await first(reader, database, 'SELECT actual_state, query_capture_mode_desc, max_storage_size_mb, stale_query_threshold_days FROM sys.database_query_store_options');
        // Off, it only says the defaults of the server: the ones the form proposes are better.
        return !row || Number(row.actual_state) === 0 ? {} : { captureMode: upper(row.query_capture_mode_desc), maxStorageMb: row.max_storage_size_mb, staleDays: row.stale_query_threshold_days };
    },
    async B27(reader, database, p) {
        const row = await first(reader, database, 'SELECT name, size, max_size, growth, is_percent_growth FROM sys.database_files WHERE name = @name', { name: text(p.logicalName) });
        return !row ? {} : only({
            SIZE: pages(row.size), MAXSIZE: Number(row.max_size) <= 0 ? 'UNLIMITED' : pages(row.max_size),
            FILEGROWTH: row.is_percent_growth ? `${row.growth}%` : pages(row.growth), NEWNAME: row.name
        }, p.property);
    },
    async B36(reader, database, p) {
        const row = await first(reader, database, 'SELECT CAST(value AS nvarchar(200)) AS value, CAST(value_for_secondary AS nvarchar(200)) AS secondary FROM sys.database_scoped_configurations WHERE name = @name', { name: text(p.option) });
        if (!row) return {};
        const raw = p.secondary === 'YES' ? row.secondary : row.value;
        if (raw === null || raw === undefined) return { value: p.secondary === 'YES' ? 'PRIMARY' : null };
        return { value: /^[01]$/.test(raw) && !SCOPED_NUMBERS.test(p.option) ? onOff(raw) : raw };
    },
    async B47(reader, database, p) {
        const row = p.mode === 'RETENTION' && await first(reader, database, "SELECT retention FROM msdb.dbo.cdc_jobs WHERE database_id = DB_ID() AND job_type = 'cleanup'");
        return row ? { minutes: row.retention } : {};
    },
    async B55(reader, database) {
        const row = await first(reader, database, 'SELECT collation_name FROM sys.databases WHERE database_id = DB_ID()');
        return row ? { collation: row.collation_name } : {};
    },
    async B57(reader, database, p) {
        const row = p.mode === 'ACTIVATION' && await first(reader, database, "SELECT PARSENAME(activation_procedure, 2) + '.' + PARSENAME(activation_procedure, 1) AS [procedure], max_readers FROM sys.service_queues WHERE name = (@name + N'Queue') COLLATE DATABASE_DEFAULT", { name: text(p.name) });
        return row && row.procedure ? { procedure: row.procedure, readers: row.max_readers } : {};
    },

    // --- Table, view, module ---
    T8: renamed('objectName'),
    V7: renamed('objectName'),
    P8: renamed('objectName'),
    async T12(reader, database, p) {
        const row = await first(reader, database, `SELECT TOP (1) p.data_compression_desc AS compression FROM sys.partitions p JOIN sys.indexes i ON i.object_id = p.object_id AND i.index_id = p.index_id
WHERE i.object_id = OBJECT_ID(@table) AND (i.name = @index OR (LEN(@index) = 0 AND i.index_id <= 1)) AND p.partition_number = COALESCE(TRY_CAST(CASE WHEN LEN(@partition) > 0 THEN @partition END AS int), 1)`,
        { ...table(p), index: text(p.indexName), partition: text(p.partition) });
        return row ? { compression: upper(row.compression) } : {};
    },
    async T19(reader, database, p) {
        const row = await first(reader, database, 'SELECT temporal_type, OBJECT_NAME(history_table_id) AS history, history_retention_period AS length, history_retention_period_unit_desc AS unit FROM sys.tables WHERE object_id = OBJECT_ID(@table)', table(p));
        if (!row || Number(row.temporal_type) !== 2) return {};
        const limited = Number(row.length) > 0;
        return { historyTable: row.history, length: limited ? row.length : null, unit: limited ? `${upper(row.unit).replace(/S$/, '')}S` : undefined };
    },
    async T20(reader, database, p) {
        const row = await first(reader, database, `SELECT TOP (1) ds.name, ds.type, c.name AS column_name FROM sys.indexes i JOIN sys.data_spaces ds ON ds.data_space_id = i.data_space_id
LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.partition_ordinal = 1
LEFT JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
WHERE i.object_id = OBJECT_ID(@table) AND i.index_id <= 1`, table(p));
        if (!row) return {};
        return String(row.type).trim() === 'PS' ? { kind: 'PARTITION_SCHEME', schemeName: row.name, columnName: row.column_name } : { kind: 'FILEGROUP', fileGroup: row.name };
    },
    async T21(_reader, _database, p) {
        return { schemaName: splitObjectName(p.objectName, 'Object').schema };
    },
    async T25(reader, database, p) {
        const row = p.mode === 'VALUE' && await first(reader, database, 'SELECT CAST(IDENT_CURRENT(@table) AS bigint) AS value', table(p));
        return row && row.value !== null ? { value: row.value } : {};
    },
    async T28(reader, database, p) {
        if (!['RESTART', 'CACHE'].includes(p.mode)) return {};
        const row = await first(reader, database, 'SELECT CAST(current_value AS bigint) AS current_value, is_cached, cache_size FROM sys.sequences WHERE object_id = OBJECT_ID(@name)', { name: qualifiedObject(p.sequence, 'Sequence') });
        if (!row) return {};
        return p.mode === 'RESTART' ? { start: row.current_value } : { cache: row.is_cached ? row.cache_size : 0 };
    },
    async T31(reader, database, p) {
        const row = await first(reader, database, `SELECT lock_escalation_desc, large_value_types_out_of_row AS large_values, text_in_row_limit, lock_on_bulk_load, OBJECTPROPERTY(object_id, 'TableHasVarDecimalStorageFormat') AS vardecimal
FROM sys.tables WHERE object_id = OBJECT_ID(@table)`, table(p));
        return !row ? {} : only({
            LOCK_ESCALATION: upper(row.lock_escalation_desc), 'large value types out of row': onOff(row.large_values), 'text in row': Number(row.text_in_row_limit) || 'OFF',
            'table lock on bulk load': onOff(row.lock_on_bulk_load), 'vardecimal storage format': onOff(row.vardecimal || 0)
        }, p.option);
    },
    async P20(reader, database, p) {
        const schema = splitObjectName(p.tableName, 'Table name').schema;
        const row = await first(reader, database, 'SELECT e.is_first, e.is_last FROM sys.trigger_events e JOIN sys.triggers t ON t.object_id = e.object_id JOIN sys.objects o ON o.object_id = t.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE t.name = @name AND s.name = @schema AND e.type_desc = @event',
            { name: text(p.triggerName), schema, event: text(p.event) });
        return !row ? {} : { order: row.is_first ? 'First' : (row.is_last ? 'Last' : 'None') };
    },
    async P23(reader, database, p) {
        const row = p.mode === 'PERMISSION_SET' && await first(reader, database, 'SELECT permission_set_desc AS permission FROM sys.assemblies WHERE name = @name', { name: text(p.assembly) });
        return row ? { permissionSet: { SAFE_ACCESS: 'SAFE', UNSAFE_ACCESS: 'UNSAFE' }[row.permission] || 'EXTERNAL_ACCESS' } : {};
    },

    // --- Index ---
    async I19(reader, database, p) {
        const row = await first(reader, database, 'SELECT i.*, s.no_recompute FROM sys.indexes i LEFT JOIN sys.stats s ON s.object_id = i.object_id AND s.stats_id = i.index_id WHERE i.object_id = OBJECT_ID(@table) AND i.name = @index',
            { ...table(p), index: text(p.indexName) });
        return !row ? {} : only({
            ALLOW_ROW_LOCKS: onOff(row.allow_row_locks), ALLOW_PAGE_LOCKS: onOff(row.allow_page_locks), OPTIMIZE_FOR_SEQUENTIAL_KEY: onOff(row.optimize_for_sequential_key),
            STATISTICS_NORECOMPUTE: onOff(row.no_recompute), IGNORE_DUP_KEY: onOff(row.ignore_dup_key), COMPRESSION_DELAY: row.compression_delay === null ? undefined : row.compression_delay,
            FILLFACTOR: Number(row.fill_factor) || 100, NAME: row.name
        }, p.option);
    },
    async I21(reader, database, p) {
        const row = p.mode === 'TRACKING' && await first(reader, database, 'SELECT change_tracking_state_desc AS tracking FROM sys.fulltext_indexes WHERE object_id = OBJECT_ID(@table)', table(p));
        return row ? { tracking: upper(row.tracking) } : {};
    },
    async I25(reader, database, p) {
        const row = p.mode === 'BUCKETS' && await first(reader, database, 'SELECT bucket_count FROM sys.hash_indexes WHERE object_id = OBJECT_ID(@table) AND name = @index', { ...table(p), index: text(p.indexName) });
        return row ? { buckets: row.bucket_count } : {};
    },

    // --- Security ---
    async SEC3(reader, _database, p) {
        const row = await first(reader, null, 'SELECT name, default_database_name, default_language_name FROM sys.server_principals WHERE name = @name', { name: text(p.loginName) });
        return !row ? {} : { DEFAULT_DATABASE: { value: row.default_database_name }, LANGUAGE: { language: row.default_language_name }, RENAME: { newName: row.name } }[p.mode] || {};
    },
    async SEC32(reader, database, p) {
        const row = await first(reader, database, 'SELECT name, default_schema_name, SUSER_SNAME(sid) AS login FROM sys.database_principals WHERE name = @name', { name: text(p.userName) });
        return !row ? {} : only({ DEFAULT_SCHEMA: row.default_schema_name || undefined, NAME: row.name, LOGIN: row.login || undefined }, p.option);
    },
    async SEC35(reader, database, p) {
        const row = p.mode === 'OWNER' && await first(reader, database, 'SELECT USER_NAME(principal_id) AS owner FROM sys.schemas WHERE name = @name', { name: text(p.schemaName) });
        return row ? { owner: row.owner } : {};
    },
    async SEC20(reader, database, p) {
        const row = p.mode === 'ADD' && await first(reader, database, `SELECT CAST(s.label AS nvarchar(200)) AS label, CAST(s.information_type AS nvarchar(200)) AS information_type, s.rank_desc FROM sys.sensitivity_classifications s
JOIN sys.columns c ON c.object_id = s.major_id AND c.column_id = s.minor_id WHERE s.major_id = OBJECT_ID(@table) AND c.name = @column`, { ...table(p), column: text(p.columnName) });
        return !row ? {} : { label: row.label || undefined, informationType: row.information_type || undefined, rank: !row.rank_desc || row.rank_desc === 'NONE' ? '(none)' : upper(row.rank_desc) };
    },
    async SEC38(reader, database, p) {
        const row = p.mode === 'ADD' && await first(reader, database, 'SELECT masking_function AS mask FROM sys.masked_columns WHERE object_id = OBJECT_ID(@table) AND name = @column', { ...table(p), column: text(p.columnName) });
        const [, kind, inside] = /^(\w+)\((.*)\)$/.exec((row && row.mask) || '') || [];
        if (!kind || !['default', 'email', 'partial', 'random'].includes(kind)) return {};
        const numbers = inside.replace(/"[^"]*"/g, '').split(',').map(part => part.trim()).filter(part => /^\d+$/.test(part));
        return { mask: kind.toUpperCase(), ...(numbers.length === 2 ? { first: numbers[0], last: numbers[1] } : {}) };
    },
    async SEC42(reader, database, p) {
        if (p.mode !== 'ALTER') return {};
        const server = p.level === 'SERVER';
        const row = await first(reader, server ? null : database, `SELECT credential_identity AS [identity] FROM ${server ? 'sys.credentials' : 'sys.database_scoped_credentials'} WHERE name = @name`, { name: text(p.name) });
        return row ? { identity: row.identity } : {};
    },

    // --- Maintenance ---
    async M13(reader, database) {
        const row = await first(reader, database, 'SELECT TOP (1) size, growth, is_percent_growth FROM sys.database_files WHERE type = 1 ORDER BY file_id');
        return !row ? {} : { sizeMb: pages(row.size), growthMb: row.is_percent_growth ? undefined : pages(row.growth) };
    }
};

// The answer of the page: every value as the text a field holds.
async function readCurrent(all, reader, id, database, raw) {
    const read = Object.prototype.hasOwnProperty.call(all, id) ? all[id] : null;
    if (!read) throw new Error(`No current settings for ${id}.`);
    const found = await read(reader, database, JSON.parse(raw || '{}'));
    const values = {};
    for (const [name, value] of Object.entries(found || {})) if (value !== undefined) values[name] = value === null ? '' : String(value);
    return { values };
}

module.exports = { readers, readCurrent };
