const assert = require('assert');
const WriteFootprintService = require('../database/WriteFootprintService');

// Minimal index entry factory.
function obj(qualifiedName, type, { columnRefs = {}, dependencies = [], possibleRefs = [], tableWrites = [], parseErrors = [] } = {}) {
	const [schema, name] = qualifiedName.split('.');
	return { qualifiedName, schema, name, type, columnRefs, dependencies, possibleRefs, tableWrites, parseErrors };
}

// Scenario:
//   app.P (proc)  writes app.T, reads app.R, calls app.P2, references app.Ext (external/unresolved)
//   app.P2 (proc) writes app.W
//   app.T has trigger app.trg   -> writes app.A
//   app.A has trigger app.trg2  -> writes app.T   (cycle back to T)
//   app.R has trigger app.trgR  -> DISABLED, must not fire
function makeIndex() {
	const objects = {};
	const add = e => { objects[e.qualifiedName] = e; };

	add(obj('app.P', 'P', {
		columnRefs: { 'app.T': { c: { write: true } }, 'app.R': { c: { write: false } } },
		dependencies: ['app.T', 'app.R', 'app.P2', 'app.Ext'],
		// Dynamic-SQL name scan: app.Dyn only mentioned in text; app.T also
		// mentioned but is written confidently and must stay 'write'.
		possibleRefs: ['app.Dyn', 'app.T']
	}));
	add(obj('app.P2', 'P', {
		columnRefs: { 'app.W': { c: { write: true } } },
		dependencies: ['app.W']
	}));
	add(obj('app.trg', 'TR', {
		columnRefs: { 'app.A': { c: { write: true } } },
		dependencies: ['app.A', 'app.T']
	}));
	add(obj('app.trg2', 'TR', {
		columnRefs: { 'app.T': { c: { write: true } } },
		dependencies: ['app.T', 'app.A']
	}));
	add(obj('app.trgR', 'TR', { columnRefs: { 'app.R': { c: { write: true } } }, dependencies: ['app.R'] }));

	for (const t of ['app.T', 'app.R', 'app.A', 'app.W', 'app.Dyn']) add(obj(t, 'U'));

	return { objects };
}

const triggers = [
	{ trigger: 'app.trg', parentTable: 'app.T', disabled: false },
	{ trigger: 'app.trg2', parentTable: 'app.A', disabled: false },
	{ trigger: 'app.trgR', parentTable: 'app.R', disabled: true }
];

function run(target = 'app.P') {
	return WriteFootprintService.analyzeFootprint({ index: makeIndex(), triggers, target });
}

// A table-valued function is read like a table: it is a node of the
// footprint, and the tables it reads come with it.
suite('WriteFootprintService: a table-valued function', () => {
	function makeTvfIndex() {
		const objects = {};
		const add = e => { objects[e.qualifiedName] = e; };
		add(obj('app.P', 'P', { dependencies: ['app.tvfOrders'] }));
		add(obj('app.tvfOrders', 'IF', {
			dependencies: ['app.T'],
			columnRefs: { 'app.T': { c: { write: false } } }
		}));
		add(obj('app.T', 'U'));
		return { objects };
	}

	function runTvf() {
		return WriteFootprintService.analyzeFootprint({ index: makeTvfIndex(), triggers: [], target: 'app.P' });
	}

	test('the function is a node of the footprint, and the tables it reads come with it', () => {
		const r = runTvf();
		const tvf = r.tables.find(x => x.qualifiedName === 'app.tvfOrders');
		assert.ok(tvf, 'the table-valued function is in the footprint');
		assert.strictEqual(tvf.kind, 'function', 'it is told apart from a table');
		assert.strictEqual(tvf.access, 'read');
		const t = r.tables.find(x => x.qualifiedName === 'app.T');
		assert.ok(t, 'the table the function reads is in the footprint');
		assert.strictEqual(t.access, 'read');
	});

	test('it is not reported as an unresolved reference', () => {
		// It used to land in the "unresolved" list, as if it were a name the
		// server could not resolve - it is a name the server knows very well.
		assert.deepStrictEqual(runTvf().unresolved, []);
	});
});

