const assert = require('assert');
const DependencyService = require('../database/DependencyService');

// Cross-database dependencies: the index of a database stores the name of an
// object living in ANOTHER database with that database as a prefix
// ('OtherDb.dbo.Orders'), because that is how sys.dm_sql_referenced_entities
// reports it. These tests cover how such a name is split, how it is told
// apart from a local dependency, and how its real type is resolved.

suite('DependencyService.parseDependencyName', () => {
	test('splits a local two-part name', () => {
		assert.deepStrictEqual(
			DependencyService.parseDependencyName('dbo.Orders'),
			{ database: null, schema: 'dbo', object: 'Orders' }
		);
	});

	test('splits a database-qualified name', () => {
		assert.deepStrictEqual(
			DependencyService.parseDependencyName('OtherDb.dbo.Orders'),
			{ database: 'OtherDb', schema: 'dbo', object: 'Orders' }
		);
	});

	test('keeps the object name whole when it contains dots', () => {
		assert.deepStrictEqual(
			DependencyService.parseDependencyName('OtherDb.dbo.my.table'),
			{ database: 'OtherDb', schema: 'dbo', object: 'my.table' }
		);
	});

	test('handles a reference with an omitted schema', () => {
		assert.deepStrictEqual(
			DependencyService.parseDependencyName('OtherDb..Orders'),
			{ database: 'OtherDb', schema: '', object: 'Orders' }
		);
	});

	test('strips the brackets of a quoted name', () => {
		assert.deepStrictEqual(
			DependencyService.parseDependencyName('[OtherDb].[dbo].[Orders]'),
			{ database: 'OtherDb', schema: 'dbo', object: 'Orders' }
		);
	});

	test('falls back to dbo for a bare name', () => {
		assert.deepStrictEqual(
			DependencyService.parseDependencyName('Orders'),
			{ database: null, schema: 'dbo', object: 'Orders' }
		);
	});
});

suite('DependencyService.externalTarget', () => {
	test('a local dependency has no external target', () => {
		assert.strictEqual(DependencyService.externalTarget('dbo.Orders', 'MyDb'), null);
	});

	test('a dependency in another database is external', () => {
		assert.deepStrictEqual(
			DependencyService.externalTarget('OtherDb.dbo.Orders', 'MyDb'),
			{ database: 'OtherDb', schema: 'dbo', object: 'Orders' }
		);
	});

	test('a self-qualified name stays local', () => {
		// 'MyDb.dbo.Orders' written from MyDb: same database, just qualified.
		assert.strictEqual(DependencyService.externalTarget('MyDb.dbo.Orders', 'MyDb'), null);
	});

	test('the database comparison ignores case', () => {
		assert.strictEqual(DependencyService.externalTarget('mydb.dbo.Orders', 'MyDb'), null);
		assert.ok(DependencyService.externalTarget('otherdb.dbo.Orders', 'MyDb'));
	});
});

