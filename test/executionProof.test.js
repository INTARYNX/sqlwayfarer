const assert = require('assert');
const { readPlan, PlanEvidence, bare } = require('../database/planEvidence');
const ExecutionProof = require('../database/ExecutionProof');
const BabelfishSqlParser = require('../database/BabelfishSqlParser');
const ProofHandlers = require('../panels/handlers/ProofHandlers');
const { FootprintProof } = require('../webview/footprintProof');

const object = (table, extra = 'Database="[Shop]" Schema="[dbo]"') => `<Object ${extra} Table="[${table}]" />`;
const operator = (name, inner, rows = 1, executions = 1) => `<RelOp PhysicalOp="${name}"><RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="${rows}" ActualExecutions="${executions}" /></RunTimeInformation>${inner}</RelOp>`;
const plan = (type, text, body, moduleId = 5, order = 1) => `\uFEFF<?xml version="1.0" encoding="utf-16"?><ShowPlanXML><BatchSequence><Batch><Statements><StmtSimple StatementText="${text}" StatementCompId="${order}" StatementType="${type}" ParentObjectId="${moduleId}"><QueryPlan><QueryTimeStats ElapsedTime="7" />${body}</QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`;

suite('planEvidence', () => {
	test('what an operator that ran read and wrote, the indexes of a table counted once', () => {
		const read = readPlan(plan('INSERT', 'INSERT dbo.A SELECT * FROM dbo.B', operator('Index Insert', `<Update>${object('A')}</Update>${operator('Table Insert', `<Update>${object('A')}</Update>${operator('Merge Join', `<Merge>${operator('Clustered Index Scan', `<IndexScan>${object('B')}</IndexScan>`, 3)}${operator('Table Scan', `<TableScan>${object('Never')}</TableScan>`, 0, 0)}</Merge>`, 3)}`, 3)}`, 3)));
		assert.deepStrictEqual(read.touches.map(t => [t.table.name, t.write, t.rows]), [['A', true, 3], ['B', false, 3]]);
		assert.deepStrictEqual([read.elapsedMs, read.moduleId, read.order], [7, 5, 1]);
	});

	test('the temporary tables, those of the system and the rows of a trigger are left out', () => {
		const body = ['[tempdb]" Schema="[dbo]', '[Shop]" Schema="[sys]'].map(where => operator('Table Scan', `<TableScan>${object('x', `Database="${where}"`)}</TableScan>`)).join('')
			+ operator('Table Scan', '<TableScan><Object Table="[@t]" /></TableScan>') + operator('Inserted Scan', `<InsertedScan>${object('A')}</InsertedScan>`);
		assert.deepStrictEqual(readPlan(plan('SELECT', 's', body)).touches, []);
		assert.strictEqual(bare('[a]]b]'), 'a]b');
	});

	test('a written column, through the names of the optimizer', () => {
		const reference = (table, column) => `<ColumnReference ${table ? `Database="[Shop]" Schema="[dbo]" Table="[${table}]" ` : ''}Column="${column}" />`;
		const body = `<DefinedValue>${reference('', 'Expr1')}<ScalarOperator ScalarString="[Shop].[dbo].[B].[Price]*[Expr2]"><Arithmetic><ScalarOperator><Identifier>${reference('B', 'Price')}</Identifier></ScalarOperator><ScalarOperator><Identifier>${reference('', 'Expr2')}</Identifier></ScalarOperator></Arithmetic></ScalarOperator></DefinedValue>
			<DefinedValue>${reference('', 'Expr2')}<ScalarOperator ScalarString="x"><Identifier>${reference('C', 'Rate')}</Identifier></ScalarOperator></DefinedValue>
			<Assign>${reference('A', 'Total')}<ScalarOperator><Identifier>${reference('', 'Expr1')}</Identifier></ScalarOperator></Assign>`;
		const [assignment] = readPlan(plan('UPDATE', 'u', body)).assignments;
		assert.deepStrictEqual([assignment.column, assignment.sources, assignment.expression], ['Total', ['dbo.B.Price', 'dbo.C.Rate'], 'dbo.B.Price*Expr2']);
	});

	test('a parameter written as is, and an identity, in plain words', () => {
		const target = column => `<ColumnReference Database="[Shop]" Schema="[dbo]" Table="[A]" Column="${column}" />`;
		const body = `<Assign>${target('CustomerId')}<ScalarOperator><Intrinsic FunctionName="RaiseIfNullInsert"><ScalarOperator><Identifier><ColumnReference Column="@customer" /></Identifier></ScalarOperator></Intrinsic></ScalarOperator></Assign>
			<Assign>${target('Id')}<ScalarOperator ScalarString="getidentity((933578364),(12),NULL)"><Intrinsic FunctionName="getidentity" /></ScalarOperator></Assign>`;
		assert.deepStrictEqual(readPlan(plan('INSERT', 'i', body)).assignments.map(a => a.expression), ['@customer', 'identity']);
	});

	test('the runs of a statement add up; a table the statement does not name was touched by the server', () => {
		const evidence = new PlanEvidence();
		const xml = plan('DELETE', 'DELETE dbo.A', operator('Clustered Index Delete', `<Update>${object('A')}</Update>`) + operator('Clustered Index Delete', `<Update>${object('Child')}</Update>`, 4));
		evidence.add(xml);
		evidence.add(xml);
		evidence.add('<broken');
		const { plans, unreadable, tables, statements } = evidence.toJSON();
		assert.deepStrictEqual([plans, unreadable, statements.length, statements[0].count, statements[0].elapsedMs], [3, 1, 1, 2, 14]);
		assert.deepStrictEqual(tables.map(t => [t.name, t.writes, t.rowsWritten, t.unnamed]), [['A', 2, 2, false], ['Child', 2, 8, true]]);
	});
});

