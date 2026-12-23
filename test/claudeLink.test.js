const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ClaudeLink = require('../panels/ClaudeLink');
const ClaudeHandlers = require('../panels/handlers/ClaudeHandlers');
const DomainStorage = require('../storage/DomainStorage');
const { findClaude } = require('../panels/claudeCli');
const { TOOLS, GUIDE } = require('../claude/bridge');
const { readDomain } = require('../database/businessDomain');

const bridgeFile = path.join(__dirname, '..', 'claude', 'bridge.js');

// Enough of a server for one procedure and one table.
async function fakeRun(database, sql) {
	if (/DB_NAME\(\)/.test(sql)) return [{ name: 'Shop' }];
	if (/dm_exec_describe/.test(sql) || /extended_properties/.test(sql)) return [];
	if (/LEFT JOIN sys\.columns/.test(sql)) return [{ object_name: 'dbo.A', column_name: 'Id' }, { object_name: 'dbo.P', column_name: null }];
	if (/sql_modules/.test(sql)) return [{ object_name: 'dbo.P', definition: 'CREATE PROC dbo.P AS UPDATE dbo.A SET Id = 0' }];
	if (/o\.object_id AS id/.test(sql)) return [{ id: 1, name: 'dbo.P', type: 'P', parent: null }];
	return [];
}
const domain = () => ({
	format: 'sqlwayfarer.domain', formatVersion: 1, id: 'x', title: 'X', database: 'Shop', summary: '', tables: [{ name: 'dbo.A', role: '', columns: ['Id'] }], links: [], snippets: [],
	rules: ['One', 'Two', 'Three'].map(title => ({ kind: 'trap', title, text: `about ${title}`, about: [{ object: 'dbo.A' }], sources: [{ type: 'code', object: 'dbo.P', quote: 'SET Id = 0' }] }))
});

