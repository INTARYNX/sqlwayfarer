'use strict';

// === What an account is not allowed to see ==================================
// The server refuses a system view with two errors: one that names the permission ("VIEW SERVER
// STATE permission was denied..."), then "The user does not have permission to perform this
// action.", the only one the driver throws. The first one is what the user needs.

const NAMED = /permission (?:was )?denied/i;
// The Agent, the backups and the mails are in msdb, which has roles of its own.
const IN_MSDB = /^The (?:SELECT|EXECUTE) permission was denied on the object '.+', database 'msdb'/i;
const VAGUE = /^(?:The user does not have permission to perform this action|Caller does not have permissions? to execute)/i;

// Rewrites the message of the error in place (its number, its class and its stack stay) and
// answers it. Any other error is left as it is.
function explainPermission(error) {
    if (error && IN_MSDB.test(String(error.message || ''))) {
        error.message = `This account may not read or run this in msdb (${String(error.message).replace(/\.$/, '')}). An administrator can make it a member of a role of msdb: db_datareader to read, SQLAgentUserRole, SQLAgentReaderRole or SQLAgentOperatorRole for the jobs.`;
        return error;
    }
    if (!error || !VAGUE.test(String(error.message || ''))) return error;
    const named = (Array.isArray(error.precedingErrors) ? error.precedingErrors : []).map(item => String((item && item.message) || '')).find(text => NAMED.test(text));
    if (!named) {
        // The error log has a test of its own, in sys.sp_readerrorlog.
        error.message = /^Caller/i.test(error.message)
            ? `${error.message} Reading the log of the server takes the securityadmin role or VIEW SERVER STATE.`
            : `${error.message} The server does not say which one is missing.`;
        return error;
    }
    const server = /^(.+?) permission was denied on object 'server'/i.exec(named);
    const database = /^(.+?) permission (?:was )?denied in database '(.+)'/i.exec(named);
    error.message = server ? `This account does not have the ${server[1]} permission on the server. An administrator can grant it.`
        : database ? `This account does not have the ${database[1]} permission on the database ${database[2]}. An administrator can grant it.`
            : named;
    return error;
}

// What the server leaves out of its answers, without an error, for an account that may not see it.
// The database is a parameter, not a USE: a connection of the pool that stays in it would keep it
// from being restored or renamed.
const RIGHTS_SQL = `SELECT HAS_PERMS_BY_NAME(QUOTENAME(@database), 'DATABASE', 'VIEW DEFINITION') AS definitions,
       HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DEFINITION') AS any_definition,
       CASE WHEN 1 IN (HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE'), HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER PERFORMANCE STATE')) THEN 1
            WHEN SERVERPROPERTY('EngineEdition') = 5 THEN HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DATABASE STATE')
            ELSE 0 END AS sessions,
       @database AS database_name`;

const READS_SESSIONS = /\bdm_exec_(?:sessions|requests|connections)\b/i;
const READS_SERVER = /\bsys\.(?:master_files|server_principals|sql_logins|server_permissions|server_role_members|credentials|linked_logins|servers|endpoints)\b/i;
const READS_DATABASE = /\bsys\.(?:objects|tables|views|procedures|sql_modules|triggers|indexes|columns|schemas|database_principals|database_permissions|partitions|foreign_keys|key_constraints|check_constraints|types)\b/i;

// What is missing from the answer of a query, in one sentence, or ''.
function leftOut(sql, rights) {
    if (!rights) return '';
    const text = String(sql || '');
    const missing = [
        rights.sessions === 0 && READS_SESSIONS.test(text) && 'VIEW SERVER STATE',
        rights.any_definition === 0 && READS_SERVER.test(text) && 'VIEW ANY DEFINITION',
        rights.definitions === 0 && READS_DATABASE.test(text) && `VIEW DEFINITION on ${rights.database_name}`
    ].filter(Boolean);
    return missing.length ? `This account does not have ${missing.join(' or ')}: what it is not allowed to see is missing here.` : '';
}

module.exports = { explainPermission, RIGHTS_SQL, leftOut };
