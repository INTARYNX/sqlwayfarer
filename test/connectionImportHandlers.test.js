const assert = require('assert');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const ConnectionImportHandlers = require('../panels/handlers/ConnectionImportHandlers');

const fixture = path.join(__dirname, 'fixtures', 'registered-servers.regsrvr');

function setup({ saved = [], answers = {}, manager = null } = {}) {
	const posted = [];
	const messages = { info: [], error: [] };
	const saves = [];
	const added = [];
	const storage = {
		getSavedConnections: () => saved,
		addGroups: async groups => { added.push(...groups); },
		saveConnections: async configs => {
			for (const config of configs) saves.push(config);
			return { saved: configs.filter(c => c.name !== 'FAIL').map(c => c.name), failed: configs.filter(c => c.name === 'FAIL').map(c => c.name) };
		}
	};
	const offered = [];
	const ui = {
		pickSource: async () => answers.source,
		pickCmsConnection: async () => answers.cms,
		pickFile: async () => answers.file,
		pickEntries: async plan => { offered.push(plan); return answers.pick ? answers.pick(plan) : plan; },
		info: m => messages.info.push(m),
		error: m => messages.error.push(m)
	};
	let reloaded = 0;
	const handlers = new ConnectionImportHandlers(m => posted.push(m), storage, { createManager: () => manager, ui, onImported: async () => { reloaded++; } });
	return { handlers, posted, messages, saves, added, offered, reloaded: () => reloaded };
}

const fakeManager = (rows, { fail } = {}) => {
	const state = { connectedTo: null, disposed: false };
	return Object.assign(state, {
		connectWithSaved: async name => { if (fail) throw new Error(fail); state.connectedTo = name; },
		executeQuery: async sql => ({ recordset: /server_groups/.test(sql) ? rows.groups : rows.servers }),
		dispose: async () => { state.disposed = true; }
	});
};

