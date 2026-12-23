'use strict';

const { literal, text, required, integer, optionalInteger, choice, warning, databaseName, fromMaster, requiredNames, lines, splitObjectName } = require('./kit');
const { section } = require('../reportHelpers');

// === Log shipping and replication ===========================================

const EVERY_DAY = '@freq_type = 4, @freq_interval = 1, @freq_subday_type = 4';

// A schedule of its own for a job the log shipping procedures create without one.
function schedule(jobVariable, name, minutes) {
    return `EXEC msdb.dbo.sp_add_jobschedule @job_id = ${jobVariable}, @name = ${literal(name)}, @enabled = 1, ${EVERY_DAY}, @freq_subday_interval = ${minutes};\nEXEC msdb.dbo.sp_update_job @job_id = ${jobVariable}, @enabled = 1;`;
}

const scripts = {
    HA18: {
        scope: 'named',
        build(p, database) {
            const name = required(database, 'Database');
            const minutes = optionalInteger(p.minutes, 'Back up every', 1, 1440) || 15;
            const retention = (optionalInteger(p.retention, 'Keep the files', 1, 8760) || 72) * 60;
            const threshold = optionalInteger(p.threshold, 'Alert', 1, 10080) || 60;
            const secondary = required(p.secondary, 'Secondary server');
            return fromMaster(lines(
                '-- Run on the primary. The Agent runs the backups: the account of the service writes in the folder.',
                `ALTER DATABASE ${databaseName(name)} SET RECOVERY FULL;`,
                'DECLARE @backup_job uniqueidentifier, @primary_id uniqueidentifier;',
                `EXEC master.dbo.sp_add_log_shipping_primary_database @database = ${literal(name)}, @backup_directory = ${literal(required(p.directory, 'Backup folder'))}, @backup_share = ${literal(required(p.share, 'Shared folder'))}, @backup_job_name = ${literal(`LSBackup_${name}`)}, @backup_retention_period = ${retention}, @backup_threshold = ${threshold}, @threshold_alert_enabled = 1, @history_retention_period = 5760, @backup_job_id = @backup_job OUTPUT, @primary_id = @primary_id OUTPUT;`,
                schedule('@backup_job', `LSBackupSchedule_${name}`, minutes),
                `EXEC master.dbo.sp_add_log_shipping_primary_secondary @primary_database = ${literal(name)}, @secondary_server = ${literal(secondary)}, @secondary_database = ${literal(text(p.secondaryDatabase) || name)};`,
                '-- Then restore a full backup WITH NORECOVERY on the secondary, and configure it there.'
            ));
        }
    },
    HA19: {
        scope: 'server',
        build(p) {
            const primary = required(p.primary, 'Primary server');
            const database = required(p.primaryDatabase, 'Primary database');
            const secondary = text(p.secondaryDatabase) || database;
            const minutes = optionalInteger(p.minutes, 'Copy and restore every', 1, 1440) || 15;
            const threshold = optionalInteger(p.threshold, 'Alert', 1, 10080) || 45;
            const standby = choice(p.restoreMode, 'Between two restores', ['NORECOVERY', 'STANDBY'], 'NORECOVERY') === 'STANDBY';
            return fromMaster(lines(
                `-- Run on the secondary, once a full backup of ${database.replace(/[\r\n]/g, ' ')} is restored WITH NORECOVERY there.`,
                'DECLARE @copy_job uniqueidentifier, @restore_job uniqueidentifier, @secondary_id uniqueidentifier;',
                `EXEC master.dbo.sp_add_log_shipping_secondary_primary @primary_server = ${literal(primary)}, @primary_database = ${literal(database)}, @backup_source_directory = ${literal(required(p.share, 'Folder of the backups'))}, @backup_destination_directory = ${literal(required(p.directory, 'Folder of the copies'))}, @copy_job_name = ${literal(`LSCopy_${primary}_${database}`)}, @restore_job_name = ${literal(`LSRestore_${primary}_${database}`)}, @file_retention_period = 4320, @copy_job_id = @copy_job OUTPUT, @restore_job_id = @restore_job OUTPUT, @secondary_id = @secondary_id OUTPUT;`,
                schedule('@copy_job', `LSCopySchedule_${database}`, minutes),
                schedule('@restore_job', `LSRestoreSchedule_${database}`, minutes),
                `EXEC master.dbo.sp_add_log_shipping_secondary_database @secondary_database = ${literal(secondary)}, @primary_server = ${literal(primary)}, @primary_database = ${literal(database)}, @restore_delay = 0, @restore_all = 1, @restore_mode = ${standby ? 1 : 0}, @disconnect_users = ${standby ? 1 : 0}, @restore_threshold = ${threshold}, @threshold_alert_enabled = 1, @history_retention_period = 5760;`
            ));
        }
    },
    HA20: {
        scope: 'named',
        build(p, database) {
            const name = literal(required(database, 'Database'));
            const threshold = () => integer(p.threshold, 'Alert', 1, 10080);
            switch (choice(p.mode, 'Action', ['PRIMARY_THRESHOLD', 'SECONDARY_THRESHOLD', 'REMOVE_SECONDARY', 'REMOVE_PRIMARY'], 'PRIMARY_THRESHOLD')) {
                case 'PRIMARY_THRESHOLD': return fromMaster(`EXEC master.dbo.sp_change_log_shipping_primary_database @database = ${name}, @backup_threshold = ${threshold()}, @threshold_alert_enabled = 1;`);
                case 'SECONDARY_THRESHOLD': return fromMaster(`EXEC master.dbo.sp_change_log_shipping_secondary_database @secondary_database = ${name}, @restore_threshold = ${threshold()}, @threshold_alert_enabled = 1;`);
                case 'REMOVE_SECONDARY': return fromMaster(warning('the copy and restore jobs are deleted; the database stays in the state of its last restore.', `EXEC master.dbo.sp_delete_log_shipping_secondary_database @secondary_database = ${name};`));
                default: return fromMaster(warning('the backup job and its history are deleted.', lines(
                    `EXEC master.dbo.sp_delete_log_shipping_primary_secondary @primary_database = ${name}, @secondary_server = ${literal(required(p.secondary, 'Secondary server'))}, @secondary_database = ${literal(text(p.secondaryDatabase) || text(database))};`,
                    `EXEC master.dbo.sp_delete_log_shipping_primary_database @database = ${name};`)));
            }
        }
    },
    HA22: {
        scope: 'server',
        build(p) {
            const distribution = literal(required(p.distributionDatabase, 'Distribution database'));
            if (choice(p.mode, 'Action', ['CONFIGURE', 'REMOVE'], 'CONFIGURE') === 'REMOVE') {
                return fromMaster(warning('removes the replication from the server: drop the publications and their subscriptions first.', lines(
                    'DECLARE @server sysname = CAST(SERVERPROPERTY(\'ServerName\') AS sysname);',
                    'EXEC master.dbo.sp_dropdistpublisher @publisher = @server, @no_checks = 0;',
                    `EXEC master.dbo.sp_dropdistributiondb @database = ${distribution};`,
                    'EXEC master.dbo.sp_dropdistributor @no_checks = 0;')));
            }
            return fromMaster(lines(
                '-- The Agent must be running, and @@SERVERNAME must be the real name of the server.',
                'DECLARE @server sysname = CAST(SERVERPROPERTY(\'ServerName\') AS sysname);',
                'EXEC master.dbo.sp_adddistributor @distributor = @server, @password = N\'<password>\';',
                `EXEC master.dbo.sp_adddistributiondb @database = ${distribution}, @security_mode = 1;`,
                `EXEC master.dbo.sp_adddistpublisher @publisher = @server, @distribution_db = ${distribution}, @security_mode = 1, @working_directory = ${literal(required(p.directory, 'Snapshot folder'))};`
            ));
        }
    },
    HA23: {
        scope: 'database',
        build(p, database) {
            const publication = literal(required(p.publication, 'Publication'));
            const db = literal(required(database, 'Database'));
            if (choice(p.mode, 'Action', ['CREATE', 'DROP'], 'CREATE') === 'DROP') {
                return warning('the subscriptions of the publication are dropped with it; the tables of the subscribers stay.', lines(
                    `EXEC sp_dropsubscription @publication = ${publication}, @article = N'all', @subscriber = N'all';`,
                    `EXEC sp_droppublication @publication = ${publication};`));
            }
            const snapshot = choice(p.kind, 'Kind', ['TRANSACTIONAL', 'SNAPSHOT'], 'TRANSACTIONAL') === 'SNAPSHOT';
            const articles = requiredNames(p.tables, 'Tables').map(raw => {
                const { schema, name } = splitObjectName(raw, 'Table');
                return `EXEC sp_addarticle @publication = ${publication}, @article = ${literal(name)}, @source_owner = ${literal(schema)}, @source_object = ${literal(name)}, @type = N'logbased', @destination_owner = ${literal(schema)};`;
            });
            return lines(
                '-- The server must be a distributor (or have one); a transactional article needs a primary key.',
                `EXEC sp_replicationdboption @dbname = ${db}, @optname = N'publish', @value = N'true';`,
                'GO',
                `EXEC sp_addpublication @publication = ${publication}, @sync_method = N'${snapshot ? 'native' : 'concurrent'}', @repl_freq = N'${snapshot ? 'snapshot' : 'continuous'}', @status = N'active', @allow_push = N'true', @independent_agent = N'true', @immediate_sync = N'false', @retention = 0;`,
                `EXEC sp_addpublication_snapshot @publication = ${publication}, @publisher_security_mode = 1;`,
                articles,
                `-- Once a subscription is there: EXEC sp_startpublication_snapshot @publication = ${publication};`
            );
        }
    },
    HA24: {
        scope: 'database',
        build(p, database) {
            const publication = literal(required(p.publication, 'Publication'));
            const subscriber = literal(required(p.subscriber, 'Subscriber'));
            const target = literal(text(p.subscriberDatabase) || required(database, 'Database'));
            if (choice(p.mode, 'Action', ['CREATE', 'DROP'], 'CREATE') === 'DROP') {
                return warning('the tables of the subscriber stay.', `EXEC sp_dropsubscription @publication = ${publication}, @subscriber = ${subscriber}, @destination_db = ${target}, @article = N'all';`);
            }
            const none = choice(p.sync, 'First load', ['AUTOMATIC', 'NONE'], 'AUTOMATIC') === 'NONE';
            return lines(
                '-- Run on the publisher. The database exists on the subscriber.',
                `EXEC sp_addsubscription @publication = ${publication}, @subscriber = ${subscriber}, @destination_db = ${target}, @subscription_type = N'Push', @sync_type = N'${none ? 'replication support only' : 'automatic'}', @article = N'all', @update_mode = N'read only';`,
                `EXEC sp_addpushsubscription_agent @publication = ${publication}, @subscriber = ${subscriber}, @subscriber_db = ${target}, @subscriber_security_mode = 1, @frequency_type = 64;`,
                !none && `EXEC sp_startpublication_snapshot @publication = ${publication};`
            );
        }
    }
};

