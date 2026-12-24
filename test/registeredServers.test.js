const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const GroupPaths = require('../webview/groupPaths');
const ConnectionStorage = require('../storage/ConnectionStorage');
const RegisteredServerHandlers = require('../panels/handlers/RegisteredServerHandlers');
const { parseServersCsv, buildServersCsv, CSV_TEMPLATE } = require('../database/connectionCsv');
const { parseRegisteredServersFile } = require('../database/regsrvrImport');
const { buildRegisteredServersFile } = require('../database/regsrvrExport');
const { changeCms } = require('../database/cmsAdmin');

// The rows of the tree are pure: the page is not needed to check them.
const source = fs.readFileSync(path.join(__dirname, '..', 'webview', 'sidebarConnections.js'), 'utf8');
const registeredServerRows = new Function('GroupPaths', source + '\nreturn registeredServerRows;')(GroupPaths);

const CONNECTIONS = [
	{ name: 'zeta', server: 'srv' },
	{ name: 'ERP', server: 'erp-sql', port: 1444, database: 'Erp', authType: 'sql', username: 'sa', group: 'Production', production: true },
	{ name: 'beta10', server: 'b10', group: 'Production/Europe' },
	{ name: 'beta2', server: 'special', group: 'Production/Europe' },
	{ name: 'CMS', server: 'cms-sql', authType: 'windows', isCms: true }
];
const TREE = {
	rootId: 1, canWrite: true,
	groups: [{ id: 5, parentId: 1, name: 'Finance', description: '' }, { id: 6, parentId: 5, name: 'Payroll', description: '' }],
	servers: [{ id: 3, groupId: 6, name: 'FIN01', server: 'fin01,1433', description: '' }, { id: 4, groupId: 1, name: 'hub', server: 'hub', description: '' }]
};

function rows({ connections = CONNECTIONS, groups = [], cms = new Map(), needle = '', closed = [], opened = [] } = {}) {
	return registeredServerRows({ connections, groups, cms, needle, openNames: ['ERP'], lastConnection: 'zeta' },
		(key, byDefault = true) => byDefault ? !closed.includes(key) : opened.includes(key));
}
const draw = list => list.map(row => `${'  '.repeat(row.depth)}${row.note || row.label}${row.count === undefined ? '' : ` (${row.count})`}`);

function memoryContext() {
	const secrets = new Map();
	const state = new Map();
	return {
		secrets: { get: async k => secrets.get(k), store: async (k, v) => { secrets.set(k, v); }, delete: async k => { secrets.delete(k); } },
		globalState: { get: k => state.get(k), update: async (k, v) => { state.set(k, v); } },
		kept: secrets
	};
}
async function storageWith(connections = CONNECTIONS, context = memoryContext()) {
	const storage = new ConnectionStorage(context);
	await storage.initialize();
	for (const connection of connections) await storage.saveConnection({ password: connection.authType === 'windows' ? '' : `of ${connection.name}`, ...connection });
	return { storage, context };
}
const groupOf = (storage, name) => storage.getConnection(name).group;

