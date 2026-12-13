const assert = require('assert');
const BabelfishSqlParser = require('../database/BabelfishSqlParser');
const WriteFootprintService = require('../database/WriteFootprintService');
const parseObjectName = require('../database/parseObjectName');
const { splitBatches } = require('../database/sqlBatches');

// === The lineage and the write footprint: the audit of six defects ===
//
// H7  a write through a CTE loses the table-level write
// H8  an alias reused in a sub-query overwrites the alias of the statement
// M11 the GO splitter does not tokenize the double-quoted identifiers
// M12 a schema name that contains a dot makes the qualified name ambiguous
// M17 the kind of write of a MERGE is looked up by substring in the text
// M18 an unreadable other database takes the whole footprint down

function makeParser() {
	const parser = new BabelfishSqlParser();
	parser.setEnabled(true);
	return parser;
}

const definition = sql => makeParser().analyzeDefinition(sql);

// Minimal index entry factory (as in writeFootprint.test.js).
function obj(qualifiedName, type, { columnRefs = {}, dependencies = [], possibleRefs = [], tableWrites = [], parseErrors = [] } = {}) {
	const [schema, name] = qualifiedName.split('.');
	return { qualifiedName, schema, name, type, columnRefs, dependencies, possibleRefs, tableWrites, parseErrors };
}

suite('audit: a write through a CTE (H7)', () => {
	test('a DELETE through a CTE writes the table of the CTE body', function () {
		this.timeout(10000);
		const analysis = definition('WITH c AS (SELECT id, qty FROM dbo.OrderLines) DELETE FROM c;');
		assert.deepStrictEqual(analysis.writes, ['dbo.orderlines'], 'the table the CTE reads is the table that is written');
		assert.deepStrictEqual(analysis.writeOps, { 'dbo.orderlines': ['delete'] });
	});

	test('an UPDATE through a CTE writes the table of the CTE body, and says what it does', function () {
		this.timeout(10000);
		const analysis = definition('WITH c AS (SELECT id, qty FROM dbo.OrderLines) UPDATE c SET qty = 1;');
		assert.deepStrictEqual(analysis.writes, ['dbo.orderlines']);
		assert.deepStrictEqual(analysis.writeOps, { 'dbo.orderlines': ['update'] }, 'the kind of write is known: no trigger fires by mistake');
		assert.strictEqual(analysis.columns['dbo.orderlines'].qty.write, true);
	});

	test('an INSERT through a CTE records its column list on the table of the body', function () {
		this.timeout(10000);
		const analysis = definition('WITH c AS (SELECT id, qty FROM dbo.OrderLines) INSERT INTO c (id) SELECT id FROM dbo.Other;');
		assert.deepStrictEqual(analysis.writes, ['dbo.orderlines']);
		assert.deepStrictEqual(analysis.writeOps, { 'dbo.orderlines': ['insert'] });
		assert.strictEqual(analysis.columns['dbo.orderlines'].id.write, true, 'the column list is recorded');
	});

	test('a MERGE through a CTE writes the table of the body, and the alias is not a table', function () {
		this.timeout(10000);
		const analysis = definition(
			'WITH c AS (SELECT id, qty FROM dbo.OrderLines) MERGE c AS t USING dbo.Other AS s ' +
			'ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.qty = s.qty;'
		);
		assert.deepStrictEqual(analysis.writes, ['dbo.orderlines']);
		assert.deepStrictEqual(analysis.writeOps, { 'dbo.orderlines': ['update'] });
		assert.strictEqual(analysis.columns.t, undefined, 'the target alias is not a table of its own');
		assert.strictEqual(analysis.columns['dbo.orderlines'].qty.write, true, 'the written column is on the real table');
	});

	test('the footprint fires the trigger of the kind of write, and only that one', function () {
		const analysis = definition(
			'CREATE PROCEDURE dbo.p AS WITH c AS (SELECT id, qty FROM dbo.OrderLines) UPDATE c SET qty = 1;'
		);
		const objects = {
			'dbo.p': Object.assign(
				obj('dbo.p', 'P', { columnRefs: analysis.columns, dependencies: ['dbo.orderlines'], tableWrites: analysis.writes }),
				{ tableWriteOps: analysis.writeOps }
			),
			'dbo.orderlines': obj('dbo.orderlines', 'U'),
			'dbo.AuditIns': obj('dbo.AuditIns', 'U'),
			'dbo.AuditUpd': obj('dbo.AuditUpd', 'U'),
			'dbo.trgIns': obj('dbo.trgIns', 'TR', { columnRefs: { 'dbo.AuditIns': { c: { write: true } } }, dependencies: ['dbo.AuditIns'] }),
			'dbo.trgUpd': obj('dbo.trgUpd', 'TR', { columnRefs: { 'dbo.AuditUpd': { c: { write: true } } }, dependencies: ['dbo.AuditUpd'] })
		};
		const triggers = [
			{ trigger: 'dbo.trgIns', parentTable: 'dbo.orderlines', disabled: false, events: ['insert'] },
			{ trigger: 'dbo.trgUpd', parentTable: 'dbo.orderlines', disabled: false, events: ['update'] }
		];
		const footprint = WriteFootprintService.analyzeFootprint({
			index: { objects }, triggers, target: 'dbo.p', currentDatabase: 'AppDb'
		});
		assert.deepStrictEqual(footprint.triggersFired, ['dbo.trgUpd'], 'only the AFTER UPDATE trigger fires');
		const written = footprint.tables.filter(t => t.access === 'write').map(t => t.qualifiedName).sort();
		assert.deepStrictEqual(written, ['dbo.AuditUpd', 'dbo.orderlines'], 'no table of an insert trigger is written');
	});
});

