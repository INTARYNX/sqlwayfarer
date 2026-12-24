/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// === SqlPackage, the command line tool of Microsoft for DACPAC and BACPAC files ===
//
// It is not shipped with the extension (its license is not MIT and it weighs more than the
// extension): it is used when it is on the computer. Its telemetry is always turned off.

const INSTALL_COMMAND = 'dotnet tool install -g microsoft.sqlpackage';
// The versions of SQL Server whose setup, or whose SSMS, leaves a SqlPackage behind.
const DAC_VERSIONS = [180, 170, 160, 150];

// Where to look, the best first: the setting, the PATH, the .NET tools, the folders of SQL Server.
function candidates({ configured = '', env = process.env, platform = process.platform, home = os.homedir() } = {}) {
    const windows = platform === 'win32';
    const p = windows ? path.win32 : path.posix;
    const name = windows ? 'sqlpackage.exe' : 'sqlpackage';
    if (configured) return [configured];
    const variable = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
    // A relative folder of the PATH would mean the folder of the project: never run from there.
    const folders = String(env[variable] || '').split(p.delimiter).map(f => f.replace(/^"|"$/g, '')).filter(f => p.isAbsolute(f));
    folders.push(p.join(home, '.dotnet', 'tools'));
    if (windows) {
        for (const root of [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)) {
            for (const version of DAC_VERSIONS) folders.push(p.join(root, 'Microsoft SQL Server', String(version), 'DAC', 'bin'));
        }
    }
    return [...new Set(folders)].map(folder => p.join(folder, name));
}

function isFile(file) {
    try { return fs.statSync(file).isFile(); } catch { return false; }
}

// The full path of the tool, or null. A path of the settings may be the folder of the tool.
function findSqlPackage(options = {}) {
    const exists = options.isFile || isFile;
    const name = (options.platform || process.platform) === 'win32' ? 'sqlpackage.exe' : 'sqlpackage';
    for (const file of candidates(options)) {
        if (exists(file)) return file;
        if (options.configured && exists(path.join(file, name))) return path.join(file, name);
    }
    return null;
}

// === What is said to it ===
//
// The arguments go through a "response file" (@file), one per line: on the command line, the
// password would be readable by every program of the computer. The file is in a folder of
// its own, that only the user can read, and it is deleted as soon as the tool has answered.

function responseText(args) {
    return args.map(arg => {
        if (/[\r\n]/.test(arg)) throw new Error('A value for SqlPackage cannot hold a line break.');
        if (arg.endsWith('\\')) throw new Error('A value for SqlPackage cannot end with a backslash.');
        // Quoted for the spaces. For SqlPackage, \" writes a quote but also closes the quoted
        // text, so another quote opens it again. Any other backslash is only a backslash.
        return `"${arg.replace(/"/g, '\\""')}"`;
    }).join('\n') + '\n';
}

// What SqlPackage says went wrong: its lines that start with ***, or everything it wrote.
function errorText(code, stdout, stderr) {
    if (/You must install or update \.NET/i.test(stderr)) {
        const framework = /version '([^']+)'/.exec(stderr);
        return `SqlPackage needs a more recent .NET runtime${framework ? ` (${framework[1]})` : ''}. Install it from https://dotnet.microsoft.com/download, or use the SqlPackage of the zip of Microsoft, which needs none, with the setting sqlwayfarer.sqlPackage.path.`;
    }
    // It repeats what it could not read, and that may be a piece of a password.
    if (/Unrecognized command line argument/i.test(stderr)) return 'SqlPackage did not understand what it was asked: its version may be too old.';
    const text = String(stderr || '').trim() || String(stdout || '').split(/\r?\n/).filter(line => line.startsWith('***')).join('\n');
    return text.replace(/^\*\*\* ?/gm, '').trim() || `SqlPackage stopped with the code ${code}.`;
}

// Runs an action. Resolves with { stdout }, or throws an Error with what the tool said;
// `cancelled` is set on the error when `signal` stopped it.
async function runSqlPackage(exe, args, { onLine = () => {}, signal = null, spawnImpl = spawn } = {}) {
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlwayfarer-'));
    const file = path.join(folder, 'arguments.txt');
    const clean = () => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    try {
        await fs.promises.writeFile(file, responseText(args), { encoding: 'utf8', mode: 0o600 });
        return await new Promise((resolve, reject) => {
            const child = spawnImpl(exe, [`@${file}`], {
                windowsHide: true, shell: false, cwd: path.dirname(exe),
                env: { ...process.env, DACFX_TELEMETRY_OPTOUT: 'true', DOTNET_CLI_TELEMETRY_OPTOUT: 'true' }
            });
            let stdout = '', stderr = '', pending = '';
            const stop = () => child.kill();
            if (signal) {
                if (signal.aborted) stop();
                signal.addEventListener('abort', stop, { once: true });
            }
            child.stdout.setEncoding('utf8');
            child.stderr.setEncoding('utf8');
            child.stdout.on('data', chunk => {
                if (!stdout) clean(); // it has read its arguments
                stdout += chunk;
                const lines = (pending + chunk).split(/\r?\n/);
                pending = lines.pop();
                for (const line of lines) if (line.trim()) onLine(line.trim());
            });
            child.stderr.on('data', chunk => { stderr += chunk; });
            child.on('error', error => reject(new Error(`SqlPackage could not be started: ${error.message}`)));
            child.on('close', code => {
                if (signal) signal.removeEventListener('abort', stop);
                if (signal && signal.aborted) reject(Object.assign(new Error('Cancelled.'), { cancelled: true }));
                else if (code === 0) resolve({ stdout });
                else reject(new Error(errorText(code, stdout, stderr)));
            });
        });
    } finally {
        await clean();
    }
}

// === The actions ===

// `client` is what ConnectionManager.clientConnection() gives.
const onSource = client => [`/SourceConnectionString:${client.connectionString}`, ...token(client)];
const onTarget = client => [`/TargetConnectionString:${client.connectionString}`, ...token(client)];
const token = client => (client.accessToken ? [`/AccessToken:${client.accessToken}`] : []);

const extractArgs = (client, file) => ['/Action:Extract', ...onSource(client), `/TargetFile:${file}`];
const exportArgs = (client, file) => ['/Action:Export', ...onSource(client), `/TargetFile:${file}`];
const importArgs = (client, file) => ['/Action:Import', `/SourceFile:${file}`, ...onTarget(client)];

// The accounts and their rights belong to a server, not to a schema: never dropped by a file.
const NEVER_DROPPED = ['Users', 'Logins', 'RoleMembership', 'Permissions', 'DatabaseRoles', 'ApplicationRoles', 'Credentials'];

// The script that makes a database like the file, and the report of what it does.
function scriptArgs(client, file, { scriptPath, reportPath, dropExtra = false, allowDataLoss = false }) {
    return [
        '/Action:Script', `/SourceFile:${file}`, ...onTarget(client),
        `/DeployScriptPath:${scriptPath}`, `/DeployReportPath:${reportPath}`,
        `/p:DropObjectsNotInSource=${dropExtra ? 'True' : 'False'}`,
        ...(dropExtra ? [`/p:DoNotDropObjectTypes=${NEVER_DROPPED.join(';')}`] : []),
        `/p:BlockOnPossibleDataLoss=${allowDataLoss ? 'False' : 'True'}`,
        // The options of the database (recovery model, collation...) are not its schema.
        '/p:ScriptDatabaseOptions=False'
    ];
}

module.exports = { INSTALL_COMMAND, candidates, findSqlPackage, responseText, errorText, runSqlPackage, extractArgs, exportArgs, importArgs, scriptArgs };
