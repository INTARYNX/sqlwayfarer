const assert = require('assert');
const fs = require('fs');
const path = require('path');
const NODES = require('../webview/instanceNodes');
const { InstanceTree } = require('../webview/instanceTree');

const obj = (type, schema, name) => ({ object_type: type, schema_name: schema, object_name: name, name: schema === 'dbo' ? name : `${schema}.${name}`, qualified_name: `${schema}.${name}` });
const OBJECTS = [obj('Table', 'dbo', 'Orders'), obj('Table', 'dbo', 'Customers'), obj('View', 'Sales', 'vOrders'), obj('Procedure', 'dbo', 'usp_Load')];
const FIRST = ['srv', 'fld:databases'];
const rows = ({ expanded = [], ...state } = {}) => InstanceTree.rows(Object.assign({ databases: ['A', 'B'], objects: new Map(), expanded: new Set([...FIRST, ...expanded]) }, state));
const under = (list, database) => list.filter(r => r.database === database);
const loaded = new Map([['A', OBJECTS]]);

suite('InstanceTree.rows', () => {
	test('the server, its databases, then the folders of SSMS in their order', () => {
		assert.deepStrictEqual(rows().map(r => InstanceTree.nameOf(r)),
			['Server', 'Databases', 'A', 'B', 'Security', 'Server Objects', 'Replication', 'Always On High Availability', 'Management', 'SQL Server Agent', 'XEvent Profiler']);
	});

	test('the system databases have a folder of their own', () => {
		const list = rows({ databases: ['master', 'tempdb', 'A'], expanded: ['fld:system'] });
		assert.deepStrictEqual(list.filter(r => r.kind === 'db').map(r => [r.database, r.depth]), [['master', 3], ['tempdb', 3], ['A', 2]]);
		assert.ok(!rows().some(r => r.key === 'fld:system'), 'none: no empty folder');
	});

	test('the server is named with its version and login; a database that cannot be opened says why', () => {
		const list = rows({ server: { name: 'SRV1', version: '16.0.1', login: 'me', states: { B: 'restoring' } } });
		assert.strictEqual(InstanceTree.nameOf(list[0]), 'SRV1');
		assert.strictEqual(InstanceTree.detailOf(list[0]), 'SQL Server 16.0.1 - me');
		assert.deepStrictEqual(list.filter(r => r.kind === 'db').map(r => InstanceTree.detailOf(r)), ['', 'restoring']);
	});

	test('an open database whose objects are not there yet says it is loading', () => {
		const list = under(rows({ expanded: ['db:A'] }), 'A');
		assert.strictEqual(list.length, 1);
		assert.strictEqual(rows({ expanded: ['db:A'] }).find(r => r.kind === 'note').text, 'Loading…');
	});

	test('a database that could not be read shows why', () => {
		const note = rows({ expanded: ['db:A'], objects: new Map([['A', { error: 'denied' }]]) }).find(r => r.kind === 'note');
		assert.strictEqual(note.text, 'denied');
		assert.strictEqual(note.error, true);
	});

	test('an open database has the folders of SSMS; an empty one cannot be opened', () => {
		const list = under(rows({ expanded: ['db:A', 'fld:A:programmability'], objects: loaded }), 'A');
		assert.deepStrictEqual(list.map(r => InstanceTree.nameOf(r) + (r.kind === 'group' ? `(${r.count})` : '')),
			['A', 'Tables(2)', 'Views(1)', 'Programmability', 'Stored Procedures(1)', 'Functions(0)', 'Database Triggers', 'Types, Sequences and Synonyms', 'Assemblies', 'Query Store', 'Storage', 'Security']);
		assert.strictEqual(list.find(r => r.type === 'Function').open, undefined);
		assert.strictEqual(list.find(r => r.type === 'Table').open, false);
	});

	test('an open group lists its objects, one level deeper', () => {
		const list = rows({ expanded: ['db:A', 'grp:A:Table'], objects: loaded });
		const objects = list.filter(r => r.kind === 'object');
		assert.deepStrictEqual(objects.map(r => r.object.name), ['Orders', 'Customers']);
		assert.ok(objects.every(r => r.depth === list.find(g => g.kind === 'group').depth + 1));
	});

	test('an open table: loading, then its folders, then what they hold', () => {
		const expanded = ['db:A', 'grp:A:Table', 'obj:A:dbo.Orders', 'part:obj:A:dbo.Orders:columns'];
		assert.strictEqual(rows({ expanded, objects: loaded }).find(r => r.kind === 'note').loading, true);
		const parts = new Map([['obj:A:dbo.Orders', [
			{ id: 'columns', label: 'Columns', items: [{ name: 'Id', detail: 'PK, int, not null', icon: 'primaryKey' }] },
			{ id: 'keys', label: 'Keys', items: [] }
		]]]);
		const list = rows({ expanded, objects: loaded, parts });
		assert.deepStrictEqual(list.filter(r => ['part', 'item'].includes(r.kind)).map(r => InstanceTree.nameOf(r)), ['Columns', 'Id', 'Keys']);
		assert.strictEqual(list.find(r => r.label === 'Keys').open, undefined, 'an empty folder cannot be opened');
	});

	test('what the server does not have is left out, its empty folder too', () => {
		const names = rows({ expanded: ['fld:srv:security'], hides: d => !!d.agent || d.id === 'logins' }).map(r => InstanceTree.nameOf(r));
		assert.ok(!names.includes('SQL Server Agent') && !names.includes('Logins') && names.includes('Server Roles'));
	});

	test('keys are unique even for the same name in two databases', () => {
		const every = nodes => nodes.flatMap(n => (n.children ? [n.id, ...every(n.children)] : []));
		const expanded = [...every(NODES.INSTANCE_SERVER_FOLDERS).map(id => `fld:srv:${id}`)];
		for (const db of ['A', 'B']) expanded.push(`db:${db}`, `grp:${db}:Table`, `grp:${db}:Procedure`, ...every(NODES.INSTANCE_DATABASE_FOLDERS).map(id => `fld:${db}:${id}`));
		const keys = rows({ expanded, objects: new Map([['A', OBJECTS], ['B', OBJECTS]]) }).map(r => r.key);
		assert.ok(keys.length > 60);
		assert.strictEqual(new Set(keys).size, keys.length);
	});
});