suite('registered servers: the tree', () => {
	test('groups first, then their servers, sorted as people do; the Central Management Servers apart', () => {
		assert.deepStrictEqual(draw(rows({ groups: [{ path: 'Empty', description: '' }] })), [
			'Local Server Groups (4)', '  Empty (0)', '  Production (3)', '    Europe (2)', '      beta2', '      beta10', '    ERP', '  zeta',
			'Central Management Servers (1)', '  CMS']);
	});

	test('a closed group hides what it holds, and stays: it is the only way to open it again', () => {
		assert.deepStrictEqual(draw(rows({ closed: ['group:Production', 'cms'] })), ['Local Server Groups (4)', '  Production (3)', '  zeta', 'Central Management Servers (1)']);
	});

	test('the filter opens the groups of what matches; a group that matches shows what it holds', () => {
		assert.deepStrictEqual(draw(rows({ needle: 'special', closed: ['local', 'group:Production'] })), ['Local Server Groups (1)', '  Production (1)', '    Europe (1)', '      beta2', 'Central Management Servers (1)']);
		assert.deepStrictEqual(draw(rows({ needle: 'europe' })).slice(0, 5), ['Local Server Groups (2)', '  Production (2)', '    Europe (2)', '      beta2', '      beta10']);
		assert.deepStrictEqual(draw(rows({ needle: 'nothing' })).slice(0, 2), ['Local Server Groups (0)', '  No server matches.']);
	});

	test('a Central Management Server is closed until it is opened, then says what happens', () => {
		const open = state => draw(rows({ connections: [CONNECTIONS[4]], opened: ['cms:CMS'], cms: new Map([['CMS', state]]) })).slice(3);
		assert.deepStrictEqual(open({ loading: true }), ['  CMS', '    Reading the servers…']);
		assert.deepStrictEqual(open({ error: 'Login failed' }), ['  CMS', '    Login failed']);
		assert.deepStrictEqual(open({ tree: { rootId: 1, groups: [], servers: [] } }), ['  CMS', '    No server registered.']);
		assert.deepStrictEqual(open({ tree: TREE }), ['  CMS', '    Finance', '      Payroll', '        FIN01', '    hub']);
	});

	test('the filter looks into the Central Management Servers already read', () => {
		const found = draw(rows({ connections: [CONNECTIONS[4]], needle: 'fin01', cms: new Map([['CMS', { tree: TREE }]]) }));
		assert.deepStrictEqual(found.slice(2), ['Central Management Servers (1)', '  CMS', '    Finance', '      Payroll', '        FIN01']);
	});

	test('what a reader of the Central Management Server cannot do is not offered', () => {
		const reader = rows({ connections: [CONNECTIONS[4]], opened: ['cms:CMS'], cms: new Map([['CMS', { tree: { ...TREE, canWrite: false } }]]) });
		assert.ok(reader.filter(row => /^cms(Group|Server)$/.test(row.kind)).every(row => !row.renames && !row.drags));
	});

	test('the marks of a server: production, open, last used', () => {
		const byLabel = Object.fromEntries(rows().filter(row => row.kind).map(row => [row.label, row]));
		assert.deepStrictEqual(byLabel.ERP.badges.map(badge => badge.title), ['Production connection', 'Open in a tab']);
		assert.deepStrictEqual(byLabel.zeta.badges.map(badge => badge.title), ['Last used']);
		assert.strictEqual(byLabel.ERP.detail, 'erp-sql,1444 / Erp');
	});
});

suite('registered servers: groups in the storage', () => {
	test('an empty group stays after a restart, and a connection makes the groups of its path', async () => {
		const { storage, context } = await storageWith();
		await storage.saveGroup({ parent: 'Production', name: 'Asia', description: 'soon' });
		const again = new ConnectionStorage(context);
		await again.initialize();
		assert.deepStrictEqual(again.getGroups(), [{ path: 'Production', description: '' }, { path: 'Production/Asia', description: 'soon' }, { path: 'Production/Europe', description: '' }]);
	});

	test('a renamed or moved group takes along what it holds, and nothing that only looks like it', async () => {
		const { storage } = await storageWith([...CONNECTIONS, { name: 'other', server: 'o', group: 'Production2' }]);
		await storage.saveGroup({ name: 'Live' }, 'Production');
		assert.deepStrictEqual(['ERP', 'beta2', 'other'].map(name => groupOf(storage, name)), ['Live', 'Live/Europe', 'Production2']);
		await storage.saveGroup({ parent: 'Production2', name: 'Europe' }, 'Live/Europe');
		assert.deepStrictEqual([groupOf(storage, 'ERP'), groupOf(storage, 'beta2')], ['Live', 'Production2/Europe']);
	});

	test('a name taken, an empty one, or a group into itself is refused and changes nothing', async () => {
		const { storage } = await storageWith();
		const before = JSON.stringify([storage.getGroups(), storage.getSavedConnections()]);
		await assert.rejects(storage.saveGroup({ name: 'PRODUCTION' }), /already a group/);
		await assert.rejects(storage.saveGroup({ name: '  ' }), /Enter a name/);
		await assert.rejects(storage.saveGroup({ parent: 'Production/Europe', name: 'Production' }, 'Production'), /into itself/);
		assert.strictEqual(JSON.stringify([storage.getGroups(), storage.getSavedConnections()]), before);
	});

	test('a description survives a rename in the tree, and only the case of a name can change', async () => {
		const { storage } = await storageWith();
		await storage.saveGroup({ name: 'Production', description: 'careful' }, 'Production');
		await storage.saveGroup({ name: 'PRODUCTION' }, 'Production');
		assert.deepStrictEqual(storage.getGroups()[0], { path: 'PRODUCTION', description: 'careful' });
	});

	test('a deleted group takes its servers and their passwords, no other', async () => {
		const { storage, context } = await storageWith();
		assert.ok(context.kept.get('sqlwayfarer.password.beta2'));
		assert.deepStrictEqual((await storage.deleteGroup('Production/Europe')).sort(), ['beta10', 'beta2']);
		assert.deepStrictEqual(storage.getSavedConnections().map(c => c.name).sort(), ['CMS', 'ERP', 'zeta']);
		assert.deepStrictEqual([context.kept.get('sqlwayfarer.password.beta2'), context.kept.get('sqlwayfarer.password.ERP')], [undefined, 'of ERP']);
	});

	test('a duplicate has the password of its original', async () => {
		const { storage } = await storageWith();
		await storage.saveConnection({ ...storage.getConnection('ERP'), name: 'ERP (copy)', passwordFrom: 'ERP' });
		assert.strictEqual(await storage.getConnectionPassword('ERP (copy)'), 'of ERP');
		assert.ok(!('passwordFrom' in storage.getConnection('ERP (copy)')));
	});
});