// A reference to another database is resolved in the index of THAT
// database: the tables it reads are read there, and they are part of the
// footprint, named with the database they belong to.
suite('WriteFootprintService: a reference to another database', () => {
	const externalIndex = () => ({
		objects: {
			'dbo.Orders': obj('dbo.Orders', 'U'),
			'dbo.Customers': obj('dbo.Customers', 'U'),
			'dbo.uspOther': obj('dbo.uspOther', 'P', { dependencies: ['dbo.Customers'] })
		}
	});

	const indexWith = dependencies => ({ objects: { 'app.P': obj('app.P', 'P', { dependencies }) } });

	test('the table of the other database is in the footprint, named with its database', () => {
		const r = WriteFootprintService.analyzeFootprint({
			index: indexWith(['OtherDb.dbo.Orders']),
			triggers: [], target: 'app.P',
			currentDatabase: 'AppDb', externalIndexes: { OtherDb: externalIndex() }
		});
		const t = r.tables.find(x => x.qualifiedName === 'OtherDb.dbo.Orders');
		assert.ok(t, 'the table of the other database is in the footprint');
		assert.strictEqual(t.database, 'OtherDb');
		assert.strictEqual(t.access, 'read');
	});

	test('what it reads is read in its own database', () => {
		const r = WriteFootprintService.analyzeFootprint({
			index: indexWith(['OtherDb.dbo.uspOther']),
			triggers: [], target: 'app.P',
			currentDatabase: 'AppDb', externalIndexes: { OtherDb: externalIndex() }
		});
		const c = r.tables.find(x => x.qualifiedName === 'OtherDb.dbo.Customers');
		assert.ok(c, 'the table the other procedure reads is in the footprint');
		assert.strictEqual(c.database, 'OtherDb');
	});

	test('without the index of the other database, the reference stays unresolved', () => {
		const r = WriteFootprintService.analyzeFootprint({
			index: indexWith(['OtherDb.dbo.Orders']),
			triggers: [], target: 'app.P', currentDatabase: 'AppDb'
		});
		assert.deepStrictEqual(r.unresolved, ['otherdb.dbo.orders']);
		assert.strictEqual(r.tables.length, 0);
	});

	test('a write to a table of the other database is a write, not a read', () => {
		// The write comes from the column lineage (the parser says what is
		// written): the name is resolved in the database it belongs to, the
		// way a read is.
		const r = WriteFootprintService.analyzeFootprint({
			index: { objects: { 'app.P': obj('app.P', 'P', {
				columnRefs: { 'OtherDb.dbo.Orders': { total: { write: true } } },
				tableWrites: ['OtherDb.dbo.Orders'],
				dependencies: ['OtherDb.dbo.Orders']
			}) } },
			triggers: [], target: 'app.P',
			currentDatabase: 'AppDb', externalIndexes: { OtherDb: externalIndex() }
		});
		const t = r.tables.find(x => x.qualifiedName === 'OtherDb.dbo.Orders');
		assert.ok(t, `tables: ${r.tables.map(x => x.qualifiedName).join(', ')}`);
		assert.strictEqual(t.access, 'write');
		assert.strictEqual(t.database, 'OtherDb');
		assert.deepStrictEqual(r.unresolved, [], 'the reference is resolved, not unresolved');
	});

	test('the trigger of the other database fires, and what it writes comes with it', () => {
		const otherIndex = {
			objects: {
				'dbo.Orders': obj('dbo.Orders', 'U'),
				'dbo.Audit': obj('dbo.Audit', 'U'),
				'dbo.trgOrders': obj('dbo.trgOrders', 'TR', {
					columnRefs: { 'dbo.Audit': { what: { write: true } } },
					dependencies: ['dbo.Audit']
				})
			}
		};
		const r = WriteFootprintService.analyzeFootprint({
			index: { objects: { 'app.P': obj('app.P', 'P', {
				columnRefs: { 'OtherDb.dbo.Orders': { total: { write: true } } },
				tableWrites: ['OtherDb.dbo.Orders'],
				dependencies: ['OtherDb.dbo.Orders']
			}) } },
			triggers: [{ trigger: 'OtherDb.dbo.trgOrders', parentTable: 'OtherDb.dbo.Orders', disabled: false, events: ['insert'] }],
			target: 'app.P',
			currentDatabase: 'AppDb', externalIndexes: { OtherDb: otherIndex }
		});
		const audit = r.tables.find(x => x.qualifiedName === 'OtherDb.dbo.Audit');
		assert.ok(audit, `tables: ${r.tables.map(x => x.qualifiedName).join(', ')}`);
		assert.strictEqual(audit.database, 'OtherDb');
		assert.ok(r.triggersFired.includes('OtherDb.dbo.trgOrders'), `triggers: ${r.triggersFired.join(', ')}`);
	});
});

// The index of another database is read when it is built on this
// computer, and never built here: a database whose index is missing is
// said, so the panel can offer to build it.
suite('WriteFootprintService: the index of another database', () => {
	function makeService(indexes) {
		return new WriteFootprintService(null, {
			peekIndex: async (database) => indexes[database] || null
		}, null);
	}

	const indexReferencing = () => ({
		objects: { 'app.P': obj('app.P', 'P', { dependencies: ['OtherDb.dbo.Orders'] }) }
	});

	test('a database whose index is built is used', async () => {
		const service = makeService({ OtherDb: { objects: {} } });
		const { indexes, missing } = await service._collectExternalIndexes('AppDb', indexReferencing());
		assert.deepStrictEqual(missing, []);
		assert.ok(indexes.has('OtherDb'), 'the index is there');
	});

	test('a database whose index is not built is said, not built', async () => {
		const service = makeService({});
		const { indexes, missing } = await service._collectExternalIndexes('AppDb', indexReferencing());
		assert.deepStrictEqual(missing, ['OtherDb']);
		assert.strictEqual(indexes.size, 0, 'nothing is resolved without the index');
	});

	test('the database being analyzed is not one of its own references', async () => {
		const service = makeService({});
		const index = { objects: { 'app.P': obj('app.P', 'P', { dependencies: ['AppDb.dbo.Orders'] }) } };
		const { indexes, missing } = await service._collectExternalIndexes('AppDb', index);
		assert.deepStrictEqual(missing, []);
		assert.strictEqual(indexes.size, 0);
	});
});