suite('ExecutionProof (the code that ran)', () => {
	test('the module of a statement, from its text: not from a string, not when two have it', () => {
		const locate = ExecutionProof.locator([
			{ id: 1, definition: "CREATE PROC a AS EXEC('DELETE dbo.T'); INSERT dbo.A VALUES (1) -- UPDATE dbo.C" },
			{ id: 2, definition: 'CREATE PROC b AS INSERT dbo.B VALUES (1); SELECT 1' }, { id: 3, definition: 'CREATE PROC c AS SELECT 1' }, { id: 4, definition: null }
		]);
		assert.deepStrictEqual(['INSERT dbo.A VALUES (1)', 'INSERT dbo.B VALUES (1)', 'DELETE dbo.T', 'UPDATE dbo.C', 'SELECT 1', ''].map(locate), [1, 2, 0, 0, -2, 0]);
	});

	const parser = new BabelfishSqlParser();
	parser.setEnabled(true);
	const definition = 'CREATE PROC dbo.P @a int AS\nIF @a = 1\n  UPDATE dbo.A SET x = 1;\nELSE\n  DELETE dbo.B;\nSELECT 1 AS n FROM dbo.C;\nSELECT 1 AS n FROM dbo.C;';

	test('the parser lists the statements, with where they are', () => {
		assert.deepStrictEqual(parser.statements(definition).map(s => [s.line, definition.slice(s.start, s.start + 6)]), [[3, 'UPDATE'], [5, 'DELETE'], [6, 'SELECT'], [7, 'SELECT']]);
		assert.strictEqual(new BabelfishSqlParser().statements(definition), null);
	});

	test('a statement written twice is placed when both ran, and unsure otherwise', () => {
		const twice = ExecutionProof.place(definition, [{ text: 'SELECT 1 AS n FROM dbo.C', order: 9 }, { text: 'SELECT 1 AS n FROM dbo.C', order: 4 }]);
		assert.deepStrictEqual(twice.map(s => [s.order, s.line, s.unsure]), [[4, 6, false], [9, 7, false]]);
		const once = [{ text: 'SELECT 1 AS n FROM dbo.C', order: 4 }, { text: 'DELETE dbo.B', order: 3 }];
		assert.strictEqual(ExecutionProof.place(definition, once).find(s => s.order === 4).unsure, true);
		assert.deepStrictEqual(ExecutionProof.notRun(definition, once, parser).map(s => s.line), [3], 'the copies that are not sure are not said "not run"');
	});

	test('the words that outlive a rollback', () => {
		const kinds = text => ExecutionProof.cautionsOf(text).map(c => c.kind).join();
		assert.strictEqual(kinds('-- ROLLBACK\nSELECT 1 /* xp_cmdshell */'), '');
		assert.strictEqual(kinds("BEGIN TRAN; COMMIT; EXEC (N'x') AT [Other]; EXEC msdb.dbo.sp_start_job N'j'"), 'transaction,outside,job');
	});
});

suite('ProofHandlers', () => {
	const create = ({ answer = true, production = false, run } = {}) => {
		const posted = [], asked = [], ran = [];
		const handlers = new ProofHandlers(message => posted.push(message), {
			proof: { cautions: async () => [{ kind: 'transaction', modules: ['dbo.A', 'dbo.B', 'dbo.C', 'dbo.D'] }], run: async (...args) => { ran.push(args); return run ? run(...args) : { ok: 1 }; } },
			scriptGenerator: { generateScript: async (database, name, type, script) => `${type}:${script} ${name}` },
			confirm: async (message, detail) => { asked.push({ message, detail }); return answer; }, getServerName: () => 'srv', isProduction: () => production
		});
		return { handlers, posted, asked, ran };
	};

	test('nothing runs without a yes, asked each time, with what is not undone', async () => {
		const { handlers, posted, asked, ran } = create({ answer: false, production: true });
		await handlers.handleRun('Shop', 'dbo.P', "EXEC dbo.P; EXEC xp_cmdshell 'dir'");
		assert.deepStrictEqual([ran.length, posted[0].command, posted[0].cancelled], [0, 'proofFailed', true]);
		assert.strictEqual(asked[0].message, 'PRODUCTION: run this call in Shop on srv?');
		assert.match(asked[0].detail, /dbo\.A, dbo\.B, dbo\.C and 1 more/);
		assert.match(asked[0].detail, /the call itself can act outside/);
	});

	test('the result goes back with its object; a second run waits', async () => {
		let end;
		const { handlers, posted } = create({ run: () => new Promise(resolve => { end = resolve; }) });
		const first = handlers.handleRun('Shop', 'dbo.P', 'EXEC dbo.P');
		await new Promise(resolve => setTimeout(resolve, 10));
		await handlers.handleRun('Shop', 'dbo.Q', 'EXEC dbo.Q');
		assert.match(posted[posted.length - 1].message, /not over/);
		end({ ok: 2 });
		await first;
		assert.deepStrictEqual(posted[posted.length - 1], { command: 'proofResult', database: 'Shop', objectName: 'dbo.P', result: { ok: 2 } });
	});

	test('the call to start from', async () => {
		const { handlers, posted } = create();
		await handlers.handleGetCall('Shop', 'dbo.P', 'P ');
		await handlers.handleGetCall('Shop', 'dbo.tr', 'TR');
		assert.deepStrictEqual(posted.map(m => m.call), ['Procedure:exec dbo.P', '-- Write a statement that fires dbo.tr.']);
	});
});

