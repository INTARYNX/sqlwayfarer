/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const crypto = require('crypto');
const { bracketIdentifier, escapeLiteral } = require('./sqlIdentifier');
const { readRing, CallReader } = require('./recorderEvents');

// === Recording what an application sends, with Extended Events ===
//
// A session of our own, always filtered, kept in memory by the server (a ring buffer) and
// dropped at the end: no file is left on the server. The plans are never asked for: they slow
// the whole server, whatever the filter (measured).
//
// The server gives the buffer as XML and cuts it at 4 MB without a word. The buffer is thus
// small enough to always fit, and read again at once while a lot comes in.

const PREFIX = 'SQL Wayfarer Recorder ';
const RING_KB = 700;
const AZURE_SQL_DATABASE = 5;
const FLUSH_MS = 1300;    // MAX_DISPATCH_LATENCY is one second

const ACTIONS = ['package0.event_sequence', ...['session_id', 'database_name', 'client_app_name', 'client_hostname', 'server_principal_name'].map(a => `sqlserver.${a}`)].join(', ');
const FILTERS = { application: 'client_app_name', login: 'server_principal_name', computer: 'client_hostname', database: 'database_name' };

const STATE_SQL = `
    SELECT CAST(SERVERPROPERTY('EngineEdition') AS int) AS edition, CAST(SERVERPROPERTY('ProductMajorVersion') AS int) AS version, SUSER_SNAME() AS login,
        ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY EVENT SESSION'), 0) AS canCreate,
        CASE WHEN HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE') = 1 OR HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER PERFORMANCE STATE') = 1 THEN 1 ELSE 0 END AS canRead;
    SELECT s.program_name AS application, s.login_name AS login, s.host_name AS computer, DB_NAME(s.database_id) AS [database], COUNT(*) AS sessions,
        MIN(s.session_id) AS session, DATEDIFF(SECOND, MAX(s.last_request_start_time), GETDATE()) AS idleSeconds
    FROM sys.dm_exec_sessions s
    WHERE s.is_user_process = 1 AND NOT EXISTS (SELECT 1 FROM sys.dm_exec_sessions me WHERE me.session_id = @@SPID AND me.host_process_id = s.host_process_id AND me.host_name = s.host_name)
    GROUP BY s.program_name, s.login_name, s.host_name, s.database_id
    ORDER BY MAX(s.last_request_start_time) DESC;`;

class Recorder {
    constructor(connection) {
        this._connection = connection;
        this._current = null;    // { name, reader, executions }
    }

    get recording() { return this._current !== null; }

    // What can be recorded, by whom, and the sessions a crash left behind.
    async state() {
        const { recordsets: [[server], people] } = await this._connection.executeQuery(STATE_SQL);
        const supported = server.edition !== AZURE_SQL_DATABASE && server.version >= 11;
        const allowed = server.canCreate === 1 && server.canRead === 1;
        return {
            supported, allowed, people,
            grant: allowed ? null : Recorder.grantScript(server.login),
            leftovers: supported && allowed ? await this._leftovers() : []
        };
    }

    static grantScript(login) {
        const name = bracketIdentifier(login);
        return `-- To be run by an administrator of the server.\n-- Lets ${String(login).replace(/[\r\n]+/g, ' ')} create event sessions and read what they hold.\nUSE [master];\nGRANT ALTER ANY EVENT SESSION TO ${name};\nGRANT VIEW SERVER STATE TO ${name};\n`;
    }

    // The sessions of the recorder that are not ours: left by a crash, or in use by somebody.
    async _leftovers() {
        const { recordset } = await this._connection.executeQuery(`
            SELECT s.name, DATEDIFF(MINUTE, r.create_time, GETDATE()) AS minutes
            FROM sys.server_event_sessions s LEFT JOIN sys.dm_xe_sessions r ON r.name = s.name
            WHERE s.name LIKE @prefix + N'%';`, { prefix: PREFIX });
        return recordset.filter(({ name }) => !this._current || name !== this._current.name);
    }

    async remove(name) {
        if (!String(name).startsWith(PREFIX)) throw new Error('This is not a session of the recorder.');
        await this._drop(name);
    }

    async _drop(name) {
        await this._connection.executeQuery(`IF EXISTS (SELECT 1 FROM sys.server_event_sessions WHERE name = N'${escapeLiteral(name)}') DROP EVENT SESSION ${bracketIdentifier(name)} ON SERVER;`);
    }