// === Replication report =====================================================

const ROLES_SQL = `SELECT name, is_publisher, is_subscriber, is_distributor FROM sys.servers
WHERE is_publisher = 1 OR is_subscriber = 1 OR is_distributor = 1 ORDER BY name`;
const DATABASES_SQL = `SELECT name, is_published, is_merge_published, is_subscribed, is_distributor FROM sys.databases
WHERE is_published = 1 OR is_merge_published = 1 OR is_subscribed = 1 OR is_distributor = 1 ORDER BY name`;
const PUBLICATIONS_SQL = `SELECT DB_NAME() AS database_name, p.name AS publication, a.name AS article,
       OBJECT_SCHEMA_NAME(a.objid) + '.' + OBJECT_NAME(a.objid) AS source_object, s.srvname AS subscriber, s.dest_db AS subscriber_database,
       CASE s.status WHEN 0 THEN 'inactive' WHEN 1 THEN 'subscribed' WHEN 2 THEN 'active' END AS status
FROM dbo.syspublications p
JOIN dbo.sysarticles a ON a.pubid = p.pubid
LEFT JOIN dbo.syssubscriptions s ON s.artid = a.artid AND s.srvname <> ''
ORDER BY p.name, a.name`;
const ERRORS_SQL = 'SELECT TOP (50) CONVERT(varchar(19), time, 120) AS time, source_name, error_code, CAST(error_text AS nvarchar(1000)) AS error_text FROM dbo.MSrepl_errors ORDER BY time DESC';