// The landmarks lead somewhere: every target is an action of its tab.
suite('the landmarks of the instance tree', () => {
	const idsOf = (value, found = new Set()) => {
		if (value && typeof value === 'object') {
			if (value.id && value.kind) found.add(value.id);
			Object.values(value).forEach(child => idsOf(child, found));
		}
		return found;
	};
	const management = idsOf([require('../webview/managementCatalog'), require('../webview/managementActions')]);
	const agent = idsOf(require('../webview/agentCatalog'));
	const targets = [];
	const walk = value => {
		if (!value || typeof value !== 'object') return;
		if (value.action || value.agent) targets.push(value);
		Object.values(value).forEach(walk);
	};
	walk(NODES);

	test('every action exists in the catalogue of its tab', () => {
		assert.ok(targets.length > 50);
		assert.deepStrictEqual(targets.filter(t => (t.action ? !management.has(t.action) : !agent.has(t.agent))).map(t => `${t.label}: ${t.action || t.agent}`), []);
	});

	test('every script type is one the generator knows', () => {
		const source = fs.readFileSync(path.join(__dirname, '..', 'database', 'ScriptGeneratorService.js'), 'utf8');
		for (const [type, scripts] of Object.entries(NODES.INSTANCE_SCRIPTS)) {
			for (const [script] of scripts) assert.ok(script === 'drop' || source.includes(`case '${type}:${script}'`), `${type}:${script}`);
		}
	});
});

