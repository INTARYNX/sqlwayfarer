const assert = require('assert');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const IndexService = require('../database/IndexServices');
const DependencyService = require('../database/DependencyService');

// One suite per defect: every test here fails before the fix it covers and
// passes after it.

// A mock ConnectionManager for the analysis of the dependencies: one
// dependency recordset per object (keyed by the bracketed qualified name).
function makeMockCm(depsByObject = {}) {
	return {
		getServerName: () => 'testserver',
		executeQueryInDatabase: async (database, query, params) => {
			const isDmv = query.includes('dm_sql_referenced_entities');
			const deps = (depsByObject[params && params.objectName]) || [];
			if (!isDmv) return { recordset: [], recordsets: [[], []] };
			return { recordset: deps, recordsets: [deps, [{ marker: 'OK' }], []] };
		}
	};
}

// An object of the catalog, as _getLiveObjects hands it over.
function makeObject(schema, name, type, objectId = 1) {
	return {
		object_id: objectId, name, schema_name: schema,
		qualified_name: `${schema}.${name}`, type, type_desc: type,
		create_date: '2020-01-01', modify_date: '2026-01-01', database_name: 'Db'
	};
}

// The analysis of the dependencies reports its progress and its cancellation
// through a build entry in service._builds: a test that calls it directly
// has to register one first.
function registerBuild(service, database) {
	const build = {
		forced: false, cancelRequested: false,
		subscribers: new Set(), lastReportedPct: -1, server: 'testserver'
	};
	service._builds.set(database, build);
	return build;
}

// A connection manager whose server can change, like the router of the
// extension: the same database name on two servers. The list of the objects
// waits for the test to let it go, so a build can be held in flight.
function makeSwitchableCm(liveObjects = []) {
	let server = 'serverA';
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	return {
		getServerName: () => server,
		setServer: name => { server = name; },
		release: () => release(),
		executeQueryInDatabase: async (database, query) => {
			if (query.includes('dm_sql_referenced_entities')) {
				return { recordset: [], recordsets: [[], [{ marker: 'OK' }], []] };
			}
			await gate;
			return { recordset: liveObjects };
		}
	};
}

async function exists(file) {
	try { await fs.access(file); return true; } catch { return false; }
}

// The dependency tree stopped at the first node whose name was not the
// canonical key of the index: the case the source wrote ('DBO.orders') and
// the database in front of it ('MyDb.dbo.Orders') are not the key.
suite('audit: the dependency tree resolves the names the server reports', () => {
	function makeService(objects) {
		const service = new DependencyService();
		service.setIndexService({ peekIndex: async () => ({ objects }) });
		return service;
	}

	test('a node whose name differs in case from the key of the index is not a leaf', async () => {
		const service = makeService({
			'dbo.vCase': { name: 'vCase', schema: 'dbo', qualifiedName: 'dbo.vCase', type: 'V', dependencies: ['DBO.orders'] },
			'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', dependencies: ['dbo.Customers'] },
			'dbo.Customers': { name: 'Customers', schema: 'dbo', qualifiedName: 'dbo.Customers', type: 'U', dependencies: [] }
		});

		const tree = await service.getDependencyTree('Db', 'dbo.vCase');
		const child = tree.dependencies.find(node => node.name.toLowerCase() === 'dbo.orders');

		assert.ok(child, 'the view reads the table');
		assert.strictEqual(child.dependencies.length, 1, 'the table is not a leaf: it has its own dependencies');
		assert.strictEqual(child.dependencies[0].name, 'dbo.Customers');
		assert.strictEqual(child.name, 'dbo.Orders', 'the node is named after the key the index has');
	});

	test('a node that names the database is resolved too', async () => {
		const service = makeService({
			'dbo.vCase': { dependencies: ['Db.dbo.Orders'] },
			'dbo.Orders': { dependencies: ['dbo.Customers'] },
			'dbo.Customers': { dependencies: [] }
		});

		const tree = await service.getDependencyTree('Db', 'dbo.vCase');

		assert.strictEqual(tree.dependencies[0].dependencies.length, 1, 'the node that names the database is not a leaf');
		assert.strictEqual(tree.dependencies[0].dependencies[0].name, 'dbo.Customers');
	});
});