suite('DependencyService.getDependencies', () => {
	function makeService(objects) {
		const service = new DependencyService();
		service.setIndexService({ peekIndex: async () => ({ objects }) });
		return service;
	}

	const INDEX = {
		'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', dependencies: [] },
		'dbo.vOrders': { name: 'vOrders', schema: 'dbo', qualifiedName: 'dbo.vOrders', type: 'V', dependencies: ['OtherDb.dbo.Orders'] }
	};

	test('a dependency on another database is flagged external', async () => {
		const service = makeService(INDEX);
		const result = await service.getDependencies('MyDb', 'dbo.vOrders');

		assert.strictEqual(result.dependsOn.length, 1);
		assert.strictEqual(result.dependsOn[0].is_external, true);
		assert.strictEqual(result.dependsOn[0].external_database, 'OtherDb');
		assert.strictEqual(result.dependsOn[0].schema_name, 'dbo');
		assert.strictEqual(result.dependsOn[0].object_name, 'Orders');
	});

	test('an object of another database is not listed as "referenced by"', async () => {
		// dbo.vOrders depends on OtherDb.dbo.Orders, not on the dbo.Orders of
		// the database being browsed - same name, different object.
		const service = makeService(INDEX);
		const result = await service.getDependencies('MyDb', 'Orders');

		assert.deepStrictEqual(result.referencedBy, []);
	});

	test('the objects the server could not resolve are counted', async () => {
		// The server fails on a module that calls something that no longer
		// exists: its dependencies are the parser's best effort, and the UI
		// says the lists are approximate instead of leaving a silent hole.
		const service = makeService({
			'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', dependencies: [] },
			'dbo.uspBroken': { name: 'uspBroken', schema: 'dbo', qualifiedName: 'dbo.uspBroken', type: 'P', dependencies: ['dbo.Orders'], dependenciesIncomplete: true },
			'dbo.uspApprox': { name: 'uspApprox', schema: 'dbo', qualifiedName: 'dbo.uspApprox', type: 'P', dependencies: ['dbo.Orders'], dependenciesApproximate: true }
		});
		const result = await service.getDependencies('MyDb', 'dbo.Orders');

		assert.strictEqual(result.incompleteObjects, 2);
		// ...and named, with how much is known of each.
		assert.deepStrictEqual(result.incompleteList, [
			{ name: 'dbo.uspApprox', type: 'Procedure', approximate: true },
			{ name: 'dbo.uspBroken', type: 'Procedure', approximate: false }
		]);
	});

	test('a reference the server could not resolve to a table of this database is told apart', async () => {
		// The table it names is really gone (it was dropped, or it was never
		// created): that is a hole in THIS database, and it is said as such.
		const service = makeService({
			'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', dependencies: [] },
			'dbo.uspGone': {
				name: 'uspGone', schema: 'dbo', qualifiedName: 'dbo.uspGone', type: 'P', dependencies: ['dbo.Orders'],
				unresolvedRefs: [{ name: 'dbo.t_Gone', database: 'MyDb', local: true }]
			}
		});
		const result = await service.getDependencies('MyDb', 'dbo.Orders');

		assert.strictEqual(result.incompleteObjects, 0, 'the object is not left out of the lists');
		assert.strictEqual(result.unresolvedObjects, 1);
		assert.deepStrictEqual(result.unresolvedList, [
			{ name: 'dbo.uspGone', type: 'Procedure', references: ['dbo.t_Gone'] }
		]);
		assert.strictEqual(result.externalUnresolvedObjects, 0);
	});

	test('a reference to another database is not a hole in this database', async () => {
		// A temporary table that only exists while the procedure runs cannot be
		// resolved by the server - but nothing is wrong with this database, and
		// its objects are not counted among the broken ones.
		const service = makeService({
			'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', dependencies: [] },
			'dbo.uspTmp': {
				name: 'uspTmp', schema: 'dbo', qualifiedName: 'dbo.uspTmp', type: 'P', dependencies: ['dbo.Orders'],
				unresolvedRefs: [{ name: 'tempdb.dbo.Tmp', database: 'tempdb', local: false }]
			}
		});
		const result = await service.getDependencies('MyDb', 'dbo.Orders');

		assert.strictEqual(result.unresolvedObjects, 0, 'a reference to another database is not a table of this one');
		assert.strictEqual(result.externalUnresolvedObjects, 1);
		assert.deepStrictEqual(result.externalUnresolvedList, [
			{ name: 'dbo.uspTmp', type: 'Procedure', references: ['tempdb.dbo.Tmp'], databases: ['tempdb'] }
		]);
	});

	test('the type of an object of another database is read from its index', async () => {
		// The index of the other database knows its own objects: the server is
		// not asked at all, and the type is known even when the database cannot
		// be read anymore.
		const service = new DependencyService();
		service.setIndexService({
			peekIndex: async (database) => database === 'OtherDb'
				? { objects: { 'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U' } } }
				: { objects: { 'dbo.vOrders': { name: 'vOrders', schema: 'dbo', qualifiedName: 'dbo.vOrders', type: 'V', dependencies: ['OtherDb.dbo.Orders'] } } }
		});
		service.setDatabaseService({
			getObjectTypes: async () => { throw new Error('the server must not be asked'); }
		});

		const result = await service.getDependencies('MyDb', 'dbo.vOrders');

		assert.strictEqual(result.dependsOn.length, 1);
		assert.strictEqual(result.dependsOn[0].referenced_object_type, 'Table');
		assert.strictEqual(result.dependsOn[0].is_external, true);
	});

	test('the index alone answers, even without a connection to the server', async () => {
		// The index of the other database is enough: no DatabaseService is
		// wired at all, and the type is still known.
		const service = new DependencyService();
		service.setIndexService({
			peekIndex: async (database) => database === 'OtherDb'
				? { objects: { 'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U' } } }
				: { objects: { 'dbo.vOrders': { name: 'vOrders', schema: 'dbo', qualifiedName: 'dbo.vOrders', type: 'V', dependencies: ['OtherDb.dbo.Orders'] } } }
		});

		const result = await service.getDependencies('MyDb', 'dbo.vOrders');

		assert.strictEqual(result.dependsOn.length, 1);
		assert.strictEqual(result.dependsOn[0].referenced_object_type, 'Table');
		assert.strictEqual(result.dependsOn[0].is_external, true);
	});

	test('an object the index of the other database does not know is asked to the server', async () => {
		// The index may be older than the object: the server is asked for what
		// the index does not know.
		const service = new DependencyService();
		service.setIndexService({
			peekIndex: async (database) => database === 'OtherDb'
				? { objects: {} }
				: { objects: { 'dbo.vOrders': { name: 'vOrders', schema: 'dbo', qualifiedName: 'dbo.vOrders', type: 'V', dependencies: ['OtherDb.dbo.Orders'] } } }
		});
		const asked = [];
		service.setDatabaseService({
			getObjectTypes: async (database, names) => { asked.push({ database, names }); return { 'dbo.orders': 'Table' }; }
		});

		const result = await service.getDependencies('MyDb', 'dbo.vOrders');

		assert.strictEqual(asked.length, 1, 'the server is asked for what the index does not know');
		assert.strictEqual(result.dependsOn[0].referenced_object_type, 'Table');
	});

	test('a local object whose name contains a dot stays local', async () => {
		// 'dbo.my.table' has enough parts to look database-qualified, but it
		// is an object of THIS database - the index knows it under that name.
		const service = makeService({
			'dbo.vDotted': { name: 'vDotted', schema: 'dbo', qualifiedName: 'dbo.vDotted', type: 'V', dependencies: ['dbo.my.table'] },
			'dbo.my.table': { name: 'my.table', schema: 'dbo', qualifiedName: 'dbo.my.table', type: 'U', dependencies: [] }
		});
		const result = await service.getDependencies('MyDb', 'dbo.vDotted');

		assert.strictEqual(result.dependsOn.length, 1);
		assert.strictEqual(result.dependsOn[0].is_external, false);
		assert.strictEqual(result.dependsOn[0].external_database, null);
		assert.strictEqual(result.dependsOn[0].referenced_object_type, 'Table');
	});

	test('an object that names the database it belongs to is listed as "referenced by"', async () => {
		// The source writes 'MyDb.dbo.Orders': the object is the local one, and
		// the database prefix must not hide it from the list.
		const service = makeService({
			'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', dependencies: [] },
			'dbo.uspOrders': { name: 'uspOrders', schema: 'dbo', qualifiedName: 'dbo.uspOrders', type: 'P', dependencies: ['MyDb.dbo.Orders'] }
		});
		const result = await service.getDependencies('MyDb', 'dbo.Orders');

		assert.strictEqual(result.referencedBy.length, 1);
		assert.strictEqual(result.referencedBy[0].referencing_object, 'uspOrders');
	});

	test('an object of another database, named with its database, stays out', async () => {
		// 'OtherDb.dbo.Orders' is the object of another database, even when
		// the local database holds a table of the same name.
		const service = makeService({
			'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', dependencies: [] },
			'dbo.uspOrders': { name: 'uspOrders', schema: 'dbo', qualifiedName: 'dbo.uspOrders', type: 'P', dependencies: ['OtherDb.dbo.Orders'] }
		});
		const result = await service.getDependencies('MyDb', 'dbo.Orders');

		assert.deepStrictEqual(result.referencedBy, []);
	});
});