suite('ConnectionImportHandlers: registered servers file', () => {
	test('the servers of the file are offered and the chosen ones saved with their group', async () => {
		const { handlers, posted, saves, offered, reloaded } = setup({ answers: { source: 'file', file: fixture } });
		await handlers.handleImportConnections();
		assert.strictEqual(offered[0].length, 5);
		assert.deepStrictEqual(saves.map(s => [s.name, s.group || '']), [['Local dev', ''], ['ERP', 'Production'], ['Paris', 'Production/Europe'], ['Azure', 'Production/Europe'], ['Sandbox', 'Production/R&D lab']]);
		// What the file says is kept; a server it says nothing about starts like a new connection
		// (an Azure host keeps its certificate validated, not trusted).
		assert.deepStrictEqual(saves.map(s => [s.name, s.encrypt, s.trustServerCertificate]), [
			['Local dev', false, true], ['ERP', true, false], ['Paris', true, true], ['Azure', true, false], ['Sandbox', false, true]
		]);
		assert.deepStrictEqual(posted, [{ command: 'connectionsImported', added: 5, overwritten: 0, failed: 0, skipped: 0 }]);
		assert.strictEqual(reloaded(), 1);
		assert.ok(saves.every(s => !('password' in s)));
	});

	test('only the checked servers are saved; a name already saved counts as overwritten', async () => {
		const { handlers, posted, saves } = setup({
			saved: [{ name: 'ERP', server: 'old' }],
			answers: { source: 'file', file: fixture, pick: plan => plan.filter(p => ['ERP', 'Paris'].includes(p.config.name)) }
		});
		await handlers.handleImportConnections();
		assert.deepStrictEqual(saves.map(s => s.name), ['ERP', 'Paris']);
		assert.deepStrictEqual(posted[0], { command: 'connectionsImported', added: 1, overwritten: 1, failed: 0, skipped: 0 });
	});

	test('a failed save is counted, the others go on', async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlwf-regsrvr-'));
		const file = path.join(dir, 'x.regsrvr');
		await fs.writeFile(file, '<S><RegisteredServer><Name>FAIL</Name><ServerName>a</ServerName></RegisteredServer><RegisteredServer><Name>OK</Name><ServerName>b</ServerName></RegisteredServer></S>');
		try {
			const { handlers, posted } = setup({ answers: { source: 'file', file } });
			await handlers.handleImportConnections();
			assert.deepStrictEqual(posted[0], { command: 'connectionsImported', added: 1, overwritten: 0, failed: 1, skipped: 0 });
		} finally { await fs.rm(dir, { recursive: true, force: true }); }
	});

	test('an exception anywhere is told to the user, not lost', async () => {
		const { handlers, messages } = setup({ answers: { source: 'file', file: fixture, pick: () => { throw new Error('picker broke'); } } });
		await handlers.handleImportConnections();
		assert.ok(/Import failed: picker broke/.test(messages.error[0]));
	});

	test('a named pipe is counted as skipped, the others are offered', async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlwf-regsrvr-'));
		const file = path.join(dir, 'x.regsrvr');
		await fs.writeFile(file, '<S><RegisteredServer><Name>Pipe</Name><ServerName>np:\\\\h\\pipe\\q</ServerName></RegisteredServer><RegisteredServer><Name>OK</Name><ServerName>b</ServerName></RegisteredServer></S>');
		try {
			const { handlers, posted } = setup({ answers: { source: 'file', file } });
			await handlers.handleImportConnections();
			assert.deepStrictEqual(posted[0], { command: 'connectionsImported', added: 1, overwritten: 0, failed: 0, skipped: 1, reasons: [posted[0].reasons[0]] });
			assert.ok(/^Pipe: /.test(posted[0].reasons[0]), posted[0].reasons[0]);
		} finally { await fs.rm(dir, { recursive: true, force: true }); }
	});

	test('cancelling at any step saves nothing', async () => {
		for (const answers of [{}, { source: 'file' }, { source: 'file', file: fixture, pick: () => undefined }, { source: 'file', file: fixture, pick: () => [] }]) {
			const { handlers, posted, saves } = setup({ answers });
			await handlers.handleImportConnections();
			assert.deepStrictEqual([posted, saves], [[], []]);
		}
	});

	test('a file that is not a registered servers export, or does not exist, is explained', async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlwf-regsrvr-'));
		const file = path.join(dir, 'x.regsrvr');
		await fs.writeFile(file, 'hello');
		try {
			const bad = setup({ answers: { source: 'file', file } });
			await bad.handlers.handleImportConnections();
			assert.ok(/Not a registered servers file/.test(bad.messages.error[0]));
			const missing = setup({ answers: { source: 'file', file: path.join(dir, 'nope.regsrvr') } });
			await missing.handlers.handleImportConnections();
			assert.ok(/Cannot read the file/.test(missing.messages.error[0]));
			assert.deepStrictEqual([bad.saves, missing.saves], [[], []]);
		} finally { await fs.rm(dir, { recursive: true, force: true }); }
	});
});

suite('ConnectionImportHandlers: Central Management Server', () => {
	const rows = {
		groups: [{ server_group_id: 1, parent_id: null, name: 'DatabaseEngineServerGroup', is_system_object: true }, { server_group_id: 2, parent_id: 1, name: 'Prod', is_system_object: false }],
		servers: [{ server_group_id: 2, name: 'ERP', server_name: 'erp,1444', description: '' }, { server_group_id: 1, name: 'Dev', server_name: 'dev', description: '' }]
	};

	test('connects with the chosen saved connection, reads, closes, and saves what is checked', async () => {
		const manager = fakeManager(rows);
		const { handlers, posted, saves } = setup({ saved: [{ name: 'CMS', server: 'cms-host' }], answers: { source: 'cms', cms: 'CMS' }, manager });
		await handlers.handleImportConnections();
		assert.strictEqual(manager.connectedTo, 'CMS');
		assert.strictEqual(manager.disposed, true);
		assert.deepStrictEqual(saves.map(s => [s.name, s.server, s.port, s.group || '', s.authType]), [['ERP', 'erp', '1444', 'Prod', 'windows'], ['Dev', 'dev', '', '', 'windows']]);
		assert.deepStrictEqual(posted[0], { command: 'connectionsImported', added: 2, overwritten: 0, failed: 0, skipped: 0 });
	});

	test('without any saved connection, the user is told to save the CMS one first', async () => {
		const { handlers, messages, posted } = setup({ answers: { source: 'cms' } });
		await handlers.handleImportConnections();
		assert.ok(/Save the connection/.test(messages.info[0]));
		assert.deepStrictEqual(posted, []);
	});

	test('a CMS that cannot be reached is explained, and the connection is closed', async () => {
		const manager = fakeManager(rows, { fail: 'Login failed' });
		const { handlers, messages, saves } = setup({ saved: [{ name: 'CMS' }], answers: { source: 'cms', cms: 'CMS' }, manager });
		await handlers.handleImportConnections();
		assert.ok(/Could not read the Central Management Server of 'CMS': Login failed/.test(messages.error[0]));
		assert.strictEqual(manager.disposed, true);
		assert.deepStrictEqual(saves, []);
	});

	test('a permission error names the role to ask for', async () => {
		const manager = fakeManager(rows, { fail: "The SELECT permission was denied on the object 'sysmanagement_shared_registered_servers'" });
		const { handlers, messages } = setup({ saved: [{ name: 'CMS' }], answers: { source: 'cms', cms: 'CMS' }, manager });
		await handlers.handleImportConnections();
		assert.ok(/ServerGroupReaderRole/.test(messages.error[0]));
	});

	test('an empty CMS says so', async () => {
		const manager = fakeManager({ groups: [], servers: [] });
		const { handlers, messages, posted } = setup({ saved: [{ name: 'CMS' }], answers: { source: 'cms', cms: 'CMS' }, manager });
		await handlers.handleImportConnections();
		assert.ok(/No registered server/.test(messages.info[0]));
		assert.deepStrictEqual(posted, []);
	});
});