suite('WriteFootprintService.analyzeFootprint', () => {
	test('returns not found for an unknown object', () => {
		const r = WriteFootprintService.analyzeFootprint({ index: makeIndex(), triggers, target: 'app.Nope' });
		assert.strictEqual(r.found, false);
	});

	test('classifies direct reads and writes', () => {
		const r = run();
		const t = r.tables.find(x => x.qualifiedName === 'app.T');
		const rd = r.tables.find(x => x.qualifiedName === 'app.R');
		assert.strictEqual(t.access, 'write');
		assert.strictEqual(t.viaTriggerOnly, false, 'T is written directly, not only via trigger');
		assert.strictEqual(rd.access, 'read');
	});

	test('follows nested procedure calls', () => {
		const w = run().tables.find(x => x.qualifiedName === 'app.W');
		assert.ok(w, 'table written by a called proc is in the footprint');
		assert.strictEqual(w.access, 'write');
		assert.strictEqual(w.viaTriggerOnly, false);
	});

	test('follows trigger cascade on written tables and flags trigger-only tables', () => {
		const r = run();
		const a = r.tables.find(x => x.qualifiedName === 'app.A');
		assert.ok(a, 'table written by a trigger is in the footprint');
		assert.strictEqual(a.access, 'write');
		assert.strictEqual(a.viaTriggerOnly, true, 'A is reachable only through the trigger cascade');
		assert.ok(r.triggersFired.includes('app.trg'), 'trg fired (T written)');
		assert.ok(r.triggersFired.includes('app.trg2'), 'trg2 fired (A written via trigger)');
	});

	test('attributes a trigger-only table to the write and trigger that reached it', () => {
		const a = run().tables.find(x => x.qualifiedName === 'app.A');
		assert.deepStrictEqual(a.viaTriggerFrom, { table: 'app.T', trigger: 'app.trg' });
	});

	test('viaTriggerFrom is null for directly-reached tables', () => {
		const r = run();
		assert.strictEqual(r.tables.find(x => x.qualifiedName === 'app.T').viaTriggerFrom, null);
		assert.strictEqual(r.tables.find(x => x.qualifiedName === 'app.W').viaTriggerFrom, null);
	});

	test('does not fire disabled triggers', () => {
		assert.ok(!run().triggersFired.includes('app.trgR'));
	});

	test('terminates on trigger cycles', () => {
		// trg -> A -> trg2 -> T -> trg ... must not loop forever.
		const r = run();
		assert.strictEqual(r.truncated, false, 'cycle handled without hitting the depth guard');
	});

	test('reports unresolved external references', () => {
		assert.ok(run().unresolved.includes('app.ext'));
	});

	test('surfaces dynamic-SQL name mentions as possible tables', () => {
		const dyn = run().tables.find(x => x.qualifiedName === 'app.Dyn');
		assert.ok(dyn, 'a table only mentioned by name is included');
		assert.strictEqual(dyn.access, 'possible');
	});

	test('a confidently written table is not downgraded to possible', () => {
		const t = run().tables.find(x => x.qualifiedName === 'app.T');
		assert.strictEqual(t.access, 'write', 'confident write wins over a name mention');
	});

	// A name in a comment or a string is only a mention: it must not make a
	// table written by a trigger look as if the procedure wrote it itself.
	test('a name mention does not hide that a table is reached through a trigger', () => {
		const index = makeIndex();
		index.objects['app.Q'] = obj('app.Q', 'P', {
			columnRefs: { 'app.T': { c: { write: true } } },
			dependencies: ['app.T'],
			possibleRefs: ['app.A']
		});
		const r = WriteFootprintService.analyzeFootprint({ index, triggers, target: 'app.Q' });
		const a = r.tables.find(x => x.qualifiedName === 'app.A');
		assert.strictEqual(a.access, 'write');
		assert.strictEqual(a.viaTriggerOnly, true, 'A is written by the trigger of T, the text only mentions it');
		assert.deepStrictEqual(a.viaTriggerFrom, { table: 'app.T', trigger: 'app.trg' });
	});
});