suite('DependencyService._resolveExternalTypes', () => {
	function makeService(getObjectTypes) {
		const service = new DependencyService();
		service.setDatabaseService({ getObjectTypes });
		return service;
	}

	test('resolves the real type of an object living in another database', async () => {
		const asked = [];
		const service = makeService(async (database, names) => {
			asked.push({ database, names });
			return { 'person.person': 'Table' };
		});

		const entries = [{
			is_external: true, external_database: 'AdventureWorks',
			schema_name: 'Person', object_name: 'Person',
			referenced_object: 'AdventureWorks.Person.Person',
			referenced_object_type: 'Object'
		}];
		await service._resolveExternalTypes(entries);

		assert.strictEqual(entries[0].referenced_object_type, 'Table');
		assert.strictEqual(asked.length, 1);
		assert.strictEqual(asked[0].database, 'AdventureWorks');
		assert.deepStrictEqual(asked[0].names, ['person.person']);
	});

	test('asks each target database only once', async () => {
		const asked = [];
		const service = makeService(async (database) => {
			asked.push(database);
			return { 'dbo.orders': 'Table', 'dbo.customers': 'View' };
		});

		const entries = [
			{ is_external: true, external_database: 'OtherDb', schema_name: 'dbo', object_name: 'Orders', referenced_object_type: 'Object' },
			{ is_external: true, external_database: 'OtherDb', schema_name: 'dbo', object_name: 'Customers', referenced_object_type: 'Object' }
		];
		await service._resolveExternalTypes(entries);

		assert.deepStrictEqual(asked, ['OtherDb']);
		assert.strictEqual(entries[0].referenced_object_type, 'Table');
		assert.strictEqual(entries[1].referenced_object_type, 'View');
	});

	test('keeps the generic type when the other database cannot be read', async () => {
		const service = makeService(async () => { throw new Error('permission denied'); });

		const entries = [{
			is_external: true, external_database: 'OtherDb',
			schema_name: 'dbo', object_name: 'Orders',
			referenced_object_type: 'Object'
		}];
		await service._resolveExternalTypes(entries);

		// The dependency stays external and clickable, only its type is unknown.
		assert.strictEqual(entries[0].referenced_object_type, 'Object');
		assert.strictEqual(entries[0].is_external, true);
	});

	test('an object missing from the other database is local after all', async () => {
		// A local schema named like a database ('dbo.Orders' in a database
		// called 'dbo') looks database-qualified - but the object is not in
		// the database that name points at, so it is a local dependency.
		const service = makeService(async () => ({}));

		const entries = [{
			is_external: true, external_database: 'dbo',
			schema_name: 'Orders', object_name: 'Orders',
			referenced_object_type: 'Table'
		}];
		await service._resolveExternalTypes(entries);

		assert.strictEqual(entries[0].is_external, false);
		assert.strictEqual(entries[0].external_database, null);
		assert.strictEqual(entries[0].referenced_object_type, 'Table');
	});

	test('without an index and without a database service, nothing is resolved', async () => {
		const service = new DependencyService();
		const entries = [{
			is_external: true, external_database: 'OtherDb',
			schema_name: 'dbo', object_name: 'Orders',
			referenced_object_type: 'Object'
		}];
		await service._resolveExternalTypes(entries);
		assert.strictEqual(entries[0].referenced_object_type, 'Object');
	});
});