suite('audit: an alias reused in a sub-query (H8)', () => {
	test('the UPDATE writes the table of the outer alias, not the one of the sub-query', function () {
		this.timeout(10000);
		const analysis = definition(
			'UPDATE o SET total = 1 FROM dbo.Orders o WHERE o.id IN (SELECT o.order_id FROM dbo.OrderLines o)'
		);
		assert.deepStrictEqual(analysis.writes, ['dbo.orders'], 'the write lands on the table of the outer alias');
		assert.deepStrictEqual(analysis.writeOps, { 'dbo.orders': ['update'] });
		assert.strictEqual(analysis.columns['dbo.orders'].total.write, true);
		assert.strictEqual(analysis.columns['dbo.orderlines'].total.write, false, 'the table of the sub-query is not written');
	});

	test('the read-only case keeps both tables, each with its own columns', function () {
		this.timeout(10000);
		const analysis = definition(
			'SELECT o.total FROM dbo.Orders o WHERE o.id IN (SELECT o.order_id FROM dbo.OrderLines o)'
		);
		assert.strictEqual(analysis.columns['dbo.orders'].total.confident, true, 'the outer alias belongs to the outer table');
		assert.strictEqual(analysis.columns['dbo.orderlines'].order_id.confident, true, 'the inner alias belongs to the table of the sub-query');
		assert.strictEqual(analysis.columns.o, undefined, 'an alias is never a table');
	});

	test('a correlated reference still reaches the table of the outer statement', function () {
		this.timeout(10000);
		const analysis = definition(
			'SELECT o.total FROM dbo.Orders o WHERE EXISTS (SELECT 1 FROM dbo.Lines l WHERE l.order_id = o.id)'
		);
		assert.strictEqual(analysis.columns['dbo.orders'].id.confident, true);
		assert.strictEqual(analysis.columns['dbo.lines'].order_id.confident, true);
	});
});

suite('audit: the GO splitter and the double-quoted identifiers (M11)', () => {
	test('a delimited identifier holding an apostrophe does not swallow the GO', () => {
		const batches = splitBatches('SELECT "it\'s" FROM t\nGO\nSELECT 1');
		assert.strictEqual(batches.length, 2, 'the GO is a separator');
		assert.strictEqual(batches[0].sql.trim(), 'SELECT "it\'s" FROM t');
		assert.strictEqual(batches[1].sql.trim(), 'SELECT 1');
		assert.ok(!batches[0].sql.includes('GO'), 'the word GO never reaches the server');
	});

	test('a delimited identifier spanning several lines is not split on the GO it holds', () => {
		const batches = splitBatches('SELECT "a\nGO\nb" FROM t\nGO\nSELECT 1');
		assert.strictEqual(batches.length, 2, 'the GO inside the identifier is not a separator');
		assert.strictEqual(batches[0].sql.trim(), 'SELECT "a\nGO\nb" FROM t');
		assert.strictEqual(batches[1].sql.trim(), 'SELECT 1');
	});

	test('a doubled quote inside a delimited identifier is a literal quote', () => {
		const batches = splitBatches('SELECT "a""b" FROM t\nGO\nSELECT 1');
		assert.strictEqual(batches.length, 2);
		assert.strictEqual(batches[0].sql.trim(), 'SELECT "a""b" FROM t');
	});
});