suite('WriteFootprintService table-level writes', () => {
	// A proc that only DELETEs from app.T: the target is written, but no
	// column value is written - the column lineage alone cannot see it.
	function makeDeleteIndex() {
		const objects = {};
		const add = e => { objects[e.qualifiedName] = e; };
		add(obj('app.P', 'P', {
			// The WHERE column is read, not written.
			columnRefs: { 'app.T': { c: { write: false } } },
			tableWrites: ['app.T'],
			dependencies: ['app.T']
		}));
		add(obj('app.trg', 'TR', {
			columnRefs: { 'app.A': { c: { write: true } } },
			dependencies: ['app.A']
		}));
		add(obj('app.T', 'U'));
		add(obj('app.A', 'U'));
		return { objects };
	}

	const deleteTriggers = [
		{ trigger: 'app.trg', parentTable: 'app.T', disabled: false }
	];

	test('a DELETE target is a write and fires its trigger', () => {
		const r = WriteFootprintService.analyzeFootprint({
			index: makeDeleteIndex(), triggers: deleteTriggers, target: 'app.P'
		});
		const t = r.tables.find(x => x.qualifiedName === 'app.T');
		assert.strictEqual(t.access, 'write', 'the deleted table is written');
		assert.ok(r.triggersFired.includes('app.trg'), 'the trigger of the deleted table fired');
		const a = r.tables.find(x => x.qualifiedName === 'app.A');
		assert.ok(a, 'the table written by the trigger is in the footprint');
		assert.strictEqual(a.access, 'write');
		assert.strictEqual(a.viaTriggerOnly, true);
	});

	test('a DELETE target with no named column at all is still a write', () => {
		const index = makeDeleteIndex();
		// DELETE without a WHERE clause: the column lineage is empty.
		delete index.objects['app.P'].columnRefs;
		const r = WriteFootprintService.analyzeFootprint({
			index, triggers: deleteTriggers, target: 'app.P'
		});
		const t = r.tables.find(x => x.qualifiedName === 'app.T');
		assert.strictEqual(t.access, 'write', 'the deleted table is written');
		assert.ok(r.triggersFired.includes('app.trg'));
	});

	test('a table that is only read does not fire its trigger', () => {
		const index = makeDeleteIndex();
		index.objects['app.P'].tableWrites = [];
		const r = WriteFootprintService.analyzeFootprint({
			index, triggers: deleteTriggers, target: 'app.P'
		});
		const t = r.tables.find(x => x.qualifiedName === 'app.T');
		assert.strictEqual(t.access, 'read', 'a mere read is not a write');
		assert.ok(!r.triggersFired.includes('app.trg'), 'a read does not fire the trigger');
	});

	test('the table-level write wins over a column read on the same table', () => {
		const index = makeDeleteIndex();
		index.objects['app.P'].columnRefs = { 'app.T': { c: { write: false } } };
		index.objects['app.P'].tableWrites = ['app.T'];
		const r = WriteFootprintService.analyzeFootprint({
			index, triggers: deleteTriggers, target: 'app.P'
		});
		assert.strictEqual(r.tables.find(x => x.qualifiedName === 'app.T').access, 'write');
	});
});

suite('WriteFootprintService name resolution', () => {
	// Two schemas carry a table called 'Users': a reference that names no
	// schema must not pick one of them at random.
	function makeTwoUsersIndex(referencingObject, reference) {
		return { objects: {
			[referencingObject]: obj(referencingObject, 'P', {
				columnRefs: { [reference]: { c: { write: true } } },
				dependencies: []
			}),
			'dbo.Users': obj('dbo.Users', 'U'),
			'audit.Users': obj('audit.Users', 'U')
		} };
	}

	test('an unqualified name resolves to the schema of the module it was written in', () => {
		const index = makeTwoUsersIndex('dbo.P', 'users');
		const r = WriteFootprintService.analyzeFootprint({ index, triggers: [], target: 'dbo.P' });

		const t = r.tables.find(x => x.qualifiedName === 'dbo.Users');
		assert.ok(t, 'the table of the module schema is the one referenced');
		assert.strictEqual(t.access, 'write');
		assert.ok(!r.tables.find(x => x.qualifiedName === 'audit.Users'), 'the other schema is not picked');
		assert.deepStrictEqual(r.unresolved, [], 'the reference is resolved, not reported');
	});

	test('an ambiguous unqualified name is reported instead of resolved', () => {
		// The module is in a third schema: neither candidate can be the one.
		const index = makeTwoUsersIndex('sales.P', 'users');
		const r = WriteFootprintService.analyzeFootprint({ index, triggers: [], target: 'sales.P' });

		assert.ok(r.unresolved.includes('users'), 'the ambiguous reference is reported');
		assert.strictEqual(r.tables.length, 0, 'no table is picked among the candidates');
	});

	test('a qualified name that does not exist is not resolved to another schema', () => {
		const index = { objects: {
			'dbo.P': obj('dbo.P', 'P', {
				columnRefs: { 'sales.Missing': { c: { write: true } } },
				dependencies: []
			}),
			'audit.Missing': obj('audit.Missing', 'U')
		} };
		const r = WriteFootprintService.analyzeFootprint({ index, triggers: [], target: 'dbo.P' });

		assert.ok(r.unresolved.includes('sales.missing'), 'the unknown table is reported');
		assert.ok(!r.tables.find(x => x.qualifiedName === 'audit.Missing'), 'the same-named table is not picked');
	});

	test('an unqualified name that is unique in the database resolves', () => {
		const index = { objects: {
			'dbo.P': obj('dbo.P', 'P', {
				columnRefs: { users: { c: { write: true } } },
				dependencies: []
			}),
			'dbo.Users': obj('dbo.Users', 'U')
		} };
		const r = WriteFootprintService.analyzeFootprint({ index, triggers: [], target: 'dbo.P' });

		const t = r.tables.find(x => x.qualifiedName === 'dbo.Users');
		assert.ok(t, 'the only table carrying that name is referenced');
		assert.strictEqual(t.access, 'write');
		assert.deepStrictEqual(r.unresolved, []);
	});

	test('the trigger of the resolved table fires, not the one of its twin', () => {
		const index = makeTwoUsersIndex('dbo.P', 'users');
		index.objects['dbo.trg'] = obj('dbo.trg', 'TR', {
			columnRefs: { 'dbo.AuditLog': { c: { write: true } } },
			dependencies: ['dbo.AuditLog']
		});
		index.objects['dbo.AuditLog'] = obj('dbo.AuditLog', 'U');
		const triggers = [{ trigger: 'dbo.trg', parentTable: 'dbo.Users', disabled: false }];

		const r = WriteFootprintService.analyzeFootprint({ index, triggers, target: 'dbo.P' });

		assert.ok(r.triggersFired.includes('dbo.trg'), 'the trigger of dbo.Users fired');
		const a = r.tables.find(x => x.qualifiedName === 'dbo.AuditLog');
		assert.ok(a, 'the table written by the trigger is in the footprint');
		assert.strictEqual(a.access, 'write');
	});
});