// The operations of the objects that reference the selected one: the table
// has to say what each of them does to it (SELECT, UPDATE...), not only that
// they reference it.
suite('DependencyService.getDependencies: the operations of the referencing objects', () => {
	const OBJECTS = {
		'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', objectId: 10, dependencies: [] },
		'dbo.uspRead': { name: 'uspRead', schema: 'dbo', qualifiedName: 'dbo.uspRead', type: 'P', objectId: 11, dependencies: ['dbo.Orders'] },
		'dbo.uspWrite': { name: 'uspWrite', schema: 'dbo', qualifiedName: 'dbo.uspWrite', type: 'P', objectId: 12, dependencies: ['dbo.Orders'] },
		'dbo.vOrders': { name: 'vOrders', schema: 'dbo', qualifiedName: 'dbo.vOrders', type: 'V', objectId: 13, dependencies: ['dbo.Orders'] }
	};

	// The definitions the server would return, and what the parser reads out
	// of them (the parser is stubbed here, it is tested on its own).
	function makeService(definitions, analyses, onQuery = null) {
		const service = new DependencyService();
		service.setIndexService({
			peekIndex: async () => ({ objects: OBJECTS }),
			analyzeOperations: async (defs) => defs.map(d => analyses[d] || null)
		});
		service.setConnectionManager({
			executeQueryInDatabase: async (database, query) => {
				if (onQuery) onQuery(database, query);
				return {
					recordset: Object.entries(definitions).map(([id, definition]) => ({ object_id: Number(id), definition }))
				};
			}
		});
		return service;
	}

	test('each referencing object says what it does to the selected object', async () => {
		const service = makeService({
			11: 'SELECT * FROM dbo.Orders',
			12: 'UPDATE dbo.Orders SET Total = 1',
			13: 'SELECT * FROM dbo.Orders'
		}, {
			'SELECT * FROM dbo.Orders': { 'dbo.orders': ['SELECT'] },
			'UPDATE dbo.Orders SET Total = 1': { 'dbo.orders': ['UPDATE'] }
		});

		const result = await service.getDependencies('MyDb', 'dbo.Orders');
		const byName = Object.fromEntries(result.referencedBy.map(r => [r.referencing_object, r]));

		assert.deepStrictEqual(byName.uspRead.operations, ['SELECT']);
		assert.deepStrictEqual(byName.uspWrite.operations, ['UPDATE']);
		assert.deepStrictEqual(byName.vOrders.operations, ['SELECT']);
		assert.strictEqual(byName.uspRead.is_selected, 1);
		assert.strictEqual(byName.uspWrite.is_updated, 1);
		assert.strictEqual(byName.uspWrite.is_selected, 0);
	});

	test('the operations are found when the source leaves the schema implicit', async () => {
		// The source writes 'Orders'; the server resolved it to dbo.Orders.
		const service = makeService({ 11: 'SELECT * FROM Orders' }, { 'SELECT * FROM Orders': { orders: ['SELECT'] } });

		const result = await service.getDependencies('MyDb', 'dbo.Orders');

		assert.deepStrictEqual(result.referencedBy[0].operations, ['SELECT']);
	});

	test('every operation of a definition is reported', async () => {
		const service = makeService({ 11: 'MERGE' }, { MERGE: { 'dbo.orders': ['SELECT', 'MERGE'] } });

		const result = await service.getDependencies('MyDb', 'dbo.Orders');

		assert.deepStrictEqual(result.referencedBy[0].operations, ['SELECT', 'MERGE']);
	});

	test('an object whose definition cannot be read keeps the plain REFERENCE', async () => {
		const service = makeService({}, {});

		const result = await service.getDependencies('MyDb', 'dbo.Orders');

		assert.strictEqual(result.referencedBy.length, 3);
		for (const ref of result.referencedBy) {
			assert.strictEqual(ref.operations, undefined);
			assert.strictEqual(ref.dependency_type, 'REFERENCE');
		}
	});

	test('the definitions of the referencing objects are read in one query', async () => {
		let queries = 0;
		const service = makeService({ 11: 'SELECT * FROM dbo.Orders' }, {}, (database, query) => {
			// The synonyms, Service Broker and the DDL triggers have their own reads.
			if (query.includes('sys.sql_modules')) queries++;
		});

		await service.getDependencies('MyDb', 'dbo.Orders');

		assert.strictEqual(queries, 1, 'one round trip for every referencing object');
	});

	test('no query runs when the SQL parsing is off', async () => {
		let queries = 0;
		const service = new DependencyService();
		service.setIndexService({
			peekIndex: async () => ({ objects: OBJECTS }),
			analyzeOperations: async () => []
		});
		service.setConnectionManager({
			executeQueryInDatabase: async (database, query) => { if (query.includes('sys.sql_modules')) queries++; return { recordset: [] }; }
		});
		service.setSqlParsingEnabled(false);

		const result = await service.getDependencies('MyDb', 'dbo.Orders');

		assert.strictEqual(queries, 0);
		assert.strictEqual(result.referencedBy.length, 3);
	});
});

