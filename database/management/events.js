'use strict';

const { id, literal, text, required, integer, optionalInteger, choice, warning, yes, lines, options } = require('./kit');
const { section } = require('../reportHelpers');

// === Extended Events and Database Mail ======================================

const ACTIONS = 'sqlserver.database_name, sqlserver.session_id, sqlserver.server_principal_name, sqlserver.client_app_name, sqlserver.client_hostname, sqlserver.sql_text';

// What each template listens to; `filter` is the predicate every event of the session takes.
const TEMPLATES = {
    SLOW_QUERIES: { events: ['sqlserver.rpc_completed', 'sqlserver.sql_batch_completed'], filter: p => `duration >= ${(optionalInteger(p.milliseconds, 'Longer than', 0, 2147483) ?? 1000) * 1000}` },
    ERRORS: { events: ['sqlserver.error_reported'], filter: () => 'severity >= 11' },
    FAILED_LOGINS: { events: ['sqlserver.error_reported'], filter: () => 'error_number = 18456', noDatabase: true },
    DEADLOCKS: { events: ['sqlserver.xml_deadlock_report'], noDatabase: true, noActions: true },
    BLOCKING: { events: ['sqlserver.blocked_process_report'], noDatabase: true, noActions: true, note: "-- The report only exists above a threshold, in seconds:\n-- EXEC sp_configure N'show advanced options', 1; RECONFIGURE; EXEC sp_configure N'blocked process threshold (s)', 10; RECONFIGURE;" },
    SCHEMA_CHANGES: { events: ['sqlserver.object_created', 'sqlserver.object_altered', 'sqlserver.object_deleted'], filter: () => 'ddl_phase = 1' }
};

async function accountOf(reader, name) {
    return (await reader.rows(null, `SELECT a.name, a.description, a.email_address, a.display_name, a.replyto_address, s.servername, s.port, s.enable_ssl, s.use_default_credentials, s.username
FROM msdb.dbo.sysmail_account a JOIN msdb.dbo.sysmail_server s ON s.account_id = a.account_id WHERE a.name = @name`, { name }))[0];
}