suite('WriteFootprintService parse issues', () => {
	test('an object whose definition did not parse is reported', () => {
		const index = { objects: {
			'dbo.P': obj('dbo.P', 'P', {
				columnRefs: { 'app.T': { c: { write: true } } },
				dependencies: ['app.T'],
				parseErrors: [{ line: 3, column: 12, message: "missing ')' at 'VALUES'" }]
			}),
			'app.T': obj('app.T', 'U')
		} };
		const r = WriteFootprintService.analyzeFootprint({ index, triggers: [], target: 'dbo.P' });

		assert.strictEqual(r.parseIssues.length, 1, 'the partial analysis is reported');
		assert.strictEqual(r.parseIssues[0].object, 'dbo.P');
		assert.strictEqual(r.parseIssues[0].errors[0].message, "missing ')' at 'VALUES'");
	});

	test('an object that parsed cleanly reports nothing', () => {
		const index = { objects: {
			'dbo.P': obj('dbo.P', 'P', { columnRefs: {}, dependencies: [] }),
		} };
		const r = WriteFootprintService.analyzeFootprint({ index, triggers: [], target: 'dbo.P' });
		assert.deepStrictEqual(r.parseIssues, []);
	});

	test('the parse issue of a called procedure is reported too', () => {
		const index = { objects: {
			'dbo.P': obj('dbo.P', 'P', { dependencies: ['dbo.P2'] }),
			'dbo.P2': obj('dbo.P2', 'P', {
				dependencies: [],
				parseErrors: [{ line: 1, column: 1, message: 'mismatched input' }]
			})
		} };
		const r = WriteFootprintService.analyzeFootprint({ index, triggers: [], target: 'dbo.P' });

		assert.strictEqual(r.parseIssues.length, 1);
		assert.strictEqual(r.parseIssues[0].object, 'dbo.P2');
	});
});

suite('WriteFootprintService.foreignKeysAmong', () => {
	const fks = [
		{ fkName: 'FK_Order_Customer', fromTable: 'app.Order', fromColumn: 'CustomerID', toTable: 'app.Customer', toColumn: 'CustomerID' },
		{ fkName: 'FK_Order_Ext', fromTable: 'app.Order', fromColumn: 'X', toTable: 'other.Thing', toColumn: 'Id' },
		// multi-column FK -> should collapse to a single edge
		{ fkName: 'FK_Multi', fromTable: 'app.A', fromColumn: 'c1', toTable: 'app.B', toColumn: 'c1' },
		{ fkName: 'FK_Multi', fromTable: 'app.A', fromColumn: 'c2', toTable: 'app.B', toColumn: 'c2' }
	];
	const tables = [{ qualifiedName: 'app.Order' }, { qualifiedName: 'app.Customer' }, { qualifiedName: 'app.A' }, { qualifiedName: 'app.B' }];

	test('keeps only edges whose both ends are in the footprint', () => {
		const edges = WriteFootprintService.foreignKeysAmong(fks, tables);
		assert.ok(edges.some(e => e.fkName === 'FK_Order_Customer'));
		assert.ok(!edges.some(e => e.fkName === 'FK_Order_Ext'), 'edge to a table outside the footprint is dropped');
	});

	test('collapses multi-column FKs to one edge', () => {
		const edges = WriteFootprintService.foreignKeysAmong(fks, tables);
		assert.strictEqual(edges.filter(e => e.fkName === 'FK_Multi').length, 1);
	});
});

