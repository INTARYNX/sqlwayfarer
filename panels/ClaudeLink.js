'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const reader = require('../database/claudeReader');

// === What Claude Code reaches in this window ===============================
// Claude Code starts claude/bridge.js, which passes its calls here through a local
// pipe. This side decides: only the databases the user allowed, without what they
// hid, and never a row (database/claudeReader.js). What was read is written down.
//
// Everything is in one folder of the extension, read again at each call: taking a
// database back in one window counts for all of them.
//   access.json          { installed: { command, bridge }, databases: { key: { name, exclude } } }
//   read-<database>.json { "Schema.Name": last time }
//   window-<id>.json     { pipe, token }, while a tab of the window is connected

const MAX_REQUEST = 5 * 1024 * 1024;

const keyOf = (server, database) => `${server}\n${database}`.toLowerCase();

class ClaudeLink {
    // sources(): the connected tabs, [{ server, run(database, sql, params) }]
    // storage: the domains. onSaved(domain): shows one that was just written.
    // cli: runs Claude Code with these arguments, or null when it is not on this computer.
    constructor({ folder, bridgeFile, isEnabled, sources, storage, onSaved, onRead, cli, command = process.execPath }) {
        this._folder = folder;
        this._bridgeFile = bridgeFile;
        this._isEnabled = isEnabled;
        this._sources = sources;
        this._storage = storage;
        this._onSaved = onSaved;
        this._onRead = onRead;
        this._cli = cli;
        this._command = command;
        this._server = null;
        this._windowFile = path.join(folder, `window-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
        this._work = Promise.resolve();
    }

    // === The files ===

    _read(name) {
        try {
            return JSON.parse(fs.readFileSync(path.join(this._folder, name), 'utf8')) || {};
        } catch (error) {
            // A damaged file allows nothing.
            if (error.code !== 'ENOENT') console.error(`${name} could not be read:`, error.message);
            return {};
        }
    }

    _write(name, value) {
        fs.mkdirSync(this._folder, { recursive: true });
        const file = path.join(this._folder, name);
        const temporary = `${file}.${process.pid}.tmp`;
        // Only for the account of the user: the token is in one of them.
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(temporary, file);
    }

    _access() {
        const { installed = null, databases = {} } = this._read('access.json');
        return { installed, databases };
    }

    _readsFile(server, database) {
        return `read-${crypto.createHash('sha256').update(keyOf(server, database)).digest('hex').slice(0, 16)}.json`;
    }

    // === The page ===

    state(server, database) {
        const { installed, databases } = this._access();
        const entry = database ? databases[keyOf(server, database)] : null;
        const reads = entry ? this._read(this._readsFile(server, database)) : {};
        return {
            installed: !!installed, found: !!this._cli, manual: this._manualCommand(),
            server, database: database || null, allowed: !!entry, exclude: entry ? entry.exclude : '',
            reads: Object.entries(reads).map(([name, time]) => ({ name, time })).sort((a, b) => a.name.localeCompare(b.name))
        };
    }

    allow(server, database, exclude = '') {
        const access = this._access();
        access.databases[keyOf(server, database)] = { name: database, exclude: String(exclude).slice(0, 5000) };
        this._write('access.json', access);
    }

    // The list of what was read goes with it.
    forbid(server, database) {
        const access = this._access();
        delete access.databases[keyOf(server, database)];
        this._write('access.json', access);
        fs.rmSync(path.join(this._folder, this._readsFile(server, database)), { force: true });
    }

    // === Claude Code knows the bridge ===

    get _bridge() { return path.join(this._folder, 'bridge.js'); }

    _addArguments() {
        return ['mcp', 'add', '--scope', 'user', 'sqlwayfarer', '-e', 'ELECTRON_RUN_AS_NODE=1', '--', this._command, this._bridge, this._folder];
    }

    _manualCommand() {
        return ['claude', ...this._addArguments()].map(part => (/[\s\\()&]/.test(part) ? `"${part}"` : part)).join(' ');
    }

    _copyBridge() {
        fs.mkdirSync(this._folder, { recursive: true });
        fs.copyFileSync(this._bridgeFile, this._bridge);
    }

    async install() {
        this._copyBridge();
        if (this._cli) {
            // "add" refuses a name that is already there.
            await this._cli(['mcp', 'remove', '--scope', 'user', 'sqlwayfarer']).catch(() => {});
            await this._cli(this._addArguments());
        }
        this._write('access.json', { ...this._access(), installed: { command: this._command, bridge: this._bridge } });
        await this.refresh();
    }

    async uninstall() {
        const access = this._access();
        this._write('access.json', { ...access, installed: null });
        await this.refresh();
        if (this._cli) await this._cli(['mcp', 'remove', '--scope', 'user', 'sqlwayfarer']).catch(() => {});
    }

    // A new version of the extension brings its bridge; VS Code may have moved.
    async start() {
        try {
            const { installed } = this._access();
            if (!installed || !this._isEnabled()) return;
            if (installed.command !== this._command) await this.install();
            else this._copyBridge();
        } catch (error) {
            console.error('The connection of Claude Code could not be renewed:', error.message);
        }
    }

    // === The pipe ===

    // Open while a tab is connected and Claude Code was connected; called whenever one of them
    // changes, or a tab comes to the front (the last window used is asked first).
    refresh() {
        this._work = this._work.then(() => this._refresh()).catch(error => console.error('Claude Code cannot reach this window:', error.message));
        return this._work;
    }

    async _refresh() {
        const wanted = !this._disposed && this._isEnabled() && !!this._access().installed && this._sources().length > 0;
        if (!wanted) return this._close();
        if (!this._server) {
            const id = crypto.randomBytes(8).toString('hex');
            const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\sqlwayfarer-${id}` : path.join(os.tmpdir(), `sqlwayfarer-${id}.sock`);
            this._token = crypto.randomBytes(32).toString('hex');
            const server = net.createServer(socket => this._onSocket(socket));
            await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipe, resolve); });
            server.on('error', error => console.error('The pipe of Claude Code failed:', error.message));
            if (process.platform !== 'win32') fs.chmodSync(pipe, 0o600);
            this._server = server;
            this._pipe = pipe;
        }
        this._write(path.basename(this._windowFile), { pipe: this._pipe, token: this._token });
    }

    _close() {
        fs.rmSync(this._windowFile, { force: true });
        if (this._server) this._server.close();
        this._server = null;
    }

    dispose() {
        this._disposed = true;
        this._close();
    }

    _onSocket(socket) {
        let received = '';
        socket.setEncoding('utf8');
        socket.on('error', () => socket.destroy());
        socket.on('data', async chunk => {
            received += chunk;
            if (received.length > MAX_REQUEST) return socket.destroy();
            if (!received.endsWith('\n')) return;
            const line = received;
            received = '';
            let request;
            try { request = JSON.parse(line); } catch { return socket.destroy(); }
            const given = Buffer.from(String(request.token || ''));
            const expected = Buffer.from(this._token);
            if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return socket.destroy();
            const answer = await this.call(request.tool, request.args || {});
            if (!socket.destroyed) socket.end(`${JSON.stringify(answer)}\n`);
        });
    }

    // === A call of Claude ===

    async call(tool, args) {
        try {
            return await this._call(tool, args);
        } catch (error) {
            if (!(error instanceof reader.ReadError)) console.error(`Claude: ${tool} failed:`, error.message);
            return { text: error.message, isError: true };
        }
    }

    async _call(tool, args) {
        const { databases, installed } = this._access();
        if (!installed || !this._isEnabled()) return { elsewhere: true, isError: true, text: 'The user turned the connection off in SQL Wayfarer.' };
        const sources = this._sources();
        if (tool === 'list_databases') return this._list(sources, databases);

        const database = String(args.database || '');
        const source = sources.find(entry => databases[keyOf(entry.server, database)]);
        if (!source) {
            return { elsewhere: true, isError: true, text: `You may not read "${database}", or its server is not connected. Ask the user to open its connection in SQL Wayfarer, then to allow it in Domains > Write with Claude. Do not try another way.` };
        }
        const hidden = reader.hider(databases[keyOf(source.server, database)].exclude);
        const run = (sql, params) => source.run(database, sql, params);
        let result;
        if (tool === 'overview') result = await reader.overview(run, hidden);
        else if (tool === 'search') result = await reader.search(run, args, hidden);
        else if (tool === 'read_objects') result = await reader.readObjects(run, args, hidden);
        else if (tool === 'who_uses') result = await reader.whoUses(run, args, hidden);
        else if (tool === 'check_domain' || tool === 'save_domain') result = await this._domain(tool, run, await this._spelled(run), args.domain, hidden);
        else throw new reader.ReadError(`Unknown tool: ${tool}`);
        if (result.objects && result.objects.length) this._remember(source.server, database, result.objects);
        return { text: result.text, isError: !!result.isError };
    }

    // The database as the server writes it: it is the key of the domains.
    async _spelled(run) {
        return (await run('SELECT DB_NAME() AS name'))[0].name;
    }

    async _list(sources, allowed) {
        const { domains } = await this._storage.list();
        const lines = [];
        for (const { server } of sources) {
            for (const [key, { name }] of Object.entries(allowed)) {
                if (key !== keyOf(server, name)) continue;
                const written = domains.filter(domain => domain.database.toLowerCase() === name.toLowerCase());
                lines.push(`${name} (on ${server})${written.length ? `, domains: ${written.map(domain => `${domain.id} "${domain.title}"`).join(', ')}` : ', no domain yet'}`);
            }
        }
        if (lines.length) return { text: lines.join('\n') };
        return { elsewhere: true, isError: true, text: 'The user has not allowed any database of the connected servers yet. Ask them to do it in SQL Wayfarer: Domains > Write with Claude.' };
    }

    async _domain(tool, run, database, value, hidden) {
        const { domain, problems } = await reader.checkWritten(run, database, value, hidden);
        if (problems.length) {
            return { isError: true, text: `${tool === 'save_domain' ? 'Not saved. ' : ''}${problems.length} problem${problems.length > 1 ? 's' : ''}:\n${problems.map(problem => `- ${problem}`).join('\n')}` };
        }
        if (tool === 'check_domain') return { text: 'Everything the domain names and quotes is in the database. That does not prove your reading of the code: read it once more, then save_domain.' };
        const before = await this._storage.get(database, domain.id);
        for (const rule of domain.rules) {
            const old = before && before.rules.find(entry => entry.title === rule.title);
            if (!old) continue;
            // What was accepted, or tested, is a text: another one has to be looked at again.
            if (old.status === 'rejected' || old.text === rule.text) rule.status = old.status;
            if (old.text === rule.text && old.tested) rule.tested = old.tested;
        }
        await this._storage.save(domain);
        await this._onSaved(domain);
        return { text: `Saved. The user sees "${domain.title}" in the Domains tab of SQL Wayfarer, with ${domain.rules.length} rules to accept or reject.` };
    }

    _remember(server, database, objects) {
        try {
            const file = this._readsFile(server, database);
            const reads = this._read(file);
            const time = new Date().toISOString();
            for (const name of objects) reads[name] = time;
            this._write(file, reads);
            this._onRead();
        } catch (error) {
            console.error('What Claude read could not be written down:', error.message);
        }
    }
}

module.exports = ClaudeLink;
