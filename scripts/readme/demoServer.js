/**
 * The demo databases of the README pictures: created, then dropped.
 *
 * Everything goes through sqlcmd, so Windows authentication works. The databases
 * and the login carry names of their own; one that is there without the mark of this
 * script (an extended property) is somebody else's, and nothing is touched.
 */
'use strict';

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const os = require('os');
const path = require('path');

const DATABASE = 'WayfarerShop';
const PREVIOUS = 'WayfarerShop_Previous';   // what the Compare tab compares with
const LOGIN = 'wayfarer_readme';
const MARK = 'WayfarerReadme';

// The admin side: SQLWAYFARER_TEST_SQL when it is set (the variable of the live
// tests), else Windows authentication on localhost.
function adminArguments() {
    const given = process.env.SQLWAYFARER_TEST_SQL ? JSON.parse(process.env.SQLWAYFARER_TEST_SQL) : null;
    if (!given) return { server: 'localhost', port: null, args: ['-S', 'localhost', '-E'], env: {} };
    const address = given.port ? `${given.server},${given.port}` : given.server;
    return { server: given.server, port: given.port || null, args: ['-S', address, '-U', given.user], env: { SQLCMDPASSWORD: given.password } };
}

function sqlcmd(args) {
    const admin = adminArguments();
    return execFileSync('sqlcmd', [...admin.args, '-C', '-I', '-b', '-f', '65001', '-h', '-1', '-W', ...args], {
        encoding: 'utf8', env: { ...process.env, ...admin.env }
    });
}
const run = (sql, database = 'master') => sqlcmd(['-d', database, '-Q', `SET NOCOUNT ON; ${sql}`]);

function drop() {
    for (const database of [DATABASE, PREVIOUS]) {
        if (run(`SELECT COUNT(*) FROM sys.databases WHERE name = N'${database}'`).trim() === '0') continue;
        const mark = run(`SELECT COUNT(*) FROM sys.extended_properties WHERE class = 0 AND name = N'${MARK}'`, database).trim();
        if (mark !== '1') throw new Error(`The database ${database} was not made by this script: it is left alone. Rename it, or drop it yourself.`);
        run(`ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${database}];`);
    }
    run(`DECLARE @kill nvarchar(max) = N'';
        SELECT @kill += N'KILL ' + CAST(session_id AS nvarchar(10)) + N';' FROM sys.dm_exec_sessions WHERE login_name = N'${LOGIN}';
        EXEC (@kill);
        IF SUSER_ID(N'${LOGIN}') IS NOT NULL DROP LOGIN [${LOGIN}];`);
    run(`IF USER_ID(N'${LOGIN}') IS NOT NULL DROP USER [${LOGIN}];`, 'msdb');
}

// Returns the connection the extension is given, and what must never be read on a picture.
function create() {
    drop();
    // The login owns the two demo databases and sees no other: nothing of the
    // server the pictures are taken on can end up in them.
    const password = `Wf1!${crypto.randomBytes(18).toString('hex')}`;
    run(`CREATE LOGIN [${LOGIN}] WITH PASSWORD = N'${password}', CHECK_POLICY = OFF;
        DENY VIEW ANY DATABASE TO [${LOGIN}];
        GRANT VIEW SERVER STATE TO [${LOGIN}];`);
    // The overview reads the backups and the failed jobs in msdb.
    run(`CREATE USER [${LOGIN}] FOR LOGIN [${LOGIN}];
        ALTER ROLE db_datareader ADD MEMBER [${LOGIN}];
        GRANT EXECUTE ON dbo.agent_datetime TO [${LOGIN}];`, 'msdb');
    for (const database of [DATABASE, PREVIOUS]) {
        run(`CREATE DATABASE [${database}] COLLATE Latin1_General_100_CI_AS;`);
        run(`EXEC sys.sp_addextendedproperty N'${MARK}', N'1';`, database);
        run(`ALTER DATABASE [${database}] SET RECOVERY SIMPLE; ALTER AUTHORIZATION ON DATABASE::[${database}] TO [${LOGIN}];`);
        sqlcmd(['-d', database, '-i', path.join(__dirname, 'demo.sql')]);
    }
    sqlcmd(['-d', PREVIOUS, '-i', path.join(__dirname, 'demoPrevious.sql')]);

    const admin = adminArguments();
    const names = run('SELECT CAST(@@SERVERNAME AS sysname); SELECT CAST(SERVERPROPERTY(\'MachineName\') AS sysname); SELECT SUSER_SNAME();')
        .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return {
        connection: { server: admin.server, port: admin.port, user: LOGIN, password, database: DATABASE },
        secrets: secretsOf([...names, os.hostname(), os.userInfo().username])
    };
}

// DOMAIN\user is three secrets: the whole, the domain and the user. The names that say
// nothing (localhost, sa) stay readable.
function secretsOf(names) {
    const all = new Set();
    for (const name of names) {
        for (const part of [name, ...name.split('\\')]) {
            if (part.length > 2 && !/^(localhost|\(local\)|dbo|root|admin|user|runner)$/i.test(part)) all.add(part);
        }
    }
    return [...all].sort((a, b) => b.length - a.length);
}

module.exports = { create, drop, secretsOf, DATABASE, PREVIOUS };