suite('registered servers: the handlers', () => {
	async function open({ confirm = true, file = null, manager = null } = {}) {
		const { storage } = await storageWith();
		const posted = [];
		const opened = [];
		const questions = [];
		const handlers = new RegisteredServerHandlers(message => posted.push(message), storage, {
			createManager: () => manager,
			ui: { confirmDelete: async (...asked) => { questions.push(asked.join(' ')); return confirm; }, pickExportFile: async () => file },
			openConnection: async (name, options) => opened.push([name, options.newQuery])
		});
		return { storage, handlers, posted, opened, questions };
	}
	// Answers a CMS, and keeps the changes it is asked for.
	const cms = (fail = null) => {
		const ran = [];
		return {
			ran,
			connectWithSaved: async () => { if (fail) throw new Error(fail); },
			dispose: async () => {},
			executeQuery: async (sql, params) => {
				if (params) { ran.push([/sysmanagement_(\w+)/.exec(sql)[1], params]); return { recordset: [] }; }
				if (/HAS_PERMS/.test(sql)) return { recordset: [{ can_write: 1 }] };
				if (/server_groups/.test(sql)) return { recordset: [{ server_group_id: 1, parent_id: null, name: 'root', is_system_object: true }, { server_group_id: 5, parent_id: 1, name: 'Finance' }] };
				return { recordset: [{ server_id: 3, server_group_id: 5, name: 'FIN01', server_name: 'fin01,1433', description: 'x' }, { server_id: 4, server_group_id: 1, name: 'zeta', server_name: 'elsewhere' }, { server_id: 7, server_group_id: 1, name: 'erp', server_name: 'ERP-SQL,1444' }] };
			}
		};
	};

	test('deleting a group says how many servers go with it, and waits for the answer', async () => {
		const { storage, handlers, questions, posted } = await open({ confirm: false });
		await handlers.handleDeleteGroup('Production');
		assert.ok(/the 3 server registrations it holds/.test(questions[0]), questions[0]);
		assert.strictEqual(storage.getSavedConnections().length, 5);
		assert.deepStrictEqual(posted, []);
	});

	test('a server and a group are moved', async () => {
		const { storage, handlers, posted } = await open();
		await handlers.handleMove({ connection: 'zeta', to: 'Production/Europe' });
		await handlers.handleMove({ group: 'Production/Europe', to: '' });
		assert.deepStrictEqual([groupOf(storage, 'zeta'), groupOf(storage, 'beta2')], ['Europe', 'Europe']);
		assert.deepStrictEqual(posted.map(m => m.message), ['Moved to Production / Europe.', 'Moved to Local Server Groups.']);
	});

	for (const extension of ['csv', 'regsrvr']) {
		test(`an exported .${extension} is read again, without a password`, async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlwf-export-'));
			try {
				const file = path.join(dir, `x.${extension}`);
				const { handlers, posted } = await open({ file });
				await handlers.handleExport('');
				assert.ok(/^4 servers exported/.test(posted[0].message), posted[0].message);
				const text = fs.readFileSync(file, 'utf8');
				assert.ok(!text.includes('of ERP') && !text.includes('cms-sql'));
				const { entries } = extension === 'csv' ? parseServersCsv(text) : parseRegisteredServersFile(text);
				assert.deepStrictEqual(entries.map(e => [e.name, e.server, e.port, e.group]).sort(), [['ERP', 'erp-sql', '1444', 'Production'], ['beta10', 'b10', '', 'Production/Europe'], ['beta2', 'special', '', 'Production/Europe'], ['zeta', 'srv', '', '']]);
			} finally { fs.rmSync(dir, { recursive: true, force: true }); }
		});
	}

	test('a server of a Central Management Server is registered here the first time, then found again', async () => {
		const { storage, handlers, opened } = await open({ manager: cms() });
		await handlers.handleOpenCmsServer({ name: 'CMS', id: 3, newQuery: true });
		assert.deepStrictEqual([groupOf(storage, 'FIN01'), storage.getConnection('FIN01').authType], ['CMS/Finance', 'windows']);
		await handlers.handleOpenCmsServer({ name: 'CMS', id: 3 });
		await handlers.handleOpenCmsServer({ name: 'CMS', id: 7 });
		assert.deepStrictEqual(opened, [['FIN01', true], ['FIN01', false], ['ERP', false]]);
		assert.strictEqual(storage.getSavedConnections().length, 6);
	});

	test('a name already taken by another server is not overwritten', async () => {
		const { storage, handlers, opened } = await open({ manager: cms() });
		await handlers.handleOpenCmsServer({ name: 'CMS', id: 4 });
		assert.deepStrictEqual(opened, [['zeta (CMS)', false]]);
		assert.deepStrictEqual([storage.getConnection('zeta').server, storage.getConnection('zeta (CMS)').server], ['srv', 'elsewhere']);
	});

	test('a deletion in a Central Management Server is asked; a failure is told', async () => {
		const manager = cms();
		const refused = await open({ manager, confirm: false });
		await refused.handlers.handleCmsChange({ name: 'CMS', action: 'deleteGroup', values: { id: 5 }, label: 'Finance' });
		assert.deepStrictEqual([manager.ran, refused.posted], [[], []]);
		assert.ok(/"Finance" and every server it holds/.test(refused.questions[0]));
		const broken = await open({ manager: cms('Login failed') });
		await broken.handlers.handleCmsChange({ name: 'CMS', action: 'renameGroup', values: { id: 5, name: 'x' }, form: true });
		await broken.handlers.handleLoadCms('CMS');
		assert.deepStrictEqual(broken.posted, [{ command: 'registrationSaved', success: false, form: true, message: 'Login failed' }, { command: 'cmsLoaded', name: 'CMS', error: 'Login failed' }]);
	});

	test('the values of a change are parameters, and the ones it needs are asked for', async () => {
		const manager = cms();
		await changeCms(manager, 'addServer', { parentId: 5, name: " O'Neil ", server: 'a' });
		assert.deepStrictEqual(manager.ran, [['add_shared_registered_server', { name: "O'Neil", parentId: 5, server: 'a', description: '' }]]);
		await assert.rejects(changeCms(manager, 'addServer', { parentId: 5, name: 'x' }), /Enter a server/);
		await assert.rejects(changeCms(manager, 'moveServer', { id: 3, parentId: '1; DROP' }), /Refresh/);
		await assert.rejects(changeCms(manager, 'constructor', {}), /Unknown action/);
	});
});

