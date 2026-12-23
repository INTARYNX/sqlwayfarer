/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === Fields =================================================================
// The actions below are the ones of database/management (one module per subject). A field is
// written with the function of its kind; `more` adds or changes what the kind does not say.

const wayfarerField = {
    // A closed list. The first value is the one proposed, unless `more.value` says another.
    pick: (name, label, options, more) => Object.assign({ name, label, type: 'select', options, value: typeof options[0] === 'object' ? options[0].value : options[0] }, more),
    yesNo: (name, label, more) => Object.assign({ name, label, type: 'select', options: ['NO', 'YES'], value: 'NO' }, more),
    // A list read from the server.
    from: (name, label, source, more) => Object.assign({ name, label, type: 'select', source, required: true }, more),
    number: (name, label, min, max, more) => Object.assign({ name, label, type: 'number', min, max, step: 1 }, more),
    // A SQL Server name, then any text, then several lines.
    ident: (name, label, more) => Object.assign({ name, label, mask: 'identifier', required: true }, more),
    text: (name, label, more) => Object.assign({ name, label }, more),
    area: (name, label, more) => Object.assign({ name, label, type: 'textarea' }, more),
    file: (name, label, mode, defaultDir, filters, defaultName, more) => Object.assign({ name, label, required: true, file: Object.assign({ mode, defaultDir }, filters ? { filters } : {}, defaultName ? { defaultName } : {}) }, more),
    // Shown only for some values of another field.
    when: (param, ...equals) => ({ param, equals })
};

// === Lists that do not depend on the selected database ======================

const MANAGEMENT_SERVER_LISTS = ['availabilityGroups', 'availabilityReplicas', 'eventSessions', 'mailAccounts', 'mailProfiles', 'resourcePools', 'workloadGroups', 'serverTriggers', 'endpoints', 'tempdbFiles', 'masterProcedures', 'serverAudits', 'serverAuditSpecifications', 'customServerRoles'];

// === Current settings =======================================================
// The forms that start from what the server holds (database/management/current.js), and the
// fields that name it: they are read again when one of them changes. A '?' may stay empty.

const MANAGEMENT_CURRENT = {
    S6: ['option'], S30: [], S32: ['mode', 'pool'], S33: ['mode', 'group'], S36: ['name', 'option'], S37: ['name', 'localLogin?'], S38: ['account'], S40: ['mode'], S47: ['option'], S48: ['procedure'],
    HA10: ['groupName', 'replica', 'property'], HA13: ['groupName', 'mode'], HA14: ['groupName', 'replica'], HA15: ['groupName', 'option'], HA20: ['mode'],
    B2: ['option'], B17: [], B18: [], B23: ['mode'], B27: ['logicalName', 'property'], B36: ['option', 'secondary'], B47: ['mode'], B55: [], B57: ['mode', 'name'],
    T8: ['objectName'], T12: ['tableName', 'indexName?', 'partition?'], T19: ['tableName'], T20: ['tableName'], T21: ['objectName'], T25: ['tableName', 'mode'], T28: ['mode', 'sequence'], T31: ['tableName', 'option'],
    V7: ['objectName'], P8: ['objectName'], P20: ['tableName', 'triggerName', 'event'], P23: ['mode', 'assembly?'],
    I19: ['tableName', 'indexName', 'option'], I21: ['mode', 'tableName?'], I25: ['tableName', 'mode', 'indexName?'],
    SEC3: ['loginName', 'mode'], SEC20: ['mode', 'tableName', 'columnName'], SEC32: ['userName', 'option'], SEC35: ['mode', 'schemaName'], SEC38: ['mode', 'tableName?', 'columnName?'], SEC42: ['level', 'mode', 'name'],
    M13: []
};

// === Actions ================================================================
// By group of the catalogue. `after` is the action a new one is listed next to.

