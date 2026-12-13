const assert = require('assert');
const { diffModels } = require('../database/schemaDiff');
const { buildMigrationScript } = require('../database/migrationScript');
const { applyScript } = require('../database/migrationApply');
const { compareTableData, MAX_HASH_ROWS_PER_TABLE } = require('../database/dataDiff');

const column = (name, extra) => Object.assign({ name, type: 'int', nullable: false, identity: null, computed: null, default: null, collation: null }, extra);
const table = (name, extra, schema = 'dbo') => Object.assign({ schema, name, columns: [column('id')], primaryKey: null, uniques: [], indexes: [], foreignKeys: [], checks: [] }, extra);
const pk = (name, columns, extra) => Object.assign({ name, systemNamed: false, clustered: true, columns: columns.map(c => ({ name: c, desc: false })) }, extra);
const mod = (type, name, definition, extra, schema = 'dbo') => Object.assign({ schema, name, type, definition, ansiNulls: true, quotedIdentifier: true }, extra);
const model = ({ schemas = [], tables = [], modules = [] } = {}) => ({
	schemas,
	tables: Object.fromEntries(tables.map(t => [`${t.schema}.${t.name}`, t])),
	modules: Object.fromEntries(modules.map(m => [`${m.schema}.${m.name}`, m])),
	notCompared: {}
});
const script = (reference, current, options) => buildMigrationScript(diffModels(model(reference), model(current)), Object.assign({ now: new Date('2026-12-13T10:00:00Z') }, options));
const at = (result, text) => result.script.indexOf(text);

suite('migrationScript: a column whose type changes', () => {
	test('the key on the column is dropped before, and created again after', () => {
		const reference = { tables: [table('T', { primaryKey: pk('PK_T', ['id']) })] };
		const current = { tables: [table('T', { columns: [column('id', { type: 'bigint' })], primaryKey: pk('PK_T', ['id']) })] };
		const result = script(reference, current);
		const drop = at(result, 'DROP CONSTRAINT');
		const alter = at(result, 'ALTER TABLE [dbo].[T] ALTER COLUMN [id] bigint');
		const create = at(result, 'PRIMARY KEY CLUSTERED');
		assert.ok(drop > -1, 'the primary key is dropped');
		assert.ok(alter > -1, 'the column is changed');
		assert.ok(create > -1, 'the primary key is created again');
		assert.ok(drop < alter && alter < create, 'the key is out of the way when the type changes');
	});

	test('an index on the column is dropped before, and created again after', () => {
		const index = { name: 'IX_id', unique: false, clustered: false, columns: [{ name: 'id', desc: false }], included: [], filter: null, disabled: false };
		const reference = { tables: [table('T', { indexes: [index] })] };
		const current = { tables: [table('T', { columns: [column('id', { type: 'bigint' })], indexes: [index] })] };
		const result = script(reference, current);
		const drop = at(result, 'DROP INDEX [IX_id]');
		const alter = at(result, 'ALTER TABLE [dbo].[T] ALTER COLUMN [id] bigint');
		const create = at(result, 'CREATE NONCLUSTERED INDEX [IX_id]');
		assert.ok(drop > -1 && alter > -1 && create > -1);
		assert.ok(drop < alter && alter < create);
	});

	test('a column nothing uses is changed as it is', () => {
		const reference = { tables: [table('T')] };
		const current = { tables: [table('T', { columns: [column('id', { type: 'bigint' })] })] };
		const result = script(reference, current);
		assert.ok(at(result, 'ALTER TABLE [dbo].[T] ALTER COLUMN [id] bigint') > -1);
		assert.strictEqual(result.script.includes('DROP CONSTRAINT'), false);
	});
});

suite('migrationScript: the order of the code', () => {
	test('a view that reads a table-valued function is created after it', () => {
		const current = { modules: [
			mod('view', 'v', 'CREATE VIEW dbo.v AS SELECT a FROM dbo.f()'),
			mod('function', 'f', 'CREATE FUNCTION dbo.f() RETURNS TABLE AS RETURN (SELECT 1 AS a)')
		] };
		const result = script({}, current);
		const fn = at(result, 'CREATE OR ALTER FUNCTION');
		const view = at(result, 'CREATE OR ALTER VIEW');
		assert.ok(fn > -1 && view > -1, 'both are in the script');
		assert.ok(fn < view, 'the function comes first');
	});

	test('modules that read nothing of each other keep their order', () => {
		const current = { modules: [
			mod('procedure', 'p', 'CREATE PROC dbo.p AS SELECT 1'),
			mod('view', 'v', 'CREATE VIEW dbo.v AS SELECT 1 a')
		] };
		const result = script({}, current);
		assert.ok(at(result, 'CREATE OR ALTER VIEW') < at(result, 'CREATE OR ALTER PROC'));
	});
});

suite('migrationScript: a trigger on the database', () => {
	test('enabling or disabling it is said, not silently left out', () => {
		const reference = mod('trigger', 'trg', 'CREATE TRIGGER dbo.trg ON DATABASE FOR CREATE_TABLE AS SELECT 1', { parent: null, disabled: false });
		const current = mod('trigger', 'trg', 'CREATE TRIGGER dbo.trg ON DATABASE FOR CREATE_TABLE AS SELECT 1', { parent: null, disabled: true });
		const change = { kind: 'trigger', name: 'dbo.trg', status: 'modified', reference, current, ops: [{ op: 'alter', what: ['disabled'], risk: 'safe' }] };
		const result = buildMigrationScript({ changes: [change] }, {});
		assert.ok(result.skipped.some(s => s.change === 'trigger:dbo.trg'), 'the change is said');
		assert.ok(result.skipped.some(s => /database or on the server/.test(s.reason)), 'and says why');
	});
});

suite('migrationApply: the connection goes back as it was', () => {
	test('IDENTITY_INSERT is turned off when the script stops half way', async () => {
		const sent = [];
		const connection = {
			createRequest: () => ({ batch: async sql => { sent.push(sql); return { recordset: [], recordsets: [] }; } }),
			release: () => {}
		};
		const manager = { acquireConnection: async () => connection };
		const text = 'SET IDENTITY_INSERT [dbo].[T] ON;\nGO\nMERGE dbo.T AS t USING dbo.S AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.a = s.a;';
		await applyScript(manager, 'Db', text);
		const cleanup = sent[sent.length - 1];
		assert.ok(cleanup.includes('SET IDENTITY_INSERT [dbo].[T] OFF;'), 'the flag is turned off');
		assert.ok(cleanup.includes('SET ANSI_NULLS ON;'));
	});
});

suite('dataDiff: a table too big to read', () => {
	test('the rows are capped, and the table is said not compared', async () => {
		const sent = [];
		const rows = Array.from({ length: MAX_HASH_ROWS_PER_TABLE + 1 }, (_, i) => ({ id: i, __hash: Buffer.from('h') }));
		const connection = {
			createRequest: () => ({ batch: async sql => { sent.push(sql); return { recordset: [], recordsets: [rows] }; } }),
			release: () => {}
		};
		const manager = { acquireConnection: async () => connection };
		const result = await compareTableData(manager, {
			reference: 'Ref', database: 'Db',
			table: { schema: 'dbo', name: 'T', columns: [{ name: 'id' }], key: ['id'], columnTypes: {} }
		});
		assert.ok(sent.some(s => s.includes(`TOP (${MAX_HASH_ROWS_PER_TABLE + 1})`)), 'the query is capped');
		assert.strictEqual(result.notCompared, true);
		assert.ok(result.reason && result.reason.length > 0);
	});
});
