const assert = require('assert');
const fs = require('fs');
const path = require('path');
const NODES = require('../webview/instanceNodes');
const { InstanceTree } = require('../webview/instanceTree');

const obj = (type, schema, name) => ({ object_type: type, schema_name: schema, object_name: name, name: schema === 'dbo' ? name : `${schema}.${name}`, qualified_name: `${schema}.${name}` });
const OBJECTS = [obj('Table', 'dbo', 'Orders'), obj('Table', 'dbo', 'Customers'), obj('View', 'Sales', 'vOrders'), obj('Procedure', 'dbo', 'usp_Load')];
const FIRST = ['srv', 'fld:databases'];
const rows = ({ expanded = [], ...state } = {}) => InstanceTree.rows(Object.assign({ databases: ['A', 'B'], objects: new Map(), expanded: new Set([...FIRST, ...expanded]) }, state));
const shape = list => list.map(r => `${r.kind}:${r.key}`);
const under = (list, database) => list.filter(r => r.database === database);
const loaded = new Map([['A', OBJECTS]]);

suite('InstanceTree.rows', () => {
	test('the server, its databases, then the folders of SSMS in their order', () => {
		assert.deepStrictEqual(rows().map(r => InstanceTree.nameOf(r)),
			['Server', 'Databases', 'A', 'B', 'Security', 'Server Objects', 'Replication', 'Always On High Availability', 'Management', 'SQL Server Agent']);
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

suite('InstanceTree.searchRows', () => {
	test('no hit: an empty list', () => {
		assert.deepStrictEqual(InstanceTree.searchRows([]), []);
		assert.deepStrictEqual(InstanceTree.searchRows(undefined), []);
	});

	test('grouped by database, in alphabetical order, each object one level under its database', () => {
		const list = InstanceTree.searchRows([
			{ database: 'B', object: obj('Table', 'dbo', 'Orders') },
			{ database: 'A', object: obj('View', 'Sales', 'vOrders') },
			{ database: 'A', object: obj('Table', 'dbo', 'Customers') }
		]);
		assert.deepStrictEqual(shape(list), ['db:db:A', 'object:obj:A:Sales.vOrders', 'object:obj:A:dbo.Customers', 'db:db:B', 'object:obj:B:dbo.Orders']);
		assert.deepStrictEqual(list.filter(r => r.kind === 'object').map(r => r.depth), [1, 1, 1]);
	});

	test('a content hit carries its match count and the line of the first one', () => {
		const list = InstanceTree.searchRows([{ database: 'A', object: obj('Procedure', 'dbo', 'usp_Load'), count: 3, line: 7 }]);
		const hit = list.find(r => r.kind === 'object');
		assert.strictEqual(hit.count, 3);
		assert.strictEqual(hit.line, 7);
	});

	test('a name hit (no content search) carries no count', () => {
		const list = InstanceTree.searchRows([{ database: 'A', object: obj('Table', 'dbo', 'Orders') }]);
		assert.strictEqual(list.find(r => r.kind === 'object').count, undefined);
	});

	test('keys are unique even for the same object name in two databases', () => {
		const list = InstanceTree.searchRows([
			{ database: 'A', object: obj('Table', 'dbo', 'Orders') },
			{ database: 'B', object: obj('Table', 'dbo', 'Orders') }
		]);
		const keys = list.map(r => r.key);
		assert.strictEqual(new Set(keys).size, keys.length);
	});
});
