'use strict';

const { id, literal, text, required, integer, optionalInteger, choice, warning, fromMaster, names, yes, lines, options } = require('./kit');
const { moduleScript } = require('../sqlHeader');

// === The server: configuration, tempdb, Resource Governor, triggers ... =====

// --- Recommended settings (S28, S29) ----------------------------------------

const HARDWARE_SQL = `SELECT si.cpu_count, si.physical_memory_kb / 1024 AS memory_mb,
       (SELECT COUNT(*) FROM sys.dm_os_nodes WHERE node_state_desc NOT LIKE '%DAC%') AS numa_nodes,
       (SELECT COUNT(*) FROM tempdb.sys.database_files WHERE type = 0) AS tempdb_files
FROM sys.dm_os_sys_info si`;
const CONFIGURATION_SQL = 'SELECT name, CAST(value_in_use AS bigint) AS value_in_use FROM sys.configurations ORDER BY name';

// The documented rules: a processor count per NUMA node for MAXDOP, and what is left to
// Windows for the memory (1 GB, 1 GB for each 4 GB up to 16, then 1 GB for each 8 GB).
function advise(hardware, engine = {}) {
    const cpus = Number(hardware.cpu_count) || 1;
    const memory = Number(hardware.memory_mb) || 0;
    const nodes = Math.max(1, Number(hardware.numa_nodes) || 1);
    const perNode = Math.max(1, Math.floor(cpus / nodes));
    const maxdop = nodes === 1 ? Math.min(cpus, 8) : (perNode <= 16 ? perNode : Math.min(16, Math.floor(perNode / 2)));
    const gb = memory / 1024;
    const reserved = 1 + Math.min(gb, 16) / 4 + Math.max(0, gb - 16) / 8;
    const list = [
        { name: 'max server memory (MB)', value: Math.max(1024, Math.round((gb - reserved) * 1024)), why: `${Math.round(gb)} GB in the machine, ${Math.round(reserved)} GB left to the system. Leave more when other services run there.` },
        { name: 'max degree of parallelism', value: maxdop, why: `${cpus} processors on ${nodes} NUMA node${nodes === 1 ? '' : 's'}.` },
        { name: 'cost threshold for parallelism', value: 50, why: 'The default (5) dates from 1997 and makes small queries parallel.' },
        { name: 'optimize for ad hoc workloads', value: 1, why: 'A plan used once does not fill the cache.' },
        { name: 'remote admin connections', value: 1, why: 'The administrator connection answers from another machine when the server is stuck.' },
        { name: 'backup checksum default', value: 1, why: 'A backup finds the damaged pages it reads.' }
    ];
    // Express cannot write a compressed backup.
    if (engine.engineEdition !== 4) list.push({ name: 'backup compression default', value: 1, why: 'Smaller and faster backups.' });
    return list;
}

const TEMPDB_FILES_SQL = `SELECT f.name, f.physical_name, f.size / 128 AS size_mb,
       CASE WHEN f.is_percent_growth = 1 THEN 64 ELSE f.growth / 128 END AS growth_mb, f.type
FROM tempdb.sys.database_files f ORDER BY f.type, f.file_id`;

function folderOf(path) {
    return path.slice(0, Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1);
}

function inFolder(folder, name) {
    const base = folder.replace(/[\\/]+$/, '');
    return `${base}${base.startsWith('/') ? '/' : '\\'}${name}`;
}

// --- Resource Governor ------------------------------------------------------

const RECONFIGURE = 'ALTER RESOURCE GOVERNOR RECONFIGURE;';

function changed(p, list) {
    return list.map(([param, label, clause, min, max]) => {
        const value = optionalInteger(p[param], label, min, max);
        return value === null ? null : `${clause} = ${value}`;
    }).filter(Boolean);
}

const LINKED_ON_OFF = ['rpc', 'rpc out', 'data access', 'collation compatible', 'use remote collation', 'lazy schema validation', 'remote proc transaction promotion'];
const LINKED_SECONDS = ['connect timeout', 'query timeout'];

