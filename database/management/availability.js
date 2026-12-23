'use strict';

const { id, literal, text, required, integer, optionalInteger, choice, warning, databaseName, fromMaster, names, requiredNames, yes, lines, options } = require('./kit');

// === Always On availability groups and mirroring ============================

const CLUSTERS = ['WSFC', 'EXTERNAL', 'NONE'];
const MODES = ['SYNCHRONOUS_COMMIT', 'ASYNCHRONOUS_COMMIT'];
const FAILOVERS = ['AUTOMATIC', 'MANUAL', 'EXTERNAL'];
const SEEDINGS = ['AUTOMATIC', 'MANUAL'];
const READABLE = ['NO', 'READ_ONLY', 'ALL'];

// The replicas typed without an endpoint listen on the port of the form.
function withPort(replicas, port) {
    return String(replicas || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
        .map(line => (line.includes(',') ? line : `${line}, ${defaultUrl(line).replace(/\d+$/, integer(port, 'Endpoint port', 1, 65535))}`)).join('\n');
}

const group = p => id(required(p.groupName, 'Availability group'));

function endpointUrl(value, label) {
    const url = required(value, label);
    if (!/^TCP:\/\/[^\s/:]+:\d{1,5}$/i.test(url) && !/^TCP:\/\/\[[0-9a-f:]+\]:\d{1,5}$/i.test(url)) throw new Error(`${label} must look like TCP://server.example.com:5022.`);
    return url;
}

// "SQL1\\INST" listens on the machine SQL1.
function defaultUrl(replica) {
    return `TCP://${replica.split('\\')[0]}:5022`;
}

function replicaClause(name, url, { availabilityMode, failoverMode, seedingMode, readable }) {
    // A configuration-only replica holds no data: it has none of the other options.
    if (availabilityMode === 'CONFIGURATION_ONLY') return `${literal(name)} WITH (ENDPOINT_URL = ${literal(url)}, AVAILABILITY_MODE = CONFIGURATION_ONLY)`;
    return `${literal(name)} WITH (
        ENDPOINT_URL = ${literal(url)},
        AVAILABILITY_MODE = ${availabilityMode},
        FAILOVER_MODE = ${failoverMode},
        SEEDING_MODE = ${seedingMode},
        SECONDARY_ROLE (ALLOW_CONNECTIONS = ${readable}))`;
}

function checkFailover(failoverMode, availabilityMode, clusterType) {
    if (failoverMode === 'AUTOMATIC' && availabilityMode !== 'SYNCHRONOUS_COMMIT') throw new Error('An automatic failover needs the synchronous commit.');
    if (clusterType === 'NONE' && failoverMode === 'AUTOMATIC') return 'MANUAL';
    if (clusterType === 'EXTERNAL') return 'EXTERNAL';
    return failoverMode;
}

// There is no T-SQL for this: the setup of SQL Server gives its service account the right to read
// the setting in the registry, not to write it (xp_instance_regwrite: 'Access is denied').
const alwaysOnCommand = (enable, servers) => {
    const list = servers.map(name => `'${name.replace(/\*\//g, '').replace(/'/g, "''")}'`).join(', ');
    return `Import-Module SqlServer   # or SQLPS, installed with SQL Server\n${list} | ForEach-Object { ${enable ? 'Enable' : 'Disable'}-SqlAlwaysOn -ServerInstance $_ -Force }`;
};
const HADR_STATE = `SELECT SERVERPROPERTY('IsHadrEnabled') AS always_on_enabled,
       CASE CAST(SERVERPROPERTY('HadrManagerStatus') AS int) WHEN 0 THEN 'waiting' WHEN 1 THEN 'running' WHEN 2 THEN 'failed' END AS always_on_manager;`;

const scripts = {
    HA27: {
        scope: 'server',
        context: async reader => ({ server: ((await reader.rows(null, "SELECT CAST(SERVERPROPERTY('ServerName') AS nvarchar(256)) AS name"))[0] || {}).name }),
        build(p, _database, c) {
            const enable = choice(p.mode, 'Always On', ['ENABLE', 'DISABLE'], 'ENABLE') === 'ENABLE';
            const method = choice(p.method, 'With', ['POWERSHELL', 'LINUX'], 'POWERSHELL');
            const body = {
                POWERSHELL: () => lines(
                    '-- No T-SQL can do it: the service may not change this setting itself. Run this in a PowerShell opened as',
                    '-- administrator. -Force restarts the service without asking; -NoServiceRestart leaves the restart to you.',
                    '/*',
                    enable && '# Once per Windows cluster, on one node (not for a group without a cluster):',
                    enable && 'Install-WindowsFeature Failover-Clustering -IncludeManagementTools',
                    enable && "New-Cluster -Name '<cluster>' -Node '<server1>','<server2>' -StaticAddress '<cluster ip>' -NoStorage",
                    alwaysOnCommand(enable, [(c && c.server) || '<server>']),
                    '*/'),
                LINUX: () => lines(
                    '-- In a shell of the server.',
                    '/*',
                    `sudo /opt/mssql/bin/mssql-conf set hadr.hadrenabled ${enable ? 1 : 0}`,
                    'sudo systemctl restart mssql-server',
                    '*/')
            }[method]();
            return lines(
                enable
                    ? '-- Run it on every replica. A group with a Windows cluster needs the server to be a node of the cluster first.'
                    : '-- Drop the availability groups of this server first: their databases stay in recovery without Always On.',
                body,
                '-- It takes effect when the SQL Server service restarts: every connection is cut.',
                '-- After the restart:',
                HADR_STATE);
        }
    },
    // The steps are the ones of the other actions, in their order.
    HA29: {
        scope: 'server',
        context: async reader => ({ version: (await reader.engine()).version }),
        build(p, database, c) {
            const databases = requiredNames(p.databases, 'Databases');
            const account = required(p.account, 'Service account');
            const wsfc = choice(p.clusterType, 'Cluster', CLUSTERS, 'WSFC') === 'WSFC';
            const title = (number, where, what) => `\n-- ============================================================\n-- ${number}. ${what}\n--    Run on: ${where}\n-- ============================================================`;
            const backups = databases.map(name => `-- ALTER DATABASE ${id(name)} SET RECOVERY FULL;\n-- BACKUP DATABASE ${id(name)} TO DISK = N'<folder>${name.replace(/[<>:"/\\|?*']/g, '_')}.bak' WITH CHECKSUM;`).join('\n');
            const listener = text(p.listener);
            return lines(
                '-- The whole setup of an availability group. Each step says where it runs: select it and run it there, one after the other.',
                wsfc ? '-- Before it: the servers are nodes of the same Windows cluster (Failover Clustering).' : null,
                title(1, 'a PowerShell opened as administrator, for every replica; it restarts the service', 'Enable Always On (no T-SQL can do it)'),
                '/*',
                alwaysOnCommand(true, requiredNamesByLine(p.replicas, 'Replicas').map(line => line.split(',')[0].trim())),
                '*/',
                '-- On Linux, in a shell of each server: sudo /opt/mssql/bin/mssql-conf set hadr.hadrenabled 1; sudo systemctl restart mssql-server',
                '-- Then, on every replica, this answers 1:',
                "SELECT SERVERPROPERTY('IsHadrEnabled') AS always_on_enabled;",
                'GO',
                title(2, 'every replica', 'The endpoint the replicas talk through'),
                scripts.HA5.build({ auth: 'WINDOWS', port: p.port, endpointName: 'Hadr_endpoint', account }),
                'GO',
                title(3, 'the primary', 'The databases: FULL recovery model and a full backup'),
                backups,
                title(4, 'the primary', 'The availability group'),
                scripts.HA6.build({ ...p, replicas: withPort(p.replicas, p.port), databases: databases.join('\n'), seedingMode: 'AUTOMATIC', backupPreference: 'SECONDARY', kind: 'STANDARD', dbFailover: 'YES', dtc: 'NO' }, database, c),
                'GO',
                title(5, 'every secondary', 'Join the group; the databases are copied by the primary'),
                '/*',
                scripts.HA7.build({ groupName: p.groupName, clusterType: p.clusterType, seeding: 'YES' }, database, c),
                '*/',
                listener && title(6, 'the primary', 'The listener, the name the applications connect to'),
                listener && scripts.HA13.build({ mode: 'ADD', groupName: p.groupName, listener, address: text(p.ip) ? 'STATIC' : 'DHCP', ip: p.ip, mask: p.mask, port: p.listenerPort }),
                listener && 'GO',
                title(listener ? 7 : 6, 'the primary', 'Check'),
                `SELECT ag.name AS availability_group, ar.replica_server_name, s.role_desc, s.connected_state_desc, s.synchronization_health_desc
FROM sys.availability_groups ag JOIN sys.availability_replicas ar ON ar.group_id = ag.group_id
LEFT JOIN sys.dm_hadr_availability_replica_states s ON s.replica_id = ar.replica_id ORDER BY 1, 2;`
            );
        }
    },
    HA5: {
        scope: 'server',
        build(p) {
            const auth = choice(p.auth, 'Authentication', ['WINDOWS', 'CERTIFICATE'], 'WINDOWS');
            const endpoint = id(required(p.endpointName, 'Endpoint'));
            const port = integer(p.port, 'Port', 1, 65535);
            const account = text(p.account);
            const certificate = auth === 'CERTIFICATE' ? required(p.certificate, 'Certificate') : null;
            const authentication = certificate ? `CERTIFICATE ${id(certificate)}` : 'WINDOWS NEGOTIATE';
            return lines(
                '-- Run on every replica. Always On must be enabled in the service first (SQL Server Configuration Manager, or Enable-SqlAlwaysOn).',
                'USE [master];\nGO',
                certificate && `IF NOT EXISTS (SELECT 1 FROM sys.symmetric_keys WHERE name = N'##MS_DatabaseMasterKey##')\n    CREATE MASTER KEY ENCRYPTION BY PASSWORD = N'<password>';\nGO\nIF NOT EXISTS (SELECT 1 FROM sys.certificates WHERE name = ${literal(certificate)})\n    CREATE CERTIFICATE ${id(certificate)} WITH SUBJECT = N'Availability group endpoint', EXPIRY_DATE = N'20400101';\n-- Copy the public part to the other replicas, and create there a login mapped to it:\n-- BACKUP CERTIFICATE ${id(certificate)} TO FILE = N'<path>.cer';\n-- CREATE LOGIN [other_replica] WITH PASSWORD = N'<password>'; CREATE USER [other_replica] FOR LOGIN [other_replica];\n-- CREATE CERTIFICATE [other_replica_certificate] AUTHORIZATION [other_replica] FROM FILE = N'<path>.cer';\nGO`,
                '-- A server has a single endpoint of this kind.',
                `IF NOT EXISTS (SELECT 1 FROM sys.database_mirroring_endpoints)\n    CREATE ENDPOINT ${endpoint} STATE = STARTED\n    AS TCP (LISTENER_PORT = ${port})\n    FOR DATABASE_MIRRORING (ROLE = ALL, AUTHENTICATION = ${authentication}, ENCRYPTION = REQUIRED ALGORITHM AES);`,
                account && 'GO',
                account && account.includes('\\') && `IF SUSER_ID(${literal(account)}) IS NULL\n    CREATE LOGIN ${id(account)} FROM WINDOWS;`,
                account && `GRANT CONNECT ON ENDPOINT::${endpoint} TO ${id(account)};`,
                '-- The firewall must let the port in on every replica.'
            );
        }
    },
    HA6: {
        scope: 'server',
        context: async reader => ({ version: (await reader.engine()).version }),
        build(p, _database, c) {
            const clusterType = choice(p.clusterType, 'Cluster', CLUSTERS, 'WSFC');
            const availabilityMode = choice(p.availabilityMode, 'Availability mode', MODES, 'SYNCHRONOUS_COMMIT');
            const seedingMode = choice(p.seedingMode, 'Seeding', SEEDINGS, 'AUTOMATIC');
            const readable = choice(p.readable, 'Readable', READABLE, 'NO');
            const failoverMode = checkFailover(choice(p.failoverMode, 'Failover', FAILOVERS, 'MANUAL'), availabilityMode, clusterType);
            const kind = choice(p.kind, 'Kind', ['STANDARD', 'BASIC', 'CONTAINED'], 'STANDARD');
            const databases = names(p.databases);
            const replicas = requiredNamesByLine(p.replicas, 'Replicas').map(line => {
                const [name, url] = line.split(',').map(part => part.trim());
                return { name, url: url ? endpointUrl(url, `The endpoint of ${name}`) : defaultUrl(name) };
            });
            if (kind === 'BASIC' && (databases.length > 1 || replicas.length > 2)) throw new Error('A basic availability group has one database and two replicas.');
            if (kind === 'BASIC' && readable !== 'NO') throw new Error('The secondary of a basic availability group is not readable.');
            const withList = [
                `AUTOMATED_BACKUP_PREFERENCE = ${choice(p.backupPreference, 'Backups on', ['SECONDARY', 'SECONDARY_ONLY', 'PRIMARY', 'NONE'], 'SECONDARY')}`,
                kind === 'BASIC' ? 'BASIC' : null,
                `DB_FAILOVER = ${yes(p.dbFailover) ? 'ON' : 'OFF'}`,
                `DTC_SUPPORT = ${yes(p.dtc) ? 'PER_DB' : 'NONE'}`,
                kind === 'CONTAINED' ? 'CONTAINED' : null,
                // The type of the cluster is known since SQL Server 2017.
                c && c.version != null && c.version < 14 ? null : `CLUSTER_TYPE = ${clusterType}`
            ].filter(Boolean);
            const name = group(p);
            const settings = { availabilityMode, failoverMode, seedingMode, readable };
            return lines(
                '-- Run on the primary. The databases are in the FULL recovery model and have a full backup.',
                `CREATE AVAILABILITY GROUP ${name}`,
                `WITH (${withList.join(', ')})`,
                databases.length ? `FOR DATABASE ${databases.map(id).join(', ')}` : 'FOR',
                `REPLICA ON\n    ${replicas.map(replica => replicaClause(replica.name, replica.url, settings)).join(',\n    ')};`,
                '-- Then, on every secondary:',
                `--   ALTER AVAILABILITY GROUP ${name} JOIN${clusterType === 'WSFC' ? '' : ` WITH (CLUSTER_TYPE = ${clusterType})`};`,
                seedingMode === 'AUTOMATIC' && `--   ALTER AVAILABILITY GROUP ${name} GRANT CREATE ANY DATABASE;`
            );
        }
    },
    HA7: {
        scope: 'server',
        build(p) {
            const clusterType = choice(p.clusterType, 'Cluster', CLUSTERS, 'WSFC');
            return lines(
                '-- Run on the secondary.',
                `ALTER AVAILABILITY GROUP ${group(p)} JOIN${clusterType === 'WSFC' ? '' : ` WITH (CLUSTER_TYPE = ${clusterType})`};`,
                yes(p.seeding) && `-- Lets the group create the databases it seeds.\nALTER AVAILABILITY GROUP ${group(p)} GRANT CREATE ANY DATABASE;`
            );
        }
    },
    HA8: {
        scope: 'named',
        build(p, database) {
            const db = databaseName(database);
            const mode = choice(p.mode, 'Action', ['ADD', 'REMOVE', 'JOIN', 'LEAVE'], 'ADD');
            const folder = text(p.folder).replace(/[\\/]+$/, '');
            const file = extension => literal(`${folder || '<folder>'}${folder.startsWith('/') ? '/' : '\\'}${text(database)}_ag${extension}`);
            if (mode === 'REMOVE') return fromMaster(warning('the copies of the secondaries are left in the RESTORING state.', `ALTER AVAILABILITY GROUP ${group(p)} REMOVE DATABASE ${db};`));
            if (mode === 'LEAVE') return fromMaster(warning('the database leaves the group on this secondary only, and stays in the RESTORING state.', `ALTER DATABASE ${db} SET HADR OFF;`));
            if (mode === 'JOIN') {
                return fromMaster(lines(
                    '-- Run on the secondary, after the backups of the primary are restored WITH NORECOVERY.',
                    folder && `RESTORE DATABASE ${db} FROM DISK = ${file('.bak')} WITH NORECOVERY, STATS = 10;\nRESTORE LOG ${db} FROM DISK = ${file('.trn')} WITH NORECOVERY, STATS = 10;`,
                    `ALTER DATABASE ${db} SET HADR AVAILABILITY GROUP = ${group(p)};`
                ));
            }
            if (yes(p.manual) && !folder) throw new Error('Shared folder of the backups is required.');
            return fromMaster(lines(
                '-- Run on the primary. The group needs the FULL recovery model and a full backup.',
                `IF EXISTS (SELECT 1 FROM sys.databases WHERE name = ${literal(database)} AND recovery_model_desc <> N'FULL')\n    ALTER DATABASE ${db} SET RECOVERY FULL;`,
                yes(p.manual) && `BACKUP DATABASE ${db} TO DISK = ${file('.bak')} WITH INIT, CHECKSUM, STATS = 10;\nBACKUP LOG ${db} TO DISK = ${file('.trn')} WITH INIT, CHECKSUM, STATS = 10;`,
                `ALTER AVAILABILITY GROUP ${group(p)} ADD DATABASE ${db};`,
                yes(p.manual) && '-- Then restore the two backups WITH NORECOVERY on each secondary and join the database there (action JOIN).'
            ));
        }
    },
    HA9: {
        scope: 'server',
        build(p) {
            const name = required(p.replica, 'Replica');
            if (choice(p.mode, 'Action', ['ADD', 'REMOVE'], 'ADD') === 'REMOVE') {
                return warning('the databases of the replica are left in the RESTORING state.', `ALTER AVAILABILITY GROUP ${group(p)} REMOVE REPLICA ON ${literal(name)};`);
            }
            const availabilityMode = choice(p.availabilityMode, 'Availability mode', [...MODES, 'CONFIGURATION_ONLY'], 'SYNCHRONOUS_COMMIT');
            const failoverMode = checkFailover(choice(p.failoverMode, 'Failover', FAILOVERS, 'MANUAL'), availabilityMode);
            const seedingMode = choice(p.seedingMode, 'Seeding', SEEDINGS, 'AUTOMATIC');
            const url = text(p.endpointUrl) ? endpointUrl(p.endpointUrl, 'Endpoint') : defaultUrl(name);
            return lines(
                '-- Run on the primary; then join the replica from the new secondary.',
                `ALTER AVAILABILITY GROUP ${group(p)} ADD REPLICA ON\n    ${replicaClause(name, url, { availabilityMode, failoverMode, seedingMode, readable: choice(p.readable, 'Readable', READABLE, 'NO') })};`
            );
        }
    },
    HA10: {
        scope: 'server',
        build(p) {
            const property = choice(p.property, 'Property', ['AVAILABILITY_MODE', 'FAILOVER_MODE', 'SEEDING_MODE', 'SECONDARY_CONNECTIONS', 'PRIMARY_CONNECTIONS', 'BACKUP_PRIORITY', 'SESSION_TIMEOUT', 'ENDPOINT_URL'], 'AVAILABILITY_MODE');
            const closed = { AVAILABILITY_MODE: MODES, FAILOVER_MODE: FAILOVERS, SEEDING_MODE: SEEDINGS, SECONDARY_CONNECTIONS: READABLE, PRIMARY_CONNECTIONS: ['ALL', 'READ_WRITE'] };
            let clause;
            if (property === 'BACKUP_PRIORITY') clause = `BACKUP_PRIORITY = ${integer(p.value, 'Backup priority', 0, 100)}`;
            else if (property === 'SESSION_TIMEOUT') clause = `SESSION_TIMEOUT = ${integer(p.value, 'Session timeout', 5, 3600)}`;
            else if (property === 'ENDPOINT_URL') clause = `ENDPOINT_URL = ${literal(endpointUrl(p.value, 'Endpoint'))}`;
            else {
                const value = choice(required(p.value, 'Value'), 'Value', closed[property]);
                if (property === 'SECONDARY_CONNECTIONS') clause = `SECONDARY_ROLE (ALLOW_CONNECTIONS = ${value})`;
                else if (property === 'PRIMARY_CONNECTIONS') clause = `PRIMARY_ROLE (ALLOW_CONNECTIONS = ${value})`;
                else clause = `${property} = ${value}`;
            }
            return `-- Run on the primary.\nALTER AVAILABILITY GROUP ${group(p)} MODIFY REPLICA ON ${literal(required(p.replica, 'Replica'))} WITH (${clause});`;
        }
    },
    HA11: {
        scope: 'server',
        build(p) {
            const mode = choice(p.mode, 'Failover', ['PLANNED', 'FORCED', 'READ_SCALE'], 'PLANNED');
            const name = group(p);
            const check = `-- What this replica is ready for:\nSELECT dcs.database_name, dcs.is_failover_ready\nFROM sys.dm_hadr_database_replica_cluster_states dcs\nJOIN sys.availability_replicas ar ON ar.replica_id = dcs.replica_id\nJOIN sys.availability_groups ag ON ag.group_id = ar.group_id\nWHERE ag.name = ${literal(p.groupName)} AND ar.replica_server_name = @@SERVERNAME;\nGO`;
            if (mode === 'PLANNED') return lines('USE [master];\nGO', '-- Run on the synchronized secondary that becomes the primary: no data is lost.', check, `ALTER AVAILABILITY GROUP ${name} FAILOVER;`);
            if (mode === 'READ_SCALE') {
                return lines('-- A group without a cluster has no planned failover of its own: the primary steps down first.',
                    `-- 1. On the primary, with this secondary in SYNCHRONOUS_COMMIT and SYNCHRONIZED:\n--   ALTER AVAILABILITY GROUP ${name} SET (REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT = 1);\n--   ALTER AVAILABILITY GROUP ${name} SET (ROLE = SECONDARY);`,
                    '-- 2. On the secondary that becomes the primary:', check, `ALTER AVAILABILITY GROUP ${name} FORCE_FAILOVER_ALLOW_DATA_LOSS;`);
            }
            return lines('USE [master];\nGO', check, warning('the transactions that did not reach this secondary are lost, and the other replicas are suspended: resume each database afterwards. Only when the primary cannot come back.',
                `ALTER AVAILABILITY GROUP ${name} FORCE_FAILOVER_ALLOW_DATA_LOSS;`));
        }
    },
    HA12: {
        scope: 'server',
        async context(reader, _database, p) {
            if (!text(p.groupName)) return {};
            const rows = await reader.rows(null, `SELECT adc.database_name
FROM sys.availability_databases_cluster adc
JOIN sys.availability_groups ag ON ag.group_id = adc.group_id
WHERE ag.name = @name ORDER BY adc.database_name`, { name: text(p.groupName) });
            return { databases: rows.map(row => row.database_name).filter(Boolean) };
        },
        build(p, database, c) {
            const mode = choice(p.mode, 'Action', ['SUSPEND', 'RESUME'], 'SUSPEND');
            const list = text(p.groupName) ? c.databases || [] : [required(database, 'Database')];
            if (!list.length) throw new Error('The group has no database.');
            const body = list.map(name => `ALTER DATABASE ${id(name)} SET HADR ${mode};`).join('\n');
            return mode === 'RESUME' ? body : warning('the log of the primary cannot be truncated while a secondary is suspended: it grows until the synchronization is resumed. On the primary, every secondary stops; on a secondary, this one only.', body);
        }
    },
    HA13: {
        scope: 'server',
        build(p) {
            const mode = choice(p.mode, 'Action', ['ADD', 'ADD_IP', 'PORT', 'RESTART', 'REMOVE'], 'ADD');
            const listener = literal(required(p.listener, 'Listener'));
            const alter = `ALTER AVAILABILITY GROUP ${group(p)}`;
            const address = () => {
                const ip = required(p.ip, 'IP address');
                if (ip.includes(':')) return `(${literal(ip)})`;
                if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error('IP address must look like 10.0.0.50.');
                const mask = required(p.mask, 'Subnet mask');
                if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(mask)) throw new Error('Subnet mask must look like 255.255.255.0.');
                return `(${literal(ip)}, ${literal(mask)})`;
            };
            if (mode === 'RESTART') return `${alter} RESTART LISTENER ${listener};`;
            if (mode === 'REMOVE') return warning('the applications that use this name cannot connect any more.', `${alter} REMOVE LISTENER ${listener};`);
            const port = optionalInteger(p.port, 'Port', 1, 65535) || 1433;
            if (mode === 'PORT') return `${alter} MODIFY LISTENER ${listener} (PORT = ${port});`;
            if (mode === 'ADD_IP') return `${alter} MODIFY LISTENER ${listener} (ADD IP ${address()});`;
            if (choice(p.address, 'Address', ['STATIC', 'DHCP'], 'STATIC') === 'DHCP') return `${alter} ADD LISTENER ${listener} (WITH DHCP, PORT = ${port});`;
            return `${alter} ADD LISTENER ${listener} (WITH IP (${address()}), PORT = ${port});`;
        }
    },
    HA14: {
        scope: 'server',
        build(p) {
            const head = `ALTER AVAILABILITY GROUP ${group(p)} MODIFY REPLICA ON ${literal(required(p.replica, 'Replica'))} WITH`;
            const list = names(p.routing).map(literal).join(', ');
            const url = text(p.url) && endpointUrl(p.url, 'Read-only URL');
            if (!url && !list) throw new Error('Give the read-only URL, the routing list, or both.');
            return lines(
                '-- Run on the primary. A client is routed when it connects to the listener with ApplicationIntent=ReadOnly and names a database.',
                url && `${head} (SECONDARY_ROLE (ALLOW_CONNECTIONS = READ_ONLY));\n${head} (SECONDARY_ROLE (READ_ONLY_ROUTING_URL = ${literal(url)}));`,
                list && `${head} (PRIMARY_ROLE (READ_ONLY_ROUTING_LIST = (${yes(p.balance) ? `(${list})` : list})));`
            );
        }
    },
    HA15: {
        scope: 'server',
        build(p) {
            const closed = {
                AUTOMATED_BACKUP_PREFERENCE: ['SECONDARY', 'SECONDARY_ONLY', 'PRIMARY', 'NONE'],
                FAILURE_CONDITION_LEVEL: ['1', '2', '3', '4', '5'], DB_FAILOVER: ['ON', 'OFF'], DTC_SUPPORT: ['PER_DB', 'NONE']
            };
            const ranges = { HEALTH_CHECK_TIMEOUT: [15000, 4294967295], REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT: [0, 8] };
            const option = choice(p.option, 'Option', [...Object.keys(closed), ...Object.keys(ranges)], 'AUTOMATED_BACKUP_PREFERENCE');
            const value = closed[option] ? choice(required(p.value, 'Value'), 'Value', closed[option]) : integer(p.value, 'Value', ...ranges[option]);
            return `-- Run on the primary.\nALTER AVAILABILITY GROUP ${group(p)} SET (${option} = ${value});`;
        }
    },
    HA16: {
        scope: 'server',
        build(p) {
            if (choice(p.mode, 'Action', ['OFFLINE', 'DROP'], 'OFFLINE') === 'OFFLINE') {
                return warning('the databases of the group cannot be used until it is brought online again.', `ALTER AVAILABILITY GROUP ${group(p)} OFFLINE;`);
            }
            return warning('the databases stay online on the primary and in the RESTORING state on the secondaries. Drop the group from the primary.', `DROP AVAILABILITY GROUP ${group(p)};`);
        }
    },
    HA17: {
        scope: 'server',
        build(p) {
            const mode = choice(p.mode, 'Action', ['CREATE', 'JOIN'], 'CREATE');
            const settings = `AVAILABILITY_MODE = ${choice(p.availabilityMode, 'Availability mode', MODES, 'ASYNCHRONOUS_COMMIT')}, FAILOVER_MODE = MANUAL, SEEDING_MODE = ${choice(p.seedingMode, 'Seeding', SEEDINGS, 'AUTOMATIC')}`;
            const member = (name, url, label) => `${literal(required(name, label))} WITH (LISTENER_URL = ${literal(endpointUrl(url, `The listener of the ${label.toLowerCase()}`))}, ${settings})`;
            return lines(
                `-- Run on the primary of the ${mode === 'CREATE' ? 'first' : 'second'} group. The URL is the listener of the group with the port of the endpoint (5022), not of the listener.`,
                mode === 'CREATE' ? `CREATE AVAILABILITY GROUP ${group(p)} WITH (DISTRIBUTED)` : `ALTER AVAILABILITY GROUP ${group(p)} JOIN`,
                `AVAILABILITY GROUP ON\n    ${member(p.firstGroup, p.firstUrl, 'First group')},\n    ${member(p.secondGroup, p.secondUrl, 'Second group')};`
            );
        }
    },
    HA26: {
        scope: 'named',
        build(p, database) {
            const alter = `ALTER DATABASE ${databaseName(database)} SET`;
            const mode = choice(p.mode, 'Action', ['PARTNER', 'WITNESS', 'SAFETY_FULL', 'SAFETY_OFF', 'SUSPEND', 'RESUME', 'FAILOVER', 'FORCE_SERVICE', 'REMOVE_WITNESS', 'REMOVE'], 'PARTNER');
            const plain = { SAFETY_FULL: 'PARTNER SAFETY FULL', SAFETY_OFF: 'PARTNER SAFETY OFF', SUSPEND: 'PARTNER SUSPEND', RESUME: 'PARTNER RESUME', FAILOVER: 'PARTNER FAILOVER', REMOVE_WITNESS: 'WITNESS OFF' };
            let body;
            if (mode === 'PARTNER') body = `-- On the mirror first (the database restored WITH NORECOVERY there), then on the principal.\n${alter} PARTNER = ${literal(endpointUrl(p.address, 'Address'))};`;
            else if (mode === 'WITNESS') body = `-- On the principal.\n${alter} WITNESS = ${literal(endpointUrl(p.address, 'Address'))};`;
            else if (mode === 'FORCE_SERVICE') body = warning('data may be lost: only on the mirror, when the principal cannot come back.', `${alter} PARTNER FORCE_SERVICE_ALLOW_DATA_LOSS;`);
            else if (mode === 'REMOVE') body = warning('ends the mirroring; the mirror stays in the RESTORING state.', `${alter} PARTNER OFF;`);
            else body = `${alter} ${plain[mode]};`;
            return fromMaster(body);
        }
    }
};