suite('DependencyService.getDependencyTree', () => {
	const service = new DependencyService();
	service.setIndexService({
		peekIndex: async () => ({
			objects: {
				'dbo.vTotals': { dependencies: ['dbo.Orders', 'OtherDb.dbo.Orders', 'mydb.dbo.Local'] },
				'dbo.Orders': { dependencies: [] },
				'dbo.Local': { dependencies: [] }
			}
		})
	});

	test('a node of another database is flagged external, though the index knows nothing of it', async () => {
		const tree = await service.getDependencyTree('MyDb', 'dbo.vTotals');
		const byName = Object.fromEntries(tree.dependencies.map(node => [node.name, node]));

		assert.deepStrictEqual(byName['OtherDb.dbo.Orders'].external, { database: 'OtherDb', schema: 'dbo', object: 'Orders' });
		assert.strictEqual(byName['dbo.Orders'].external, null);
		assert.strictEqual(byName['mydb.dbo.Local'].external, null, 'the same database, written in full, is local');
		assert.strictEqual(tree.external, null);
	});

	test('the depth limit does not hide that a node is external', async () => {
		const tree = await service.getDependencyTree('MyDb', 'dbo.vTotals', 1);
		assert.ok(tree.dependencies.find(node => node.name === 'OtherDb.dbo.Orders').external);
	});
});

