const assert = require('assert');
const { buildExportFiles } = require('../database/compareExport');
const { buildDataExportFiles } = require('../database/dataExport');
const { buildMigrationScript } = require('../database/migrationScript');
const { planDataTables, hashExpression, changedColumnsOf } = require('../database/dataDiff');

// The Low findings of the export, of the data diff and of the migration
// script: L19, L21, L22, L23, L25.

const column = (name, extra) => Object.assign({ name, type: 'int', nullable: false, identity: null, computed: null, default: null, collation: null }, extra);
const table = (name, columns, extra) => Object.assign({ schema: 'dbo', name, columns: columns || [column('id')], primaryKey: null, uniques: [], indexes: [], foreignKeys: [], checks: [] }, extra);
const model = (tables, collation) => ({ collation: collation || '', tables: Object.fromEntries(tables.map(t => [`${t.schema}.${t.name}`, t])) });
const keyColumns = names => names.map(name => ({ name, desc: false }));
const pk = (names = ['id']) => ({ name: 'PK', systemNamed: false, clustered: true, columns: keyColumns(names) });

suite('compareExport: two names that give the same file name', () => {
	test('neither file overwrites the other', () => {
		const changes = [
			{ kind: 'table', name: 'dbo.a/b', status: 'added', current: table('a/b'), ops: [{ op: 'createTable', risk: 'safe' }] },
			{ kind: 'table', name: 'dbo.a:b', status: 'added', current: table('a:b'), ops: [{ op: 'createTable', risk: 'safe' }] }
		];
		const { files } = buildExportFiles(
			{ database: 'Db', reference: 'Ref', diff: { changes }, createOrAlter: true },
			{ ids: ['table:dbo.a/b', 'table:dbo.a:b'] }
		);
		const paths = files.map(f => f.path);
		assert.strictEqual(new Set(paths).size, paths.length, 'every file has a path of its own');
	});
});

suite('The CSV of an export', () => {
	test('a name that a spreadsheet would read as a formula stays text', () => {
		const changes = [
			{ kind: 'schema', name: '=danger', status: 'added', ops: [{ op: 'createSchema', risk: 'safe' }] }
		];
		const { files } = buildExportFiles(
			{ database: 'Db', reference: 'Ref', diff: { changes }, createOrAlter: true },
			{ ids: ['schema:=danger'] }
		);
		const csv = files.find(f => f.path === 'changes.csv').content.replace('\uFEFF', '');
		assert.ok(csv.includes("'=danger"), 'the name is prefixed with an apostrophe: ' + csv);
	});

	test('the table of a data export is protected the same way', () => {
		const { files } = buildDataExportFiles(
			[{ schema: '@x', name: 'T', added: [], modified: [], removed: [] }],
			{ ids: ['@x.T'] }
		);
		const csv = files.find(f => f.path === 'changes.csv').content.replace('\uFEFF', '');
		assert.ok(csv.includes("'@x.T"), 'the table name is prefixed with an apostrophe: ' + csv);
	});
});

suite('The exported script: the database it applies to', () => {
	const diff = { changes: [
		{ kind: 'table', name: 'dbo.T', status: 'added', current: table('T', [column('id'), column('x')]), ops: [{ op: 'createTable', risk: 'safe' }] }
	] };
	const last = { database: 'Shop', reference: 'Ref', diff, createOrAlter: true };
	const scriptOf = files => files.find(f => f.path === 'script.sql').content;

	test('the exported script names the database it applies to', () => {
		const { files } = buildExportFiles(last, { ids: ['table:dbo.T'] });
		assert.ok(scriptOf(files).includes('USE [Shop];'), 'the script says which database it applies to');
	});

	test('the script the extension applies itself does not change the database', () => {
		// It is applied where the user asked: a USE would send it elsewhere.
		const { script } = buildMigrationScript(diff, { reference: 'Ref', current: 'Shop' });
		assert.ok(!script.includes('USE ['), 'the script does not name a database it does not know');
	});

	test('no database is named when there is none', () => {
		const { script } = buildMigrationScript(diff, { reference: 'Ref' });
		assert.ok(!script.includes('USE ['), 'the script does not name a database it does not know');
	});
});

suite('dataDiff: the hash and the collation of a column', () => {
	test('two values that differ by their case only are different, whatever the collation', () => {
		const expression = hashExpression({ schema: 'dbo', name: 'T', key: ['id'], columns: ['id', 'name'], columnTypes: { id: 'int', name: 'nvarchar(50)' } });
		assert.strictEqual(expression, 'CONVERT(nvarchar(max), t.[name]) AS [name]');
	});

	test('the plan carries the collation of every column on the side the script writes to', () => {
		const t = table('T', [column('id'), column('name', { collation: 'SQL_Latin1_General_CP1_CS_AS' })], { primaryKey: pk() });
		const plan = planDataTables(model([t], 'SQL_Latin1_General_CP1_CI_AS'), model([t], 'French_CI_AS'));
		const comparable = plan.comparable.find(x => x.name === 'T');
		assert.strictEqual(comparable.referenceCollations.id, 'SQL_Latin1_General_CP1_CI_AS', 'a column that does not name its collation takes the one of the database');
		assert.strictEqual(comparable.referenceCollations.name, 'SQL_Latin1_General_CP1_CS_AS', 'a column that names its collation keeps it');
	});
});

suite('dataDiff: the columns that changed', () => {
	test('a difference in the last digits is a difference', () => {
		const table = { columns: ['id', 'amount', 'when'] };
		const before = { id: 1, amount: '1.5000000000', when: '2024-01-01 10:00:00.1234567' };
		const after = { id: 1, amount: '1.5000000001', when: '2024-01-01 10:00:00.1234568' };
		assert.deepStrictEqual(changedColumnsOf(table, before, after), ['amount', 'when']);
	});

	test('a column whose value is the same is not named', () => {
		const row = () => ({ id: 1, amount: '1.5000000000', bytes: Buffer.from([1, 2]) });
		assert.deepStrictEqual(changedColumnsOf({ columns: ['id', 'amount', 'bytes'] }, row(), row()), []);
	});
});