// The registry of the builds was keyed by the database alone: a build on one
// server was joined, read and cancelled as the build of the other one.
suite('audit: the build registry is keyed by server and database', () => {
	let tempDir;

	setup(async () => {
		tempDir = path.join(os.tmpdir(), `sqlwayfarer-audit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		await fs.mkdir(tempDir, { recursive: true });
	});

	teardown(async () => {
		await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
	});

	test('the index of another server is not shown', async () => {
		const cm = makeSwitchableCm();
		const service = new IndexService(cm, null);
		service._indexDir = tempDir;

		const build = service.getIndex('Db');   // the build of server A
		cm.setServer('serverB');
		const peeked = service.peekIndex('Db'); // the Explorer of server B

		cm.release();
		await build;

		assert.strictEqual(await peeked, null, 'the index of another server is not shown');
	});

	test('a build on another server is not joined, and writes its own cache', async () => {
		const cm = makeSwitchableCm();
		const service = new IndexService(cm, null);
		service._indexDir = tempDir;

		const buildA = service.getIndex('Db');
		cm.setServer('serverB');
		const buildB = service.getIndex('Db');

		cm.release();
		await buildA;
		await buildB;

		assert.ok(await exists(path.join(tempDir, 'serverB', 'Db.json')), 'the second server writes its own cache file');
		assert.ok(await exists(path.join(tempDir, 'serverA', 'Db.json')), 'the first server keeps its own cache file');
	});

	test('a cancel does not stop the build of another server', async () => {
		const cm = makeSwitchableCm([makeObject('dbo', 'T1', 'U')]);
		const service = new IndexService(cm, null);
		service._indexDir = tempDir;

		const build = service.getIndex('Db');   // the build of server A
		cm.setServer('serverB');
		service.requestCancel('Db');            // the cancel of server B
		cm.release();

		const index = await build;
		assert.ok(index, 'the build of the other server went on');
	});
});

// Two databases could land on the same cache file, and the file was read
// without knowing whose index it held.
suite('audit: two databases never share a cache file', () => {
	let tempDir;

	setup(async () => {
		tempDir = path.join(os.tmpdir(), `sqlwayfarer-audit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		await fs.mkdir(tempDir, { recursive: true });
	});

	teardown(async () => {
		await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
	});

	test('two names that differ only in punctuation do not give the same file', () => {
		const service = new IndexService(makeMockCm(), null);
		service._indexDir = tempDir;

		assert.notStrictEqual(service._getIndexFilePath('Sales Data'), service._getIndexFilePath('Sales_Data'),
			"'Sales Data' and 'Sales_Data' are two databases, not one file");
		assert.notStrictEqual(service._getIndexFilePath('My Db'), service._getIndexFilePath('My+Db'),
			"'My Db' and 'My+Db' are two databases, not one file");
	});

	test('a cached file that belongs to another database is not read', async () => {
		const service = new IndexService(makeMockCm(), null);
		service._indexDir = tempDir;

		// the file of 'Sales' holds the index of 'Sales_Data'
		const file = service._getIndexFilePath('Sales', 'testserver');
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, JSON.stringify({
			database: 'Sales_Data', server: 'testserver', formatVersion: 13,
			schemaChecksum: 'x', totalObjects: 1,
			objects: { 'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', dependencies: [] } }
		}), 'utf8');

		assert.strictEqual(await service.peekIndex('Sales'), null, 'the index of another database is not read');
	});
});

// A reference the server could not bind, and that named its table without
// its schema, became a dependency of the object of another schema that
// carried the same bare name - and the missing table was nowhere.
suite('audit: a reference the server could not bind is not a dependency of another schema', () => {
	test('a bare name is not resolved to the object of another schema', async () => {
		const service = new IndexService(makeMockCm({
			'[dbo].[uspHole2]': [
				{ dependency: null, dependency_database: 'Db', dependency_database_name: null, dependency_id: null, is_unresolved: 1, dependency_schema: null, dependency_entity: 'Widgets' }
			]
		}), null);
		registerBuild(service, 'Db');

		const catalog = service._buildCatalog([
			makeObject('audit', 'Widgets', 'U', 10), makeObject('dbo', 'uspHole2', 'P', 11)
		]);
		const { dependencies, unresolvedRefs } = await service._analyzeDependencies('Db', [
			makeObject('dbo', 'uspHole2', 'P', 11)
		], null, null, null, null, null, null, catalog);

		assert.deepStrictEqual(dependencies, [], 'the table of the other schema is not a dependency');
		assert.deepStrictEqual(unresolvedRefs['dbo.uspHole2'], [
			{ name: 'Widgets', database: 'Db', local: true }
		], 'the missing table is reported');
	});
});

// A reference that named its database was not counted as a use of the
// columns of the table: the impact analysis was silently incomplete.
suite('audit: the column usage sees the references that name their database', () => {
	test('a reference that names the database is the local table', async () => {
		const service = new IndexService({ getServerName: () => 'testserver' }, null);
		service.peekIndex = async () => ({ objects: {
			'dbo.uspSelfQual': { qualifiedName: 'dbo.uspSelfQual', type: 'P', columnRefs: { 'mydb.dbo.orders': { id: { write: false, confident: true } } } },
			'dbo.uspOtherDb': { qualifiedName: 'dbo.uspOtherDb', type: 'P', columnRefs: { 'otherdb.dbo.orders': { id: { write: false, confident: true } } } }
		} });

		const usage = await service.getColumnUsage('MyDb', 'dbo.Orders');

		assert.ok(usage && usage.id, 'the column is used');
		assert.deepStrictEqual(usage.id.map(u => u.object), ['dbo.uspSelfQual'],
			'the reference that names the database counts, the one of another database does not');
	});
});

// A repair that could not be written threw the index away: the user was
// asked to rebuild a database that was already indexed.
suite('audit: a repair that cannot be written does not throw the index away', () => {
	let tempDir;

	setup(async () => {
		tempDir = path.join(os.tmpdir(), `sqlwayfarer-audit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		await fs.mkdir(tempDir, { recursive: true });
	});

	teardown(async () => {
		await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
	});

	test('the index is read even when the repaired file cannot be written', async () => {
		const service = new IndexService(makeMockCm(), null);
		service._indexDir = tempDir;

		const file = service._getIndexFilePath('Db', 'testserver');
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, JSON.stringify({
			database: 'Db', server: 'testserver', formatVersion: 13, schemaChecksum: 'x', totalObjects: 2,
			objects: {
				'dbo.T1': { name: 'T1', schema: 'dbo', qualifiedName: 'dbo.T1', type: 'U', dependencies: [] },
				'dbo.P1': { name: 'P1', schema: 'dbo', qualifiedName: 'dbo.P1', type: 'P', dependencies: [], unresolvedRefs: [{ name: 'dbo.T1', database: 'Db', local: true }] }
			}
		}), 'utf8');
		service._saveIndex = async () => { throw new Error('the disk is full'); };

		const index = await service.peekIndex('Db');

		assert.ok(index, 'the index is read even though the repair could not be written');
		assert.deepStrictEqual(index.objects['dbo.P1'].dependencies, ['dbo.T1'], 'the repair is in the index that is returned');
	});
});