// The report of a database: what the server could not resolve, and the other
// databases this one points at. It belongs to the Index window - in the
// details of every object it would be repeated on every one of them, for
// nothing.
suite('DependencyService.getIndexReport', () => {
	function makeService(objects, options = {}) {
		const service = new DependencyService();
		service.setIndexService({
			peekIndex: async (database) => {
				if (options.indexes && options.indexes[database]) return { objects: options.indexes[database] };
				return database === 'MyDb' ? { objects } : null;
			}
		});
		if (options.databases) service.setDatabaseService({ getDatabases: async () => options.databases });
		return service;
	}

	test('names the objects that call something this database does not hold', async () => {
		const service = makeService({
			'dbo.uspGone': {
				name: 'uspGone', schema: 'dbo', qualifiedName: 'dbo.uspGone', type: 'P', dependencies: [],
				unresolvedRefs: [{ name: 'dbo.TableThatIsGone', database: 'MyDb', local: true }]
			}
		});
		const report = await service.getIndexReport('MyDb');

		assert.deepStrictEqual(report.unresolved, [
			{ name: 'dbo.uspGone', type: 'Procedure', references: ['dbo.TableThatIsGone'] }
		], 'the missing object is named');
		assert.deepStrictEqual(report.unbound, []);
	});

	test('a reference the server could not name a schema for is told apart', async () => {
		const service = makeService({
			'dbo.uspUnknown': {
				name: 'uspUnknown', schema: 'dbo', qualifiedName: 'dbo.uspUnknown', type: 'P', dependencies: [],
				unresolvedRefs: [{ name: 'TableThatIsGone', database: 'MyDb', local: true }]
			}
		});
		const report = await service.getIndexReport('MyDb');

		assert.deepStrictEqual(report.unresolved, [], 'its absence cannot be proven');
		assert.deepStrictEqual(report.unbound, [
			{ name: 'dbo.uspUnknown', type: 'Procedure', references: ['TableThatIsGone'] }
		]);
	});

	test('a reference to another database is not a hole in this one', async () => {
		const service = makeService({
			'dbo.uspOther': {
				name: 'uspOther', schema: 'dbo', qualifiedName: 'dbo.uspOther', type: 'P',
				dependencies: ['OtherDb.dbo.Orders'], unresolvedRefs: []
			}
		}, { databases: ['MyDb', 'OtherDb'] });
		const report = await service.getIndexReport('MyDb');

		assert.deepStrictEqual(report.unresolved, []);
		assert.strictEqual(report.externalDatabases.length, 1);
		assert.strictEqual(report.externalDatabases[0].database, 'OtherDb');
		assert.deepStrictEqual(report.externalDatabases[0].objects, ['dbo.uspOther']);
		assert.strictEqual(report.externalDatabases[0].onServer, true, 'the database is on the server');
		assert.strictEqual(report.externalDatabases[0].indexBuilt, false, 'its index is not built');
	});

	test('a database whose index is built is said so', async () => {
		const service = makeService({
			'dbo.uspOther': {
				name: 'uspOther', schema: 'dbo', qualifiedName: 'dbo.uspOther', type: 'P',
				dependencies: ['OtherDb.dbo.Orders'], unresolvedRefs: []
			}
		}, {
			databases: ['MyDb', 'OtherDb'],
			indexes: { OtherDb: { 'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U' } } }
		});
		const report = await service.getIndexReport('MyDb');

		assert.strictEqual(report.externalDatabases[0].indexBuilt, true);
	});
});