const scripts = {
    S25: {
        scope: 'server',
        build(p) {
            const name = required(p.name, 'Session name');
            const template = TEMPLATES[choice(p.template, 'Listen to', Object.keys(TEMPLATES), 'SLOW_QUERIES')];
            const database = text(p.databaseName);
            const filters = [template.filter && template.filter(p), database && !template.noDatabase && `sqlserver.database_name = ${literal(database)}`].filter(Boolean);
            const body = [
                template.noActions ? null : `        ACTION (${ACTIONS})`,
                filters.length ? `        WHERE (${filters.join(' AND ')})` : null
            ].filter(Boolean).join('\n');
            const events = template.events.map(event => `    ADD EVENT ${event}${body ? ` (\n${body})` : ''}`).join(',\n');
            const target = `    ADD TARGET package0.event_file (SET filename = ${literal(name.replace(/[<>:"/\\|?*]/g, '_') + '.xel')}, max_file_size = ${optionalInteger(p.sizeMb, 'File size', 1, 102400) || 50}, max_rollover_files = ${optionalInteger(p.files, 'Files kept', 1, 1000) || 5})`;
            return lines(
                '-- The files are written in the LOG folder of the instance.',
                template.note,
                `CREATE EVENT SESSION ${id(name)} ON SERVER\n${events}\n${target}\nWITH (MAX_MEMORY = 4096 KB, EVENT_RETENTION_MODE = ALLOW_SINGLE_EVENT_LOSS, MAX_DISPATCH_LATENCY = 5 SECONDS, STARTUP_STATE = ${yes(p.startup) ? 'ON' : 'OFF'});\nGO`,
                `ALTER EVENT SESSION ${id(name)} ON SERVER STATE = START;`);
        }
    },
    S26: {
        scope: 'server',
        build(p) {
            const name = id(required(p.session, 'Session'));
            switch (choice(p.mode, 'Action', ['START', 'STOP', 'STARTUP_ON', 'STARTUP_OFF', 'DROP'], 'START')) {
                case 'START': return `ALTER EVENT SESSION ${name} ON SERVER STATE = START;`;
                case 'STOP': return `ALTER EVENT SESSION ${name} ON SERVER STATE = STOP;`;
                case 'STARTUP_ON': return `ALTER EVENT SESSION ${name} ON SERVER WITH (STARTUP_STATE = ON);`;
                case 'STARTUP_OFF': return `ALTER EVENT SESSION ${name} ON SERVER WITH (STARTUP_STATE = OFF);`;
                default: return warning('drops the session; its files stay on the disk.', `DROP EVENT SESSION ${name} ON SERVER;`);
            }
        }
    },
    S38: {
        scope: 'server',
        context: async (reader, _database, p) => ({ account: await accountOf(reader, text(p.account)) }),
        build(p, _database, c) {
            // The procedure writes every column: what is not changed is given again.
            const now = c.account || {};
            const keep = (value, current) => literal(text(value) || current || '');
            const ssl = choice(p.ssl, 'SSL', ['AS_NOW', 'YES', 'NO'], 'AS_NOW');
            const user = text(p.username) || now.username || '';
            return lines(
                user && '-- Replace the password placeholder before running.',
                `EXEC msdb.dbo.sysmail_update_account_sp @account_name = ${literal(required(p.account, 'Account'))}, @email_address = ${keep(p.emailAddress, now.email_address)}, @display_name = ${keep(p.displayName, now.display_name)}, @replyto_address = ${keep('', now.replyto_address)}, @description = ${keep('', now.description)}, @mailserver_name = ${keep(p.mailServer, now.servername)}, @port = ${optionalInteger(p.port, 'Port', 1, 65535) || now.port || 25}, @enable_ssl = ${(ssl === 'AS_NOW' ? now.enable_ssl : ssl === 'YES') ? 1 : 0}, @use_default_credentials = ${now.use_default_credentials && !text(p.username) ? 1 : 0}${user ? `, @username = ${literal(user)}, @password = N'<password>'` : ''};`);
        }
    },
    S39: {
        scope: 'server',
        build(p) {
            const profile = () => literal(required(p.profile, 'Profile'));
            const account = () => literal(required(p.account, 'Account'));
            switch (choice(p.mode, 'Action', ['ADD_ACCOUNT', 'REMOVE_ACCOUNT', 'GRANT', 'REVOKE', 'DROP_PROFILE', 'DROP_ACCOUNT'], 'ADD_ACCOUNT')) {
                case 'ADD_ACCOUNT': return `-- The accounts of a profile are tried in this order.\nEXEC msdb.dbo.sysmail_add_profileaccount_sp @profile_name = ${profile()}, @account_name = ${account()}, @sequence_number = ${integer(p.sequence, 'Order', 1, 1000)};`;
                case 'REMOVE_ACCOUNT': return `EXEC msdb.dbo.sysmail_delete_profileaccount_sp @profile_name = ${profile()}, @account_name = ${account()};`;
                case 'GRANT': return `-- The principal is a user of msdb; "public" opens the profile to everyone.\nEXEC msdb.dbo.sysmail_add_principalprofile_sp @principal_name = ${literal(required(p.principal, 'User of msdb'))}, @profile_name = ${profile()}, @is_default = 0;`;
                case 'REVOKE': return `EXEC msdb.dbo.sysmail_delete_principalprofile_sp @principal_name = ${literal(required(p.principal, 'User of msdb'))}, @profile_name = ${profile()};`;
                case 'DROP_PROFILE': return warning('the jobs and procedures that send with this profile fail afterwards.', `EXEC msdb.dbo.sysmail_delete_profile_sp @profile_name = ${profile()}, @force_delete = 1;`);
                default: return warning('the profiles that only have this account cannot send any more.', `EXEC msdb.dbo.sysmail_delete_account_sp @account_name = ${account()};`);
            }
        }
    },
    S40: {
        scope: 'server',
        build(p) {
            const before = () => `DATEADD(DAY, -${integer(p.days, 'Older than', 0, 3650)}, GETDATE())`;
            switch (choice(p.mode, 'Action', ['START', 'STOP', 'TEST', 'PURGE', 'ATTEMPTS', 'MAX_SIZE'], 'TEST')) {
                case 'START': return 'EXEC msdb.dbo.sysmail_start_sp;';
                case 'STOP': return '-- The messages wait in the queue until it is started again.\nEXEC msdb.dbo.sysmail_stop_sp;';
                case 'TEST': return `EXEC msdb.dbo.sp_send_dbmail @profile_name = ${literal(required(p.profile, 'Profile'))}, @recipients = ${literal(required(p.recipients, 'Recipients'))}, @subject = N'Database Mail test', @body = N'It works.';`;
                case 'PURGE': return `DECLARE @before datetime = ${before()};\nEXEC msdb.dbo.sysmail_delete_mailitems_sp @sent_before = @before;\nEXEC msdb.dbo.sysmail_delete_log_sp @logged_before = @before;`;
                case 'ATTEMPTS': return `EXEC msdb.dbo.sysmail_configure_sp @parameter_name = N'AccountRetryAttempts', @parameter_value = N'${integer(p.value, 'Value', 0, 100)}';`;
                default: return `-- In bytes.\nEXEC msdb.dbo.sysmail_configure_sp @parameter_name = N'MaxFileSize', @parameter_value = N'${integer(p.value, 'Value', 1, 2147483647)}';`;
            }
        }
    }
};

// === Reports ================================================================

const FILE_SQL = `SELECT CAST(f.value AS nvarchar(1000)) AS file_name
FROM sys.server_event_sessions s
JOIN sys.server_event_session_targets t ON t.event_session_id = s.event_session_id
JOIN sys.server_event_session_fields f ON f.event_session_id = s.event_session_id AND f.object_id = t.target_id
WHERE s.name = @session AND t.name = 'event_file' AND f.name = 'filename'`;

