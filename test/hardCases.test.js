'use strict';

// === What a procedure really writes, in the cases that mislead a reader ====
// The names here come from cases tried on a real server: see liveHardCases.test.js for the whole way.
const assert = require('assert');
const BabelfishSqlParser = require('../database/BabelfishSqlParser');
const { readableGraph } = require('../database/graphSyntax');
const { eventsOf, scriptNotes, readDdlTriggers } = require('../database/ddlTriggers');
const { cascadeOps } = require('../database/tableEffects');
const { brokerRoutes } = require('../database/serviceBroker');
const { unwrapDefault } = require('../database/tableDesigner');

const parser = new BabelfishSqlParser();
parser.setEnabled(true);
const writes = body => parser.analyzeDefinition(`CREATE PROCEDURE dbo.p AS BEGIN ${body} END`).writes.slice().sort();
const reads = body => Object.keys(parser.analyzeDefinition(`CREATE PROCEDURE dbo.p AS BEGIN ${body} END`).columns).sort();

suite('Hard cases: which table a write reaches', () => {
	const cases = {
		'a CTE named like a table, over a temporary one': ['WITH Orders AS (SELECT Id, Status FROM #o) UPDATE o SET o.Status = 1 FROM Orders o;', ['#o']],
		'the same name once the CTE is gone': ["WITH Orders AS (SELECT Id FROM #o) SELECT * FROM Orders; UPDATE Orders SET Status = 'y';", ['orders']],
		'a CTE over a CTE': ['WITH A AS (SELECT Id, v FROM dbo.T), B AS (SELECT * FROM A) DELETE FROM B;', ['dbo.t']],
		'a CTE with a subquery only writes its FROM': ['WITH c AS (SELECT a.Id, a.v FROM dbo.A a WHERE EXISTS (SELECT 1 FROM dbo.B b WHERE b.Id = a.Id)) UPDATE c SET v = 0;', ['dbo.a']],
		'a CTE with a join writes the table of the column': ['WITH c AS (SELECT a.v, b.Id FROM dbo.A a JOIN dbo.B b ON b.Id = a.Id) UPDATE c SET v = 0;', ['dbo.a']],
		'an alias that is the name of another table': ['UPDATE B SET v = 1 FROM dbo.A AS B;', ['dbo.a']],
		'an xml column changed by modify()': ["UPDATE dbo.Docs SET Payload.modify('delete /a') WHERE Id = 1;", ['dbo.docs']],
		'the two tables of a SWITCH': ['ALTER TABLE dbo.StageIn SWITCH TO dbo.StageOut;', ['dbo.stagein', 'dbo.stageout']],
		'a BULK INSERT': ["BULK INSERT dbo.Log1 FROM 'C:\\none.csv';", ['dbo.log1']]
	};
	for (const [name, [body, expected]] of Object.entries(cases)) test(name, () => assert.deepStrictEqual(writes(body), expected));

	test('the name of a PIVOT is not a table', () => {
		assert.deepStrictEqual(reads('SELECT p.[1] FROM (SELECT Id, v FROM dbo.B) s PIVOT (MAX(Id) FOR v IN ([1])) p;'), ['dbo.b']);
	});
});

suite('Hard cases: the graph tables', () => {
	test('MATCH is read, and its edge is what is written', () => {
		const body = 'UPDATE e SET e.Qty = 1 FROM dbo.Node a, dbo.Edge e, dbo.Node b WHERE MATCH(a-(e)->b) AND a.Code = 1;';
		assert.deepStrictEqual(parser.analyzeDefinition(`CREATE PROCEDURE dbo.p AS BEGIN ${body} END`).errors, []);
		assert.deepStrictEqual(writes(body), ['dbo.edge']);
	});

	test('the text keeps its length, and only code is replaced', () => {
		const text = "SELECT $node_id, 'MATCH(a)' -- MATCH(b)\nFROM dbo.N FOR XML PATH";
		const readable = readableGraph(text);
		assert.strictEqual(readable.length, text.length);
		assert.strictEqual(readable, text.replace('$node', '_node'));
		assert.strictEqual(readableGraph('SELECT 1'), 'SELECT 1');
	});
});

suite('Hard cases: the triggers of the database', () => {
	test('the events of a text', () => {
		assert.deepStrictEqual([...eventsOf('CREATE PROCEDURE dbo.p AS ALTER TABLE dbo.T ADD a int', true)], ['ALTER_TABLE']);
		assert.deepStrictEqual([...eventsOf("ALTER TABLE #t ADD a int; PRINT 'DROP TABLE x'; -- CREATE VIEW v")], []);
		assert.deepStrictEqual([...eventsOf("EXEC sp_rename 'dbo.a', 'b'; CREATE UNIQUE INDEX i ON dbo.t (a); EXEC sys.sp_executesql N'ALTER VIEW dbo.v AS SELECT 1 a'")].sort(), ['ALTER_VIEW', 'CREATE_INDEX', 'RENAME']);
	});

	test('a script says which ones it fires, and what they write', async () => {
		const rows = [
			{ name: 'TR_Audit', definition: 'CREATE TRIGGER TR_Audit ON DATABASE FOR ALTER_TABLE AS INSERT dbo.DdlAudit (E) VALUES (1)', events_json: '[{"event":"ALTER_TABLE"}]', uses_json: '[{"name":"dbo.DdlAudit"}]' },
			{ name: 'TR_View', definition: 'CREATE TRIGGER TR_View ON DATABASE FOR CREATE_VIEW AS SELECT 1 a', events_json: '[{"event":"CREATE_VIEW"}]' }
		];
		const triggers = await readDdlTriggers({ executeQueryInDatabase: async () => ({ recordset: rows }) }, 'Demo');
		assert.deepStrictEqual(scriptNotes(triggers, 'ALTER TABLE dbo.T ADD a int;'), ['-- Fires TR_Audit, a DDL trigger of the database, which writes dbo.DdlAudit']);
		assert.deepStrictEqual(scriptNotes(triggers, 'DROP TABLE dbo.T;'), []);
	});
});

suite('Hard cases: what the server does by itself', () => {
	test('a cascade follows the kind of write', () => {
		const cascade = { on_delete: 'SET_NULL', on_update: 'CASCADE', columns: ['id'] };
		assert.deepStrictEqual(cascadeOps(cascade, ['delete'], null), [{ op: 'update', maybe: false }]);
		assert.deepStrictEqual(cascadeOps(cascade, ['update'], ['Id']), [{ op: 'update', maybe: false }]);
		assert.deepStrictEqual(cascadeOps(cascade, ['update'], ['Name']), [], 'the key does not change');
		assert.deepStrictEqual(cascadeOps(cascade, ['insert'], null), []);
	});

	test('without a queue there is no route', () => {
		const { queues, routes, lost } = brokerRoutes([], [], 'Demo');
		assert.deepStrictEqual([queues.size, routes, lost], [0, {}, {}]);
	});

	test('a quote or a parenthesis between brackets is part of the name', () => {
		assert.strictEqual(unwrapDefault("([dbo].[f]([Co'de ]]1],[a(]))"), "[dbo].[f]([Co'de ]]1],[a(])");
		assert.strictEqual(unwrapDefault('([a])+([b])'), '([a])+([b])');
	});
});