suite('DependencyService: the operations of the objects that reference a table', () => {
	// A service whose connection counts the definitions it is asked for. The
	// parse is the costly part of selecting a table, so the test counts what
	// the service sends to the parser, not the time it takes.
	function makeService(objects) {
		const service = new DependencyService();
		service.setIndexService({ peekIndex: async () => ({ objects }) });
		const calls = { fetched: [], parsed: 0 };
		service.setConnectionManager({
			getServerName: () => 'localhost',
			executeQueryInDatabase: async (database, query) => {
				const ids = (query.match(/IN \(([\d,]+)\)/) || [])[1].split(',').map(Number);
				calls.fetched.push(ids);
				return { recordset: ids.map(id => ({ object_id: id, definition: 'SELECT * FROM dbo.Orders' })) };
			}
		});
		const analyze = service._sqlParser.analyzeOperations.bind(service._sqlParser);
		service._sqlParser.analyzeOperations = definition => { calls.parsed++; return analyze(definition); };
		return { service, calls };
	}

	const entry = (id, name, modifyDate) => ({
		name, schema: 'dbo', qualifiedName: `dbo.${name}`, type: 'P', objectId: id,
		createDate: '2026-01-01', modifyDate, dependencies: ['dbo.Orders']
	});

	test('selecting the same table again does not parse the definitions again', async () => {
		const { service, calls } = makeService({
			'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', objectId: 1, dependencies: [] },
			'dbo.uspA': entry(10, 'uspA', '2026-02-01'),
			'dbo.uspB': entry(11, 'uspB', '2026-02-01')
		});

		const first = await service.getDependencies('MyDb', 'dbo.Orders');
		const parsedOnce = calls.parsed;
		const second = await service.getDependencies('MyDb', 'dbo.Orders');

		assert.ok(parsedOnce > 0, 'the first selection parses the definitions');
		assert.strictEqual(calls.parsed, parsedOnce, 'the second one parses nothing');
		assert.strictEqual(calls.fetched.length, 1, 'and does not read them from the server either');
		assert.deepStrictEqual(second.referencedBy.map(r => r.operations), first.referencedBy.map(r => r.operations));
		assert.deepStrictEqual(first.referencedBy[0].operations, ['SELECT']);
	});

	test('an object that changed is parsed again, the others are not', async () => {
		const objects = {
			'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', objectId: 1, dependencies: [] },
			'dbo.uspA': entry(10, 'uspA', '2026-02-01'),
			'dbo.uspB': entry(11, 'uspB', '2026-02-01')
		};
		const { service, calls } = makeService(objects);
		await service.getDependencies('MyDb', 'dbo.Orders');

		objects['dbo.uspB'] = entry(11, 'uspB', '2026-03-01');
		await service.getDependencies('MyDb', 'dbo.Orders');

		assert.deepStrictEqual(calls.fetched[1], [11], 'only the object that was altered is read again');
	});

	test('two databases do not share the parse of an object id', async () => {
		const { service, calls } = makeService({
			'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', objectId: 1, dependencies: [] },
			'dbo.uspA': entry(10, 'uspA', '2026-02-01')
		});
		await service.getDependencies('DbOne', 'dbo.Orders');
		await service.getDependencies('DbTwo', 'dbo.Orders');

		assert.strictEqual(calls.fetched.length, 2, 'the same id in another database is another object');
	});

	test('an entry without a date is never served from the cache', async () => {
		const { service, calls } = makeService({
			'dbo.Orders': { name: 'Orders', schema: 'dbo', qualifiedName: 'dbo.Orders', type: 'U', objectId: 1, dependencies: [] },
			'dbo.uspA': { ...entry(10, 'uspA', undefined), createDate: undefined }
		});
		await service.getDependencies('MyDb', 'dbo.Orders');
		await service.getDependencies('MyDb', 'dbo.Orders');

		assert.strictEqual(calls.fetched.length, 2);
	});
});
