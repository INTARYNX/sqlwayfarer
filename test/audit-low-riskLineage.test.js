const assert = require('assert');
const BabelfishSqlParser = require('../database/BabelfishSqlParser');
const QueryRiskAnalyzer = require('../database/QueryRiskAnalyzer');
const WriteFootprintService = require('../database/WriteFootprintService');
const DataDictionaryService = require('../database/DataDictionaryService');
const FootprintManager = require('../webview/footprintManager');

// The Low findings of the risk analyser, the join graph, the lineage and the
// data dictionary: L24, L26, L27, L28, L29, L30.

function makeParser() {
	const parser = new BabelfishSqlParser();
	parser.setEnabled(true);
	return parser;
}

// The webview globals the footprint panel uses: the DOM and the message
// channel. The panel writes in the elements it is given.
function makeEl() {
	return {
		className: '', textContent: '', innerHTML: '', hidden: false,
		children: [], listeners: {},
		appendChild(child) { this.children.push(child); return child; },
		addEventListener(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); },
		querySelector(selector) {
			const wanted = selector.replace('.', '');
			return this.children.find(c => c.className === wanted) || null;
		}
	};
}

// Minimal index entry factory.
function obj(qualifiedName, type, { columnRefs = {}, dependencies = [] } = {}) {
	const [schema, name] = qualifiedName.split('.');
	return { qualifiedName, schema, name, type, columnRefs, dependencies, possibleRefs: [], tableWrites: [], parseErrors: [] };
}

suite('QueryRiskAnalyzer: a constraint dropped by an ALTER TABLE', () => {
	test('ALTER TABLE ... DROP CONSTRAINT is flagged', () => {
		const risks = new QueryRiskAnalyzer().analyze('ALTER TABLE dbo.Task DROP CONSTRAINT FK_Task_Owner');
		assert.ok(risks.some(r => /ALTER TABLE dbo\.Task DROP CONSTRAINT/i.test(r)), 'the drop of the constraint is reported');
	});

	test('the other ALTER TABLE forms are still flagged', () => {
		const risks = new QueryRiskAnalyzer().analyze('ALTER TABLE dbo.Task DROP COLUMN Name');
		assert.ok(risks.some(r => /DROP COLUMN/i.test(r)), 'the drop of the column is still reported');
	});
});

suite('RiskVisitor: the table the alias of the target stands for', () => {
	test('an UPDATE through an alias names the table, not the alias', function () {
		this.timeout(10000);
		const risks = makeParser().analyzeRisks("UPDATE t SET Name = 'x' FROM dbo.Task AS t");
		assert.strictEqual(risks.length, 1);
		assert.strictEqual(risks[0].type, 'UPDATE');
		assert.strictEqual(risks[0].table, 'dbo.Task');
	});

	test('a DELETE through an alias names the table, not the alias', function () {
		this.timeout(10000);
		const risks = makeParser().analyzeRisks('DELETE t FROM dbo.Task AS t');
		assert.strictEqual(risks.length, 1);
		assert.strictEqual(risks[0].table, 'dbo.Task');
	});

	test('a target that already is a table name is left alone', function () {
		this.timeout(10000);
		const risks = makeParser().analyzeRisks("UPDATE dbo.Task SET Name = 'x'");
		assert.strictEqual(risks[0].table, 'dbo.Task');
	});
});

suite('JoinGraphVisitor: a table joined to itself', () => {
	test('the self-join produces an edge', function () {
		this.timeout(10000);
		const graph = makeParser().analyzeJoins('SELECT * FROM dbo.Task t JOIN dbo.Task t2 ON t.id = t2.id');
		assert.strictEqual(graph.joins.length, 1, 'the self-join is an edge of the graph');
		assert.strictEqual(graph.joins[0].from, 'dbo.task');
		assert.strictEqual(graph.joins[0].to, 'dbo.task');
		assert.strictEqual(graph.joins[0].confident, true);
	});

	test('the join of two tables is unchanged', function () {
		this.timeout(10000);
		const graph = makeParser().analyzeJoins('SELECT * FROM dbo.A a JOIN dbo.B b ON a.Id = b.AId');
		assert.strictEqual(graph.joins.length, 1);
		assert.strictEqual(graph.joins[0].from, 'dbo.a');
		assert.strictEqual(graph.joins[0].to, 'dbo.b');
	});
});