const scripts = {
    S29: {
        scope: 'server',
        async context(reader) {
            const rows = await reader.rows(null, HARDWARE_SQL);
            return { advice: advise(rows[0] || {}, await reader.engine()) };
        },
        build(p, _database, c) {
            const wanted = choice(p.setting, 'Setting', ['ALL', 'MEMORY', 'PARALLELISM', 'BACKUP'], 'ALL');
            const group = { MEMORY: /memory|ad hoc/, PARALLELISM: /parallelism/, BACKUP: /backup/ }[wanted];
            const list = c.advice.filter(item => !group || group.test(item.name));
            return warning('changes server-wide settings: read the values first. A change of MAXDOP or of the cost threshold clears the plan cache.', lines(
                "EXEC sp_configure N'show advanced options', 1;\nRECONFIGURE;",
                list.map(item => `-- ${item.why}\nEXEC sp_configure ${literal(item.name)}, ${item.value};`),
                'RECONFIGURE;'));
        }
    },
    S30: {
        scope: 'server',
        async context(reader) {
            const rows = await reader.rows(null, TEMPDB_FILES_SQL);
            return { files: rows.length ? rows : [{ name: 'tempdev', physical_name: 'tempdb.mdf', size_mb: 8, growth_mb: 64, type: 0 }] };
        },
        build(p, _database, c) {
            const mode = choice(p.mode, 'Action', ['ADD', 'RESIZE', 'MOVE', 'REMOVE'], 'ADD');
            const data = c.files.filter(file => Number(file.type) === 0);
            const size = optionalInteger(p.sizeMb, 'Size', 1, 16777216);
            const growth = optionalInteger(p.growthMb, 'Growth', 0, 1048576);
            if (mode === 'REMOVE') {
                const file = id(required(p.fileName, 'File'));
                return lines('-- The file must be empty: run it when tempdb is quiet, or right after a restart.', `USE [tempdb];\nGO\nDBCC SHRINKFILE (${literal(p.fileName)}, EMPTYFILE);\nGO\nALTER DATABASE [tempdb] REMOVE FILE ${file};`);
            }
            if (mode === 'MOVE') {
                const folder = required(p.folder, 'Folder');
                return fromMaster(lines(
                    '-- Taken into account at the next restart of the service: the files are created in the new folder, the old ones are to be deleted by hand.',
                    c.files.map(file => `ALTER DATABASE [tempdb] MODIFY FILE (NAME = ${literal(file.name)}, FILENAME = ${literal(inFolder(folder, String(file.physical_name).slice(folderOf(String(file.physical_name)).length)))});`)));
            }
            const sizeMb = size || Math.max(...data.map(file => Number(file.size_mb) || 8));
            const growthMb = growth === null ? Math.max(...data.map(file => Number(file.growth_mb) || 64)) : growth;
            if (mode === 'RESIZE') {
                return fromMaster(lines('-- Files of the same size share the work; a file is only made larger here.',
                    data.filter(file => Number(file.size_mb) < sizeMb).map(file => `ALTER DATABASE [tempdb] MODIFY FILE (NAME = ${literal(file.name)}, SIZE = ${sizeMb}MB);`),
                    data.map(file => `ALTER DATABASE [tempdb] MODIFY FILE (NAME = ${literal(file.name)}, FILEGROWTH = ${growthMb}MB);`)));
            }
            const count = integer(p.count, 'Data files in all', 1, 256);
            if (count <= data.length) throw new Error(`tempdb already has ${data.length} data file${data.length === 1 ? '' : 's'}.`);
            const taken = new Set(c.files.map(file => String(file.name).toLowerCase()));
            const folder = text(p.folder) || folderOf(String(data[0].physical_name));
            const added = [];
            for (let number = 2; added.length < count - data.length; number++) {
                const name = `tempdev${number}`;
                if (taken.has(name)) continue;
                added.push(`ALTER DATABASE [tempdb] ADD FILE (NAME = ${literal(name)}, FILENAME = ${literal(folder ? inFolder(folder, `${name}.ndf`) : `${name}.ndf`)}, SIZE = ${sizeMb}MB, FILEGROWTH = ${growthMb}MB);`);
            }
            return fromMaster(lines('-- One data file per processor, eight at most to begin with, all of the same size.', added));
        }
    },
    S32: {
        scope: 'server',
        build(p) {
            const name = id(required(p.pool, 'Pool'));
            const mode = choice(p.mode, 'Action', ['CREATE', 'ALTER', 'DROP'], 'CREATE');
            if (mode === 'DROP') return warning('the workload groups of the pool must be dropped first.', `DROP RESOURCE POOL ${name};\n${RECONFIGURE}`);
            const settings = changed(p, [
                ['minCpu', 'Min CPU %', 'MIN_CPU_PERCENT', 0, 100], ['maxCpu', 'Max CPU %', 'MAX_CPU_PERCENT', 1, 100], ['capCpu', 'CPU cap %', 'CAP_CPU_PERCENT', 1, 100],
                ['minMemory', 'Min memory %', 'MIN_MEMORY_PERCENT', 0, 100], ['maxMemory', 'Max memory %', 'MAX_MEMORY_PERCENT', 1, 100], ['maxIops', 'Max IOPS per volume', 'MAX_IOPS_PER_VOLUME', 0, 2147483647]]);
            if (mode === 'ALTER' && !settings.length) throw new Error('Give at least one limit to change.');
            return lines(settings.length ? `${mode} RESOURCE POOL ${name} WITH (${settings.join(', ')});` : `${mode} RESOURCE POOL ${name};`, RECONFIGURE);
        }
    },
    S33: {
        scope: 'server',
        build(p) {
            const name = id(required(p.group, 'Workload group'));
            const mode = choice(p.mode, 'Action', ['CREATE', 'ALTER', 'DROP'], 'CREATE');
            if (mode === 'DROP') return warning('the sessions of the group must end first.', `DROP WORKLOAD GROUP ${name};\n${RECONFIGURE}`);
            const settings = changed(p, [
                ['maxGrant', 'Max memory grant %', 'REQUEST_MAX_MEMORY_GRANT_PERCENT', 1, 100], ['maxCpuSeconds', 'Max CPU seconds', 'REQUEST_MAX_CPU_TIME_SEC', 0, 2147483647],
                ['maxdop', 'MAXDOP', 'MAX_DOP', 0, 64], ['maxRequests', 'Max requests', 'GROUP_MAX_REQUESTS', 0, 2147483647]]);
            const importance = choice(p.importance, 'Importance', ['LOW', 'MEDIUM', 'HIGH'], 'MEDIUM');
            const pool = text(p.pool);
            return lines(`${mode} WORKLOAD GROUP ${name}\nWITH (${[`IMPORTANCE = ${importance}`, ...settings].join(', ')})${pool ? `\nUSING ${id(pool)}` : ''};`, RECONFIGURE);
        }
    },
    S34: {
        scope: 'server',
        build(p) {
            // "LOGIN app_user = GroupA": the first rule that fits decides.
            const rules = String(p.rules == null ? '' : p.rules).split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
                const match = /^(LOGIN|APP|HOST|DATABASE)\s+(.+?)\s*=\s*(.+)$/i.exec(line);
                if (!match) throw new Error('A rule is written LOGIN name = group (or APP, HOST, DATABASE).');
                const source = { LOGIN: 'SUSER_SNAME()', APP: 'APP_NAME()', HOST: 'HOST_NAME()', DATABASE: 'ORIGINAL_DB_NAME()' }[match[1].toUpperCase()];
                return `    IF ${source} LIKE ${literal(match[2])} RETURN ${literal(match[3])};`;
            });
            if (!rules.length) throw new Error('Rules is required.');
            const name = id(text(p.functionName) || 'ufn_ResourceGovernorClassifier');
            return fromMaster(lines(
                '-- Runs at every login: it must stay simple. A mistake can stop the logins; the administrator connection (ADMIN:server) is never classified.',
                `ALTER RESOURCE GOVERNOR WITH (CLASSIFIER_FUNCTION = NULL);\n${RECONFIGURE}\nGO`,
                `CREATE OR ALTER FUNCTION dbo.${name}()\nRETURNS sysname\nWITH SCHEMABINDING\nAS\nBEGIN\n${rules.join('\n')}\n    RETURN N'default';\nEND;\nGO`,
                `ALTER RESOURCE GOVERNOR WITH (CLASSIFIER_FUNCTION = dbo.${name});\n${RECONFIGURE}`));
        }
    },
    S35: {
        scope: 'server',
        build(p) {
            switch (choice(p.mode, 'Action', ['ENABLE', 'DISABLE', 'REMOVE_CLASSIFIER', 'RESET_STATISTICS'], 'ENABLE')) {
                case 'ENABLE': return RECONFIGURE;
                case 'DISABLE': return warning('every session goes back to the default group.', 'ALTER RESOURCE GOVERNOR DISABLE;');
                case 'RESET_STATISTICS': return 'ALTER RESOURCE GOVERNOR RESET STATISTICS;';
                default: return `ALTER RESOURCE GOVERNOR WITH (CLASSIFIER_FUNCTION = NULL);\n${RECONFIGURE}`;
            }
        }
    },
    S36: {
        scope: 'server',
        build(p) {
            const option = required(p.option, 'Option');
            const server = literal(required(p.name, 'Linked server'));
            if (LINKED_SECONDS.includes(option)) return `EXEC master.dbo.sp_serveroption @server = ${server}, @optname = ${literal(option)}, @optvalue = N'${integer(p.value, 'Seconds', 0, 2147483)}';`;
            if (!LINKED_ON_OFF.includes(option)) throw new Error('Unknown linked server option.');
            return `EXEC master.dbo.sp_serveroption @server = ${server}, @optname = ${literal(option)}, @optvalue = N'${choice(p.value, 'Value', ['TRUE', 'FALSE'], 'TRUE').toLowerCase()}';`;
        }
    },
    S37: {
        scope: 'server',
        build(p) {
            const server = literal(required(p.name, 'Linked server'));
            const local = text(p.localLogin) ? literal(p.localLogin) : 'NULL';
            const mode = choice(p.mode, 'Action', ['SELF', 'REMOTE', 'DROP'], 'REMOTE');
            if (mode === 'DROP') return `EXEC master.dbo.sp_droplinkedsrvlogin @rmtsrvname = ${server}, @locallogin = ${local};`;
            if (mode === 'SELF') return `EXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = ${server}, @useself = N'True', @locallogin = ${local};`;
            return `-- Replace the password placeholder before running.\nEXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = ${server}, @useself = N'False', @locallogin = ${local}, @rmtuser = ${literal(required(p.remoteUser, 'Remote login'))}, @rmtpassword = N'<password>';`;
        }
    },
    S42: {
        scope: 'server',
        build(p) {
            if (choice(p.mode, 'Action', ['CYCLE', 'RETAIN'], 'CYCLE') === 'CYCLE') return '-- Closes the current error log and starts a new one, without a restart.\nEXEC master.dbo.sp_cycle_errorlog;';
            return `-- Error logs kept before the oldest is deleted (6 when nothing is set).\nEXEC master.dbo.xp_instance_regwrite N'HKEY_LOCAL_MACHINE', N'Software\\Microsoft\\MSSQLServer\\MSSQLServer', N'NumErrorLogs', REG_DWORD, ${integer(p.count, 'Files to keep', 6, 99)};`;
        }
    },
    S44: {
        scope: 'server',
        build(p) {
            const flags = names(p.flags).map(flag => integer(flag, 'Trace flag', 1, 99999));
            if (!flags.length) throw new Error('Trace flags is required.');
            const all = choice(p.reach, 'For', ['SERVER', 'SESSION'], 'SERVER') === 'SERVER' ? ', -1' : '';
            const on = choice(p.mode, 'Action', ['ON', 'OFF'], 'ON') === 'ON';
            return lines(all && on && `-- Until the next restart: for good, add ${flags.map(flag => `-T${flag}`).join(' ')} to the startup parameters of the service.`,
                `DBCC TRACE${on ? 'ON' : 'OFF'} (${flags.join(', ')}${all});`);
        }
    },
    S46: {
        scope: 'server',
        async context(reader, _database, p) {
            if (p.mode && p.mode !== 'CREATE') return {};
            const rows = await reader.rows(null, 'SELECT m.definition, m.uses_ansi_nulls AS ansiNulls, m.uses_quoted_identifier AS quotedIdentifier FROM sys.server_triggers t JOIN sys.server_sql_modules m ON m.object_id = t.object_id WHERE t.name = @name', { name: text(p.trigger) });
            return { module: rows[0] };
        },
        build(p, _database, c) {
            const name = id(required(p.trigger, 'Trigger'));
            const mode = choice(p.mode, 'Action', ['CREATE', 'ENABLE', 'DISABLE', 'DROP'], 'CREATE');
            if (mode === 'DROP') return warning('drops the server trigger.', `DROP TRIGGER ${name} ON ALL SERVER;`);
            if (mode !== 'CREATE') return `${mode} TRIGGER ${name} ON ALL SERVER;`;
            return c.module && c.module.definition ? moduleScript(c.module) : `-- The definition of ${name} is encrypted or missing.`;
        }
    },
    S47: {
        scope: 'server',
        build(p) {
            const option = choice(p.option, 'Option', ['AFFINITY', 'BUFFER_POOL_EXTENSION', 'TEMPDB_METADATA', 'SOFTNUMA', 'DIAGNOSTICS_LOG'], 'AFFINITY');
            const set = clause => `ALTER SERVER CONFIGURATION SET ${clause};`;
            const on = choice(p.state, 'State', ['ON', 'OFF'], 'ON') === 'ON';
            if (option === 'AFFINITY') {
                const cpus = text(p.cpus);
                if (cpus && !/^\d+(\s+TO\s+\d+)?(\s*,\s*\d+(\s+TO\s+\d+)?)*$/i.test(cpus)) throw new Error('Processors must look like 0 TO 7, 16 TO 23.');
                return set(`PROCESS AFFINITY CPU = ${cpus ? cpus.toUpperCase() : 'AUTO'}`);
            }
            if (option === 'BUFFER_POOL_EXTENSION') {
                return on ? set(`BUFFER POOL EXTENSION ON (FILENAME = ${literal(required(p.file, 'File'))}, SIZE = ${integer(p.sizeGb, 'Size (GB)', 1, 32768)} GB)`) : set('BUFFER POOL EXTENSION OFF');
            }
            if (option === 'DIAGNOSTICS_LOG') return set(`DIAGNOSTICS LOG ${on ? 'ON' : 'OFF'}`);
            return `-- Taken into account at the next restart of the service.\n${set(`${option === 'SOFTNUMA' ? 'SOFTNUMA' : 'MEMORY_OPTIMIZED TEMPDB_METADATA ='} ${on ? 'ON' : 'OFF'}`)}`;
        }
    },
    S48: {
        scope: 'server',
        build: p => fromMaster(lines(
            '-- A procedure of master, without a parameter, run as sa each time the service starts.',
            `EXEC sp_procoption @ProcName = ${literal(required(p.procedure, 'Procedure'))}, @OptionName = 'startup', @OptionValue = '${choice(p.state, 'At startup', ['ON', 'OFF'], 'ON').toLowerCase()}';`))
    },
    S49: {
        scope: 'server',
        build(p) {
            const number = integer(p.number, 'Number', 50001, 2147483647);
            if (choice(p.mode, 'Action', ['ADD', 'DROP'], 'ADD') === 'DROP') return `EXEC master.dbo.sp_dropmessage @msgnum = ${number}, @lang = 'all';`;
            return lines('-- The message exists in us_english before any other language.',
                `EXEC master.dbo.sp_addmessage @msgnum = ${number}, @severity = ${integer(p.severity, 'Severity', 1, 25)}, @msgtext = ${literal(required(p.message, 'Message'))}, @lang = N'us_english', @with_log = '${yes(p.log) ? 'TRUE' : 'FALSE'}', @replace = 'replace';`,
                `-- RAISERROR (${number}, -1, -1);`);
        }
    },
    S50: {
        scope: 'server',
        build(p) {
            if (choice(p.mode, 'Action', ['ADD', 'DROP'], 'ADD') === 'DROP') return `-- The file stays on the disk.\nEXEC master.dbo.sp_dropdevice @logicalname = ${literal(required(p.device, 'Device'))};`;
            return `EXEC master.dbo.sp_addumpdevice @devtype = 'disk', @logicalname = ${literal(required(p.device, 'Device'))}, @physicalname = ${literal(required(p.path, 'File'))};`;
        }
    },
    S51: {
        scope: 'server',
        async context(reader) {
            const rows = await reader.rows(null, "SELECT @@SERVERNAME AS registered_name, CAST(SERVERPROPERTY('ServerName') AS nvarchar(256)) AS real_name");
            return rows[0] || {};
        },
        build(p, _database, c) {
            const old = c.registered_name || '<old name>';
            const name = text(p.newName) || c.real_name || '<new name>';
            return lines(
                `-- @@SERVERNAME is ${old}, the machine says ${c.real_name || '?'}. Restart the service afterwards.`,
                '-- Not with replication, nor in an availability group.',
                `EXEC master.dbo.sp_dropserver @server = ${literal(old)}, @droplogins = 'droplogins';\nGO`,
                `EXEC master.dbo.sp_addserver @server = ${literal(name)}, @local = 'local';`);
        }
    },
    S53: {
        scope: 'server',
        build(p) {
            const name = id(required(p.endpoint, 'Endpoint'));
            const mode = choice(p.mode, 'Action', ['STARTED', 'STOPPED', 'DROP'], 'STOPPED');
            if (mode === 'DROP') return warning('what connects through the endpoint (replicas, mirrors, brokers) cannot any more.', `DROP ENDPOINT ${name};`);
            return `ALTER ENDPOINT ${name} STATE = ${mode};`;
        }
    },
    S54: {
        scope: 'server',
        build: p => warning('stops the SQL Server service: it is started again from the operating system, not from here.',
            choice(p.mode, 'Mode', ['WAIT', 'NOWAIT'], 'WAIT') === 'NOWAIT' ? '-- Without waiting for the statements under way: the databases are recovered at the next start.\nSHUTDOWN WITH NOWAIT;' : 'SHUTDOWN;')
    }
};