function requiredNamesByLine(value, label) {
    const list = String(value == null ? '' : value).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return list.length ? list : requiredNames('', label);
}

// === Reports ================================================================

const EVENTS_SQL = `SELECT TOP (@top) CONVERT(varchar(19), x.event_data.value('(event/@timestamp)[1]', 'datetime2'), 120) AS time_utc,
       x.object_name AS event,
       x.event_data.value('(event/data[@name="availability_group_name"]/value)[1]', 'nvarchar(128)') AS group_name,
       x.event_data.value('(event/data[@name="availability_replica_name"]/value)[1]', 'nvarchar(256)') AS replica,
       x.event_data.value('(event/data[@name="previous_state"]/text)[1]', 'nvarchar(128)') AS previous_state,
       x.event_data.value('(event/data[@name="current_state"]/text)[1]', 'nvarchar(128)') AS current_state,
       x.event_data.value('(event/data[@name="error_number"]/value)[1]', 'int') AS error_number,
       COALESCE(x.event_data.value('(event/data[@name="message"]/value)[1]', 'nvarchar(1000)'),
                x.event_data.value('(event/data[@name="statement"]/value)[1]', 'nvarchar(1000)')) AS detail
FROM (SELECT object_name, CAST(event_data AS xml) AS event_data
      FROM sys.fn_xe_file_target_read_file(N'AlwaysOn_health*.xel', NULL, NULL, NULL)) x
ORDER BY 1 DESC`;