suite('ConnectionImportHandlers: CSV, groups and the Central Management Server as a target', () => {
	let dir;
	suiteSetup(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlwf-csv-'));
		await fs.writeFile(path.join(dir, 'servers.csv'), 'server;name;group;password\nerp,1444;ERP;Prod\\Europe;secret1\nweb;;;\nbad;Bad;;\n;Nobody;;\n'.replace('erp,1444', '"erp,1444"'));
	});
	suiteTeardown(() => fs.rm(dir, { recursive: true, force: true }));

	test('the servers of a CSV go below the group of the menu, without their passwords', async () => {
		const { handlers, posted, saves } = setup({ answers: { source: 'csv', file: path.join(dir, 'servers.csv') } });
		await handlers.handleImportConnections({ group: 'Mine' });
		assert.deepStrictEqual(saves.map(s => [s.name, s.server, s.port, s.group]), [['ERP', 'erp', '1444', 'Mine/Prod/Europe'], ['web', 'web', '', 'Mine'], ['Bad', 'bad', '', 'Mine']]);
		assert.ok(!JSON.stringify([saves, posted]).includes('secret1'));
		assert.deepStrictEqual(posted, [{ command: 'connectionsImported', added: 3, overwritten: 0, failed: 0, skipped: 1, reasons: ['Nobody: no server'], passwords: true }]);
	});

	test('an empty group of an SSMS file is kept', async () => {
		const { handlers, added } = setup({ answers: { source: 'file', file: fixture } });
		await handlers.handleImportConnections({ group: 'Mine' });
		assert.ok(added.length > 0 && added.every(group => group.path.startsWith('Mine/')), JSON.stringify(added));
	});

	test('into a Central Management Server: nothing is saved here, what is there stays', async () => {
		const ran = [];
		const manager = {
			connectWithSaved: async () => {},
			executeQuery: async (sql, params) => {
				if (/server_groups/.test(sql) && !params) return { recordset: [{ server_group_id: 1, parent_id: null, name: 'root', is_system_object: true }] };
				if (/registered_servers/.test(sql) && !params) return { recordset: [{ server_id: 9, server_group_id: 1, name: 'WEB', server_name: 'web' }] };
				if (/HAS_PERMS/.test(sql)) return { recordset: [{ can_write: 1 }] };
				ran.push(params);
				return { recordset: [{ id: 100 + ran.length }] };
			},
			dispose: async () => {}
		};
		const { handlers, posted, saves } = setup({ answers: { source: 'csv', file: path.join(dir, 'servers.csv') }, manager });
		await handlers.handleImportConnections({ cms: 'CMS', groupId: 1 });
		assert.deepStrictEqual(saves, []);
		assert.deepStrictEqual(ran, [
			{ name: 'Prod', description: '', parentId: 1 }, { name: 'Europe', description: '', parentId: 101 },
			{ name: 'ERP', description: '', parentId: 102, server: 'erp,1444' }, { name: 'Bad', description: '', parentId: 1, server: 'bad' }]);
		assert.deepStrictEqual([posted[0].added, posted[0].skipped], [2, 2]);
	});
});