const reports = {
    HA21: {
        scope: 'server',
        instance: true,
        async run(source) {
            const servers = await source.rows(null, ROLES_SQL);
            const databases = await source.rows(null, DATABASES_SQL);
            const publications = [];
            const errors = [];
            const notes = [];
            const each = async (list, sql, into) => {
                for (const { name } of list) {
                    try { into.push(...await source.rows(name, sql)); } catch (error) { notes.push(`${name}: ${String(error.message).split('\n')[0]}`); }
                }
            };
            await each(databases.filter(row => row.is_published), PUBLICATIONS_SQL, publications);
            await each(databases.filter(row => row.is_distributor), ERRORS_SQL, errors);
            return {
                sections: [
                    section('Servers', ['name', 'is_publisher', 'is_subscriber', 'is_distributor'], servers),
                    section('Databases', ['name', 'is_published', 'is_merge_published', 'is_subscribed', 'is_distributor'], databases),
                    section('Publications', ['database_name', 'publication', 'article', 'source_object', 'subscriber', 'subscriber_database', 'status'], publications),
                    section('Last errors of the distributor', ['time', 'source_name', 'error_code', 'error_text'], errors)
                ],
                sql: `${ROLES_SQL};\n\n${DATABASES_SQL};\n\n-- In each published database:\n-- ${PUBLICATIONS_SQL.replace(/\n/g, '\n-- ')}`,
                note: [databases.length ? null : 'No database of this server is replicated.', ...notes].filter(Boolean).join(' ')
            };
        }
    }
};

module.exports = { scripts, reports };