// === Reports ================================================================

const reports = {
    S28: {
        scope: 'server',
        instance: true,
        async run(source) {
            const { section } = require('../reportHelpers');
            const { describeEngine, ENGINE_SQL } = require('../serverVersion');
            const hardware = (await source.rows(null, HARDWARE_SQL))[0] || {};
            const engine = describeEngine((await source.rows(null, ENGINE_SQL))[0]);
            const current = new Map((await source.rows(null, CONFIGURATION_SQL)).map(row => [String(row.name), Number(row.value_in_use)]));
            const rows = advise(hardware, engine).filter(item => current.has(item.name)).map(item => ({
                setting: item.name, current: current.get(item.name), recommended: item.value, change: current.get(item.name) === item.value ? '' : 'YES', why: item.why
            }));
            const files = Math.min(8, Number(hardware.cpu_count) || 1);
            rows.push({ setting: 'tempdb data files', current: hardware.tempdb_files, recommended: files, change: Number(hardware.tempdb_files) >= files ? '' : 'YES', why: 'One per processor, eight at most to begin with.' });
            return {
                sections: [section('Settings', ['setting', 'current', 'recommended', 'change', 'why'], rows)],
                sql: `${HARDWARE_SQL};\n\n${CONFIGURATION_SQL};`,
                note: 'Starting points, from the documented rules: a server measured under its own load may deserve others.'
            };
        }
    },
    S31: {
        scope: 'server',
        instance: true,
        sections: [
            { title: 'State', columns: 'is_enabled classifier is_reconfiguration_pending', sql: `SELECT c.is_enabled, ISNULL(OBJECT_SCHEMA_NAME(c.classifier_function_id, 1) + '.' + OBJECT_NAME(c.classifier_function_id, 1), '') AS classifier,
       (SELECT is_reconfiguration_pending FROM sys.dm_resource_governor_configuration) AS is_reconfiguration_pending
FROM sys.resource_governor_configuration c` },
            { title: 'Pools', columns: 'name min_cpu_percent max_cpu_percent cap_cpu_percent min_memory_percent max_memory_percent max_iops_per_volume used_memory_mb total_cpu_usage_ms', sql: `SELECT p.name, p.min_cpu_percent, p.max_cpu_percent, p.cap_cpu_percent, p.min_memory_percent, p.max_memory_percent, p.max_iops_per_volume,
       s.used_memory_kb / 1024 AS used_memory_mb, s.total_cpu_usage_ms
FROM sys.resource_governor_resource_pools p
LEFT JOIN sys.dm_resource_governor_resource_pools s ON s.pool_id = p.pool_id ORDER BY p.pool_id` },
            { title: 'Workload groups', columns: 'name pool importance request_max_memory_grant_percent request_max_cpu_time_sec max_dop group_max_requests active_request_count total_request_count', sql: `SELECT g.name, p.name AS pool, g.importance, g.request_max_memory_grant_percent, g.request_max_cpu_time_sec, g.max_dop, g.group_max_requests,
       s.active_request_count, s.total_request_count
FROM sys.resource_governor_workload_groups g
JOIN sys.resource_governor_resource_pools p ON p.pool_id = g.pool_id
LEFT JOIN sys.dm_resource_governor_workload_groups s ON s.group_id = g.group_id ORDER BY g.group_id` },
            { title: 'Sessions by group', columns: 'workload_group login_name program_name sessions', sql: `SELECT g.name AS workload_group, s.login_name, s.program_name, COUNT(*) AS sessions
FROM sys.dm_exec_sessions s JOIN sys.dm_resource_governor_workload_groups g ON g.group_id = s.group_id
WHERE s.is_user_process = 1 GROUP BY g.name, s.login_name, s.program_name ORDER BY sessions DESC` }
        ]
    },
    S43: {
        scope: 'server',
        instance: true,
        async run(source) {
            const { section, field } = require('../reportHelpers');
            const sql = 'DBCC TRACESTATUS (-1) WITH NO_INFOMSGS';
            const rows = (await source.rows(null, sql)).map(row => ({ trace_flag: field(row, 'TraceFlag'), status: field(row, 'Status'), for_the_server: field(row, 'Global'), for_the_session: field(row, 'Session') }));
            return { sections: [section('Trace flags', ['trace_flag', 'status', 'for_the_server', 'for_the_session'], rows)], sql: `${sql};`, note: rows.length ? null : 'No trace flag is on.' };
        }
    },
    S45: {
        scope: 'server',
        instance: true,
        sections: [
            { title: 'Server triggers', columns: 'name type_desc is_disabled events modified definition', sql: `SELECT t.name, t.type_desc, t.is_disabled,
       STUFF((SELECT ', ' + e.type_desc FROM sys.server_trigger_events e WHERE e.object_id = t.object_id ORDER BY e.type_desc FOR XML PATH('')), 1, 2, '') AS events,
       CONVERT(varchar(19), t.modify_date, 120) AS modified, m.definition
FROM sys.server_triggers t LEFT JOIN sys.server_sql_modules m ON m.object_id = t.object_id
WHERE t.is_ms_shipped = 0 ORDER BY t.name` },
            { title: 'Procedures run at startup', columns: 'name modified', sql: `SELECT SCHEMA_NAME(o.schema_id) + '.' + o.name AS name, CONVERT(varchar(19), o.modify_date, 120) AS modified
FROM master.sys.objects o WHERE o.type IN ('P', 'PC', 'X') AND OBJECTPROPERTY(o.object_id, 'ExecIsStartup') = 1 ORDER BY 1` }
        ]
    },
    S52: {
        scope: 'server',
        instance: true,
        sections: [
            { title: 'Endpoints', columns: 'name type_desc protocol_desc state_desc port is_admin_endpoint', sql: `SELECT e.name, e.type_desc, e.protocol_desc, e.state_desc, t.port, e.is_admin_endpoint
FROM sys.endpoints e LEFT JOIN sys.tcp_endpoints t ON t.endpoint_id = e.endpoint_id ORDER BY e.endpoint_id` },
            { title: 'Backup devices', columns: 'name type_desc physical_name', sql: 'SELECT name, type_desc, physical_name FROM sys.backup_devices ORDER BY name' },
            { title: 'User messages', columns: 'message_id language severity is_event_logged text', sql: `SELECT m.message_id, l.name AS language, m.severity, m.is_event_logged, m.text
FROM sys.messages m LEFT JOIN sys.syslanguages l ON l.msglangid = m.language_id AND l.langid = (SELECT MIN(x.langid) FROM sys.syslanguages x WHERE x.msglangid = m.language_id)
WHERE m.message_id > 50000 ORDER BY m.message_id` }
        ]
    }
};