suite('audit: a schema name that contains a dot (M12)', () => {
	test('the qualified name is split the way the server reads it when the schemas are known', () => {
		assert.deepStrictEqual(
			parseObjectName('my.schema.T', { schemas: ['dbo', 'my.schema'] }),
			{ schema: 'my.schema', objectName: 'T' }
		);
	});

	test('an object name that contains a dot keeps its dots', () => {
		assert.deepStrictEqual(
			parseObjectName('dbo.my.table', { schemas: ['dbo'] }),
			{ schema: 'dbo', objectName: 'my.table' }
		);
	});

	test('the schemas remembered are the ones the name is split by', () => {
		parseObjectName.rememberSchemas(['other.schema']);
		assert.deepStrictEqual(parseObjectName('other.schema.T'), { schema: 'other.schema', objectName: 'T' });
	});

	test('without any knowledge of the schemas, the object name keeps its dots', () => {
		assert.deepStrictEqual(parseObjectName('my.schema.T'), { schema: 'my', objectName: 'schema.T' });
	});
});

suite('audit: the kind of write of a MERGE (M17)', () => {
	test('a column named ThenInsert is not an INSERT clause', function () {
		this.timeout(10000);
		const analysis = definition(
			"MERGE dbo.T AS t USING dbo.S AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.note = 'theninsert';"
		);
		assert.deepStrictEqual(analysis.writeOps, { 'dbo.t': ['update'] }, 'the target is updated, not inserted');
	});

	test('the control cases stay right', function () {
		this.timeout(10000);
		assert.deepStrictEqual(
			definition('MERGE dbo.T AS t USING dbo.S AS s ON t.id = s.id WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id);').writeOps,
			{ 'dbo.t': ['insert'] }
		);
		assert.deepStrictEqual(
			definition('MERGE dbo.T AS t USING dbo.S AS s ON t.id = s.id WHEN NOT MATCHED BY SOURCE THEN DELETE;').writeOps,
			{ 'dbo.t': ['delete'] }
		);
		assert.deepStrictEqual(
			definition('MERGE dbo.T AS t USING dbo.S AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.a = s.a WHEN NOT MATCHED THEN INSERT (id, a) VALUES (s.id, s.a);').writeOps,
			{ 'dbo.t': ['insert', 'update'] }
		);
	});
});

suite('audit: a database that references one it cannot read (M18)', () => {
	const localIndex = () => ({
		objects: {
			'app.P': obj('app.P', 'P', { dependencies: ['app.T', 'OtherDb.dbo.Orders'] }),
			'app.T': obj('app.T', 'U')
		}
	});

	const externalIndex = () => ({
		objects: { 'dbo.Orders': obj('dbo.Orders', 'U') }
	});

	function makeService() {
		const connectionManager = {
			executeQueryInDatabase: async (database) => {
				if (database === 'OtherDb') throw new Error('The database is not readable');
				return { recordset: [] };
			}
		};
		const indexService = {
			requireIndex: async () => localIndex(),
			peekIndex: async name => (name === 'OtherDb' ? externalIndex() : null)
		};
		const databaseService = {
			getForeignKeys: async (database) => {
				if (database === 'OtherDb') throw new Error('The database is not readable');
				return [];
			}
		};
		return new WriteFootprintService(connectionManager, indexService, databaseService);
	}

	test('the local part of the footprint is computed even when the other database cannot be read', async () => {
		const footprint = await makeService().analyze('AppDb', 'app.P');
		const names = footprint.tables.map(t => t.qualifiedName);
		assert.ok(names.includes('app.T'), 'the table of the local database is in the footprint');
		assert.ok(footprint.missingIndexes.includes('OtherDb'), 'the database that cannot be read is reported');
	});
});