const MANAGEMENT_ACTIONS = (function () {
    const { pick, yesNo, from, number, ident, text, area, file, when } = wayfarerField;
    const report = (id, label, priority, category, description, more) => Object.assign({ id, label, kind: 'report', priority, category, description }, more);
    const script = (id, label, priority, category, description, params, more) => Object.assign({ id, label, kind: 'script', priority, category, description, params: params || [] }, more);
    const instance = { notOnAzureSql: true };

    const availability = (function () {
        const group = () => from('groupName', 'Availability group', 'availabilityGroups');
        const replica = more => from('replica', 'Replica', 'availabilityReplicas', Object.assign({ dependsOn: 'groupName' }, more));
        const clusters = ['WSFC', 'EXTERNAL', 'NONE'];
        const list = (label, priority, category, description, params, id, more) => script(id, label, priority, category, description, params, Object.assign({}, instance, more));
        return [
            report('HA3', 'Failover readiness, seeding, cluster and endpoints', 'P1', 'monitoring', 'Which databases can fail over without losing data, the seeding under way, the members of the cluster and their quorum, the endpoints, the read-only routing and the pages repaired from a replica.', Object.assign({ after: 'HA1' }, instance)),
            report('HA4', 'Availability events (AlwaysOn_health)', 'P2', 'monitoring', 'The changes of state, failovers and errors kept by the AlwaysOn_health session.', Object.assign({ after: 'HA3', heavy: true, params: [number('top', 'Last events', 1, 2000, { value: '200' })] }, instance)),
            report('HA28', 'Always On: is this server ready?', 'P1', 'config', 'Always On enabled or not, the cluster, the endpoint, the service account, and what each database needs before it joins a group.', { ...instance, serverLevel: true, after: 'HA4' }),
            list('Enable or disable Always On (HADR)', 'P1', 'config', 'The first step, on every replica: the setting of the service, then its restart. In PowerShell for Windows, in a shell for Linux.', [
                pick('mode', 'Always On', [{ value: 'ENABLE', label: 'Enable' }, { value: 'DISABLE', label: 'Disable' }]),
                pick('method', 'With', [{ value: 'POWERSHELL', label: 'PowerShell (Windows)' }, { value: 'LINUX', label: 'mssql-conf (Linux)' }])
            ], 'HA27', { after: 'HA28' }),
            list('Always On: the whole setup', 'P1', 'config', 'One script with every step in its order: enable Always On, endpoint, availability group, secondaries, listener. Each step says on which server it runs.', [
                ident('groupName', 'Group name', { placeholder: 'AG1' }),
                pick('clusterType', 'Cluster', clusters),
                area('replicas', 'Replicas (one per line, this server first)', { required: true, placeholder: 'SQL1\nSQL2, TCP://sql2.example.com:5022', rows: 3 }),
                area('databases', 'Databases (one per line)', { required: true, rows: 2 }),
                text('account', 'Service account of the replicas', { required: true, placeholder: 'DOMAIN\\sqlservice' }),
                number('port', 'Endpoint port', 1, 65535, { value: '5022', required: true }),
                pick('availabilityMode', 'Availability mode', ['SYNCHRONOUS_COMMIT', 'ASYNCHRONOUS_COMMIT']),
                pick('failoverMode', 'Failover', ['AUTOMATIC', 'MANUAL']),
                pick('readable', 'Secondaries readable', ['NO', 'READ_ONLY', 'ALL']),
                ident('listener', 'Listener', { required: false, placeholder: '(none)' }),
                text('ip', 'Listener IP address', { placeholder: '10.0.0.50' }),
                text('mask', 'Listener subnet mask', { placeholder: '255.255.255.0' }),
                number('listenerPort', 'Listener port', 1, 65535, { value: '1433' })
            ], 'HA29', { after: 'HA27' }),
            list('Create the availability endpoint', 'P1', 'config', 'CREATE ENDPOINT … FOR DATABASE_MIRRORING, and GRANT CONNECT to the service account (or the certificate login) of the other replicas. Run it on every replica.', [
                pick('auth', 'Authentication', ['WINDOWS', 'CERTIFICATE']),
                number('port', 'Port', 1, 65535, { value: '5022', required: true }),
                ident('endpointName', 'Endpoint', { value: 'Hadr_endpoint' }),
                ident('certificate', 'Certificate of this server', { value: 'AG_certificate', when: when('auth', 'CERTIFICATE') }),
                text('account', 'Login of the other replicas', { placeholder: 'DOMAIN\\sqlservice (optional)' })
            ], 'HA5', { after: 'HA29' }),
            list('Create an availability group', 'P1', 'config', 'CREATE AVAILABILITY GROUP with its databases and replicas, and the script the secondaries run to join it.', [
                ident('groupName', 'Group name', { placeholder: 'AG1' }),
                pick('clusterType', 'Cluster', clusters),
                area('replicas', 'Replicas (one per line, this server first)', { required: true, placeholder: 'SQL1\nSQL2, TCP://sql2.example.com:5022', rows: 3 }),
                area('databases', 'Databases (one per line)', { placeholder: '(none yet)', rows: 2 }),
                pick('availabilityMode', 'Availability mode', ['SYNCHRONOUS_COMMIT', 'ASYNCHRONOUS_COMMIT']),
                pick('failoverMode', 'Failover', ['AUTOMATIC', 'MANUAL']),
                pick('seedingMode', 'Seeding', ['AUTOMATIC', 'MANUAL']),
                pick('readable', 'Secondaries readable', ['NO', 'READ_ONLY', 'ALL']),
                pick('backupPreference', 'Backups on', ['SECONDARY', 'SECONDARY_ONLY', 'PRIMARY', 'NONE']),
                pick('kind', 'Kind', ['STANDARD', { value: 'BASIC', editions: [2] }, { value: 'CONTAINED', minVersion: 16 }]),
                yesNo('dtc', 'Distributed transactions'),
                yesNo('dbFailover', 'Fail over when a database fails', { value: 'YES' })
            ], 'HA6', { after: 'HA5' }),
            list('Join a secondary to a group', 'P1', 'config', 'ALTER AVAILABILITY GROUP … JOIN and GRANT CREATE ANY DATABASE. Run it on the secondary.', [
                ident('groupName', 'Group name', { placeholder: 'AG1' }),
                pick('clusterType', 'Cluster', clusters),
                yesNo('seeding', 'Automatic seeding', { value: 'YES' })
            ], 'HA7', { after: 'HA6' }),
            list('Add or remove a database', 'P1', 'config', 'ADD or REMOVE DATABASE on the primary, JOIN or LEAVE on a secondary; with the backups to restore when the seeding is manual.', [
                pick('mode', 'Action', [{ value: 'ADD', label: 'ADD (on the primary)' }, { value: 'REMOVE', label: 'REMOVE (on the primary)' }, { value: 'JOIN', label: 'JOIN (on a secondary)' }, { value: 'LEAVE', label: 'LEAVE (on a secondary)' }]),
                ident('groupName', 'Availability group', { placeholder: 'AG1', when: when('mode', 'ADD', 'REMOVE', 'JOIN') }),
                yesNo('manual', 'Prepare with a backup', { when: when('mode', 'ADD') }),
                file('folder', 'Shared folder of the backups', 'folder', 'backup', null, null, { required: false, when: when('mode', 'ADD', 'JOIN') })
            ], 'HA8', { after: 'HA7' }),
            list('Add or remove a replica', 'P1', 'config', 'ALTER AVAILABILITY GROUP … ADD or REMOVE REPLICA, on the primary.', [
                pick('mode', 'Action', ['ADD', 'REMOVE']),
                group(),
                text('replica', 'Replica', { placeholder: 'SQL3 or SQL3\\INSTANCE', required: true }),
                text('endpointUrl', 'Endpoint', { placeholder: 'TCP://sql3.example.com:5022 (optional)', when: when('mode', 'ADD') }),
                pick('availabilityMode', 'Availability mode', ['SYNCHRONOUS_COMMIT', 'ASYNCHRONOUS_COMMIT', { value: 'CONFIGURATION_ONLY', minVersion: 14 }], { when: when('mode', 'ADD') }),
                pick('failoverMode', 'Failover', ['MANUAL', 'AUTOMATIC', 'EXTERNAL'], { when: when('mode', 'ADD') }),
                pick('seedingMode', 'Seeding', ['AUTOMATIC', 'MANUAL'], { when: when('mode', 'ADD') }),
                pick('readable', 'Readable', ['NO', 'READ_ONLY', 'ALL'], { when: when('mode', 'ADD') })
            ], 'HA9', { after: 'HA8' }),
            list('Change a replica', 'P1', 'config', 'ALTER AVAILABILITY GROUP … MODIFY REPLICA: mode, failover, seeding, readable secondary, backup priority, timeout.', [
                group(),
                replica(),
                pick('property', 'Property', ['AVAILABILITY_MODE', 'FAILOVER_MODE', 'SEEDING_MODE', 'SECONDARY_CONNECTIONS', 'PRIMARY_CONNECTIONS', 'BACKUP_PRIORITY', 'SESSION_TIMEOUT', 'ENDPOINT_URL']),
                text('value', 'Value', {
                    required: true,
                    variants: {
                        by: 'property', cases: {
                            AVAILABILITY_MODE: { type: 'select', options: ['SYNCHRONOUS_COMMIT', 'ASYNCHRONOUS_COMMIT'], value: 'SYNCHRONOUS_COMMIT' },
                            FAILOVER_MODE: { type: 'select', options: ['AUTOMATIC', 'MANUAL', 'EXTERNAL'], value: 'AUTOMATIC' },
                            SEEDING_MODE: { type: 'select', options: ['AUTOMATIC', 'MANUAL'], value: 'AUTOMATIC' },
                            SECONDARY_CONNECTIONS: { type: 'select', options: ['NO', 'READ_ONLY', 'ALL'], value: 'READ_ONLY' },
                            PRIMARY_CONNECTIONS: { type: 'select', options: ['ALL', 'READ_WRITE'], value: 'ALL' },
                            BACKUP_PRIORITY: { type: 'number', min: 0, max: 100, step: 1, value: '50' },
                            SESSION_TIMEOUT: { type: 'number', min: 5, max: 3600, step: 1, value: '10' },
                            ENDPOINT_URL: { placeholder: 'TCP://sql2.example.com:5022' }
                        }
                    }
                })
            ], 'HA10', { after: 'HA9' }),
            list('Failover', 'P1', 'maintenance', 'Planned (no data lost, on a synchronized secondary) or forced (data may be lost). Run it on the replica that becomes the primary.', [
                group(),
                pick('mode', 'Failover', [{ value: 'PLANNED', label: 'PLANNED (no data loss)' }, { value: 'FORCED', label: 'FORCED (data may be lost)' }, { value: 'READ_SCALE', label: 'PLANNED, without a cluster' }])
            ], 'HA11', { after: 'HA10' }),
            list('Suspend or resume the synchronization', 'P1', 'maintenance', 'ALTER DATABASE … SET HADR SUSPEND or RESUME, for the selected database or every database of a group.', [
                pick('mode', 'Action', ['SUSPEND', 'RESUME']),
                from('groupName', 'Databases of', 'availabilityGroups', { required: false, emptyLabel: '(the selected database only)' })
            ], 'HA12', { after: 'HA11' }),
            list('Listener', 'P1', 'config', 'Adds, changes, restarts or removes the listener of a group.', [
                group(),
                pick('mode', 'Action', ['ADD', 'ADD_IP', 'PORT', 'RESTART', 'REMOVE']),
                text('listener', 'Listener (DNS name)', { placeholder: 'ag1-listener', required: true }),
                pick('address', 'Address', ['STATIC', 'DHCP'], { when: when('mode', 'ADD') }),
                text('ip', 'IP address', { placeholder: '10.0.0.50 (static)', when: when('mode', 'ADD', 'ADD_IP') }),
                text('mask', 'Subnet mask', { placeholder: '255.255.255.0', when: when('mode', 'ADD', 'ADD_IP') }),
                number('port', 'Port', 1, 65535, { value: '1433', when: when('mode', 'ADD', 'PORT') })
            ], 'HA13', { after: 'HA12' }),
            list('Read-only routing', 'P2', 'config', 'The read-only URL of a replica and the replicas its read-intent connections are sent to while it is the primary.', [
                group(),
                replica(),
                text('url', 'Read-only URL', { placeholder: 'TCP://sql2.example.com:1433' }),
                area('routing', 'Routing list (one replica per line)', { placeholder: 'SQL2\nSQL3', rows: 2 }),
                yesNo('balance', 'Balance the load between them')
            ], 'HA14', { after: 'HA13' }),
            list('Change the options of a group', 'P2', 'config', 'ALTER AVAILABILITY GROUP … SET: backup preference, failover conditions, health check, DTC.', [
                group(),
                pick('option', 'Option', ['AUTOMATED_BACKUP_PREFERENCE', 'FAILURE_CONDITION_LEVEL', 'HEALTH_CHECK_TIMEOUT', 'DB_FAILOVER', 'DTC_SUPPORT', 'REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT']),
                text('value', 'Value', {
                    required: true,
                    variants: {
                        by: 'option', cases: {
                            AUTOMATED_BACKUP_PREFERENCE: { type: 'select', options: ['SECONDARY', 'SECONDARY_ONLY', 'PRIMARY', 'NONE'], value: 'SECONDARY' },
                            FAILURE_CONDITION_LEVEL: { type: 'select', options: ['1', '2', '3', '4', '5'], value: '3' },
                            HEALTH_CHECK_TIMEOUT: { type: 'number', min: 15000, max: 4294967295, step: 1, value: '30000', label: 'Milliseconds' },
                            DB_FAILOVER: { type: 'select', options: ['ON', 'OFF'], value: 'ON' },
                            DTC_SUPPORT: { type: 'select', options: ['PER_DB', 'NONE'], value: 'PER_DB' },
                            REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT: { type: 'number', min: 0, max: 8, step: 1, value: '0' }
                        }
                    }
                })
            ], 'HA15', { after: 'HA14' }),
            list('Take a group offline or drop it', 'P2', 'maintenance', 'ALTER AVAILABILITY GROUP … OFFLINE, or DROP AVAILABILITY GROUP.', [
                group(),
                pick('mode', 'Action', ['OFFLINE', 'DROP'])
            ], 'HA16', { after: 'HA15' }),
            list('Distributed availability group', 'P3', 'config', 'Creates a group made of two availability groups, or joins it from the second one.', [
                pick('mode', 'Action', [{ value: 'CREATE', label: 'CREATE (on the first group)' }, { value: 'JOIN', label: 'JOIN (on the second group)' }]),
                ident('groupName', 'Distributed group', { placeholder: 'DistributedAG' }),
                ident('firstGroup', 'First group', { placeholder: 'AG1' }),
                text('firstUrl', 'Its listener', { placeholder: 'TCP://ag1-listener.example.com:5022', required: true }),
                ident('secondGroup', 'Second group', { placeholder: 'AG2' }),
                text('secondUrl', 'Its listener', { placeholder: 'TCP://ag2-listener.example.com:5022', required: true }),
                pick('availabilityMode', 'Availability mode', ['ASYNCHRONOUS_COMMIT', 'SYNCHRONOUS_COMMIT']),
                pick('seedingMode', 'Seeding', ['AUTOMATIC', 'MANUAL'])
            ], 'HA17', { after: 'HA16' }),
            list('Log shipping: the primary', 'P2', 'config', 'The backup job of the selected database, its schedule and the secondary it is sent to. Run it on the primary.', [
                file('directory', 'Backup folder', 'folder', 'backup'),
                text('share', 'The same folder, seen from the secondary', { placeholder: '\\\\SQL1\\LogShipping', required: true }),
                text('secondary', 'Secondary server', { placeholder: 'SQL2', required: true }),
                ident('secondaryDatabase', 'Secondary database', { placeholder: '(same name)', required: false }),
                number('minutes', 'Back up every (minutes)', 1, 1440, { value: '15' }),
                number('retention', 'Keep the files (hours)', 1, 8760, { value: '72' }),
                number('threshold', 'Alert without a backup after (minutes)', 1, 10080, { value: '60' })
            ], 'HA18', { after: 'HA2' }),
            list('Log shipping: the secondary', 'P2', 'config', 'The copy and restore jobs of the secondary and their schedules. Run it on the secondary, once the full backup is restored WITH NORECOVERY.', [
                text('primary', 'Primary server', { placeholder: 'SQL1', required: true }),
                ident('primaryDatabase', 'Primary database', { placeholder: 'MyDb' }),
                text('share', 'Folder of the backups', { placeholder: '\\\\SQL1\\LogShipping', required: true }),
                file('directory', 'Folder of the copies', 'folder', 'backup'),
                ident('secondaryDatabase', 'Secondary database', { placeholder: '(same name)', required: false }),
                pick('restoreMode', 'Between two restores', [{ value: 'NORECOVERY', label: 'NORECOVERY (not readable)' }, { value: 'STANDBY', label: 'STANDBY (readable)' }]),
                number('minutes', 'Copy and restore every (minutes)', 1, 1440, { value: '15' }),
                number('threshold', 'Alert without a restore after (minutes)', 1, 10080, { value: '45' })
            ], 'HA19', { after: 'HA18' }),
            list('Log shipping: change or remove', 'P2', 'config', 'The alert thresholds, and the removal from each side.', [
                pick('mode', 'Action', [{ value: 'PRIMARY_THRESHOLD', label: 'Threshold (on the primary)' }, { value: 'SECONDARY_THRESHOLD', label: 'Threshold (on the secondary)' }, { value: 'REMOVE_SECONDARY', label: 'Remove (on the secondary)' }, { value: 'REMOVE_PRIMARY', label: 'Remove (on the primary)' }]),
                text('secondary', 'Secondary server', { placeholder: 'SQL2', required: true, when: when('mode', 'REMOVE_PRIMARY') }),
                ident('secondaryDatabase', 'Secondary database', { required: false, placeholder: '(same name)', when: when('mode', 'REMOVE_PRIMARY') }),
                number('threshold', 'Alert after (minutes)', 1, 10080, { value: '60', when: when('mode', 'PRIMARY_THRESHOLD', 'SECONDARY_THRESHOLD') })
            ], 'HA20', { after: 'HA19' }),
            report('HA21', 'Replication', 'P3', 'monitoring', 'The role of the server, the databases published or subscribed, their publications, articles and subscriptions, and the last errors of the distributor.', Object.assign({ after: 'HA20' }, instance)),
            list('Replication: distributor', 'P3', 'config', 'Makes this server its own distributor and publisher, or removes the replication from it.', [
                pick('mode', 'Action', ['CONFIGURE', 'REMOVE']),
                ident('distributionDatabase', 'Distribution database', { value: 'distribution' }),
                file('directory', 'Snapshot folder', 'folder', 'backup', null, null, { when: when('mode', 'CONFIGURE') })
            ], 'HA22', { after: 'HA21' }),
            list('Replication: publication', 'P3', 'config', 'Publishes tables of the selected database, or drops the publication.', [
                pick('mode', 'Action', ['CREATE', 'DROP']),
                ident('publication', 'Publication'),
                pick('kind', 'Kind', ['TRANSACTIONAL', 'SNAPSHOT'], { when: when('mode', 'CREATE') }),
                area('tables', 'Tables (one per line)', { placeholder: 'dbo.Orders\ndbo.Customers', required: true, when: when('mode', 'CREATE') })
            ], 'HA23', { after: 'HA22' }),
            list('Replication: subscription', 'P3', 'config', 'Adds a push subscription to a publication of the selected database, or drops it.', [
                pick('mode', 'Action', ['CREATE', 'DROP']),
                ident('publication', 'Publication'),
                text('subscriber', 'Subscriber', { placeholder: 'SQL2', required: true }),
                ident('subscriberDatabase', 'Its database', { placeholder: '(same name)', required: false }),
                pick('sync', 'First load', [{ value: 'AUTOMATIC', label: 'AUTOMATIC (snapshot)' }, { value: 'NONE', label: 'NONE (the data is already there)' }], { when: when('mode', 'CREATE') })
            ], 'HA24', { after: 'HA23' }),
            report('HA25', 'Database mirroring', 'P3', 'monitoring', 'The mirrored databases: role, state, safety, partner and witness.', Object.assign({ after: 'HA24' }, instance)),
            list('Database mirroring', 'P3', 'config', 'Partner, witness, safety, suspend, resume, failover, removal. Deprecated: a basic availability group does the same.', [
                pick('mode', 'Action', ['PARTNER', 'WITNESS', 'SAFETY_FULL', 'SAFETY_OFF', 'SUSPEND', 'RESUME', 'FAILOVER', 'FORCE_SERVICE', 'REMOVE_WITNESS', 'REMOVE']),
                text('address', 'Address', { placeholder: 'TCP://sql2.example.com:5022', required: true, when: when('mode', 'PARTNER', 'WITNESS') })
            ], 'HA26', { after: 'HA25' })
        ];
    }());

    const server = [
        report('S28', 'Recommended settings', 'P1', 'config', 'Memory, parallelism, backup defaults and tempdb files: what the server has, and what the documented rules say for its processors and its memory.', { ...instance, after: 'S6' }),
        script('S29', 'Apply the recommended settings', 'P1', 'config', 'sp_configure with the values computed for this machine.', [
            pick('setting', 'Settings', ['ALL', 'MEMORY', 'PARALLELISM', 'BACKUP'])
        ], { ...instance, after: 'S28' }),
        script('S30', 'tempdb files', 'P1', 'config', 'Adds data files, gives them the same size, moves them to another disk or removes one.', [
            pick('mode', 'Action', ['ADD', 'RESIZE', 'MOVE', 'REMOVE']),
            number('count', 'Data files in all', 1, 256, { value: '8', required: true, when: when('mode', 'ADD') }),
            number('sizeMb', 'Size of each (MB)', 1, 16777216, { placeholder: '(the largest one)', when: when('mode', 'ADD', 'RESIZE') }),
            number('growthMb', 'Growth (MB)', 0, 1048576, { placeholder: '(as now)', when: when('mode', 'ADD', 'RESIZE') }),
            file('folder', 'Folder', 'folder', 'data', null, null, { when: when('mode', 'ADD', 'MOVE') }),
            from('fileName', 'File', 'tempdbFiles', { when: when('mode', 'REMOVE') })
        ], { ...instance, after: 'S17' }),
        report('S24', 'Extended Events: sessions', 'P1', 'monitoring', 'The event sessions of the server, whether they run, what they listen to and their filters.', { ...instance, after: 'S10' }),
        script('S25', 'Extended Events: create a session', 'P1', 'monitoring', 'Slow queries, errors, failed logins, deadlocks, blocking or schema changes, written to files.', [
            ident('name', 'Session name', { placeholder: 'SlowQueries' }),
            pick('template', 'Listen to', ['SLOW_QUERIES', 'ERRORS', 'FAILED_LOGINS', 'DEADLOCKS', 'BLOCKING', 'SCHEMA_CHANGES']),
            number('milliseconds', 'Longer than (ms)', 0, 2147483, { value: '1000', when: when('template', 'SLOW_QUERIES') }),
            from('databaseName', 'Database', 'databases', { required: false, emptyLabel: '(all databases)', when: when('template', 'SLOW_QUERIES', 'ERRORS', 'SCHEMA_CHANGES') }),
            number('sizeMb', 'File size (MB)', 1, 102400, { value: '50' }),
            number('files', 'Files kept', 1, 1000, { value: '5' }),
            yesNo('startup', 'Start with the server')
        ], { ...instance, after: 'S24' }),
        script('S26', 'Extended Events: start, stop, drop', 'P1', 'monitoring', 'ALTER or DROP EVENT SESSION, and whether it starts with the server.', [
            from('session', 'Session', 'eventSessions'),
            pick('mode', 'Action', ['START', 'STOP', 'STARTUP_ON', 'STARTUP_OFF', 'DROP'])
        ], { ...instance, after: 'S25' }),
        report('S27', 'Extended Events: read a session', 'P1', 'monitoring', 'The last events in the files of a session, with the database, the login, the duration and the statement.', {
            ...instance, after: 'S26', heavy: true, params: [from('session', 'Session', 'eventSessions'), number('top', 'Last events', 1, 2000, { value: '200' })]
        }),
        report('S31', 'Resource Governor', 'P2', 'monitoring', 'Pools, workload groups, classifier function, and the sessions of each group.', { ...instance, after: 'S16' }),
        script('S32', 'Resource Governor: pool', 'P2', 'config', 'CREATE, ALTER or DROP RESOURCE POOL (Enterprise, and Standard from SQL Server 2025).', [
            pick('mode', 'Action', ['CREATE', 'ALTER', 'DROP']),
            ident('pool', 'Pool', { variants: { by: 'mode', cases: { ALTER: { type: 'select', source: 'resourcePools' }, DROP: { type: 'select', source: 'resourcePools' } } } }),
            ...[['minCpu', 'Min CPU %', 0], ['maxCpu', 'Max CPU %', 1], ['capCpu', 'CPU cap %', 1], ['minMemory', 'Min memory %', 0], ['maxMemory', 'Max memory %', 1]].map(([name, label, min]) => number(name, label, min, 100, { when: when('mode', 'CREATE', 'ALTER') })),
            number('maxIops', 'Max IOPS per volume', 0, 2147483647, { when: when('mode', 'CREATE', 'ALTER') })
        ], { ...instance, after: 'S31' }),
        script('S33', 'Resource Governor: workload group', 'P2', 'config', 'CREATE, ALTER or DROP WORKLOAD GROUP: importance, memory grant, CPU time, MAXDOP.', [
            pick('mode', 'Action', ['CREATE', 'ALTER', 'DROP']),
            ident('group', 'Workload group', { variants: { by: 'mode', cases: { ALTER: { type: 'select', source: 'workloadGroups' }, DROP: { type: 'select', source: 'workloadGroups' } } } }),
            from('pool', 'Pool', 'resourcePools', { required: false, emptyLabel: '(as now)', when: when('mode', 'CREATE', 'ALTER') }),
            pick('importance', 'Importance', ['MEDIUM', 'LOW', 'HIGH'], { when: when('mode', 'CREATE', 'ALTER') }),
            number('maxGrant', 'Max memory grant %', 1, 100, { when: when('mode', 'CREATE', 'ALTER') }),
            number('maxCpuSeconds', 'Max CPU seconds', 0, 2147483647, { when: when('mode', 'CREATE', 'ALTER') }),
            number('maxdop', 'MAXDOP', 0, 64, { when: when('mode', 'CREATE', 'ALTER') }),
            number('maxRequests', 'Max requests', 0, 2147483647, { when: when('mode', 'CREATE', 'ALTER') })
        ], { ...instance, after: 'S32' }),
        script('S34', 'Resource Governor: classifier', 'P2', 'config', 'The function that sends each new session to its workload group, written from simple rules.', [
            area('rules', 'Rules (the first that fits)', { required: true, rows: 4, placeholder: 'LOGIN report_user = Reports\nAPP Power BI% = Reports\nHOST BATCH01 = Batches' }),
            ident('functionName', 'Function', { required: false, value: 'ufn_ResourceGovernorClassifier' })
        ], { ...instance, after: 'S33' }),
        script('S35', 'Resource Governor: enable or disable', 'P2', 'config', 'RECONFIGURE, DISABLE, removal of the classifier, or reset of the statistics.', [
            pick('mode', 'Action', ['ENABLE', 'DISABLE', 'REMOVE_CLASSIFIER', 'RESET_STATISTICS'])
        ], { ...instance, after: 'S34' }),
        script('S36', 'Change a linked server', 'P2', 'config', 'sp_serveroption: RPC, data access, collation, timeouts.', [
            from('name', 'Linked server', 'linkedServers'),
            pick('option', 'Option', ['rpc out', 'rpc', 'data access', 'collation compatible', 'use remote collation', 'lazy schema validation', 'remote proc transaction promotion', 'connect timeout', 'query timeout']),
            text('value', 'Value', {
                required: true, type: 'select', options: ['TRUE', 'FALSE'], value: 'TRUE',
                variants: { by: 'option', cases: { 'connect timeout': { type: 'number', min: 0, max: 2147483, step: 1, value: '10', label: 'Seconds' }, 'query timeout': { type: 'number', min: 0, max: 2147483, step: 1, value: '600', label: 'Seconds' } } }
            })
        ], { ...instance, after: 'S19' }),
        script('S37', 'Linked server logins', 'P2', 'security', 'The login a local login uses on the linked server: its own, a remote one, or none.', [
            from('name', 'Linked server', 'linkedServers'),
            pick('mode', 'Action', [{ value: 'REMOTE', label: 'Use a remote login' }, { value: 'SELF', label: 'Use its own credentials' }, { value: 'DROP', label: 'Remove the mapping' }]),
            from('localLogin', 'Local login', 'logins', { required: false, emptyLabel: '(every login without a mapping)' }),
            text('remoteUser', 'Remote login', { required: true, when: when('mode', 'REMOTE') })
        ], { ...instance, after: 'S36' }),
        report('S41', 'Database Mail: messages', 'P2', 'monitoring', 'The last messages, their state and the error of those that failed.', { ...instance, after: 'S22' }),
        script('S38', 'Database Mail: change an account', 'P2', 'config', 'sysmail_update_account_sp; the fields left empty keep their value.', [
            from('account', 'Account', 'mailAccounts'),
            text('mailServer', 'Mail server'),
            number('port', 'Port', 1, 65535),
            text('emailAddress', 'Email address'),
            text('displayName', 'Display name'),
            pick('ssl', 'SSL', [{ value: 'AS_NOW', label: '(as now)' }, 'YES', 'NO']),
            text('username', 'User')
        ], { ...instance, after: 'S23' }),
        script('S39', 'Database Mail: profiles', 'P2', 'config', 'The accounts of a profile, who may use it, and the removal of a profile or an account.', [
            pick('mode', 'Action', ['ADD_ACCOUNT', 'REMOVE_ACCOUNT', 'GRANT', 'REVOKE', 'DROP_PROFILE', 'DROP_ACCOUNT']),
            from('profile', 'Profile', 'mailProfiles', { when: when('mode', 'ADD_ACCOUNT', 'REMOVE_ACCOUNT', 'GRANT', 'REVOKE', 'DROP_PROFILE') }),
            from('account', 'Account', 'mailAccounts', { when: when('mode', 'ADD_ACCOUNT', 'REMOVE_ACCOUNT', 'DROP_ACCOUNT') }),
            number('sequence', 'Order', 1, 1000, { value: '1', when: when('mode', 'ADD_ACCOUNT') }),
            ident('principal', 'User of msdb', { value: 'public', when: when('mode', 'GRANT', 'REVOKE') })
        ], { ...instance, after: 'S38' }),
        script('S40', 'Database Mail: test, start, stop, purge', 'P2', 'maintenance', 'A test message, the state of the queue, the purge of the old messages, the attempts and the size of the attachments.', [
            pick('mode', 'Action', ['TEST', 'START', 'STOP', 'PURGE', 'ATTEMPTS', 'MAX_SIZE']),
            from('profile', 'Profile', 'mailProfiles', { when: when('mode', 'TEST') }),
            text('recipients', 'Recipients', { placeholder: 'you@example.com', required: true, when: when('mode', 'TEST') }),
            number('days', 'Older than (days)', 0, 3650, { value: '90', when: when('mode', 'PURGE') }),
            number('value', 'Value', 0, 2147483647, { value: '3', required: true, when: when('mode', 'ATTEMPTS', 'MAX_SIZE') })
        ], { ...instance, after: 'S39' }),
        script('S42', 'Error log: new file, files kept', 'P2', 'maintenance', 'sp_cycle_errorlog, or how many error logs are kept.', [
            pick('mode', 'Action', ['CYCLE', 'RETAIN']),
            number('count', 'Files to keep', 6, 99, { value: '30', required: true, when: when('mode', 'RETAIN') })
        ], { ...instance, after: 'S13' }),
        report('S43', 'Trace flags', 'P2', 'config', 'The trace flags that are on, for the server or for the session.', { ...instance, after: 'S5' }),
        script('S44', 'Trace flags on or off', 'P2', 'config', 'DBCC TRACEON or TRACEOFF.', [
            pick('mode', 'Action', ['ON', 'OFF']),
            text('flags', 'Trace flags', { placeholder: '1222, 3226', required: true }),
            pick('reach', 'For', [{ value: 'SERVER', label: 'the server' }, { value: 'SESSION', label: 'this session' }])
        ], { ...instance, after: 'S43' }),
        report('S45', 'Server triggers and startup procedures', 'P2', 'config', 'The logon and DDL triggers of the server, and the procedures run when it starts.', instance),
        script('S46', 'Server trigger: script, enable, disable, drop', 'P2', 'config', 'A logon trigger that fails stops every login: disable it from the administrator connection.', [
            from('trigger', 'Trigger', 'serverTriggers'),
            pick('mode', 'Action', ['CREATE', 'ENABLE', 'DISABLE', 'DROP'])
        ], instance),
        script('S48', 'Procedure run at startup', 'P3', 'config', 'sp_procoption on a procedure of master.', [
            from('procedure', 'Procedure of master', 'masterProcedures'),
            pick('state', 'At startup', ['ON', 'OFF'])
        ], instance),
        script('S47', 'Processors, buffer pool extension, tempdb metadata', 'P3', 'config', 'ALTER SERVER CONFIGURATION.', [
            pick('option', 'Option', ['AFFINITY', 'BUFFER_POOL_EXTENSION', { value: 'TEMPDB_METADATA', minVersion: 15 }, 'SOFTNUMA', 'DIAGNOSTICS_LOG']),
            text('cpus', 'Processors', { placeholder: '0 TO 7 (empty: automatic)', when: when('option', 'AFFINITY') }),
            pick('state', 'State', ['ON', 'OFF'], { when: when('option', 'BUFFER_POOL_EXTENSION', 'TEMPDB_METADATA', 'SOFTNUMA', 'DIAGNOSTICS_LOG') }),
            file('file', 'File', 'save', 'data', { 'Buffer pool extension': ['bpe'] }, 'bufferpool.bpe', { required: false, when: when('option', 'BUFFER_POOL_EXTENSION') }),
            number('sizeGb', 'Size (GB)', 1, 32768, { value: '64', when: when('option', 'BUFFER_POOL_EXTENSION') })
        ], instance),
        report('S52', 'Endpoints, backup devices, user messages', 'P3', 'config', 'What the server listens to, its backup devices, and the messages added with sp_addmessage.', instance),
        script('S53', 'Start, stop or drop an endpoint', 'P3', 'config', 'ALTER or DROP ENDPOINT.', [
            from('endpoint', 'Endpoint', 'endpoints'),
            pick('mode', 'Action', ['STARTED', 'STOPPED', 'DROP'])
        ], instance),
        script('S50', 'Backup device', 'P3', 'backup', 'sp_addumpdevice and sp_dropdevice.', [
            pick('mode', 'Action', ['ADD', 'DROP']),
            ident('device', 'Device'),
            file('path', 'File', 'save', 'backup', { 'Backup files': ['bak'] }, null, { when: when('mode', 'ADD') })
        ], instance),
        script('S49', 'User message', 'P3', 'config', 'sp_addmessage and sp_dropmessage, for RAISERROR.', [
            pick('mode', 'Action', ['ADD', 'DROP']),
            number('number', 'Number', 50001, 2147483647, { value: '50001', required: true }),
            number('severity', 'Severity', 1, 25, { value: '16', when: when('mode', 'ADD') }),
            area('message', 'Message', { required: true, placeholder: 'The order %d does not exist.', rows: 2, when: when('mode', 'ADD') }),
            yesNo('log', 'Written to the error log', { when: when('mode', 'ADD') })
        ], instance),
        script('S51', 'Rename the server', 'P3', 'config', 'Gives @@SERVERNAME the name of the machine, after it was renamed.', [
            text('newName', 'New name', { placeholder: '(the name of the machine)' })
        ], instance),
        script('S54', 'Stop the service', 'P3', 'maintenance', 'SHUTDOWN, waiting for the statements under way or not.', [
            pick('mode', 'Mode', ['WAIT', 'NOWAIT'])
        ], instance)
    ];

    const database = [
        script('B30', 'Backup to a URL (Azure, S3)', 'P1', 'backup', 'BACKUP or RESTORE … URL, with the credential of the container.', [
            pick('mode', 'Action', ['FULL', 'DIFFERENTIAL', 'LOG', 'COPY_ONLY', 'RESTORE']),
            text('url', 'URL', { required: true, placeholder: 'https://account.blob.core.windows.net/container/MyDb.bak' }),
            yesNo('credential', 'Create the credential')
        ], { ...instance, after: 'B6' }),
        script('B31', 'Verify a backup', 'P1', 'backup', 'RESTORE VERIFYONLY … WITH CHECKSUM: reads the whole file, restores nothing.', [
            file('path', 'Backup file', 'open', 'backup', { 'Backup files': ['bak', 'trn'] }),
            number('position', 'Backup in the file', 1, 100000, { value: '1' })
        ], { ...instance, after: 'B9' }),
        script('B32', 'Finish a restore', 'P1', 'backup', 'RESTORE DATABASE … WITH RECOVERY, for a database left in the RESTORING state; or STANDBY to read it between two restores.', [
            pick('mode', 'Mode', ['RECOVERY', 'STANDBY']),
            file('standbyFile', 'Standby file', 'save', 'backup', { 'Standby files': ['tuf'] }, '{database}_standby.tuf', { when: when('mode', 'STANDBY') })
        ], { ...instance, after: 'B10' }),
        script('B38', 'Restore damaged pages', 'P2', 'backup', 'RESTORE … PAGE from a full backup, the log backups, then the tail of the log.', [
            text('pages', 'Pages', { placeholder: '1:57, 1:202', required: true }),
            file('path', 'Full backup', 'open', 'backup', { 'Backup files': ['bak'] }),
            area('logs', 'Log backups since (one per line)', { rows: 3 }),
            file('tailPath', 'Backup of the tail of the log', 'save', 'backup', { 'Backup files': ['trn'] }, '{database}_tail.trn')
        ], { ...instance, after: 'B32' }),
        script('B39', 'Restore filegroups', 'P2', 'backup', 'A piecemeal restore (PARTIAL) or some filegroups of a database.', [
            pick('mode', 'Mode', ['PARTIAL', 'FILEGROUP']),
            ident('target', 'Database'),
            text('fileGroups', 'Filegroups', { value: 'PRIMARY', required: true }),
            file('path', 'Backup file', 'open', 'backup', { 'Backup files': ['bak'] }),
            pick('recovery', 'Recovery', ['NORECOVERY', 'RECOVERY'])
        ], { ...instance, after: 'B38' }),
        script('B40', 'Restore to a marked transaction', 'P2', 'backup', 'Marks a transaction in the log, or restores the log up to a mark.', [
            pick('mode', 'Action', ['STOPATMARK', 'STOPBEFOREMARK', 'MARK']),
            ident('target', 'Database'),
            ident('mark', 'Mark'),
            file('path', 'Log backup', 'open', 'backup', { 'Backup files': ['trn'] }, null, { when: when('mode', 'STOPATMARK', 'STOPBEFOREMARK') })
        ], { ...instance, after: 'B39' }),
        script('B52', 'Purge the backup history', 'P2', 'maintenance', 'sp_delete_backuphistory: the rows of msdb, not the files.', [
            pick('mode', 'Purge', [{ value: 'OLDER_THAN', label: 'older than' }, { value: 'DATABASE', label: 'all of the selected database' }]),
            number('days', 'Days', 1, 3650, { value: '180', required: true, when: when('mode', 'OLDER_THAN') })
        ], { ...instance, after: 'B11' }),
        report('B49', 'Database snapshots', 'P2', 'backup', 'The snapshots of the server, their source and their size on the disk.', { ...instance, serverLevel: true, after: 'B25' }),
        script('B50', 'Create a snapshot', 'P2', 'backup', 'CREATE DATABASE … AS SNAPSHOT OF the selected database.', [
            ident('snapshotName', 'Snapshot name', { placeholder: 'MyDb_before_release' }),
            file('folder', 'Folder', 'folder', 'data', null, null, { required: false })
        ], { ...instance, after: 'B49' }),
        script('B51', 'Go back to a snapshot, or drop it', 'P2', 'backup', 'RESTORE DATABASE … FROM DATABASE_SNAPSHOT, or DROP DATABASE.', [
            from('snapshot', 'Snapshot', 'databaseSnapshots'),
            pick('mode', 'Action', ['REVERT', 'DROP'])
        ], { ...instance, after: 'B50' }),
        script('B37', 'Create a new database', 'P1', 'config', 'CREATE DATABASE with its files, recovery model, owner and options.', [
            ident('newName', 'Database name'),
            file('dataFolder', 'Data folder', 'folder', 'data', null, null, { required: false }),
            file('logFolder', 'Log folder', 'folder', 'log', null, null, { required: false }),
            number('sizeMb', 'Data size (MB)', 8, 16777216, { value: '256' }),
            number('logMb', 'Log size (MB)', 8, 2097152, { value: '128' }),
            number('growthMb', 'Growth (MB)', 1, 1048576, { value: '64' }),
            pick('recovery', 'Recovery', ['FULL', 'SIMPLE', 'BULK_LOGGED']),
            yesNo('snapshot', 'Read committed snapshot', { value: 'YES' }),
            yesNo('queryStore', 'Query Store', { value: 'YES' }),
            from('owner', 'Owner', 'logins', { required: false, emptyLabel: '(whoever runs the script)' }),
            text('collation', 'Collation', { placeholder: '(the one of the server)' })
        ], { ...instance, after: 'B19' }),
        report('B33', 'Filegroups', 'P1', 'monitoring', 'Size, use, default and state of each filegroup, and the largest objects of each.', { after: 'B3' }),
        script('B34', 'Filegroup', 'P1', 'config', 'Adds a filegroup, makes it the default or read-only, makes its files grow together, or removes it.', [
            pick('mode', 'Action', ['ADD', 'DEFAULT', 'READ_ONLY', 'READ_WRITE', 'AUTOGROW_ALL', 'AUTOGROW_SINGLE', 'REMOVE']),
            ident('fileGroup', 'Filegroup', { variants: { by: 'mode', cases: Object.fromEntries(['DEFAULT', 'READ_ONLY', 'READ_WRITE', 'AUTOGROW_ALL', 'AUTOGROW_SINGLE', 'REMOVE'].map(mode => [mode, { type: 'select', source: 'fileGroups' }])) } }),
            pick('kind', 'Kind', ['ROWS', 'FILESTREAM', 'MEMORY_OPTIMIZED'], { when: when('mode', 'ADD') })
        ], { after: 'B28' }),
        script('B41', 'Move the files of a database', 'P2', 'config', 'MODIFY FILE to the new folders, OFFLINE, the files to move, then ONLINE.', [
            file('dataFolder', 'New folder of the data', 'folder', 'data', null, null, { required: false }),
            file('logFolder', 'New folder of the log', 'folder', 'log', null, null, { required: false })
        ], { ...instance, after: 'B34' }),
        report('B35', 'Scoped configurations', 'P1', 'config', 'Every ALTER DATABASE SCOPED CONFIGURATION option, the changed ones first.', { after: 'B2' }),
        script('B36', 'Change a scoped configuration', 'P1', 'config', 'MAXDOP, cardinality estimation, parameter sniffing, feedbacks...', [
            from('option', 'Option', 'scopedConfigurations'),
            text('value', 'Value', { placeholder: 'ON, OFF, PRIMARY, a number...', required: true }),
            yesNo('secondary', 'For the secondaries only')
        ], { after: 'B35' }),
        script('B42', 'Emergency and repair', 'P2', 'maintenance', 'EMERGENCY to read a suspect database, CHECKDB with repair, back online.', [
            pick('mode', 'Action', ['EMERGENCY', 'REPAIR_REBUILD', 'REPAIR_ALLOW_DATA_LOSS', 'ONLINE'])
        ], { ...instance, after: 'B13' }),
        report('B45', 'Query Store: waits, hints, recommendations', 'P2', 'monitoring', 'What the queries waited for, the hints in place and the plans the server would force.', { after: 'B22', params: [number('hours', 'Last hours', 1, 8760, { value: '24' }), number('top', 'Top', 1, 200, { value: '50' })] }),
        script('B43', 'Query Store: hints', 'P2', 'config', 'sp_query_store_set_hints: a hint on a query without touching its code.', [
            pick('mode', 'Action', ['SET', 'CLEAR']),
            number('queryId', 'Query id', 1, 2147483647, { required: true }),
            text('hints', 'Hints', { placeholder: 'RECOMPILE, MAXDOP 1', required: true, when: when('mode', 'SET') })
        ], { minVersion: 16, after: 'B24' }),
        script('B44', 'Query Store: flush, remove a query or a plan', 'P2', 'maintenance', 'sp_query_store_flush_db, remove_query, remove_plan, reset_exec_stats.', [
            pick('mode', 'Action', ['FLUSH', 'REMOVE_QUERY', 'REMOVE_PLAN', 'RESET_STATISTICS']),
            number('objectId', 'Id', 1, 2147483647, { required: true, when: when('mode', 'REMOVE_QUERY', 'REMOVE_PLAN', 'RESET_STATISTICS') })
        ], { after: 'B43' }),
        report('B46', 'Change data capture and change tracking', 'P2', 'monitoring', 'What is captured or tracked, the last capture sessions and their errors.', { after: 'B16' }),
        script('B47', 'Change data capture', 'P2', 'config', 'Enables or disables the capture of a table or of the database, and its retention.', [
            pick('mode', 'Action', ['ENABLE_TABLE', 'DISABLE_TABLE', 'ENABLE_DATABASE', 'DISABLE_DATABASE', 'RETENTION']),
            from('tableName', 'Table', 'tables', { when: when('mode', 'ENABLE_TABLE', 'DISABLE_TABLE') }),
            ident('roleName', 'Role that may read the changes', { required: false, placeholder: '(no restriction)', when: when('mode', 'ENABLE_TABLE') }),
            yesNo('netChanges', 'Net changes (needs a primary key)', { when: when('mode', 'ENABLE_TABLE') }),
            number('minutes', 'Keep (minutes)', 1, 52494800, { value: '4320', required: true, when: when('mode', 'RETENTION') })
        ], { after: 'B46' }),
        script('B48', 'Change tracking', 'P2', 'config', 'Enables or disables it for the database or for a table.', [
            pick('mode', 'Action', ['ENABLE_DATABASE', 'ENABLE_TABLE', 'DISABLE_TABLE', 'DISABLE_DATABASE']),
            from('tableName', 'Table', 'tables', { when: when('mode', 'ENABLE_TABLE', 'DISABLE_TABLE') }),
            number('days', 'Keep (days)', 1, 365, { value: '2', when: when('mode', 'ENABLE_DATABASE') }),
            yesNo('columns', 'Track the columns', { when: when('mode', 'ENABLE_TABLE') })
        ], { after: 'B47' }),
        script('B53', 'Contained database', 'P2', 'security', 'CONTAINMENT = PARTIAL, back to NONE, or a user moved from its login to the database.', [
            pick('mode', 'Action', ['PARTIAL', 'NONE', 'MIGRATE_USER']),
            from('userName', 'User', 'databaseUsers', { when: when('mode', 'MIGRATE_USER') })
        ], { ...instance, after: 'B18' }),
        script('B54', 'Clone the schema and the statistics', 'P3', 'maintenance', 'DBCC CLONEDATABASE: a copy without data, to study the plans.', [
            ident('cloneName', 'Name of the clone'),
            yesNo('statistics', 'Statistics', { value: 'YES' }),
            yesNo('queryStore', 'Query Store', { value: 'YES' })
        ], { ...instance, after: 'B29' }),
        script('B55', 'Change the collation', 'P3', 'config', 'ALTER DATABASE … COLLATE, for the columns created afterwards.', [
            text('collation', 'Collation', { placeholder: 'Latin1_General_100_CI_AS_SC_UTF8', required: true })
        ], { ...instance, after: 'B54' }),
        report('B56', 'Service Broker', 'P3', 'monitoring', 'Queues, services, conversations, messages that cannot be sent, routes.'),
        script('B57', 'Service Broker objects', 'P3', 'config', 'Message type, contract, queue and service of a name; the queue on or off, its activation, a route.', [
            pick('mode', 'Action', ['CREATE', 'QUEUE_ON', 'QUEUE_OFF', 'ACTIVATION', 'ROUTE', 'DROP']),
            ident('name', 'Name', { placeholder: 'Orders (OrdersQueue, OrdersService...)' }),
            from('procedure', 'Procedure', 'procedures', { when: when('mode', 'ACTIVATION') }),
            number('readers', 'Readers', 1, 32767, { value: '1', when: when('mode', 'ACTIVATION') }),
            text('address', 'Address', { placeholder: 'TCP://sql2.example.com:4022', required: true, when: when('mode', 'ROUTE') })
        ]),
        report('B60', 'External data', 'P3', 'config', 'The external data sources, file formats and tables (PolyBase).'),
        script('B58', 'External data source or file format', 'P3', 'config', 'CREATE or DROP EXTERNAL DATA SOURCE and FILE FORMAT.', [
            pick('mode', 'Action', ['DATA_SOURCE', 'FILE_FORMAT', 'DROP_DATA_SOURCE', 'DROP_FILE_FORMAT']),
            ident('name', 'Name'),
            text('location', 'Location', { placeholder: 'abs://container@account.blob.core.windows.net', required: true, when: when('mode', 'DATA_SOURCE') }),
            ident('credential', 'Credential of the database', { required: false, when: when('mode', 'DATA_SOURCE') }),
            pick('format', 'Format', ['PARQUET', 'CSV', { value: 'DELTA', minVersion: 16 }], { when: when('mode', 'FILE_FORMAT') })
        ]),
        script('B59', 'Ledger: digest and verification', 'P3', 'security', 'The digest that proves the ledger tables were not altered, and its verification.', [
            pick('mode', 'Action', ['DIGEST', 'VERIFY']),
            area('digests', 'Digests (JSON)', { required: true, rows: 3, when: when('mode', 'VERIFY') })
        ], { minVersion: 16 })
    ];

    const theTable = more => from('tableName', 'Table', 'tables', more);
    const optionalTable = theTable({ required: false, emptyLabel: '(every table)' });
    const theIndex = more => from('indexName', 'Index', 'indexes', Object.assign({ dependsOn: 'tableName' }, more));
    const theColumn = more => from('columnName', 'Column', 'columns', Object.assign({ dependsOn: 'tableName' }, more));
    const filegroup = more => from('fileGroup', 'Filegroup', 'fileGroups', Object.assign({ required: false, emptyLabel: '(default)' }, more));

    const table = [
        report('T11', 'Compression estimate', 'P1', 'monitoring', 'What ROW and PAGE compression would save, index by index. The server compresses a sample in tempdb.', { heavy: true, params: [theTable()] }),
        script('T12', 'Compress a table or an index', 'P1', 'maintenance', 'REBUILD WITH (DATA_COMPRESSION = …), for a table and its indexes, one index or one partition.', [
            theTable(),
            theIndex({ required: false, emptyLabel: '(every index)' }),
            pick('compression', 'Compression', ['PAGE', 'ROW', 'NONE', 'COLUMNSTORE', 'COLUMNSTORE_ARCHIVE']),
            number('partition', 'Partition (empty: all)', 1, 15000),
            pick('online', 'Online', ['NO', { value: 'YES', editions: [3, 5, 8] }], { when: when('compression', 'PAGE', 'ROW', 'NONE') })
        ], { after: 'T11' }),
        report('T13', 'Partitions', 'P1', 'monitoring', 'The partition functions and schemes, the boundaries, rows and size of each partition, the indexes that are not aligned.', { params: [optionalTable] }),
        script('T14', 'Partition function and scheme', 'P2', 'schema', 'CREATE PARTITION FUNCTION and SCHEME, or DROP.', [
            pick('mode', 'Action', ['CREATE', 'DROP']),
            ident('name', 'Function', { placeholder: 'pf_OrderDate' }),
            ident('schemeName', 'Scheme', { placeholder: '(function_scheme)', required: false }),
            pick('dataType', 'Type of the column', ['date', 'datetime2(0)', 'datetime2(7)', 'datetime', 'datetimeoffset', 'smallint', 'int', 'bigint', 'uniqueidentifier', 'nvarchar(50)', 'varchar(50)'], { when: when('mode', 'CREATE') }),
            pick('range', 'A boundary belongs to the partition on its', ['RIGHT', 'LEFT'], { when: when('mode', 'CREATE') }),
            area('boundaries', 'Boundaries (one per line)', { required: true, placeholder: '20260101\n20270101', rows: 3, when: when('mode', 'CREATE') }),
            filegroup({ when: when('mode', 'CREATE') })
        ], { after: 'T13' }),
        script('T15', 'Add or remove a partition boundary', 'P1', 'maintenance', 'ALTER PARTITION FUNCTION … SPLIT RANGE (with NEXT USED on its schemes) or MERGE RANGE.', [
            pick('mode', 'Action', ['SPLIT', 'MERGE']),
            from('functionName', 'Partition function', 'partitionFunctions'),
            text('boundary', 'Boundary', { placeholder: '20280101', required: true }),
            filegroup({ when: when('mode', 'SPLIT') })
        ], { after: 'T14' }),
        script('T16', 'Switch a partition', 'P1', 'maintenance', 'ALTER TABLE … SWITCH PARTITION: moves the rows to another table at once.', [
            theTable(),
            number('partition', 'Partition (empty: not partitioned)', 1, 15000),
            from('targetTable', 'Target table', 'tables'),
            number('targetPartition', 'Partition of the target', 1, 15000),
            number('minutes', 'Wait at low priority (minutes)', 0, 71582)
        ], { after: 'T15' }),
        script('T17', 'Empty partitions', 'P2', 'maintenance', 'TRUNCATE TABLE … WITH (PARTITIONS (…)).', [
            theTable(),
            text('partitions', 'Partitions', { placeholder: '1, 3 TO 5', required: true })
        ], { after: 'T16' }),
        report('T18', 'Temporal tables', 'P2', 'monitoring', 'The tables with a history, its retention and its size.', { after: 'T17' }),
        script('T19', 'Temporal table: enable, retention, disable', 'P2', 'schema', 'SYSTEM_VERSIONING with its period and history table, the retention, the cleaning of the history.', [
            pick('mode', 'Action', ['ENABLE', 'RETENTION', 'CLEAN', 'DISABLE']),
            theTable(),
            ident('historyTable', 'History table', { placeholder: '(table_History)', required: false, when: when('mode', 'ENABLE') }),
            number('length', 'Keep (empty: for ever)', 1, 1000000, { when: when('mode', 'ENABLE', 'RETENTION') }),
            pick('unit', 'Unit', ['MONTHS', 'DAYS', 'WEEKS', 'YEARS'], { when: when('mode', 'ENABLE', 'RETENTION') })
        ], { after: 'T18' }),
        script('T20', 'Move a table to a filegroup or a partition scheme', 'P2', 'maintenance', 'Every index of the table is created again at the destination, WITH (DROP_EXISTING = ON).', [
            theTable(),
            pick('kind', 'To', ['FILEGROUP', 'PARTITION_SCHEME']),
            filegroup({ required: true, when: when('kind', 'FILEGROUP') }),
            from('schemeName', 'Partition scheme', 'partitionSchemes', { when: when('kind', 'PARTITION_SCHEME') }),
            theColumn({ label: 'Partitioning column', when: when('kind', 'PARTITION_SCHEME') })
        ], { after: 'T19' }),
        script('T21', 'Move an object to another schema', 'P2', 'schema', 'ALTER SCHEMA … TRANSFER.', [
            from('objectName', 'Object', 'objects'),
            from('schemaName', 'To the schema', 'schemas')
        ], { after: 'T8' }),
        report('T22', 'Constraints disabled or not trusted', 'P1', 'monitoring', 'The foreign keys and checks the optimizer ignores, because rows were not checked.'),
        script('T23', 'Check or suspend the constraints', 'P1', 'maintenance', 'WITH CHECK CHECK CONSTRAINT for the ones that are not trusted, or NOCHECK before a load.', [
            pick('mode', 'Action', [{ value: 'CHECK', label: 'CHECK (enable and trust)' }, { value: 'NOCHECK', label: 'NOCHECK (suspend)' }]),
            optionalTable
        ], { after: 'T22' }),
        report('T24', 'Identity columns and sequences near their limit', 'P1', 'monitoring', 'The last value against the largest one of the type.'),
        script('T25', 'Check or change an identity value', 'P2', 'maintenance', 'DBCC CHECKIDENT: NORESEED, RESEED, or a value.', [
            theTable(),
            pick('mode', 'Action', [{ value: 'NORESEED', label: 'NORESEED (only show)' }, { value: 'RESEED', label: 'RESEED (to the highest value)' }, { value: 'VALUE', label: 'RESEED to a value' }]),
            number('value', 'Value', -9007199254740991, 9007199254740991, { required: true, when: when('mode', 'VALUE') })
        ], { after: 'T24' }),
        report('T26', 'Synonyms, sequences and user types', 'P2', 'schema', 'What they stand for, and the synonyms whose object is not there.'),
        script('T27', 'Synonym', 'P2', 'schema', 'CREATE or DROP SYNONYM.', [
            pick('mode', 'Action', ['CREATE', 'DROP']),
            text('synonym', 'Synonym', { placeholder: 'dbo.Customers', required: true, variants: { by: 'mode', cases: { DROP: { type: 'select', source: 'synonyms' } } } }),
            text('target', 'Stands for', { placeholder: 'OtherDb.dbo.Customers', required: true, when: when('mode', 'CREATE') })
        ], { after: 'T26' }),
        script('T28', 'Sequence', 'P2', 'schema', 'CREATE, RESTART, CACHE or DROP SEQUENCE.', [
            pick('mode', 'Action', ['CREATE', 'RESTART', 'CACHE', 'DROP']),
            from('sequence', 'Sequence', 'sequences', { variants: { by: 'mode', cases: { CREATE: { type: 'text', source: undefined, placeholder: 'dbo.OrderNumber' } } } }),
            pick('dataType', 'Type', ['bigint', 'int', 'smallint', 'tinyint'], { when: when('mode', 'CREATE') }),
            number('start', 'Start with', -9007199254740991, 9007199254740991, { when: when('mode', 'CREATE', 'RESTART') }),
            number('increment', 'Increment', -2147483648, 2147483647, { value: '1', when: when('mode', 'CREATE') }),
            yesNo('cycle', 'Start again at the end', { when: when('mode', 'CREATE') }),
            number('cache', 'Cache (empty: none)', 0, 2147483647, { when: when('mode', 'CACHE') })
        ], { after: 'T27' }),
        script('T29', 'User type', 'P3', 'schema', 'CREATE TYPE, an alias or a table type, or DROP TYPE.', [
            pick('mode', 'Action', ['ALIAS', 'TABLE', 'DROP']),
            text('typeName', 'Type', { placeholder: 'dbo.OrderLines', required: true, variants: { by: 'mode', cases: { DROP: { type: 'select', source: 'userTypes' } } } }),
            text('baseType', 'Stands for', { placeholder: 'nvarchar(50)', required: true, when: when('mode', 'ALIAS') }),
            yesNo('nullable', 'Accepts NULL', { when: when('mode', 'ALIAS') }),
            area('columns', 'Columns (one per line)', { placeholder: 'Id int NOT NULL PRIMARY KEY\nQuantity int NOT NULL', required: true, rows: 3, when: when('mode', 'TABLE') })
        ], { after: 'T28' }),
        report('T30', 'Memory-optimized tables', 'P3', 'monitoring', 'Their memory, the chains of their hash indexes, the checkpoint files and the native modules.'),
        script('T31', 'Table options', 'P2', 'config', 'LOCK_ESCALATION, and the options of sp_tableoption.', [
            theTable(),
            pick('option', 'Option', ['LOCK_ESCALATION', 'large value types out of row', 'text in row', 'table lock on bulk load', 'vardecimal storage format']),
            pick('value', 'Value', ['ON', 'OFF'], { variants: { by: 'option', cases: { LOCK_ESCALATION: { options: ['AUTO', 'TABLE', 'DISABLE'], value: 'AUTO' } } } })
        ])
    ];

    const view = [
        script('V8', 'Refresh every view', 'P2', 'maintenance', 'sp_refreshview for each view that is not schema-bound.', [], { after: 'V6' }),
        report('V9', 'Indexed views', 'P2', 'monitoring', 'Their indexes, size, reads and writes, and the schema-bound views that could have one.'),
        script('V10', 'Index a view', 'P2', 'schema', 'CREATE UNIQUE CLUSTERED INDEX on a schema-bound view.', [
            from('objectName', 'View', 'views'),
            text('columns', 'Key columns', { placeholder: 'OrderDate, ProductId', required: true }),
            ident('indexName', 'Index', { placeholder: '(IXC_view)', required: false }),
            yesNo('compress', 'PAGE compression')
        ], { after: 'V9' }),
        script('V11', 'Script CREATE OR ALTER', 'P1', 'schema', 'The definition of the view, to change it and keep its permissions.', [from('objectName', 'View', 'views')], { after: 'V3' })
    ];

    const clr = when('mode', 'CREATE', 'REPLACE', 'TRUST');
    const module = [
        script('P24', 'Script CREATE OR ALTER', 'P1', 'schema', 'The definition of a procedure, function or trigger, to change it and keep its permissions.', [
            from('objectName', 'Module', 'programModules')
        ], { after: 'P4' }),
        script('P13', 'Database DDL trigger', 'P2', 'schema', 'The script of the trigger, ENABLE, DISABLE or DROP.', [
            from('ddlTrigger', 'Trigger', 'ddlTriggers'),
            pick('mode', 'Action', ['SCRIPT', 'ENABLE', 'DISABLE', 'DROP'])
        ], { after: 'P12' }),
        script('P14', 'Recompile, or clear the plans of a module', 'P1', 'maintenance', 'sp_recompile, or DBCC FREEPROCCACHE for the plans of this module only.', [
            from('objectName', 'Object', 'objects'),
            pick('mode', 'Action', ['RECOMPILE', 'CLEAR_PLAN'])
        ], { after: 'P7' }),
        report('P15', 'Execution statistics', 'P1', 'monitoring', 'CPU, duration and reads of the procedures, scalar functions and triggers in the cache.', { after: 'P1' }),
        script('P16', 'Refresh every module', 'P2', 'maintenance', 'sp_refreshsqlmodule for the views, functions, procedures and triggers that are not schema-bound.', [], { after: 'P7' }),
        script('P17', 'Enable or disable every trigger', 'P2', 'config', 'DISABLE or ENABLE TRIGGER ALL, of a table or of every table.', [
            pick('mode', 'Action', ['DISABLE', 'ENABLE']),
            optionalTable
        ], { after: 'P11' }),
        script('P20', 'Order of the triggers', 'P3', 'config', 'sp_settriggerorder: the first and the last trigger of an event.', [
            theTable(),
            from('triggerName', 'Trigger', 'tableTriggers', { dependsOn: 'tableName' }),
            pick('order', 'Order', ['First', 'Last', 'None']),
            pick('event', 'Event', ['INSERT', 'UPDATE', 'DELETE'])
        ], { after: 'P17' }),
        report('P18', 'Plan guides', 'P3', 'monitoring', 'The guides, their hints, and the ones that are not valid any more.'),
        script('P19', 'Plan guide', 'P3', 'config', 'sp_create_plan_guide, or ENABLE, DISABLE and DROP.', [
            pick('mode', 'Action', ['CREATE', 'ENABLE', 'DISABLE', 'DROP', 'ENABLE_ALL', 'DISABLE_ALL', 'DROP_ALL']),
            from('planGuide', 'Plan guide', 'planGuides', { when: when('mode', 'ENABLE', 'DISABLE', 'DROP') }),
            ident('guideName', 'Name', { when: when('mode', 'CREATE') }),
            pick('kind', 'Kind', ['SQL', 'OBJECT', 'TEMPLATE'], { when: when('mode', 'CREATE') }),
            area('statement', 'Statement', { required: true, rows: 3, when: when('mode', 'CREATE') }),
            from('moduleName', 'Module (OBJECT)', 'modules', { required: false, when: when('mode', 'CREATE') }),
            text('parameters', 'Parameters (SQL, TEMPLATE)', { placeholder: '@id int', when: when('mode', 'CREATE') }),
            text('hints', 'Hints', { placeholder: 'OPTION (MAXDOP 1)', when: when('mode', 'CREATE') })
        ], { after: 'P18' }),
        script('P21', 'Sign a module with a certificate', 'P3', 'security', 'The module gets a permission its callers do not have.', [
            pick('mode', 'Action', ['SIGN', 'SIGN_AGAIN', 'REMOVE']),
            from('objectName', 'Module', 'modules'),
            ident('certificate', 'Certificate', { value: 'ModuleSigning' }),
            text('permission', 'Permission', { value: 'VIEW SERVER STATE', required: true, when: when('mode', 'SIGN') }),
            pick('level', 'Permission on', ['SERVER', 'DATABASE'], { when: when('mode', 'SIGN') })
        ], instance),
        report('P22', 'CLR assemblies', 'P3', 'schema', 'The assemblies, their permission set, and the objects made of them.', instance),
        script('P23', 'CLR assembly', 'P3', 'schema', 'CREATE, ALTER, trust or DROP an assembly.', [
            pick('mode', 'Action', ['CREATE', 'REPLACE', 'PERMISSION_SET', 'TRUST', 'DROP']),
            ident('assemblyName', 'Name', { when: when('mode', 'CREATE') }),
            from('assembly', 'Assembly', 'assemblies', { when: when('mode', 'REPLACE', 'PERMISSION_SET', 'DROP') }),
            file('path', 'File', 'open', 'data', { Assemblies: ['dll'] }, null, { when: clr }),
            pick('permissionSet', 'Permission set', ['SAFE', 'EXTERNAL_ACCESS', 'UNSAFE'], { when: when('mode', 'CREATE', 'PERMISSION_SET') })
        ], { ...instance, after: 'P22' })
    ];

    const onlineOnly = ['NO', { value: 'YES', editions: [3, 5, 8] }];
    const memoryTable = from('tableName', 'Memory-optimized table', 'memoryTables');
    const index = [
        script('I13', 'New index', 'P1', 'schema', 'CREATE INDEX with its key, included columns, filter and options.', [
            theTable(),
            text('columns', 'Key columns', { placeholder: 'CustomerId, OrderDate DESC', required: true }),
            pick('kind', 'Kind', ['NONCLUSTERED', 'CLUSTERED']),
            text('include', 'Included columns', { placeholder: 'Total, Status', when: when('kind', 'NONCLUSTERED') }),
            yesNo('unique', 'Unique'),
            text('filter', 'Filter', { placeholder: 'Status = 1', when: when('kind', 'NONCLUSTERED') }),
            ident('newIndex', 'Name', { placeholder: '(IX_table_columns)', required: false }),
            pick('compression', 'Compression', ['NONE', 'ROW', 'PAGE']),
            number('fillFactor', 'Fill factor', 1, 100),
            pick('online', 'Online', onlineOnly),
            pick('resumable', 'Resumable', ['NO', { value: 'YES', minVersion: 15 }], { when: when('online', 'YES') }),
            filegroup()
        ], { after: 'I1' }),
        script('I14', 'New columnstore index', 'P1', 'schema', 'CREATE CLUSTERED or NONCLUSTERED COLUMNSTORE INDEX.', [
            theTable(),
            pick('kind', 'Kind', ['CLUSTERED', 'NONCLUSTERED']),
            text('columns', 'Columns', { placeholder: 'OrderDate, Total', required: true, when: when('kind', 'NONCLUSTERED') }),
            text('filter', 'Filter', { placeholder: 'Closed = 1', when: when('kind', 'NONCLUSTERED') }),
            text('order', 'Order', { placeholder: 'OrderDate (from SQL Server 2022)', when: when('kind', 'CLUSTERED') }),
            ident('newIndex', 'Name', { placeholder: '(CCI_table)', required: false }),
            yesNo('archive', 'Archive compression'),
            number('delay', 'Compression delay (minutes)', 0, 10080)
        ], { after: 'I13' }),
        report('I15', 'Columnstore quality', 'P1', 'monitoring', 'Row groups, their rows, the deleted ones, and why the groups are small.', { heavy: true }),
        script('I16', 'Reorganize a columnstore index', 'P2', 'maintenance', 'ALTER INDEX … REORGANIZE, with COMPRESS_ALL_ROW_GROUPS.', [
            theTable(),
            theIndex(),
            yesNo('compressAll', 'Compress the open row groups'),
            number('partition', 'Partition (empty: all)', 1, 15000)
        ], { after: 'I15' }),
        report('I17', 'Resumable index operations', 'P2', 'monitoring', 'What runs or is paused, and how far it went.'),
        script('I18', 'Pause, resume or abort an operation', 'P2', 'maintenance', 'ALTER INDEX … PAUSE, RESUME or ABORT.', [
            from('operation', 'Operation', 'resumableOperations'),
            pick('mode', 'Action', ['PAUSE', 'RESUME', 'ABORT']),
            number('minutes', 'Stop after (minutes)', 1, 10080, { when: when('mode', 'RESUME') }),
            number('maxdop', 'MAXDOP', 0, 64, { when: when('mode', 'RESUME') })
        ], { after: 'I17' }),
        script('I19', 'Index options', 'P2', 'config', 'ALTER INDEX … SET, the fill factor, or another name.', [
            theTable(),
            theIndex(),
            pick('option', 'Option', ['ALLOW_ROW_LOCKS', 'ALLOW_PAGE_LOCKS', { value: 'OPTIMIZE_FOR_SEQUENTIAL_KEY', minVersion: 15 }, 'STATISTICS_NORECOMPUTE', 'IGNORE_DUP_KEY', 'COMPRESSION_DELAY', 'FILLFACTOR', 'NAME']),
            pick('value', 'Value', ['ON', 'OFF'], {
                variants: {
                    by: 'option', cases: {
                        COMPRESSION_DELAY: { type: 'number', min: 0, max: 10080, step: 1, value: '0' },
                        FILLFACTOR: { type: 'number', min: 1, max: 100, step: 1, value: '90' },
                        NAME: { type: 'text', mask: 'identifier', required: true, value: '' }
                    }
                }
            })
        ], { after: 'I7' }),
        script('I20', 'Statistics', 'P2', 'schema', 'CREATE or DROP STATISTICS, and their automatic update.', [
            pick('mode', 'Action', ['CREATE', 'AUTO_UPDATE_OFF', 'AUTO_UPDATE_ON', 'DROP']),
            theTable(),
            from('statisticName', 'Statistic', 'statistics', { dependsOn: 'tableName', when: when('mode', 'AUTO_UPDATE_OFF', 'AUTO_UPDATE_ON', 'DROP') }),
            text('columns', 'Columns', { placeholder: 'Country, City', required: true, when: when('mode', 'CREATE') }),
            text('filter', 'Filter', { placeholder: "Country = 'FR'", when: when('mode', 'CREATE') }),
            ident('newStatistic', 'Name', { placeholder: '(ST_table_columns)', required: false, when: when('mode', 'CREATE') }),
            pick('scan', 'Scan', ['FULLSCAN', 'DEFAULT'], { when: when('mode', 'CREATE') }),
            yesNo('incremental', 'By partition', { when: when('mode', 'CREATE') }),
            yesNo('norecompute', 'Never update by itself', { when: when('mode', 'CREATE') })
        ]),
        script('I21', 'Full-text: population, columns, catalog', 'P2', 'maintenance', 'Starts or stops a population, adds or drops a column, maintains a catalog.', [
            pick('mode', 'Action', ['START_FULL', 'START_INCREMENTAL', 'START_UPDATE', 'STOP', 'PAUSE', 'RESUME', 'ADD_COLUMN', 'DROP_COLUMN', 'TRACKING', 'CATALOG_REORGANIZE', 'CATALOG_REBUILD', 'CATALOG_DEFAULT', 'CATALOG_DROP']),
            theTable({ when: when('mode', 'START_FULL', 'START_INCREMENTAL', 'START_UPDATE', 'STOP', 'PAUSE', 'RESUME', 'ADD_COLUMN', 'DROP_COLUMN', 'TRACKING') }),
            theColumn({ when: when('mode', 'ADD_COLUMN', 'DROP_COLUMN') }),
            from('typeColumn', 'Column with the file extension', 'columns', { dependsOn: 'tableName', required: false, when: when('mode', 'ADD_COLUMN') }),
            number('language', 'Language (LCID)', 0, 65535, { placeholder: '1033, 1036', when: when('mode', 'ADD_COLUMN') }),
            pick('tracking', 'Change tracking', ['AUTO', 'MANUAL', 'OFF'], { when: when('mode', 'TRACKING') }),
            from('catalog', 'Catalog', 'fullTextCatalogs', { when: when('mode', 'CATALOG_REORGANIZE', 'CATALOG_REBUILD', 'CATALOG_DEFAULT', 'CATALOG_DROP') })
        ], { after: 'I12' }),
        script('I22', 'Full-text stoplist', 'P3', 'config', 'CREATE FULLTEXT STOPLIST, its words, and the index that uses it.', [
            pick('mode', 'Action', ['CREATE', 'ADD_WORD', 'DROP_WORD', 'USE', 'USE_SYSTEM', 'USE_NONE', 'DROP']),
            ident('stoplist', 'Stoplist', { when: when('mode', 'CREATE', 'ADD_WORD', 'DROP_WORD', 'USE', 'DROP') }),
            theTable({ when: when('mode', 'USE', 'USE_SYSTEM', 'USE_NONE') }),
            text('word', 'Word', { required: true, when: when('mode', 'ADD_WORD', 'DROP_WORD') }),
            number('language', 'Language (LCID)', 0, 65535, { value: '1033', when: when('mode', 'ADD_WORD', 'DROP_WORD') })
        ], { after: 'I21' }),
        script('I23', 'XML index', 'P3', 'schema', 'CREATE PRIMARY XML INDEX, or a secondary one for PATH, VALUE or PROPERTY.', [
            theTable(),
            theColumn({ label: 'XML column' }),
            pick('kind', 'Kind', ['PRIMARY', 'PATH', 'VALUE', 'PROPERTY']),
            ident('newIndex', 'Name', { placeholder: '(PXML_table_column)', required: false }),
            ident('primaryIndex', 'Primary XML index', { placeholder: '(PXML_table_column)', required: false, when: when('kind', 'PATH', 'VALUE', 'PROPERTY') })
        ]),
        script('I24', 'Spatial index', 'P3', 'schema', 'CREATE SPATIAL INDEX on a geography or geometry column.', [
            theTable(),
            theColumn({ label: 'Spatial column' }),
            pick('kind', 'Type of the column', ['geography', 'geometry']),
            text('box', 'Bounds (xmin, ymin, xmax, ymax)', { placeholder: '0, 0, 500, 500', required: true, when: when('kind', 'geometry') }),
            ident('newIndex', 'Name', { placeholder: '(SPX_table_column)', required: false })
        ]),
        script('I25', 'Index of a memory-optimized table', 'P3', 'schema', 'A hash or range index, and the buckets of a hash index.', [
            memoryTable,
            pick('mode', 'Action', ['ADD_HASH', 'BUCKETS', 'ADD_RANGE', 'DROP']),
            ident('newIndex', 'Name', { when: when('mode', 'ADD_HASH', 'ADD_RANGE') }),
            theIndex({ when: when('mode', 'BUCKETS', 'DROP') }),
            text('columns', 'Columns', { placeholder: 'CustomerId', required: true, when: when('mode', 'ADD_HASH', 'ADD_RANGE') }),
            number('buckets', 'Buckets', 1, 1073741824, { value: '1048576', required: true, when: when('mode', 'ADD_HASH', 'BUCKETS') })
        ])
    ];

    const certificate = more => from('certificate', 'Certificate', 'certificates', more);
    const keyFolder = more => file('folder', 'Folder on the server', 'folder', 'backup', null, null, more);
    const principal = more => from('principal', 'User or role', 'databasePrincipals', more);
    const security = [
        script('SEC21', 'Transparent data encryption', 'P1', 'security', 'Master key, certificate and its backup, encryption key, ENCRYPTION ON; suspend, resume, new key or certificate, back to clear text.', [
            pick('mode', 'Action', ['ENABLE', { value: 'SUSPEND', minVersion: 15 }, { value: 'RESUME', minVersion: 15 }, 'NEW_KEY', 'NEW_CERTIFICATE', 'DISABLE']),
            ident('certificate', 'Certificate', { value: 'TDE_certificate', when: when('mode', 'ENABLE', 'NEW_CERTIFICATE') }),
            keyFolder({ label: 'Folder of its backup', when: when('mode', 'ENABLE', 'NEW_CERTIFICATE') }),
            pick('algorithm', 'Algorithm', ['AES_256', 'AES_192', 'AES_128'], { when: when('mode', 'ENABLE', 'NEW_KEY') })
        ], { ...instance, after: 'SEC18' }),
        report('SEC22', 'Certificates, keys and credentials', 'P1', 'security', 'Their expiry and their last backup, on the server and in the database.', { ...instance, after: 'SEC21' }),
        script('SEC23', 'Certificate', 'P1', 'security', 'CREATE, BACKUP, create from a backup, or DROP, in the selected database (master for the TDE).', [
            pick('mode', 'Action', ['CREATE', 'BACKUP', { value: 'RESTORE', label: 'CREATE from a backup' }, 'DROP']),
            certificate({ variants: { by: 'mode', cases: { CREATE: { type: 'text', source: undefined }, RESTORE: { type: 'text', source: undefined } } } }),
            text('subject', 'Subject', { placeholder: '(its name)', when: when('mode', 'CREATE') }),
            text('expiry', 'Expires', { placeholder: 'yyyymmdd (20991231)', when: when('mode', 'CREATE') }),
            keyFolder({ when: when('mode', 'BACKUP', 'RESTORE') })
        ], { ...instance, after: 'SEC22' }),
        script('SEC24', 'Master key', 'P1', 'security', 'CREATE, BACKUP, open it after a restore on another server, REGENERATE; backup of the service master key.', [
            pick('mode', 'Action', ['CREATE', 'BACKUP', { value: 'OPEN', label: 'OPEN (after a restore elsewhere)' }, 'REGENERATE', 'BACKUP_SERVICE_KEY']),
            keyFolder({ when: when('mode', 'BACKUP', 'BACKUP_SERVICE_KEY') })
        ], { ...instance, after: 'SEC23' }),
        script('SEC25', 'Transfer the logins to another server', 'P1', 'security', 'CREATE LOGIN with the same SID and the hash of the password, the server roles and the permissions.', [
            from('loginName', 'Login', 'logins', { required: false, emptyLabel: '(every login)' })
        ], { ...instance, after: 'SEC4' }),
        script('SEC26', 'Script the permissions of a user', 'P1', 'security', 'The roles and permissions of a user or a role, for itself or for another one.', [
            principal(),
            ident('newUser', 'For another user', { placeholder: '(the same)', required: false })
        ], { after: 'SEC10' }),
        report('SEC34', 'Server permissions', 'P2', 'security', 'What was granted or denied on the server, the logins and the endpoints.', { ...instance, serverLevel: true, after: 'SEC11' }),
        report('SEC44', 'Security check', 'P1', 'security', 'Weak passwords, sysadmin members, databases and options that open the server.', { ...instance, serverLevel: true, after: 'SEC1' }),
        report('SEC27', 'Audits', 'P2', 'security', 'The audits, their state, and what they write.', instance),
        script('SEC28', 'Create an audit', 'P2', 'security', 'CREATE SERVER AUDIT to files or to a log of Windows, and STATE = ON.', [
            ident('auditName', 'Name'),
            pick('destination', 'Written to', ['FILE', 'APPLICATION_LOG', 'SECURITY_LOG']),
            file('folder', 'Folder', 'folder', 'backup', null, null, { when: when('destination', 'FILE') }),
            number('maxSizeMb', 'File size (MB)', 2, 2097151, { value: '100', when: when('destination', 'FILE') }),
            number('files', 'Files kept', 1, 2147483647, { value: '10', when: when('destination', 'FILE') }),
            pick('onFailure', 'When it cannot be written', ['CONTINUE', 'FAIL_OPERATION', 'SHUTDOWN']),
            text('filter', 'Filter', { placeholder: "server_principal_name <> 'monitor'" })
        ], { ...instance, after: 'SEC27' }),
        script('SEC29', 'Audit specification', 'P2', 'security', 'What an audit writes: groups of actions, or the actions on an object of the database.', [
            pick('level', 'Of', ['SERVER', 'DATABASE']),
            from('audit', 'Audit', 'serverAudits'),
            ident('specification', 'Name'),
            area('actions', 'What is written (one per line)', {
                required: true, rows: 4, value: 'FAILED_LOGIN_GROUP\nSERVER_ROLE_MEMBER_CHANGE_GROUP\nAUDIT_CHANGE_GROUP',
                variants: { by: 'level', cases: { DATABASE: { value: 'DATABASE_PERMISSION_CHANGE_GROUP\nSCHEMA_OBJECT_CHANGE_GROUP', placeholder: 'SELECT, UPDATE ON dbo.Orders BY public' } } }
            })
        ], { ...instance, after: 'SEC28' }),
        script('SEC30', 'Start, stop or drop an audit', 'P2', 'security', 'ALTER … WITH (STATE = …), or DROP, for an audit or a specification.', [
            pick('kind', 'Kind', ['AUDIT', 'SERVER_SPECIFICATION', 'DATABASE_SPECIFICATION']),
            from('name', 'Name', 'serverAudits', { variants: { by: 'kind', cases: { SERVER_SPECIFICATION: { source: 'serverAuditSpecifications' }, DATABASE_SPECIFICATION: { source: 'databaseAuditSpecifications' } } } }),
            pick('mode', 'Action', ['ENABLE', 'DISABLE', 'DROP'])
        ], { ...instance, after: 'SEC29' }),
        report('SEC31', 'Read an audit', 'P2', 'security', 'The last events of the files of an audit.', {
            ...instance, serverLevel: true, heavy: true, after: 'SEC30',
            params: [from('audit', 'Audit', 'serverAudits'), number('hours', 'Last hours', 1, 87600, { value: '24' }), number('top', 'Rows', 1, 5000, { value: '200' }), text('search', 'Containing', { placeholder: '(any text)' })]
        }),
        script('SEC32', 'Change a user', 'P2', 'security', 'ALTER USER: default schema, name, login, password of a contained user.', [
            from('userName', 'User', 'databaseUsers'),
            pick('option', 'Change', ['DEFAULT_SCHEMA', 'NAME', 'LOGIN', { value: 'PASSWORD', label: 'PASSWORD (contained user)' }]),
            from('value', 'Value', 'schemas', { when: when('option', 'DEFAULT_SCHEMA', 'NAME', 'LOGIN'), variants: { by: 'option', cases: { NAME: { type: 'text', source: undefined, mask: 'identifier' }, LOGIN: { source: 'logins' } } } })
        ], { after: 'SEC8' }),
        script('SEC33', 'Server role', 'P2', 'security', 'CREATE or DROP a server role, and its permissions.', [
            pick('mode', 'Action', ['CREATE', 'GRANT', 'REVOKE', 'DROP']),
            from('roleName', 'Role', 'customServerRoles', { variants: { by: 'mode', cases: { CREATE: { type: 'text', source: undefined, mask: 'identifier' } } } }),
            from('permission', 'Permission', 'serverPermissions', { value: 'VIEW SERVER STATE', when: when('mode', 'GRANT', 'REVOKE') })
        ], { ...instance, after: 'SEC12' }),
        script('SEC35', 'Schema', 'P2', 'security', 'CREATE SCHEMA, its owner, or DROP.', [
            pick('mode', 'Action', ['CREATE', 'OWNER', 'DROP']),
            from('schemaName', 'Schema', 'schemas', { variants: { by: 'mode', cases: { CREATE: { type: 'text', source: undefined, mask: 'identifier' } } } }),
            from('owner', 'Owner', 'databasePrincipals', { required: false, emptyLabel: '(dbo)', when: when('mode', 'CREATE', 'OWNER') })
        ]),
        script('SEC41', 'Application role', 'P3', 'security', 'CREATE, new password, or DROP APPLICATION ROLE.', [
            pick('mode', 'Action', ['CREATE', 'PASSWORD', 'DROP']),
            from('roleName', 'Role', 'applicationRoles', { variants: { by: 'mode', cases: { CREATE: { type: 'text', source: undefined, mask: 'identifier' } } } }),
            from('defaultSchema', 'Default schema', 'schemas', { required: false, emptyLabel: '(dbo)', when: when('mode', 'CREATE') })
        ]),
        report('SEC36', 'Row-level security and masking', 'P2', 'security', 'The policies and their predicates, the masked columns, and who sees through.'),
        script('SEC37', 'Row-level security', 'P2', 'security', 'The function and the policy that show each user the rows of theirs; the state of a policy.', [
            pick('mode', 'Action', ['CREATE', 'ENABLE', 'DISABLE', 'DROP']),
            theTable({ when: when('mode', 'CREATE') }),
            theColumn({ when: when('mode', 'CREATE') }),
            pick('compare', 'The column holds', [{ value: 'USER_NAME', label: 'the name of the user' }, { value: 'SESSION_CONTEXT', label: 'a key of the session' }], { when: when('mode', 'CREATE') }),
            text('key', 'Key of the session', { value: 'Tenant', when: when('compare', 'SESSION_CONTEXT') }),
            yesNo('owners', 'db_owner sees every row', { when: when('mode', 'CREATE') }),
            yesNo('block', 'Refuse the writes of other rows', { value: 'YES', when: when('mode', 'CREATE') }),
            from('policy', 'Policy', 'securityPolicies', { when: when('mode', 'ENABLE', 'DISABLE', 'DROP') })
        ], { after: 'SEC36' }),
        script('SEC38', 'Dynamic data masking', 'P2', 'security', 'ADD or DROP the mask of a column, GRANT or REVOKE UNMASK.', [
            pick('mode', 'Action', ['ADD', 'DROP', 'GRANT_UNMASK', 'REVOKE_UNMASK']),
            theTable({ when: when('mode', 'ADD', 'DROP') }),
            theColumn({ when: when('mode', 'ADD', 'DROP') }),
            pick('mask', 'Mask', ['DEFAULT', 'EMAIL', 'PARTIAL', { value: 'RANDOM', label: 'RANDOM (numbers)' }], { when: when('mode', 'ADD') }),
            number('first', 'First characters shown, or lowest number', 0, 4000, { value: '1', when: when('mask', 'PARTIAL', 'RANDOM') }),
            number('last', 'Last characters shown, or highest number', 0, 4000, { value: '1', when: when('mask', 'PARTIAL', 'RANDOM') }),
            principal({ when: when('mode', 'GRANT_UNMASK', 'REVOKE_UNMASK') })
        ], { after: 'SEC37' }),
        report('SEC39', 'Always Encrypted', 'P3', 'security', 'The encrypted columns, their keys, and where the master keys are.'),
        script('SEC40', 'Always Encrypted keys', 'P3', 'security', 'CREATE or DROP the column master key and the column encryption key.', [
            pick('mode', 'Action', ['MASTER_KEY', 'COLUMN_KEY', 'DROP_COLUMN_KEY', 'DROP_MASTER_KEY']),
            ident('name', 'Name'),
            pick('store', 'Store', ['MSSQL_CERTIFICATE_STORE', 'AZURE_KEY_VAULT', 'MSSQL_CNG_STORE', 'MSSQL_CSP_PROVIDER'], { when: when('mode', 'MASTER_KEY') }),
            text('keyPath', 'Path of the key', { placeholder: 'CurrentUser/My/<thumbprint>', required: true, when: when('mode', 'MASTER_KEY') }),
            from('masterKey', 'Column master key', 'columnMasterKeys', { when: when('mode', 'COLUMN_KEY') }),
            text('encryptedValue', 'Encrypted value', { placeholder: '0x... (from PowerShell)', when: when('mode', 'COLUMN_KEY') })
        ], { after: 'SEC39' }),
        script('SEC42', 'Credential', 'P2', 'security', 'CREATE, ALTER or DROP a credential of the database or of the server.', [
            pick('level', 'Of', ['DATABASE', { value: 'SERVER', notOnAzureSql: true }]),
            pick('mode', 'Action', ['CREATE', 'ALTER', 'DROP']),
            ident('name', 'Name', { placeholder: 'https://account.blob.core.windows.net/container' }),
            text('identity', 'Identity', { value: 'SHARED ACCESS SIGNATURE', required: true, when: when('mode', 'CREATE', 'ALTER') })
        ]),
        script('SEC43', 'Symmetric or asymmetric key', 'P3', 'security', 'CREATE or DROP a key of the database, for EncryptByKey.', [
            pick('kind', 'Kind', ['SYMMETRIC', 'ASYMMETRIC']),
            pick('mode', 'Action', ['CREATE', 'DROP']),
            ident('name', 'Name'),
            pick('algorithm', 'Algorithm', ['AES_256', 'AES_192', 'AES_128'], { when: when('kind', 'SYMMETRIC') }),
            certificate({ label: 'Certificate that protects it', required: false, when: when('kind', 'SYMMETRIC') }),
            pick('rsa', 'Size', ['RSA_2048', 'RSA_3072', 'RSA_4096'], { when: when('kind', 'ASYMMETRIC') })
        ])
    ];

    const threshold = number('changedPct', 'Changed rows (%)', 0, 100, { value: '10' });
    const maintenance = [
        report('M12', 'Transaction log', 'P1', 'monitoring', 'Why the logs cannot be reused, their use, the parts (VLF) of the log and the oldest transaction.', { ...instance }),
        script('M13', 'Reduce the parts of the log (VLF)', 'P2', 'maintenance', 'Shrinks the log, then grows it in large steps to the size wanted.', [
            number('sizeMb', 'Size (MB, empty: the same)', 1, 2097152),
            number('growthMb', 'Growth (MB)', 1, 2097152, { value: '64' })
        ], { ...instance, after: 'M12' }),
        report('M14', 'Damaged pages and last CHECKDB', 'P1', 'monitoring', 'msdb.dbo.suspect_pages, and the last CHECKDB without an error of each database.', { ...instance, serverLevel: true }),
        report('M15', 'Progress of the operations', 'P1', 'monitoring', 'Backups, restores, DBCC, index operations and rollbacks: how far, and how long is left.', { serverLevel: true }),
        report('M16', 'Stale statistics', 'P1', 'monitoring', 'The statistics whose rows changed since they were updated.', { params: [threshold], after: 'M3' }),
        script('M17', 'Update the stale statistics', 'P1', 'maintenance', 'UPDATE STATISTICS for the ones above a threshold only.', [threshold, pick('scan', 'Scan', ['FULLSCAN', 'RESAMPLE', 'DEFAULT'])], { after: 'M16' }),
        report('M18', 'Row versions', 'P2', 'monitoring', 'The version store of tempdb, the one of the databases with accelerated recovery, and who keeps them.', { ...instance, serverLevel: true }),
        script('M19', 'Clean the versions or the free space', 'P3', 'maintenance', 'sp_persistent_version_cleanup, or sp_clean_db_free_space.', [
            pick('mode', 'Action', [{ value: 'GHOSTS', label: 'Deleted rows (free space)' }, { value: 'VERSIONS', label: 'Persistent versions (ADR)', minVersion: 15 }])
        ], { ...instance, after: 'M18' }),
        script('M20', 'Partial checks', 'P2', 'maintenance', 'CHECKALLOC, CHECKCATALOG, CHECKFILEGROUP or CHECKCONSTRAINTS.', [
            pick('check', 'Check', ['ALLOC', 'CATALOG', 'FILEGROUP', 'CONSTRAINTS']),
            filegroup({ emptyLabel: '(PRIMARY)', when: when('check', 'FILEGROUP') }),
            theTable({ required: false, emptyLabel: '(every table)', when: when('check', 'CONSTRAINTS') })
        ], { after: 'M5' }),
        script('M21', 'Clean a table or the caches', 'P3', 'maintenance', 'CLEANTABLE, CHECKPOINT, DROPCLEANBUFFERS, FREESYSTEMCACHE.', [
            pick('mode', 'Action', ['CLEANTABLE', 'CHECKPOINT', { value: 'DROP_BUFFERS', notOnAzureSql: true }, { value: 'SYSTEM_CACHE', notOnAzureSql: true }]),
            theTable({ when: when('mode', 'CLEANTABLE') })
        ]),
        script('M22', 'Rebuild the heaps', 'P2', 'maintenance', 'ALTER TABLE … REBUILD, for the tables without a clustered index.', [
            theTable({ required: false, emptyLabel: '(every heap)' }),
            number('maxdop', 'MAXDOP', 0, 64)
        ], { after: 'M2' })
    ];

    return { server, database, availability, table, view, module, index, security, maintenance };
}());

// Allow unit tests to require() this file; in the webview `module` is undefined.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { MANAGEMENT_ACTIONS, MANAGEMENT_CURRENT, MANAGEMENT_SERVER_LISTS };
}