suite('registered servers: CSV', () => {
	test('the template and an export come back as they are', () => {
		const { entries, skipped, errors } = parseServersCsv(CSV_TEMPLATE);
		assert.deepStrictEqual([entries.length, skipped, errors], [3, [], []]);
		assert.deepStrictEqual([entries[0].group, entries[0].authType, entries[0].production, entries[1].username, entries[2].trustServerCertificate], ['Production/Europe', 'windows', true, 'reader', false]);
		const odd = [{ name: 'a "b", c;d', server: 'h\\I', port: '1444', group: 'x', authType: 'sql', username: ' u ', description: 'two\nlines' }];
		const [entry] = parseServersCsv(buildServersCsv(odd)).entries;
		assert.deepStrictEqual([entry.name, entry.server, entry.port, entry.description], [odd[0].name, 'h\\I', '1444', 'two\nlines']);
	});

	test('a plain list of servers, with or without a title', () => {
		for (const text of ['alpha\nbeta,1444\n\nhost\\inst\n', 'Server\r\nalpha\r\nbeta,1444\r\nhost\\inst\r\n']) {
			assert.deepStrictEqual(parseServersCsv(text).entries.map(e => [e.name, e.server, e.port]), [['alpha', 'alpha', ''], ['beta,1444', 'beta', '1444'], ['host\\inst', 'host\\inst', '']]);
		}
	});

	test('the titles of a French Excel, in any order, separated by semicolons', () => {
		const { entries } = parseServersCsv('Libellé;Groupe;Nom du serveur;Utilisateur;Chiffrement\nPaie;RH\\Paris;paie-sql;lecteur;oui\n');
		assert.deepStrictEqual([entries[0].name, entries[0].group, entries[0].server, entries[0].authType, entries[0].username, entries[0].encrypt], ['Paie', 'RH/Paris', 'paie-sql', 'sql', 'lecteur', true]);
	});

	test('a line that cannot be used is named and explained, the others are kept', () => {
		const { entries, skipped } = parseServersCsv('server,port,auth,encrypt\nok,,,\nbad,99999,,\nbad2,,kerberos,\nbad3,,,maybe\n');
		assert.deepStrictEqual(entries.map(e => e.name), ['ok']);
		assert.deepStrictEqual(skipped.map(s => s.name), ['bad', 'bad2', 'bad3']);
	});

	test('a file without a column for the server says what is expected', () => {
		assert.ok(/No column for the server/.test(parseServersCsv('a,b\n1,2\n').errors[0]));
		assert.ok(/empty/.test(parseServersCsv('').errors[0]));
	});

	test('passwords are never read, and said so', () => {
		const result = parseServersCsv('server,login,password\na,sa,hunter2\n');
		assert.strictEqual(result.passwords, true);
		assert.ok(!JSON.stringify(result).includes('hunter2'));
	});
});