    // The condition of the events: at least one filter, "%" in a value being a wildcard.
    static predicate(filters) {
        const parts = [];
        for (const [name, source] of Object.entries(FILTERS)) {
            const value = String(filters[name] || '').trim();
            if (!value) continue;
            const text = `N'${escapeLiteral(value)}'`;
            parts.push(value.includes('%') ? `sqlserver.like_i_sql_unicode_string(sqlserver.${source}, ${text})` : `sqlserver.${source} = ${text}`);
        }
        const session = String(filters.session || '').trim();
        if (session) {
            if (!/^\d{1,5}$/.test(session)) throw new Error('The session is a number.');
            parts.push(`sqlserver.session_id = (${Number(session)})`);
        }
        if (!parts.length) throw new Error('Say who to listen to: an application, a login, a computer, a database or a session. The whole server is never recorded.');
        return parts.join(' AND ');
    }

    static script(name, filters, { statements = false, self = null } = {}) {
        let where = Recorder.predicate(filters);
        // Our own queries are not part of what is recorded.
        if (self && self.process) where += ` AND (sqlserver.client_pid <> (${Number(self.process)}) OR sqlserver.client_hostname <> N'${escapeLiteral(self.computer || '')}')`;
        const event = (type, set, condition = where) => `ADD EVENT sqlserver.${type} (${set ? `SET ${set} ` : ''}ACTION (${ACTIONS}) WHERE (${condition}))`;
        const events = [
            event('rpc_completed', 'collect_statement = (1)'),
            event('sql_batch_completed', 'collect_batch_text = (1)'),
            event('error_reported', '', `${where} AND severity > (10)`),
            ...(statements ? [event('sp_statement_completed', 'collect_object_name = (1), collect_statement = (1)'), event('sql_statement_completed', 'collect_statement = (1)')] : [])
        ];
        return `CREATE EVENT SESSION ${bracketIdentifier(name)} ON SERVER\n${events.join(',\n')}\nADD TARGET package0.ring_buffer (SET max_memory = (${RING_KB}), max_events_limit = (0))\nWITH (MAX_MEMORY = 1024 KB, EVENT_RETENTION_MODE = ALLOW_SINGLE_EVENT_LOSS, MAX_DISPATCH_LATENCY = 1 SECONDS, STARTUP_STATE = OFF);`;
    }

    async start(filters, { statements = false } = {}) {
        if (this._current) throw new Error('A recording is not over yet.');
        const { recordset: [self] } = await this._connection.executeQuery('SELECT host_process_id AS process, host_name AS computer FROM sys.dm_exec_sessions WHERE session_id = @@SPID;');
        const name = `${PREFIX}${crypto.randomBytes(4).toString('hex')}`;
        await this._connection.executeQuery(Recorder.script(name, filters, { statements, self }));
        try {
            const { recordset: [{ startedAt }] } = await this._connection.executeQuery(`DECLARE @now datetime2(3) = SYSUTCDATETIME(); ALTER EVENT SESSION ${bracketIdentifier(name)} ON SERVER STATE = START; SELECT CONVERT(varchar(23), @now, 126) AS startedAt;`);
            this._current = { name, reader: new CallReader(Date.parse(`${startedAt}Z`)), executions: '-1' };
        } catch (error) {
            await this._drop(name).catch(() => {});
            throw error;
        }
    }

    // What came since the last read: { fresh, groups, rows, lost }; null when the session is gone.
    async read() {
        const current = this._current;
        const { recordset: [found] } = await this._connection.executeQuery(`
            SELECT CAST(t.execution_count AS varchar(20)) AS executions, s.dropped_event_count + s.dropped_buffer_count AS dropped,
                CASE WHEN CAST(t.execution_count AS varchar(20)) <> @executions THEN CAST(t.target_data AS nvarchar(max)) END AS data
            FROM sys.dm_xe_sessions s JOIN sys.dm_xe_session_targets t ON t.event_session_address = s.address
            WHERE s.name = @name AND t.target_name = N'ring_buffer';`, { name: current.name, executions: current.executions });
        if (!found) return null;
        current.executions = found.executions;
        return { ...current.reader.add(found.data ? readRing(found.data) : []), lost: current.reader.lost + Number(found.dropped) };
    }

    // Reads what the server still holds, then drops the session.
    async stop({ last = true } = {}) {
        if (!this._current) return null;
        const { name } = this._current;
        let rest = null;
        try {
            if (last) {
                await new Promise(resolve => setTimeout(resolve, FLUSH_MS));
                rest = await this.read();
            }
        } finally {
            this._current = null;
            await this._drop(name);
        }
        return rest;
    }
}

module.exports = Recorder;