suite('InstanceTree.rows, while the filter box is filled', () => {
	const search = (text, hits, closed = []) => ({ match: name => name.toLowerCase().includes(text), hits: new Map(Object.entries(hits)), closed: new Set(closed) });
	const hit = (object, extra) => ({ object, ...extra });
	const ORDERS = hit(OBJECTS[0]);
	const names = list => list.map(r => InstanceTree.nameOf(r));

	test('the tree keeps its shape, with what matches and what holds it, all open', () => {
		const list = rows({ search: search('order', { A: [ORDERS, hit(OBJECTS[2])], B: [hit(obj('Procedure', 'dbo', 'usp_Order'))] }) });
		assert.deepStrictEqual(names(list), ['Server', 'Databases', 'A', 'Tables', 'dbo.Orders', 'Views', 'Sales.vOrders', 'B', 'Programmability', 'Stored Procedures', 'dbo.usp_Order']);
		assert.deepStrictEqual(list.filter(r => r.kind === 'object').map(r => r.depth), [4, 4, 5]);
	});

	test('what the user closes is closed, and the expanded rows of the tree do not count', () => {
		const list = rows({ expanded: ['db:B'], search: search('order', { A: [ORDERS] }, ['db:A']) });
		assert.deepStrictEqual(names(list), ['Server', 'Databases', 'A']);
		assert.deepStrictEqual(names(rows({ search: search('order', { A: [ORDERS] }, ['srv']) })), ['Server'], 'the server too');
	});

	test('a database that is named opens on all it holds', () => {
		const databases = ['Sales', 'B'];
		const closed = rows({ databases, search: search('sale', {}) });
		assert.deepStrictEqual(names(closed), ['Server', 'Databases', 'Sales']);
		assert.strictEqual(closed[2].open, false);
		const open = rows({ databases, objects: new Map([['Sales', OBJECTS]]), expanded: ['db:Sales'], search: search('sale', {}) });
		assert.ok(names(open).includes('Tables') && names(open).includes('Query Store'));
	});

	test('the folders of the server are found by their name, and the doors too', () => {
		assert.deepStrictEqual(names(rows({ search: search('login', {}) })), ['Server', 'Security', 'Logins']);
		const folder = rows({ search: search('always on', {}) });
		assert.deepStrictEqual(names(folder), ['Server', 'Always On High Availability']);
		assert.strictEqual(folder[1].open, false, 'it opens on everything');
		assert.strictEqual(names(rows({ expanded: ['fld:srv:alwaysOn'], search: search('always on', {}) })).length, 5);
	});

	test('nothing: no row at all', () => {
		assert.deepStrictEqual(rows({ search: search('zzz', { A: [] }) }), []);
	});

	test('a hit in the definitions carries its count and its line; a trigger has a folder', () => {
		const list = rows({ search: search('~', { A: [hit(OBJECTS[3], { count: 3, line: 7 }), hit(obj('SQL_TRIGGER', 'dbo', 'trg'), { count: 1, line: 1 })] }) });
		const [load, trigger] = list.filter(r => r.kind === 'object');
		assert.deepStrictEqual([load.count, load.line, trigger.object.object_name], [3, 7, 'trg']);
		assert.ok(names(list).includes('Triggers and others'));
	});

	test('a folder with hundreds of matches says how many are left out', () => {
		const many = Array.from({ length: 250 }, (_, i) => hit(obj('Table', 'dbo', `Order${i}`)));
		const list = rows({ search: search('order', { A: many }) });
		assert.strictEqual(list.filter(r => r.kind === 'object').length, 200);
		assert.strictEqual(list.find(r => r.kind === 'group').count, 250);
		assert.match(list.find(r => r.kind === 'note').text, /^50 more/);
	});
});