const reports = {
    HA3: {
        scope: 'server',
        instance: true,
        sections: [
            { title: 'Failover readiness', columns: 'group_name database_name replica_server_name role_desc is_failover_ready synchronization_state_desc is_suspended', sql: `SELECT ag.name AS group_name, dcs.database_name, ar.replica_server_name, ISNULL(ars.role_desc, '') AS role_desc,
       dcs.is_failover_ready, ISNULL(drs.synchronization_state_desc, '') AS synchronization_state_desc, drs.is_suspended
FROM sys.dm_hadr_database_replica_cluster_states dcs
JOIN sys.availability_replicas ar ON ar.replica_id = dcs.replica_id
JOIN sys.availability_groups ag ON ag.group_id = ar.group_id
LEFT JOIN sys.dm_hadr_availability_replica_states ars ON ars.replica_id = ar.replica_id
LEFT JOIN sys.dm_hadr_database_replica_states drs ON drs.replica_id = dcs.replica_id AND drs.group_database_id = dcs.group_database_id
ORDER BY ag.name, dcs.database_name, ar.replica_server_name` },
            { title: 'Seeding', columns: 'group_name database_name start_time completion_time current_state performed_seeding failure_state_desc number_of_attempts', sql: `SELECT ag.name AS group_name, adc.database_name, CONVERT(varchar(19), s.start_time, 120) AS start_time,
       CONVERT(varchar(19), s.completion_time, 120) AS completion_time, s.current_state, s.performed_seeding, s.failure_state_desc, s.number_of_attempts
FROM sys.dm_hadr_automatic_seeding s
JOIN sys.availability_groups ag ON ag.group_id = s.ag_id
LEFT JOIN sys.availability_databases_cluster adc ON adc.group_database_id = s.ag_db_id
ORDER BY s.start_time DESC` },
            { title: 'Seeding under way', columns: 'database_name remote_machine_name role_desc internal_state_desc transferred_mb database_size_mb transfer_rate_mb_s estimated_end failure_message', sql: `SELECT local_database_name AS database_name, remote_machine_name, role_desc, internal_state_desc,
       CAST(transferred_size_bytes / 1048576.0 AS decimal(18, 1)) AS transferred_mb, CAST(database_size_bytes / 1048576.0 AS decimal(18, 1)) AS database_size_mb,
       CAST(transfer_rate_bytes_per_second / 1048576.0 AS decimal(18, 1)) AS transfer_rate_mb_s,
       CONVERT(varchar(19), estimate_time_complete_utc, 120) AS estimated_end, failure_message
FROM sys.dm_hadr_physical_seeding_stats ORDER BY start_time_utc DESC` },
            { title: 'Cluster', columns: 'cluster_name quorum_type_desc quorum_state_desc', sql: 'SELECT cluster_name, quorum_type_desc, quorum_state_desc FROM sys.dm_hadr_cluster' },
            { title: 'Cluster members', columns: 'member_name member_type_desc member_state_desc number_of_quorum_votes', sql: 'SELECT member_name, member_type_desc, member_state_desc, number_of_quorum_votes FROM sys.dm_hadr_cluster_members ORDER BY member_name' },
            { title: 'Endpoints', columns: 'name state_desc port role_desc connection_auth_desc encryption_algorithm_desc certificate', sql: `SELECT e.name, e.state_desc, t.port, e.role_desc, e.connection_auth_desc, e.encryption_algorithm_desc, c.name AS certificate
FROM sys.database_mirroring_endpoints e
LEFT JOIN sys.tcp_endpoints t ON t.endpoint_id = e.endpoint_id
LEFT JOIN master.sys.certificates c ON c.certificate_id = e.certificate_id` },
            { title: 'Read-only routing', columns: 'group_name while_primary routing_priority routed_to read_only_routing_url', sql: `SELECT ag.name AS group_name, p.replica_server_name AS while_primary, r.routing_priority, t.replica_server_name AS routed_to, t.read_only_routing_url
FROM sys.availability_read_only_routing_lists r
JOIN sys.availability_replicas p ON p.replica_id = r.replica_id
JOIN sys.availability_replicas t ON t.replica_id = r.read_only_replica_id
JOIN sys.availability_groups ag ON ag.group_id = p.group_id
ORDER BY ag.name, p.replica_server_name, r.routing_priority` },
            { title: 'Pages repaired from a replica', columns: 'database_name file_id page_id error_type page_status modification_time', sql: `SELECT DB_NAME(database_id) AS database_name, file_id, page_id, error_type, page_status, CONVERT(varchar(19), modification_time, 120) AS modification_time
FROM sys.dm_hadr_auto_page_repair ORDER BY modification_time DESC` }
        ],
        note(sections) {
            const notReady = sections[0].rows.filter(row => !row.is_failover_ready && row.role_desc !== 'PRIMARY');
            if (!sections[0].rows.length) return 'No database of an availability group is known to this replica.';
            return notReady.length ? `${notReady.length} secondary database${notReady.length === 1 ? ' is' : 's are'} not ready: a failover there would lose data.` : 'Every secondary database is ready to fail over without losing data.';
        }
    },
    HA4: {
        scope: 'server',
        instance: true,
        params: p => ({ top: optionalInteger(p.top, 'Last events', 1, 2000) || 200 }),
        sections: [
            { title: 'AlwaysOn_health session', columns: 'name startup_state running', sql: `SELECT s.name, s.startup_state, CASE WHEN r.name IS NULL THEN 'NO' ELSE 'YES' END AS running
FROM sys.server_event_sessions s
LEFT JOIN sys.dm_xe_sessions r ON r.name = s.name
WHERE s.name = N'AlwaysOn_health'` },
            { title: 'Events', optional: true, columns: 'time_utc event group_name replica previous_state current_state error_number detail', sql: EVENTS_SQL }
        ],
        note: sections => (sections[0].rows.some(row => row.running === 'YES') ? null : 'The AlwaysOn_health session is not running: start it with the "Extended Events" script of the Server group.')
    },
    HA28: {
        scope: 'server',
        instance: true,
        sections: [
            { title: 'This server', columns: 'server_name edition product_version always_on_enabled always_on_manager cluster_name service_account', sql: `SELECT CAST(SERVERPROPERTY('ServerName') AS sysname) AS server_name, CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS edition, CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS product_version,
       CASE CAST(SERVERPROPERTY('IsHadrEnabled') AS int) WHEN 1 THEN 'YES' ELSE 'NO' END AS always_on_enabled,
       CASE CAST(SERVERPROPERTY('HadrManagerStatus') AS int) WHEN 0 THEN 'waiting' WHEN 1 THEN 'running' WHEN 2 THEN 'failed' ELSE '' END AS always_on_manager,
       (SELECT TOP (1) NULLIF(cluster_name, N'') FROM sys.dm_hadr_cluster) AS cluster_name,
       (SELECT TOP (1) service_account FROM sys.dm_server_services WHERE servicename LIKE N'SQL Server (%') AS service_account` },
            { title: 'Endpoint', columns: 'name state_desc port connection_auth_desc encryption_algorithm_desc', sql: `SELECT e.name, e.state_desc, t.port, e.connection_auth_desc, e.encryption_algorithm_desc
FROM sys.database_mirroring_endpoints e LEFT JOIN sys.tcp_endpoints t ON t.endpoint_id = e.endpoint_id` },
            { title: 'Databases', columns: 'database_name recovery_model last_full_backup in_a_group to_do', sql: `SELECT d.name AS database_name, d.recovery_model_desc AS recovery_model, CONVERT(varchar(16), b.last_full, 120) AS last_full_backup, CASE WHEN d.replica_id IS NULL THEN 'NO' ELSE 'YES' END AS in_a_group,
       CASE WHEN d.replica_id IS NOT NULL THEN '' WHEN d.state <> 0 THEN 'bring it online' WHEN d.is_read_only = 1 THEN 'make it READ_WRITE' WHEN d.is_auto_close_on = 1 THEN 'turn AUTO_CLOSE off'
            WHEN d.recovery_model <> 1 THEN 'FULL recovery model, then a full backup' WHEN b.last_full IS NULL THEN 'a full backup' ELSE 'ready' END AS to_do
FROM sys.databases d
OUTER APPLY (SELECT MAX(bs.backup_finish_date) AS last_full FROM msdb.dbo.backupset bs WHERE bs.database_name = d.name AND bs.type = 'D' AND bs.is_copy_only = 0) b
WHERE d.database_id > 4 AND d.source_database_id IS NULL ORDER BY d.name` }
        ],
        note: sections => {
            const server = sections[0].rows[0] || {};
            const missing = [server.always_on_enabled === 'YES' ? null : 'enable Always On ("Enable or disable Always On (HADR)") and restart the service', sections[1].rows.length ? null : 'create the endpoint ("Create the availability endpoint")'].filter(Boolean);
            return missing.length ? `Still to do on this server: ${missing.join('; ')}.` : 'Always On is enabled and the endpoint exists.';
        }
    },
    HA25: {
        scope: 'server',
        instance: true,
        sections: [{ title: 'Mirrored databases', columns: 'database_name role_desc state_desc safety_level_desc partner witness witness_state_desc', sql: `SELECT DB_NAME(database_id) AS database_name, mirroring_role_desc AS role_desc, mirroring_state_desc AS state_desc,
       mirroring_safety_level_desc AS safety_level_desc, mirroring_partner_name AS partner, mirroring_witness_name AS witness, mirroring_witness_state_desc AS witness_state_desc
FROM sys.database_mirroring WHERE mirroring_guid IS NOT NULL ORDER BY 1` }],
        note: sections => (sections[0].rows.length ? null : 'No database is mirrored on this instance.')
    }
};

// === Lists ==================================================================

const lists = {
    availabilityGroups: { scope: 'server', read: async reader => options(await reader.rows(null, 'SELECT name FROM sys.availability_groups ORDER BY name')) },
    availabilityReplicas: {
        scope: 'server',
        read: async (reader, _database, groupName) => options(await reader.rows(null, `SELECT ar.replica_server_name AS name
FROM sys.availability_replicas ar JOIN sys.availability_groups ag ON ag.group_id = ar.group_id
WHERE ag.name = @groupName ORDER BY ar.replica_server_name`, { groupName }))
    }
};

module.exports = { scripts, reports, lists };