// A trigger fires on one kind of write: an AFTER INSERT trigger does not fire when a procedure only deletes.
suite('WriteFootprintService: the kind of write decides which triggers fire', () => {
	function scenario({ writeOps, events, tableWrites = ['app.T'] }) {
		const objects = {};
		const add = e => { objects[e.qualifiedName] = e; };
		add(Object.assign(obj('app.P', 'P', { columnRefs: {}, dependencies: ['app.T'], tableWrites }), { tableWriteOps: writeOps }));
		add(obj('app.trg', 'TR', { columnRefs: { 'app.Audit': { c: { write: true } } }, dependencies: ['app.Audit'], tableWrites: ['app.Audit'] }));
		add(obj('app.T', 'U'));
		add(obj('app.Audit', 'U'));
		const triggers = [{ trigger: 'app.trg', parentTable: 'app.T', disabled: false, events }];
		return WriteFootprintService.analyzeFootprint({ index: { objects }, triggers, target: 'app.P' });
	}

	test('a DELETE does not fire an AFTER INSERT trigger, an INSERT does', () => {
		const deleted = scenario({ writeOps: { 'app.T': ['delete'] }, events: ['insert'] });
		assert.deepStrictEqual(deleted.triggersFired, []);
		assert.ok(!deleted.tables.some(t => t.qualifiedName === 'app.Audit'));

		const inserted = scenario({ writeOps: { 'app.T': ['insert'] }, events: ['insert'] });
		assert.deepStrictEqual(inserted.triggersFired, ['app.trg']);
		assert.ok(inserted.tables.find(t => t.qualifiedName === 'app.Audit').viaTriggerOnly);
	});

	test('a trigger on several events fires on any of them, and a write of several kinds on any of those', () => {
		assert.deepStrictEqual(scenario({ writeOps: { 'app.T': ['update'] }, events: ['insert', 'update'] }).triggersFired, ['app.trg']);
		assert.deepStrictEqual(scenario({ writeOps: { 'app.T': ['delete', 'insert'] }, events: ['insert'] }).triggersFired, ['app.trg']);
	});

	test('what is not known counts as firing: an index without the kinds, a trigger without events', () => {
		assert.deepStrictEqual(scenario({ writeOps: undefined, events: ['insert'] }).triggersFired, ['app.trg']);
		assert.deepStrictEqual(scenario({ writeOps: { 'app.T': ['delete'] }, events: [] }).triggersFired, ['app.trg']);
		assert.deepStrictEqual(scenario({ writeOps: { 'app.T': ['delete'] }, events: undefined }).triggersFired, ['app.trg']);
	});

	test('the event codes of sys.trigger_events', () => {
		assert.deepStrictEqual(WriteFootprintService._eventsOf('1,2,3'), ['insert', 'update', 'delete']);
		assert.deepStrictEqual(WriteFootprintService._eventsOf('1'), ['insert']);
		assert.deepStrictEqual(WriteFootprintService._eventsOf(null), []);
		assert.deepStrictEqual(WriteFootprintService._eventsOf('9,x'), []);
	});

	test('a write through a view is a write of the table behind it, and that table triggers fire', () => {
		const objects = {};
		const add = e => { objects[e.qualifiedName] = e; };
		add(obj('app.P', 'P', { columnRefs: { 'app.V': { c: { write: true } } }, dependencies: ['app.V'], tableWrites: ['app.V'] }));
		add(obj('app.V', 'V', { dependencies: ['app.T'] }));
		add(obj('app.T', 'U'));
		add(obj('app.A', 'U'));
		add(obj('app.trg', 'TR', { columnRefs: { 'app.A': { c: { write: true } } }, dependencies: ['app.A'] }));
		const r = WriteFootprintService.analyzeFootprint({
			index: { objects }, target: 'app.P',
			triggers: [{ trigger: 'app.trg', parentTable: 'app.T', disabled: false, events: ['insert'] }]
		});
		const access = Object.fromEntries(r.tables.map(t => [t.qualifiedName, t.access]));
		assert.deepStrictEqual(access, { 'app.A': 'write', 'app.T': 'write' });
		assert.deepStrictEqual(r.unresolved, []);
	});

	test('a write through a view of two tables is a write of the table that has the written column', () => {
		const run = (written, ops) => {
			const objects = {};
			const add = e => { objects[e.qualifiedName] = e; };
			add(Object.assign(obj('app.P', 'P', { columnRefs: { 'app.V': Object.fromEntries(written.map(c => [c, { write: true }])) }, dependencies: ['app.V'], tableWrites: ['app.V'] }), { tableWriteOps: { 'app.V': ops } }));
			add(obj('app.V', 'V', { columnRefs: { 'app.Orders': { id: {}, total: {} }, 'app.Customers': { name: {} } }, dependencies: ['app.Orders', 'app.Customers'] }));
			add(obj('app.Orders', 'U'));
			add(obj('app.Customers', 'U'));
			const r = WriteFootprintService.analyzeFootprint({ index: { objects }, target: 'app.P', triggers: [] });
			return Object.fromEntries(r.tables.map(t => [t.qualifiedName, t.access]));
		};
		assert.deepStrictEqual(run(['total'], ['update']), { 'app.Customers': 'read', 'app.Orders': 'write' });
		assert.deepStrictEqual(run(['name'], ['update']), { 'app.Customers': 'write', 'app.Orders': 'read' });
		assert.deepStrictEqual(run(['total', 'name'], ['update']), { 'app.Customers': 'write', 'app.Orders': 'write' });
		assert.deepStrictEqual(run(['alias'], ['update']), { 'app.Customers': 'write', 'app.Orders': 'write' }, 'a column the view does not name: all of them');
		assert.deepStrictEqual(run(['total'], ['delete']), { 'app.Customers': 'write', 'app.Orders': 'write' }, 'a DELETE names no column: all of them');
	});

	test('a view of views leads to the tables at the bottom, and a view that loops ends', () => {
		const objects = {};
		const add = e => { objects[e.qualifiedName] = e; };
		add(obj('app.P', 'P', { columnRefs: { 'app.V1': { c: { write: true } } }, dependencies: ['app.V1'], tableWrites: ['app.V1'] }));
		add(obj('app.V1', 'V', { dependencies: ['app.V2'] }));
		add(obj('app.V2', 'V', { dependencies: ['app.T', 'app.V1'] }));
		add(obj('app.T', 'U'));
		const r = WriteFootprintService.analyzeFootprint({ index: { objects }, target: 'app.P', triggers: [] });
		assert.deepStrictEqual(r.tables.map(t => `${t.qualifiedName}:${t.access}`), ['app.T:write']);
	});

	test('TRUNCATE fires no trigger: the table is written, its triggers stay quiet', () => {
		const r = scenario({ writeOps: { 'app.T': ['truncate'] }, events: ['insert', 'update', 'delete'] });
		assert.strictEqual(r.tables.find(t => t.qualifiedName === 'app.T').access, 'write');
		assert.deepStrictEqual(r.triggersFired, []);
	});

	test('a write through a synonym is a write of the table it stands for, triggers included', () => {
		const objects = {};
		const add = e => { objects[e.qualifiedName] = e; };
		add(obj('app.P', 'P', { columnRefs: { 'app.synT': { c: { write: true } } }, dependencies: ['app.synT'], tableWrites: ['app.synT'] }));
		add(obj('app.T', 'U'));
		add(obj('app.A', 'U'));
		add(obj('app.trg', 'TR', { columnRefs: { 'app.A': { c: { write: true } } }, dependencies: ['app.A'] }));
		const r = WriteFootprintService.analyzeFootprint({
			index: { objects }, target: 'app.P', synonyms: { 'app.synt': 'app.t' },
			triggers: [{ trigger: 'app.trg', parentTable: 'app.T', disabled: false, events: ['insert'] }]
		});
		assert.deepStrictEqual(Object.fromEntries(r.tables.map(t => [t.qualifiedName, t.access])), { 'app.A': 'write', 'app.T': 'write' });
		assert.deepStrictEqual(r.unresolved, []);
	});

	test('a synonym of an object in another database is left alone, and said', () => {
		const objects = {};
		objects['app.P'] = obj('app.P', 'P', { columnRefs: { 'app.synX': { c: { write: true } } }, dependencies: ['app.synX'], tableWrites: ['app.synX'] });
		const r = WriteFootprintService.analyzeFootprint({ index: { objects }, target: 'app.P', synonyms: { 'app.synx': 'otherdb.dbo.t' }, triggers: [] });
		assert.deepStrictEqual(r.tables, []);
		assert.deepStrictEqual(r.unresolved, ['app.synx']);
	});

	test('a write through a view with an INSTEAD OF trigger is what the trigger does, not a write of the table behind', () => {
		const objects = {};
		const add = e => { objects[e.qualifiedName] = e; };
		add(obj('app.P', 'P', { columnRefs: { 'app.V': { c: { write: true } } }, dependencies: ['app.V'], tableWrites: ['app.V'] }));
		add(obj('app.V', 'V', { dependencies: ['app.T'] }));
		add(obj('app.T', 'U'));
		add(obj('app.A', 'U'));
		add(obj('app.B', 'U'));
		add(obj('app.trgInstead', 'TR', { columnRefs: { 'app.B': { c: { write: true } } }, dependencies: ['app.B'], tableWrites: ['app.B'] }));
		add(obj('app.trgAfter', 'TR', { columnRefs: { 'app.A': { c: { write: true } } }, dependencies: ['app.A'] }));
		const r = WriteFootprintService.analyzeFootprint({
			index: { objects }, target: 'app.P',
			triggers: [
				{ trigger: 'app.trgInstead', parentTable: 'app.V', disabled: false, insteadOf: true, events: ['insert'] },
				{ trigger: 'app.trgAfter', parentTable: 'app.T', disabled: false, events: ['insert'] }
			]
		});
		// The view is also a dependency of the procedure, so the table behind it
		// shows as read; it is not written, and its own trigger does not fire.
		assert.deepStrictEqual(r.tables.filter(t => t.access === 'write').map(t => t.qualifiedName), ['app.B']);
		assert.deepStrictEqual(r.triggersFired, ['app.trgInstead']);
	});

	// A table with an INSTEAD OF trigger: the trigger takes over the kinds of write it is declared for.
	function insteadScenario({ procOps, triggerWritesOwnTable = false }) {
		const objects = {};
		const add = e => { objects[e.qualifiedName] = e; };
		const proc = obj('app.P', 'P', { columnRefs: { 'app.T': { c: { write: true } } }, dependencies: ['app.T'], tableWrites: ['app.T'] });
		proc.tableWriteOps = { 'app.T': procOps };
		add(proc);
		add(obj('app.T', 'U'));
		add(obj('app.B', 'U'));
		const target = triggerWritesOwnTable ? 'app.T' : 'app.B';
		const trigger = obj('app.trgInstead', 'TR', { columnRefs: { [target]: { c: { write: true } } }, dependencies: [target], tableWrites: [target] });
		trigger.tableWriteOps = { [target]: [triggerWritesOwnTable ? 'delete' : 'insert'] };
		add(trigger);
		add(obj('app.trgAfter', 'TR', { columnRefs: { 'app.B': { c: { write: true } } }, dependencies: ['app.B'] }));
		return WriteFootprintService.analyzeFootprint({
			index: { objects }, target: 'app.P',
			triggers: [
				{ trigger: 'app.trgInstead', parentTable: 'app.T', disabled: false, insteadOf: true, events: ['delete'] },
				{ trigger: 'app.trgAfter', parentTable: 'app.T', disabled: false, events: ['update'] }
			]
		});
	}
	const access = r => Object.fromEntries(r.tables.map(t => [t.qualifiedName, t.access]));

	test('a DELETE taken over by an INSTEAD OF trigger is not a write of the table: the trigger does what it says', () => {
		const r = insteadScenario({ procOps: ['delete'] });
		assert.deepStrictEqual(access(r), { 'app.B': 'write', 'app.T': 'read' });
		assert.deepStrictEqual(r.triggersFired, ['app.trgInstead']);
	});

	test('an INSTEAD OF trigger that writes its own table does write it, and does not fire itself again', () => {
		const r = insteadScenario({ procOps: ['delete'], triggerWritesOwnTable: true });
		assert.strictEqual(access(r)['app.T'], 'write');
		assert.deepStrictEqual(r.triggersFired, ['app.trgInstead']);
	});

	test('a kind of write the INSTEAD OF trigger is not declared for goes through, and the AFTER trigger fires', () => {
		const r = insteadScenario({ procOps: ['update'] });
		assert.strictEqual(access(r)['app.T'], 'write');
		assert.deepStrictEqual(r.triggersFired, ['app.trgAfter']);
	});

	test('a write of unknown kind is still a write of the table, whatever INSTEAD OF triggers there are', () => {
		const r = insteadScenario({ procOps: [] });
		assert.strictEqual(access(r)['app.T'], 'write');
	});
});