const reports = {
    S24: {
        scope: 'server',
        instance: true,
        sections: [
            { title: 'Sessions', columns: 'name running startup_state events targets started dropped_event_count', sql: `SELECT s.name, CASE WHEN r.address IS NULL THEN 'NO' ELSE 'YES' END AS running, s.startup_state,
       STUFF((SELECT ', ' + e.name FROM sys.server_event_session_events e WHERE e.event_session_id = s.event_session_id ORDER BY e.name FOR XML PATH('')), 1, 2, '') AS events,
       STUFF((SELECT ', ' + t.name FROM sys.server_event_session_targets t WHERE t.event_session_id = s.event_session_id ORDER BY t.name FOR XML PATH('')), 1, 2, '') AS targets,
       CONVERT(varchar(19), r.create_time, 120) AS started, r.dropped_event_count
FROM sys.server_event_sessions s LEFT JOIN sys.dm_xe_sessions r ON r.name = s.name ORDER BY s.name` },
            { title: 'Events and their filters', columns: 'session event predicate', sql: `SELECT s.name AS session, e.package + '.' + e.name AS event, CAST(e.predicate AS nvarchar(2000)) AS predicate
FROM sys.server_event_session_events e JOIN sys.server_event_sessions s ON s.event_session_id = e.event_session_id ORDER BY s.name, e.name` }
        ]
    },
    S27: {
        scope: 'server',
        instance: true,
        async run(source, _database, p) {
            const session = required(p.session, 'Session');
            const top = optionalInteger(p.top, 'Last events', 1, 2000) || 200;
            const file = (await source.rows(null, FILE_SQL, { session }))[0];
            if (!file || !file.file_name) throw new Error('The session writes no file: only an event_file target can be read here.');
            const pattern = String(file.file_name).replace(/(\.xel)?$/i, '*.xel');
            const value = (name, type = 'nvarchar(4000)') => `x.e.value('(event/data[@name="${name}"]/value)[1]', '${type}')`;
            const action = name => `x.e.value('(event/action[@name="${name}"]/value)[1]', 'nvarchar(4000)')`;
            const sql = `SELECT TOP (${top}) CONVERT(varchar(23), x.e.value('(event/@timestamp)[1]', 'datetime2'), 121) AS time_utc, x.object_name AS event,
       ${action('database_name')} AS database_name, ${action('server_principal_name')} AS login_name, ${action('client_app_name')} AS program,
       ${value('duration', 'bigint')} / 1000 AS duration_ms, ${value('cpu_time', 'bigint')} / 1000 AS cpu_ms, ${value('logical_reads', 'bigint')} AS logical_reads,
       ${value('error_number', 'int')} AS error_number,
       COALESCE(${value('message')}, ${value('statement')}, ${value('batch_text')}, ${value('object_name')}, ${action('sql_text')}, LEFT(CAST(x.e.query('event/data/value/*') AS nvarchar(max)), 4000)) AS detail
FROM (SELECT object_name, CAST(event_data AS xml) AS e FROM sys.fn_xe_file_target_read_file(${literal(pattern)}, NULL, NULL, NULL)) x
ORDER BY 1 DESC`;
            const rows = await source.rows(null, sql);
            return {
                sections: [section('Events', ['time_utc', 'event', 'database_name', 'login_name', 'program', 'duration_ms', 'cpu_ms', 'logical_reads', 'error_number', 'detail'], rows)],
                sql: `${sql};`,
                note: rows.length ? null : 'The files of the session hold no event yet: they are written a few seconds after the event.'
            };
        }
    },
    S41: {
        scope: 'server',
        instance: true,
        sections: [
            { title: 'Messages', columns: 'mailitem_id sent_status requested sent recipients subject last_error', sql: `SELECT TOP (200) i.mailitem_id, i.sent_status, CONVERT(varchar(19), i.send_request_date, 120) AS requested, CONVERT(varchar(19), i.sent_date, 120) AS sent,
       i.recipients, i.subject, (SELECT TOP (1) l.description FROM msdb.dbo.sysmail_event_log l WHERE l.mailitem_id = i.mailitem_id AND l.event_type = 'error' ORDER BY l.log_id DESC) AS last_error
FROM msdb.dbo.sysmail_allitems i ORDER BY i.mailitem_id DESC` },
            { title: 'By state', columns: 'sent_status messages oldest newest', sql: `SELECT sent_status, COUNT(*) AS messages, CONVERT(varchar(19), MIN(send_request_date), 120) AS oldest, CONVERT(varchar(19), MAX(send_request_date), 120) AS newest
FROM msdb.dbo.sysmail_allitems GROUP BY sent_status` }
        ]
    }
};

const lists = {
    eventSessions: { scope: 'server', read: async reader => options(await reader.rows(null, 'SELECT name FROM sys.server_event_sessions ORDER BY name')) },
    mailAccounts: { scope: 'server', read: async reader => options(await reader.rows(null, 'SELECT name FROM msdb.dbo.sysmail_account ORDER BY name')) },
    mailProfiles: { scope: 'server', read: async reader => options(await reader.rows(null, 'SELECT name FROM msdb.dbo.sysmail_profile ORDER BY name')) }
};

module.exports = { scripts, reports, lists };