suite('the filter of a folder', () => {
	const { InstanceFilter } = require('../webview/instanceFilter');
	const dated = (name, schema, created, modified = created) => Object.assign(obj('Table', schema, name), { create_date: created, modify_date: modified });
	const LIST = [dated('Orders', 'dbo', '2024-01-10T23:30:00.000Z'), dated('OrdersLog', 'Sales', '2025-06-01T08:00:00.000Z'), dated('tmp_Load', 'HR', new Date('2026-03-05T00:00:00.000Z'))];
	const kept = filter => LIST.filter(o => InstanceFilter.matches(filter, o)).map(o => o.object_name).join();

	test('names and schemas: contains, does not contain, starts with, equals, several values', () => {
		assert.strictEqual(kept({ name: { op: 'contains', value: 'order' } }), 'Orders,OrdersLog');
		assert.strictEqual(kept({ name: { op: 'excludes', value: 'log, tmp' } }), 'Orders');
		assert.strictEqual(kept({ name: { op: 'starts', value: 'TMP' } }), 'tmp_Load');
		assert.strictEqual(kept({ name: { op: 'equals', value: 'orders' } }), 'Orders');
		assert.strictEqual(kept({ schema: { op: 'equals', value: 'sales, hr' } }), 'OrdersLog,tmp_Load');
		assert.strictEqual(kept({ schema: { op: 'equals', value: 'sales, hr' }, name: { op: 'contains', value: 'log' } }), 'OrdersLog', 'every condition holds');
	});

	test('dates are days of the server', () => {
		assert.strictEqual(kept({ created: { op: 'on', value: '2024-01-10' } }), 'Orders');
		assert.strictEqual(kept({ created: { op: 'since', value: '2025-06-01' } }), 'OrdersLog,tmp_Load');
		assert.strictEqual(kept({ created: { op: 'before', value: '2025-06-01' } }), 'Orders');
		assert.strictEqual(kept({ modified: { op: 'between', value: '2025-01-01', to: '2025-12-31' } }), 'OrdersLog');
		assert.strictEqual(kept({ modified: { op: 'between', value: '', to: '2025-12-31' } }), 'Orders,OrdersLog', 'an open end');
		assert.strictEqual(InstanceFilter.matches({ created: { op: 'since', value: '2000-01-01' } }, obj('Table', 'dbo', 'x')), false, 'a date nobody knows');
	});

	test('empty conditions are dropped, and it is told in words', () => {
		assert.strictEqual(InstanceFilter.clean({ name: { op: 'contains', value: ' , ' }, created: { op: 'on', value: '' } }), null);
		const filter = InstanceFilter.clean({ schema: { op: 'equals', value: 'Sales' }, name: { op: 'excludes', value: 'tmp' }, created: { op: 'between', value: '2024-01-01', to: '' } });
		assert.strictEqual(InstanceFilter.describe(filter), 'name does not contain tmp and schema equals Sales and creation date between 2024-01-01 and …');
	});

	test('a filtered folder says how many it hides, in the tree and while searching', () => {
		const filters = new Map([['grp:A:Table', { schema: { op: 'equals', value: 'Sales' } }]]);
		const objects = new Map([['A', LIST]]);
		const group = rows({ expanded: ['db:A', 'grp:A:Table'], objects, filters }).find(r => r.type === 'Table');
		assert.deepStrictEqual([group.count, group.total], [1, 3]);
		const found = rows({ objects, filters, search: { match: () => false, hits: new Map([['A', [{ object: LIST[0] }]]]), closed: new Set() } }).find(r => r.type === 'Table');
		assert.deepStrictEqual([found.count, found.total, found.open], [0, 1, undefined], 'a match it hides is not silently missing');
	});

	test('the databases are filtered by name, not the system ones', () => {
		const filters = new Map([['fld:databases', { name: { op: 'starts', value: 'a' } }]]);
		const list = rows({ databases: ['master', 'A', 'B'], filters });
		assert.deepStrictEqual(list.filter(r => r.kind === 'db' || r.id === 'system').map(r => InstanceTree.nameOf(r)), ['System Databases', 'A']);
		const folder = list.find(r => r.key === 'fld:databases');
		assert.deepStrictEqual([folder.count, folder.total], [1, 2]);
	});
});