suite('Claude: the connection', () => {
	let folder, link, enabled, sources, ran, saved;
	setup(async () => {
		folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer claude '));
		enabled = true;
		ran = [];
		saved = [];
		sources = [{ server: 'Srv', run: fakeRun }];
		link = make();
	});
	teardown(() => { link.dispose(); fs.rmSync(folder, { recursive: true, force: true }); });
	const make = (more = {}) => new ClaudeLink({
		folder, bridgeFile, isEnabled: () => enabled, sources: () => sources, storage: new DomainStorage(path.join(folder, 'domains')),
		onSaved: async written => { saved.push(written.id); }, onRead: () => {}, cli: async args => { ran.push(args); }, ...more
	});
	const read = (database = 'Shop', on = link) => on.call('read_objects', { database, names: ['dbo.P'] });

	test('nothing is read before the user connects and allows, nor after they take it back', async () => {
		link.allow('srv', 'shop');
		assert.strictEqual((await read()).isError, true);
		await link.install();
		assert.match((await read()).text, /UPDATE dbo\.A/);
		assert.match((await read('Other')).text, /may not read "Other"/);
		// Another window sees it at once: the answer is in the folder.
		const other = make();
		other.forbid('Srv', 'Shop');
		assert.strictEqual((await read()).elsewhere, true);
		link.allow('Srv', 'Shop');
		enabled = false;
		assert.strictEqual((await read()).isError, true);
	});

	test('the same database on another server is another answer', async () => {
		await link.install();
		link.allow('Production', 'Shop');
		assert.strictEqual((await read()).isError, true);
	});

	test('what was read is listed, and forgotten with the access', async () => {
		await link.install();
		link.allow('Srv', 'Shop');
		await read();
		assert.deepStrictEqual(link.state('srv', 'SHOP').reads.map(entry => entry.name), ['dbo.P']);
		link.forbid('Srv', 'Shop');
		link.allow('Srv', 'Shop', 'P');
		assert.deepStrictEqual(link.state('Srv', 'Shop').reads, []);
		assert.match((await read()).text, /Not found/);
	});

	test('a damaged file allows nothing', async () => {
		await link.install();
		link.allow('Srv', 'Shop');
		fs.writeFileSync(path.join(folder, 'access.json'), '{');
		assert.strictEqual((await read()).isError, true);
	});

	test('a domain is saved when it is right; the answers to unchanged rules stay', async () => {
		await link.install();
		link.allow('Srv', 'Shop');
		const wrong = domain();
		wrong.rules[0].sources[0].quote = 'SET Id = 1';
		assert.match((await link.call('save_domain', { database: 'shop', domain: wrong })).text, /Not saved[^]*"One"/);
		assert.deepStrictEqual(saved, []);
		assert.ok(!(await link.call('save_domain', { database: 'shop', domain: domain() })).isError);
		const storage = new DomainStorage(path.join(folder, 'domains'));
		const kept = await storage.get('Shop', 'x');
		kept.rules[0].status = kept.rules[1].status = 'accepted';
		kept.rules[2].status = 'rejected';
		await storage.save(kept);
		const again = domain();
		again.rules[1].text = again.rules[2].text = 'changed';
		await link.call('save_domain', { database: 'Shop', domain: again });
		assert.deepStrictEqual((await storage.get('Shop', 'x')).rules.map(rule => rule.status), ['accepted', 'proposed', 'rejected']);
		assert.deepStrictEqual(saved, ['x', 'x']);
		assert.match((await link.call('list_databases', {})).text, /^Shop \(on Srv\), domains: x "X"/);
	});

	test('Claude Code is given the bridge, and given it again when VS Code moved', async () => {
		await link.install();
		assert.deepStrictEqual(ran.map(args => args[1]), ['remove', 'add']);
		assert.deepStrictEqual(ran[1].slice(-4), ['--', process.execPath, path.join(folder, 'bridge.js'), folder]);
		await link.start();
		assert.strictEqual(ran.length, 2);
		const moved = make({ command: 'elsewhere' });
		await moved.start();
		assert.strictEqual(ran.length, 4);
		assert.ok(ran[3].includes('elsewhere'));
		moved.dispose();
		await link.uninstall();
		assert.strictEqual(link.state('Srv', null).installed, false);
	});

	test('a refused token closes the door', async () => {
		await link.install();
		const window = fs.readdirSync(folder).find(name => name.startsWith('window-'));
		const { pipe } = JSON.parse(fs.readFileSync(path.join(folder, window), 'utf8'));
		const answer = await new Promise(resolve => {
			let received = '';
			const socket = require('net').connect(pipe, () => socket.write('{"token":"no","tool":"list_databases"}\n'));
			socket.on('data', chunk => { received += chunk; });
			socket.on('error', () => {});
			socket.on('close', () => resolve(received));
		});
		assert.strictEqual(answer, '');
	});

	// The real process, as Claude Code starts it.
	test('the bridge speaks MCP, survives a crashed window, and says when nobody is there', async () => {
		await link.install();
		link.allow('Srv', 'Shop');
		fs.writeFileSync(path.join(folder, 'window-0-dead.json'), JSON.stringify({ pipe: process.platform === 'win32' ? '\\\\.\\pipe\\sqlwayfarer-none' : path.join(folder, 'none.sock'), token: 'x' }));
		const child = spawn(process.execPath, [path.join(folder, 'bridge.js'), folder], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
		const waiting = new Map();
		let received = '';
		child.stdout.on('data', chunk => {
			received += chunk;
			const lines = received.split('\n');
			received = lines.pop();
			for (const line of lines) { const message = JSON.parse(line); waiting.get(message.id)(message); }
		});
		let id = 0;
		const ask = (method, params) => new Promise(resolve => { waiting.set(++id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
		try {
			assert.strictEqual((await ask('server/discover')).error.code, -32601);
			const hello = (await ask('initialize', { protocolVersion: '2025-06-18' })).result;
			assert.strictEqual(hello.protocolVersion, '2025-06-18');
			child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
			assert.deepStrictEqual((await ask('tools/list')).result.tools.map(tool => tool.name), TOOLS.map(tool => tool.name));
			const call = async (name, args) => (await ask('tools/call', { name, arguments: args })).result;
			assert.match((await call('read_objects', { database: 'Shop', names: ['dbo.P'] })).content[0].text, /UPDATE dbo\.A/);
			assert.strictEqual((await call('domain_guide')).content[0].text, GUIDE);
			assert.strictEqual((await ask('tools/call', { name: 'drop_everything' })).error.code, -32602);
			sources = [];
			await link.refresh();
			const alone = await call('list_databases');
			assert.ok(alone.isError && /not connected/.test(alone.content[0].text));
		} finally {
			child.stdin.end();
			await new Promise(resolve => child.on('exit', resolve));
		}
	});

	test('every tool of the bridge is known on the other side', async () => {
		await link.install();
		link.allow('Srv', 'Shop');
		for (const { name } of TOOLS.filter(tool => tool.name !== 'domain_guide')) assert.ok(!/Unknown tool/.test((await link.call(name, { database: 'Shop' })).text), name);
	});

	test('the page: one question for a database, asked once', async () => {
		const posted = [];
		const questions = [];
		let answer = false;
		const handlers = new ClaudeHandlers(message => posted.push(message), {
			link, connectionManager: { isConnected: () => true, getServerName: () => 'Srv' },
			ui: { confirm: async message => { questions.push(message); return answer; }, copy: async text => { posted.push({ copied: text }); }, openClaude: null }
		});
		await handlers.handleInstall(true);
		handlers.handleState('Shop');
		await handlers.handleAccess('Shop', true, '');
		assert.strictEqual(posted.at(-1).allowed, false);
		answer = true;
		await handlers.handleAccess('Shop', true, '');
		await handlers.handleAccess('Shop', true, 'hr.*');
		assert.strictEqual(questions.length, 2);
		assert.deepStrictEqual([posted.at(-1).allowed, posted.at(-1).exclude], [true, 'hr.*']);
		await handlers.handleAsk('Shop', '', 'open', ['dbo.A', 'dbo.B']);
		assert.match(posted.findLast(message => message.copied).copied, /schema[^]*Shop[^]*dbo\.A, dbo\.B[^]*A schema only/);
		await handlers.handleAsk('Shop', 'les factures', 'open');
		assert.match(posted.findLast(message => message.copied).copied, /Shop database: les factures/);
	});
});

suite('Claude: the guide and the program', () => {
	test('the format in the guide is one the extension reads', () => {
		const json = /## Format\n([^]*?)\n## Sources/.exec(GUIDE)[1].replace(/\s+\/\/ .*$/gm, '');
		const { domain: read, problems } = readDomain(json);
		assert.deepStrictEqual(problems, []);
		assert.strictEqual(read.rules[0].instead, read.snippets[0].title);
		assert.deepStrictEqual(read.rules[0].on, ['read']);
	});

	test('Claude Code is found in its extension, the PATH, npm, or nowhere', () => {
		const at = (...parts) => path.join(path.resolve('/'), ...parts);
		const found = (file, platform = 'win32') => findClaude({ extensionPath: at('ext'), env: { PATH: at('npm') }, home: at('home'), platform, exists: candidate => candidate === file });
		for (const file of [at('ext', 'resources', 'native-binary', 'claude.exe'), at('npm', 'claude.exe'), at('npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), at('home', '.local', 'bin', 'claude.exe')]) assert.strictEqual(found(file), file);
		assert.strictEqual(found(at('npm', 'claude'), 'linux'), at('npm', 'claude'));
		assert.strictEqual(found(at('npm', 'claude.cmd')), null);
	});
});