suite('The tables that are not tables of the database', () => {
	test('a temporary table is not part of the lineage', function () {
		this.timeout(10000);
		const refs = makeParser().analyzeColumns('INSERT INTO #tmp (id) SELECT id FROM dbo.Task');
		assert.ok(!Object.keys(refs).some(k => k.startsWith('#')), 'the temporary table is not a table of the database');
		assert.ok(refs['dbo.task'], 'the real table is still in the lineage');
	});

	test('a table variable is not part of the lineage', function () {
		this.timeout(10000);
		const refs = makeParser().analyzeColumns('INSERT INTO @vars (id) SELECT id FROM dbo.Task');
		assert.ok(!Object.keys(refs).some(k => k.startsWith('@')), 'the table variable is not a table of the database');
	});

	test('a temporary table is not an unresolved reference of the footprint', () => {
		const index = { objects: {
			'app.P': obj('app.P', 'P', { columnRefs: { '#tmp': { c: { write: true } } }, dependencies: ['#tmp'] })
		} };
		const r = WriteFootprintService.analyzeFootprint({ index, triggers: [], target: 'app.P' });
		assert.deepStrictEqual(r.unresolved, [], 'the temporary table is not an unresolved reference');
	});
});

suite('DataDictionaryService: two schemas with the same slug', () => {
	test('their pages do not overwrite each other', () => {
		const data = { schemas: {
			'My Schema': { tables: [{ name: 'A' }] },
			'My-Schema': { tables: [{ name: 'B' }] }
		} };
		const pages = DataDictionaryService.paginate(data, 50);
		assert.strictEqual(pages.length, 2, 'both schemas have a page');
		assert.notStrictEqual(pages[0].name, pages[1].name, 'the two pages have different names');
		assert.deepStrictEqual(pages.map(p => p.schema).sort(), ['My Schema', 'My-Schema'], 'both schemas are exported');
	});
});

suite('WriteFootprintService: the other databases the bound leaves out', () => {
	test('they are reported instead of being dropped', async () => {
		const objects = {};
		for (let i = 1; i <= 10; i++) objects['dbo.P' + i] = obj('dbo.P' + i, 'P', { dependencies: ['db' + i + '.dbo.T'] });
		const index = { objects };
		const service = new WriteFootprintService(null, { peekIndex: async () => ({ objects: {} }) }, null);
		const r = await service._collectExternalIndexes('main', index);
		assert.strictEqual(r.indexes.size, WriteFootprintService.MAX_EXTERNAL_DATABASES, 'the bound is respected');
		assert.strictEqual(r.notFollowed.length, 2, 'the databases left out are reported');
		assert.ok(r.notFollowed.includes('db9') && r.notFollowed.includes('db10'), 'the databases left out are named');
	});
});

suite('The footprint panel: the databases that were not followed', () => {
	test('they are named', () => {
		const previous = { document: global.document, vscode: global.vscode };
		global.document = { createElement: () => makeEl() };
		global.vscode = { postMessage: () => {} };
		try {
			const manager = Object.create(FootprintManager.prototype);
			manager.metaEl = makeEl();
			manager._open = true;
			manager._mode = 'footprint';
			manager._renderMeta(
				{ tables: [], triggersFired: [], unresolved: [], truncatedDatabases: ['Db9', 'Db10'] },
				{ write: 0, read: 0, trigger: 0, possible: 0 }
			);

			const summary = manager.metaEl.children.find(c => c.className === 'footprint-summary');
			assert.ok(summary.textContent.includes('not followed'), 'the summary says the databases were not followed');
			const caveat = manager.metaEl.children.find(c => c.className === 'footprint-caveat');
			assert.ok(caveat.textContent.includes('Db9'), 'the databases are named: ' + caveat.textContent);
		} finally {
			global.document = previous.document;
			global.vscode = previous.vscode;
		}
	});
});