const lists = {
    resourcePools: { scope: 'server', read: async reader => options(await reader.rows(null, 'SELECT name FROM sys.resource_governor_resource_pools WHERE pool_id > 1 ORDER BY pool_id')) },
    workloadGroups: { scope: 'server', read: async reader => options(await reader.rows(null, "SELECT name FROM sys.resource_governor_workload_groups WHERE name NOT IN ('internal') ORDER BY group_id")) },
    serverTriggers: { scope: 'server', read: async reader => options(await reader.rows(null, 'SELECT name FROM sys.server_triggers WHERE is_ms_shipped = 0 ORDER BY name')) },
    endpoints: { scope: 'server', read: async reader => options(await reader.rows(null, 'SELECT name FROM sys.endpoints WHERE endpoint_id > 65535 ORDER BY name')) },
    tempdbFiles: { scope: 'server', read: async reader => options(await reader.rows(null, 'SELECT name FROM tempdb.sys.database_files WHERE file_id > 2 ORDER BY file_id')) },
    masterProcedures: { scope: 'server', read: async reader => options(await reader.rows(null, "SELECT SCHEMA_NAME(schema_id) + '.' + name AS name FROM master.sys.procedures WHERE is_ms_shipped = 0 ORDER BY 1")) }
};

module.exports = { scripts, reports, lists, advise };
