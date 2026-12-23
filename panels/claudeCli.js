'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

// === Claude Code on this computer ===
// The program itself, never a .cmd: it is started without a shell. In order: the one
// in the VS Code extension of Claude Code, the PATH, npm, the installer of Anthropic.
function findClaude({ extensionPath = null, env = process.env, platform = process.platform, home = os.homedir(), exists = fs.existsSync } = {}) {
    const file = platform === 'win32' ? 'claude.exe' : 'claude';
    const folders = String(env.PATH || env.Path || '').split(path.delimiter).filter(folder => path.isAbsolute(folder));
    const candidates = [
        ...(extensionPath ? [path.join(extensionPath, 'resources', 'native-binary', file)] : []),
        ...folders.map(folder => path.join(folder, file)),
        ...(platform === 'win32' ? folders.map(folder => path.join(folder, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', file)) : []),
        path.join(home, '.local', 'bin', file)
    ];
    return candidates.find(candidate => exists(candidate)) || null;
}

const runner = program => args => new Promise((resolve, reject) => {
    execFile(program, args, { timeout: 60000, windowsHide: true, cwd: os.homedir() }, (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr || stdout || error.message).trim().slice(0, 500)));
        else resolve(stdout);
    });
});

module.exports = { findClaude, runner };