// A write that happens on some executions only (a CATCH, a branch picked by UPDATE()) is reported as such, and so is what it fires.
suite('WriteFootprintService: conditional writes', () => {
	function scenario(conditional) {
		const objects = {};
		const add = e => { objects[e.qualifiedName] = e; };
		add(Object.assign(obj('app.P', 'P', { dependencies: ['app.T', 'app.Err', 'app.Sub'], tableWrites: ['app.T', 'app.Err'] }), { tableWriteOps: { 'app.T': ['insert'], 'app.Err': ['insert'] }, tableWriteConditional: conditional }));
		add(obj('app.Sub', 'P', { dependencies: ['app.Err'], tableWrites: ['app.Err'] }));
		add(obj('app.trgErr', 'TR', { columnRefs: {}, dependencies: ['app.Audit'], tableWrites: ['app.Audit'] }));
		for (const t of ['app.T', 'app.Err', 'app.Audit']) add(obj(t, 'U'));
		const triggers = [{ trigger: 'app.trgErr', parentTable: 'app.Err', disabled: false, events: ['insert'] }];
		const r = WriteFootprintService.analyzeFootprint({ index: { objects }, triggers, target: 'app.P' });
		return Object.fromEntries(r.tables.map(t => [t.qualifiedName, t.conditional]));
	}

	test('a table that a called procedure writes for sure is not conditional, whatever the CATCH says', () => {
		const result = scenario(['app.Err']);
		assert.strictEqual(result['app.T'], false);
		assert.strictEqual(result['app.Err'], false, 'app.Sub writes it for sure');
		assert.strictEqual(result['app.Audit'], false, 'fired by that sure write');
	});

	test('with no other write, the table and its trigger are conditional', () => {
		const objects = {};
		const add = e => { objects[e.qualifiedName] = e; };
		add(Object.assign(obj('app.P', 'P', { dependencies: ['app.Err'], tableWrites: ['app.Err'] }), { tableWriteOps: { 'app.Err': ['insert'] }, tableWriteConditional: ['app.Err'] }));
		add(obj('app.trgErr', 'TR', { dependencies: ['app.Audit'], tableWrites: ['app.Audit'] }));
		for (const t of ['app.Err', 'app.Audit']) add(obj(t, 'U'));
		const r = WriteFootprintService.analyzeFootprint({ index: { objects }, triggers: [{ trigger: 'app.trgErr', parentTable: 'app.Err', disabled: false, events: ['insert'] }], target: 'app.P' });
		const flags = Object.fromEntries(r.tables.map(t => [t.qualifiedName, t.conditional]));
		assert.deepStrictEqual(flags, { 'app.Audit': true, 'app.Err': true });
	});

	test('without the flag in the index, nothing is conditional', () => {
		assert.ok(Object.values(scenario(undefined)).every(flag => flag === false));
	});
});