suite('FootprintProof (what the runs say)', () => {
	const seen = (name, facts) => ({ database: 'Shop', schema: 'dbo', name, reads: 0, writes: 0, rowsRead: 0, rowsWritten: 0, modules: [5], unnamed: false, ...facts });
	const result = (tables, extra = {}) => ({
		evidence: { plans: 1, tables, columns: [], statements: [], opaque: [] }, truncated: [], errors: [], stopped: null, kept: 'no', durationMs: 3, results: { sets: 0, rows: 0 },
		modules: [{ id: 5, name: 'dbo.P', definition: 'x', statements: [{ order: 1, text: 's', start: 1, count: 1, elapsedMs: 2, rows: 3 }], notRun: [{ start: 10 }, { start: 20 }] }], ...extra
	});
	const table = (name, access, extra) => ({ qualifiedName: `dbo.${name}`, kind: 'table', access, ...extra });

	test('confirmed, not seen, not predicted, read by the server', () => {
		const evidence = FootprintProof.merge(null, result([
			seen('Orders', { writes: 1, rowsWritten: 2 }), seen('Read', { reads: 1 }), seen('OnlyRead', { reads: 1 }), seen('Worse', { writes: 1 }),
			seen('Dynamic', { writes: 1 }), seen('Checked', { reads: 1, unnamed: true }), seen('Cascade', { writes: 1, unnamed: true }), { ...seen('Far', { reads: 1 }), database: 'Other' }
		], { truncated: [{ database: 'Shop', schema: 'dbo', name: 'Staging' }] }));
		const footprint = { tables: [table('Orders', 'write'), table('Read', 'read'), table('OnlyRead', 'write'), table('Worse', 'read'), table('Never', 'write'), table('Staging', 'write'), table('fn', 'read', { kind: 'function' })] };
		const status = Object.fromEntries(FootprintProof.compare(footprint, evidence, 'Shop').map(r => [r.name, r.status]));
		assert.deepStrictEqual(status, {
			'dbo.Orders': 'confirmed', 'dbo.Read': 'confirmed', 'dbo.OnlyRead': 'unseen', 'dbo.Worse': 'surprise', 'dbo.Never': 'unseen', 'dbo.Staging': 'confirmed', 'dbo.fn': 'unknown',
			'dbo.Dynamic': 'surprise', 'dbo.Checked': 'server', 'dbo.Cascade': 'surprise', 'Other.dbo.Far': 'surprise'
		});
	});

	test('two runs add up: what one of them ran is no longer "not run"', () => {
		const first = FootprintProof.merge(null, result([seen('A', { writes: 1, rowsWritten: 2 })]));
		const second = result([seen('A', { writes: 1, rowsWritten: 5 })]);
		second.modules[0].notRun = [{ start: 20 }];
		const both = FootprintProof.merge(first, second);
		assert.deepStrictEqual([both.runs, both.tables.get('shop.dbo.a').rowsWritten, both.modules.get('dbo.P').notRun, both.modules.get('dbo.P').statements[0].count], [2, 7, [{ start: 20 }], 2]);
		assert.strictEqual(first.tables.get('shop.dbo.a').rowsWritten, 2, 'the first is not touched');
		second.modules[0].definition = 'changed';
		assert.strictEqual(FootprintProof.merge(both, second).modules.get('dbo.P').statements[0].count, 1);
	});

	test('how a run ended: what was kept is said first', () => {
		assert.match(FootprintProof.outcome(result([])).text, /^Run and rolled back\. 1 statement in 3 ms/);
		assert.match(FootprintProof.outcome(result([], { kept: 'yes' })).text, /^The code committed .*KEPT/);
		assert.deepStrictEqual(FootprintProof.outcome(result([], { kept: 'maybe', errors: ['x'] })).kind, 'error');
	});
});