suite('registered servers: the file of SSMS', () => {
	test('names with a slash, an underscore or a percent sign, as SSMS 20 really writes them', () => {
		const { entries, groups } = parseRegisteredServersFile(fs.readFileSync(path.join(__dirname, 'fixtures', 'ssms20-export.regsrvr'), 'utf8'));
		const paris = entries.find(e => e.server === 'paris-sql');
		assert.deepStrictEqual([paris.name, paris.group, paris.port, paris.username], ['PA_ris/<1>', 'Prod_R&D∕x 50%20 a__b/_Eu∕rope_', '14330', 'bob']);
		assert.deepStrictEqual(groups[0], { path: 'Prod_R&D∕x 50%20 a__b', description: 'the group' });
	});

	test('what is exported is read again, empty groups and odd names included', () => {
		const connections = [{ name: 'a_b/<c>', server: 'h', port: '1444', database: 'x;y"z', authType: 'sql', username: 'u', group: 'G_1∕2/S & T', description: 'd', encrypt: true, trustServerCertificate: false }];
		const { entries, groups } = parseRegisteredServersFile(buildRegisteredServersFile(connections, [{ path: 'G_1∕2', description: 'top' }, { path: 'Empty', description: '' }]));
		for (const name of Object.keys(connections[0])) assert.strictEqual(entries[0][name], connections[0][name], name);
		assert.deepStrictEqual(groups.map(g => g.path).sort(), ['Empty', 'G_1∕2', 'G_1∕2/S & T']);
	});
});
