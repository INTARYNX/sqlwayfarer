const assert = require('assert');
const { diffModels } = require('../database/schemaDiff');
const { buildMigrationScript, changeId, supportsCreateOrAlter, withHeader, orderModules } = require('../database/migrationScript');

const column = (name, extra) => Object.assign({ name, type: 'int', nullable: false, identity: null, computed: null, default: null, collation: null }, extra);
const table = (name, extra, schema = 'dbo') => Object.assign({ schema, name, columns: [column('id')], primaryKey: null, uniques: [], indexes: [], foreignKeys: [], checks: [] }, extra);
const mod = (type, name, definition, extra, schema = 'dbo') => Object.assign({ schema, name, type, definition, ansiNulls: true, quotedIdentifier: true }, extra);
const model = ({ schemas = [], tables = [], modules = [], synonyms = [], sequences = [], userTypes = [] } = {}) => ({
	schemas,
	tables: Object.fromEntries(tables.map(t => [`${t.schema}.${t.name}`, t])),
	modules: Object.fromEntries(modules.map(m => [`${m.schema}.${m.name}`, m])),
	synonyms: Object.fromEntries(synonyms.map(s => [`${s.schema}.${s.name}`, s])),
	sequences: Object.fromEntries(sequences.map(s => [`${s.schema}.${s.name}`, s])),
	userTypes: Object.fromEntries(userTypes.map(t => [`${t.schema}.${t.name}`, t])),
	notCompared: {}
});
const script = (reference, current, options) => buildMigrationScript(diffModels(model(reference), model(current)), Object.assign({ now: new Date('2026-11-03T10:00:00Z') }, options));
const batches = result => result.script.split('\nGO\n');
const pk = (name, columns, extra) => Object.assign({ name, systemNamed: false, clustered: true, columns: columns.map(c => ({ name: c, desc: false })) }, extra);
const fk = (name, columns, refTable, refColumns, extra) => Object.assign({ name, systemNamed: false, columns, refSchema: 'dbo', refTable, refColumns, onDelete: 'NO_ACTION', onUpdate: 'NO_ACTION', disabled: false }, extra);
const at = (result, text) => result.script.indexOf(text);

suite('migrationScript: shape of the script', () => {
	test('nothing to do is a script with no step', () => {
		const result = script({ tables: [table('T')] }, { tables: [table('T')] });
		assert.strictEqual(result.steps, 0);
		assert.ok(result.script.includes('0 step(s)'));
		assert.ok(!result.script.includes('SET NOEXEC'));
	});

	test('it says where it comes from and that it can be run again; one statement per batch, GO between', () => {
		const result = script({ tables: [table('T')] }, { tables: [table('T', { columns: [column('id'), column('a', { nullable: true })] })] }, { reference: 'Db_ref', current: 'Db' });
		assert.ok(result.script.startsWith('-- SQL Wayfarer'));
		assert.ok(result.script.includes('From: Db_ref   To: Db   Generated: 2026-11-03T10:00:00.000Z'));
		assert.ok(result.script.includes('Re-entrant'));
		const parts = batches(result);
		assert.ok(!result.script.includes('NOEXEC') && !result.script.includes('sp_set_session_context') && !result.script.includes('tempdb'), 'nothing but the statements');
		assert.ok(parts[parts.length - 1].includes('SET QUOTED_IDENTIFIER ON;'));
		assert.ok(parts.some(p => p.includes('ALTER TABLE [dbo].[T] ADD [a] int NULL;')));
	});

	test('a step is the statement alone, tested on the state', () => {
		const result = script({ tables: [table('T')] }, { tables: [table('T', { columns: [column('id'), column('a', { nullable: true }), column('b', { nullable: true })] })] });
		const steps = batches(result).filter(p => p.includes('ADD ['));
		assert.strictEqual(steps.length, 2);
		assert.ok(steps[0].startsWith("IF COL_LENGTH(N'[dbo].[T]', N'a') IS NULL"));
	});

	test('a column is added only if it is not there: the state is tested, not a version', () => {
		const result = script({ tables: [table('T')] }, { tables: [table('T', { columns: [column('id'), column('a', { nullable: true })] })] });
		assert.ok(result.script.includes("IF COL_LENGTH(N'[dbo].[T]', N'a') IS NULL\n    ALTER TABLE [dbo].[T] ADD [a] int NULL;"));
	});
});

suite('migrationScript: order', () => {
	test('what blocks goes first, then columns, keys, indexes, checks, foreign keys, then the code', () => {
		const reference = { tables: [table('Child', { foreignKeys: [fk('FK_old', ['p'], 'P', ['id'])] }), table('P')] };
		const current = {
			tables: [
				table('Child', { columns: [column('id'), column('x', { nullable: true })], indexes: [{ name: 'IX_x', unique: false, clustered: false, columns: [{ name: 'x', desc: false }], included: [], filter: null, disabled: false }], checks: [{ name: 'CK', systemNamed: false, definition: '([x]>(0))', disabled: false }], foreignKeys: [fk('FK_new', ['x'], 'P', ['id'])] }),
				table('P', { primaryKey: pk('PK_P', ['id']) })
			],
			modules: [mod('view', 'v', 'CREATE VIEW dbo.v AS SELECT 1 a'), mod('procedure', 'p', 'CREATE PROC dbo.p AS SELECT 1')]
		};
		const result = script(reference, current);
		const order = ['DROP CONSTRAINT', 'ADD [x] int NULL', 'PRIMARY KEY CLUSTERED', 'CREATE NONCLUSTERED INDEX [IX_x]', 'ADD CONSTRAINT [CK] CHECK', 'ADD CONSTRAINT [FK_new] FOREIGN KEY', 'CREATE OR ALTER VIEW', 'CREATE OR ALTER PROC'].map(t => at(result, t));
		assert.ok(order.every(i => i > -1), order.join());
		assert.deepStrictEqual([...order].sort((a, b) => a - b), order);
	});

	test('views, then functions, then procedures; each after what it reads', () => {
		const current = { modules: [
			mod('procedure', 'p', 'CREATE PROC dbo.p AS SELECT * FROM dbo.v2'),
			mod('view', 'v2', 'CREATE VIEW dbo.v2 AS SELECT * FROM dbo.v1'),
			mod('view', 'v1', 'CREATE VIEW dbo.v1 AS SELECT 1 a'),
			mod('function', 'f', 'CREATE FUNCTION dbo.f() RETURNS int AS BEGIN RETURN 1 END')
		] };
		const result = script({}, current);
		const order = ['VIEW dbo.v1', 'VIEW dbo.v2', 'FUNCTION dbo.f', 'PROC dbo.p'].map(t => at(result, `CREATE OR ALTER ${t}`));
		assert.ok(order.every(i => i > -1));
		assert.deepStrictEqual([...order].sort((a, b) => a - b), order);
	});

	test('orderModules puts a module after the ones it mentions, and survives a cycle', () => {
		const a = mod('view', 'a', 'CREATE VIEW a AS SELECT * FROM [dbo].[b]');
		const b = mod('view', 'b', 'CREATE VIEW b AS SELECT 1');
		assert.deepStrictEqual(orderModules([a, b]).map(m => m.name), ['b', 'a']);
		const x = mod('view', 'x', 'CREATE VIEW x AS SELECT * FROM y');
		const y = mod('view', 'y', 'CREATE VIEW y AS SELECT * FROM x');
		assert.deepStrictEqual(orderModules([x, y]).map(m => m.name).sort(), ['x', 'y']);
		const prefix = mod('view', 'orders', 'CREATE VIEW orders AS SELECT 1');
		const other = mod('view', 'v', 'CREATE VIEW v AS SELECT * FROM orders_archive');
		assert.deepStrictEqual(orderModules([other, prefix]).map(m => m.name), ['v', 'orders']);
	});

	test('a database of the size of a real legacy one is ordered in no time', () => {
		const modules = Array.from({ length: 2000 }, (_, i) => mod('procedure', `usp_${i}`, `CREATE PROC dbo.usp_${i} AS\nSELECT * FROM dbo.T${i % 700}\nEXEC dbo.usp_${(i * 7) % 2000}\n-- ${'x'.repeat(1500)}`));
		const started = Date.now();
		const ordered = orderModules(modules);
		assert.ok(Date.now() - started < 500, `${Date.now() - started} ms`);
		assert.strictEqual(new Set(ordered).size, 2000);
	});

	test('a module is after what it calls, through a chain of any length', () => {
		const modules = Array.from({ length: 300 }, (_, i) => mod('procedure', `p${i}`, `CREATE PROC dbo.p${i} AS ${i < 299 ? `EXEC dbo.p${i + 1}` : 'SELECT 1'}`));
		const names = orderModules(modules).map(m => m.name);
		assert.strictEqual(names[0], 'p299');
		assert.strictEqual(names[299], 'p0');
	});

	test('a table is created before the foreign keys that point at it, and dropped last', () => {
		const result = script({ tables: [table('Old')] }, { tables: [table('New', { foreignKeys: [fk('FK_n', ['id'], 'Other', ['id'])] }), table('Other', { primaryKey: pk('PK_O', ['id']) })] }, { allowDestructive: true });
		assert.ok(at(result, 'CREATE TABLE [dbo].[Other]') < at(result, 'FOREIGN KEY'));
		assert.ok(at(result, 'FOREIGN KEY') < at(result, 'DROP TABLE [dbo].[Old]'));
	});
});

suite('migrationScript: what is left out, and said', () => {
	test('a dropped column is left out unless destructive changes were asked for', () => {
		const reference = { tables: [table('T', { columns: [column('id'), column('a')] })] };
		const current = { tables: [table('T')] };
		const refused = script(reference, current);
		assert.strictEqual(refused.steps, 0);
		assert.ok(refused.script.includes('-- Left out: drop column a of dbo.T. It loses data'));
		assert.deepStrictEqual(refused.skipped.map(s => s.op), ['dropColumn']);
		const asked = script(reference, current, { allowDestructive: true });
		assert.ok(asked.script.includes("IF COL_LENGTH(N'[dbo].[T]', N'a') IS NOT NULL\n    ALTER TABLE [dbo].[T] DROP COLUMN [a];"));
		assert.strictEqual(asked.skipped.length, 0);
	});

	test('the default of a column goes before the column does', () => {
		const result = script({ tables: [table('T', { columns: [column('id'), column('a', { default: { name: 'DF', definition: '((0))', systemNamed: false } })] })] }, { tables: [table('T')] }, { allowDestructive: true });
		assert.ok(at(result, 'DROP CONSTRAINT') > -1 && at(result, 'DROP CONSTRAINT') < at(result, 'DROP COLUMN'));
	});

	test('an identity cannot be changed in place, destructive or not', () => {
		const reference = { tables: [table('T')] };
		const current = { tables: [table('T', { columns: [column('id', { identity: { seed: '1', increment: '1' } })] })] };
		const result = script(reference, current, { allowDestructive: true });
		assert.strictEqual(result.steps, 0);
		assert.ok(result.skipped[0].reason.includes('by hand'));
	});

	test('a dropped table and a narrower type are destructive', () => {
		const result = script({ tables: [table('Gone'), table('T', { columns: [column('c', { type: 'varchar(50)' })] })] }, { tables: [table('T', { columns: [column('c', { type: 'varchar(10)' })] })] });
		assert.deepStrictEqual(result.skipped.map(s => s.op).sort(), ['alterColumn', 'dropTable']);
	});

	test('a NOT NULL column with nothing to fill it is a warning, and still written', () => {
		const result = script({ tables: [table('T')] }, { tables: [table('T', { columns: [column('id'), column('a')] })] });
		assert.ok(result.warnings.some(w => w.includes('dbo.T.a')));
		assert.ok(result.script.includes('ADD [a] int NOT NULL;'));
		assert.ok(result.script.includes('caution'));
	});

	test('a user-defined type is a warning: it has to exist on the target', () => {
		const udt = column('code', { type: '[dbo].[Code]' });
		const created = script({}, { tables: [table('T', { columns: [column('id'), udt] })] });
		assert.ok(created.warnings.some(w => w.includes('dbo.T.code') && w.includes('[dbo].[Code]') && w.includes('has to exist on the target')));
		const added = script({ tables: [table('T')] }, { tables: [table('T', { columns: [column('id'), udt] })] });
		assert.strictEqual(added.warnings.filter(w => w.includes('has to exist on the target')).length, 1);
		const plain = script({ tables: [table('T')] }, { tables: [table('T', { columns: [column('id'), column('n', { type: 'nvarchar(10)', nullable: true })] })] });
		assert.deepStrictEqual(plain.warnings, []);
	});

	test('only the changes that were picked are written', () => {
		const reference = { tables: [table('A'), table('B')] };
		const current = { tables: [table('A', { columns: [column('id'), column('x', { nullable: true })] }), table('B', { columns: [column('id'), column('y', { nullable: true })] })] };
		const diff = diffModels(model(reference), model(current));
		const result = buildMigrationScript(diff, { selected: new Set([changeId(diff.changes[1])]) });
		assert.ok(result.script.includes('[y]') && !result.script.includes('[x]'));
		assert.deepStrictEqual(result.included, ['table:dbo.B']);
	});
});

suite('migrationScript: constraints and keys', () => {
	test('a constraint with a name the server made up is created unnamed and found by what it does', () => {
		const sysPk = pk('PK__T__1', ['id'], { systemNamed: true });
		const created = script({ tables: [table('T')] }, { tables: [table('T', { primaryKey: sysPk })] });
		assert.ok(created.script.includes('ADD PRIMARY KEY CLUSTERED ([id]);'));
		assert.ok(!created.script.includes('PK__T__1'));
		assert.ok(created.script.includes("kc.type = 'PK'"));

		const sysFk = fk('FK__T__1', ['p'], 'P', ['id'], { systemNamed: true });
		const dropped = script({ tables: [table('T', { foreignKeys: [sysFk] })] }, { tables: [table('T')] });
		assert.ok(!dropped.script.includes('FK__T__1'));
		assert.ok(dropped.script.includes("pc.name = N'p' AND rc.name = N'id'"));
		assert.ok(dropped.script.includes("DECLARE @sql nvarchar(max) = N'ALTER TABLE [dbo].[T] DROP CONSTRAINT ' + QUOTENAME(@n);"));
		assert.ok(dropped.script.includes('IF @n IS NOT NULL EXEC (@sql);'));
	});

	test('a unique constraint, an index with INCLUDE and a filter, a foreign key with its actions', () => {
		const ix = { name: 'IX', unique: true, clustered: false, columns: [{ name: 'a', desc: true }], included: ['b'], filter: '([a]>(0))', disabled: false };
		const unique = { name: 'UQ', systemNamed: false, clustered: false, columns: [{ name: 'a', desc: false }] };
		const result = script({ tables: [table('T')] }, { tables: [table('T', { indexes: [ix], uniques: [unique], foreignKeys: [fk('FK', ['a'], 'P', ['id'], { onDelete: 'SET_NULL', onUpdate: 'CASCADE' })] })] });
		assert.ok(result.script.includes('CREATE UNIQUE NONCLUSTERED INDEX [IX] ON [dbo].[T] ([a] DESC) INCLUDE ([b]) WHERE ([a]>(0));'));
		assert.ok(result.script.includes('ADD CONSTRAINT [UQ] UNIQUE NONCLUSTERED ([a]);'));
		assert.ok(result.script.includes('FOREIGN KEY ([a]) REFERENCES [dbo].[P] ([id]) ON DELETE SET NULL ON UPDATE CASCADE;'));
	});

	test('a changed index is dropped and created again, in the right order', () => {
		const ix = (columns) => ({ name: 'IX', unique: false, clustered: false, columns: columns.map(c => ({ name: c, desc: false })), included: [], filter: null, disabled: false });
		const result = script({ tables: [table('T', { indexes: [ix(['a'])] })] }, { tables: [table('T', { indexes: [ix(['a', 'b'])] })] });
		assert.ok(at(result, 'DROP INDEX [IX]') > -1 && at(result, 'DROP INDEX [IX]') < at(result, 'CREATE NONCLUSTERED INDEX [IX]'));
	});

	test('a type that changes takes the default out of the way, and puts it back', () => {
		const withDefault = type => table('T', { columns: [column('c', { type, default: { name: 'DF_c', definition: '((0))', systemNamed: false } })] });
		const result = script({ tables: [withDefault('int')] }, { tables: [withDefault('bigint')] });
		const drop = at(result, 'DROP CONSTRAINT');
		const alter = at(result, 'ALTER COLUMN [c] bigint NOT NULL;');
		const add = at(result, 'ADD CONSTRAINT [DF_c] DEFAULT ((0)) FOR [c];');
		assert.ok(drop > -1 && drop < alter && alter < add, [drop, alter, add].join());
		assert.ok(result.script.includes("NOT (t.name = N'bigint' AND c.is_nullable = 0)"));
	});

	test('a table is created whole: columns, defaults, computed, keys inline, the rest after', () => {
		const created = table('T', {
			columns: [column('id', { identity: { seed: '1', increment: '1' } }), column('n', { type: 'nvarchar(50)', nullable: true, collation: 'Latin1_General_CS_AS' }), column('d', { default: { name: 'DF', definition: '((1))', systemNamed: false } }), column('u', { computed: { definition: '(upper([n]))', persisted: true } })],
			primaryKey: pk('PK_T', ['id'])
		});
		const result = script({}, { tables: [created] });
		assert.ok(result.script.includes("IF OBJECT_ID(N'[dbo].[T]', N'U') IS NULL\nBEGIN\n    CREATE TABLE [dbo].[T] ("));
		assert.ok(result.script.includes('[id] int IDENTITY(1,1) NOT NULL,'));
		assert.ok(result.script.includes('[n] nvarchar(50) COLLATE Latin1_General_CS_AS NULL,'));
		assert.ok(result.script.includes('[d] int NOT NULL CONSTRAINT [DF] DEFAULT ((1)),'));
		assert.ok(result.script.includes('[u] AS (upper([n])) PERSISTED,'));
		assert.ok(result.script.includes('CONSTRAINT [PK_T] PRIMARY KEY CLUSTERED ([id])'));
	});

	test('names with brackets and quotes are quoted', () => {
		const result = script({ tables: [table("we]ird'T", {}, "s]'")] }, { tables: [table("we]ird'T", { columns: [column('id'), column("c]'", { nullable: true })] }, "s]'")] });
		assert.ok(result.script.includes("ALTER TABLE [s]]'].[we]]ird'T] ADD [c]]'] int NULL;"));
		assert.ok(result.script.includes("COL_LENGTH(N'[s]]''].[we]]ird''T]', N'c]''')"));
	});
});

suite('migrationScript: code objects', () => {
	test('CREATE OR ALTER keeps the options the module was made with, and the session is put back after', () => {
		const result = script({}, { modules: [mod('procedure', 'p', 'ALTER PROC dbo.p AS SELECT 1', { quotedIdentifier: false, ansiNulls: false })] });
		const parts = batches(result);
		const create = parts.findIndex(p => p.startsWith('CREATE OR ALTER PROC dbo.p'));
		assert.ok(create > 1, parts.join('|'));
		assert.ok(parts[create - 1].includes('SET ANSI_NULLS OFF;') && parts[create - 1].includes('SET QUOTED_IDENTIFIER OFF;'));
		assert.ok(parts[parts.length - 1].includes('SET QUOTED_IDENTIFIER ON;'));
	});

	test('before 2016 SP1: a procedure or a view gets a stand-in, then ALTER; a function is dropped and created', () => {
		const result = script({}, { modules: [
			mod('procedure', 'p', 'CREATE PROC dbo.p AS SELECT 1'), mod('view', 'v', 'CREATE VIEW dbo.v AS SELECT 1 a'),
			mod('function', 'f', 'CREATE FUNCTION dbo.f() RETURNS int AS BEGIN RETURN 1 END')
		] }, { createOrAlter: false });
		assert.ok(!result.script.includes('CREATE OR ALTER'));
		assert.ok(result.script.includes("EXEC (N'CREATE PROCEDURE [dbo].[p] AS RETURN 0')"));
		assert.ok(result.script.includes("EXEC (N'CREATE VIEW [dbo].[v] AS SELECT 1 AS stub')"));
		assert.ok(result.script.includes('\nALTER PROC dbo.p AS SELECT 1'));
		assert.ok(result.script.includes('\nALTER VIEW dbo.v AS SELECT 1 a'));
		assert.ok(result.script.includes('DROP FUNCTION [dbo].[f];'));
		assert.ok(result.script.includes('\nCREATE FUNCTION dbo.f() RETURNS int'));
	});

	test('a module that is only in the reference is dropped, last', () => {
		const result = script({ tables: [table('T')], modules: [mod('procedure', 'gone', 'CREATE PROC dbo.gone AS SELECT 1')] }, { tables: [table('T', { columns: [column('id'), column('a', { nullable: true })] })] });
		assert.ok(result.script.includes("IF OBJECT_ID(N'[dbo].[gone]', N'P') IS NOT NULL\n    DROP PROCEDURE [dbo].[gone];"));
		assert.ok(at(result, 'DROP PROCEDURE') > at(result, 'ADD [a]'));
	});

	test('a definition that cannot be read is left out, and said', () => {
		const result = script({}, { modules: [mod('procedure', 'p', null)] });
		assert.strictEqual(result.steps, 0);
		assert.ok(result.skipped[0].reason.includes('cannot be read'));
	});

	test('triggers: created after the code, disabled if they are, moved ones dropped first', () => {
		const trigger = extra => mod('trigger', 'trg', 'CREATE TRIGGER dbo.trg ON dbo.T AFTER INSERT AS SELECT 1', Object.assign({ parent: 'dbo.T', disabled: false }, extra));
		const added = script({}, { modules: [trigger({ disabled: true }), mod('procedure', 'p', 'CREATE PROC dbo.p AS SELECT 1')] });
		assert.ok(at(added, 'CREATE OR ALTER PROC') < at(added, 'CREATE OR ALTER TRIGGER'));
		assert.ok(added.script.includes('DISABLE TRIGGER [dbo].[trg] ON [dbo].[T];'));
		const moved = script({ modules: [trigger()] }, { modules: [trigger({ parent: 'dbo.U', definition: 'CREATE TRIGGER dbo.trg ON dbo.U AFTER INSERT AS SELECT 1' })] });
		assert.ok(at(moved, 'DROP TRIGGER [dbo].[trg]') > -1 && at(moved, 'DROP TRIGGER [dbo].[trg]') < at(moved, 'CREATE OR ALTER TRIGGER'));
		const enabled = script({ modules: [trigger({ disabled: true })] }, { modules: [trigger()] });
		assert.ok(enabled.script.includes('ENABLE TRIGGER [dbo].[trg] ON [dbo].[T];'));
		assert.ok(!enabled.script.includes('CREATE OR ALTER TRIGGER'));
	});
});

suite('migrationScript: helpers', () => {
	test('CREATE OR ALTER exists from 2016 SP1', () => {
		assert.strictEqual(supportsCreateOrAlter('16.0.4305.5'), true);
		assert.strictEqual(supportsCreateOrAlter('13.0.4001.0'), true);
		assert.strictEqual(supportsCreateOrAlter('13.0.1601.5'), false);
		assert.strictEqual(supportsCreateOrAlter('12.0.6024.0'), false);
		assert.strictEqual(supportsCreateOrAlter(undefined), false);
	});

	test('the header of a definition is replaced, not the words that look like it', () => {
		assert.strictEqual(withHeader('-- CREATE\nalter proc p as select 1', 'CREATE OR ALTER'), '-- CREATE\nCREATE OR ALTER proc p as select 1');
		assert.strictEqual(withHeader('select 1', 'CREATE'), null);
	});
});

suite('migrationScript: synonyms, sequences and user-defined types', () => {
	const synonym = (name, baseObject, extra = {}) => Object.assign({ schema: 'dbo', name, baseObject }, extra);
	const sequence = (name, extra = {}) => Object.assign({ schema: 'dbo', name, type: 'bigint', start: '1', increment: '1', min: '-9223372036854775808', max: '9223372036854775807', cycling: false, cached: false, cacheSize: null }, extra);
	const alias = (name, type = 'varchar(10)', nullable = false) => ({ schema: 'dbo', name, kind: 'alias', type, nullable });
	const tableType = (name, columns) => ({ schema: 'dbo', name, kind: 'table', columns });

	test('a synonym is created, dropped or re-pointed, each with its guard', () => {
		const syn = synonym('S', '[dbo].[T]');
		const created = script({}, { synonyms: [syn] });
		assert.ok(created.script.includes("IF NOT EXISTS (SELECT 1 FROM sys.synonyms WHERE schema_id = SCHEMA_ID(N'dbo') AND name = N'S')\n    CREATE SYNONYM [dbo].[S] FOR [dbo].[T];"));
		const dropped = script({ synonyms: [syn] }, {});
		assert.ok(dropped.script.includes("IF EXISTS (SELECT 1 FROM sys.synonyms WHERE schema_id = SCHEMA_ID(N'dbo') AND name = N'S')\n    DROP SYNONYM [dbo].[S];"));
		const altered = script({ synonyms: [syn] }, { synonyms: [synonym('S', 'dbo.U')] });
		assert.ok(altered.script.includes('DROP SYNONYM [dbo].[S];'));
		// The target of a synonym is bracketed, so a name with a space is a valid identifier.
		assert.ok(altered.script.includes('CREATE SYNONYM [dbo].[S] FOR [dbo].[U];'));
		const spaced = script({ synonyms: [syn] }, { synonyms: [synonym('S', 'Order Details')] });
		assert.ok(spaced.script.includes('CREATE SYNONYM [dbo].[S] FOR [Order Details];'));
	});

	test('a sequence is created, dropped or altered with a guard on sys.sequences', () => {
		const seq = sequence('Seq');
		const created = script({}, { sequences: [seq] });
		assert.ok(created.script.includes("IF NOT EXISTS (SELECT 1 FROM sys.sequences WHERE schema_id = SCHEMA_ID(N'dbo') AND name = N'Seq')\n    CREATE SEQUENCE [dbo].[Seq] AS bigint START WITH 1 INCREMENT BY 1 MINVALUE -9223372036854775808 MAXVALUE 9223372036854775807 NO CYCLE NO CACHE;"));
		const dropped = script({ sequences: [seq] }, {});
		assert.ok(dropped.script.includes("IF EXISTS (SELECT 1 FROM sys.sequences WHERE schema_id = SCHEMA_ID(N'dbo') AND name = N'Seq')\n    DROP SEQUENCE [dbo].[Seq];"));
		const altered = script({ sequences: [seq] }, { sequences: [sequence('Seq', { increment: '2', cycling: true })] });
		assert.ok(altered.script.includes('ALTER SEQUENCE [dbo].[Seq] INCREMENT BY 2'));
		assert.ok(altered.script.includes('CYCLE NO CACHE;'));
		assert.ok(altered.script.includes("sq.is_cycling <> 1"));
		const retyped = script({ sequences: [seq] }, { sequences: [sequence('Seq', { type: 'int', max: '2147483647' })] });
		assert.ok(retyped.script.includes('DROP SEQUENCE [dbo].[Seq];'));
		assert.ok(retyped.script.includes('CREATE SEQUENCE [dbo].[Seq] AS int START WITH 1'));
	});

	test('the counter of a sequence never goes back', () => {
		const seq = sequence('Seq');
		const moved = script({ sequences: [seq] }, { sequences: [sequence('Seq', { start: '1000' })] });
		assert.ok(moved.script.includes('CONVERT(decimal(38, 0), sq.current_value) < 1000)\n    ALTER SEQUENCE [dbo].[Seq] RESTART WITH 1000;'));
		assert.ok(moved.script.includes('PRINT N\'Sequence dbo.Seq: its counter is already past 1000'));
		assert.ok(moved.warnings.some(w => w.includes('A counter never goes back')));
		const down = script({ sequences: [sequence('Seq', { increment: '-1' })] }, { sequences: [sequence('Seq', { increment: '-1', start: '-10' })] });
		assert.ok(down.script.includes('sq.current_value) > -10)'));
	});

	test('a user-defined type is created, dropped or recreated, before the tables that use it and after they are dropped', () => {
		const code = alias('Code');
		const created = script({}, { userTypes: [code] });
		assert.ok(created.script.includes("IF NOT EXISTS (SELECT 1 FROM sys.types WHERE is_user_defined = 1 AND is_table_type = 0 AND schema_id = SCHEMA_ID(N'dbo') AND name = N'Code')\n    CREATE TYPE [dbo].[Code] FROM varchar(10) NOT NULL;"));
		const dropped = script({ userTypes: [code] }, {});
		assert.ok(dropped.script.includes("IF EXISTS (SELECT 1 FROM sys.types WHERE is_user_defined = 1 AND is_table_type = 0 AND schema_id = SCHEMA_ID(N'dbo') AND name = N'Code')\n    DROP TYPE [dbo].[Code];"));
		const altered = script({ userTypes: [code] }, { userTypes: [alias('Code', 'varchar(20)')] });
		assert.ok(altered.script.includes('DROP TYPE [dbo].[Code];'));
		assert.ok(altered.script.includes('CREATE TYPE [dbo].[Code] FROM varchar(20) NOT NULL;'));
		const ids = tableType('Ids', [{ name: 'id', type: 'int', nullable: false }, { name: 'label', type: 'nvarchar(20)', nullable: true }]);
		const tableTypeScript = script({}, { userTypes: [ids] });
		assert.ok(tableTypeScript.script.includes('CREATE TYPE [dbo].[Ids] AS TABLE (\n    [id] int NOT NULL,\n    [label] nvarchar(20) NULL\n);'));
		assert.ok(tableTypeScript.script.includes('is_table_type = 1'));

		const withTable = script({}, { userTypes: [code], tables: [table('T', { columns: [column('id', { type: '[dbo].[Code]' })] })] });
		assert.ok(at(withTable, 'CREATE TYPE [dbo].[Code]') < at(withTable, 'CREATE TABLE [dbo].[T]'));
		const dropOrder = script({ userTypes: [code], tables: [table('T')] }, {});
		assert.ok(at(dropOrder, 'DROP TABLE [dbo].[T]') < at(dropOrder, 'DROP TYPE [dbo].[Code]'));
	});

	test('a type a column still uses is left out: the server cannot drop it', () => {
		const code = alias('Code');
		const used = script(
			{ userTypes: [code], tables: [table('T', { columns: [column('id', { type: '[dbo].[Code]' })] })] },
			{ userTypes: [alias('Code', 'varchar(20)')], tables: [table('T', { columns: [column('id', { type: '[dbo].[Code]' })] })] }
		);
		assert.ok(!used.script.includes('DROP TYPE [dbo].[Code];'), 'the type is not dropped');
		assert.strictEqual(used.skipped.length, 1);
		assert.ok(used.skipped[0].label.includes('alter type dbo.Code'));
		assert.ok(used.skipped[0].reason.includes('dbo.T.id'), 'the column that holds it is named');

		// The column the script drops is not there any more: the type can go.
		const dropped = script(
			{ userTypes: [code], tables: [table('T', { columns: [column('id', { type: '[dbo].[Code]' })] })] },
			{ userTypes: [alias('Code', 'varchar(20)')], tables: [table('T', { columns: [column('other', { type: 'int' })] })] },
			{ allowDestructive: true }
		);
		assert.ok(dropped.script.includes('DROP TYPE [dbo].[Code];'), 'the type is dropped once its column is gone');
		assert.ok(at(dropped, 'DROP COLUMN [id]') < at(dropped, 'DROP TYPE [dbo].[Code]'), 'the column goes before the type');
	});
});

suite('migrationScript: what stands in the way goes, and comes back', () => {
	const ix = (name, columns, extra) => Object.assign({ name, unique: false, clustered: false, columns: columns.map(c => ({ name: c, desc: false })), included: [], filter: null, disabled: false }, extra);
	const check = (name, definition, extra) => Object.assign({ name, systemNamed: false, definition, disabled: false }, extra);
	const inOrder = (result, ...texts) => {
		const found = texts.map(t => at(result, t));
		assert.ok(found.every(i => i > -1), `${texts[found.indexOf(-1)]} is missing in\n${result.script}`);
		assert.deepStrictEqual([...found].sort((a, b) => a - b), found, result.script);
	};

	test('the foreign keys between two tables that go are dropped before them', () => {
		const result = script({ tables: [table('A', { primaryKey: pk('PK_A', ['id']) }), table('B', { foreignKeys: [fk('FK_B', ['id'], 'A', ['id'])] })] }, {}, { allowDestructive: true });
		inOrder(result, "fk.name = N'FK_B'", 'DROP TABLE [dbo].[A]');
	});

	test('a foreign key of a table that was not picked goes with the key it relies on, and comes back', () => {
		const child = table('B', { foreignKeys: [fk('FK_B', ['id'], 'A', ['id'])] });
		const reference = { tables: [table('A', { primaryKey: pk('PK_1', ['id']) }), child] };
		const result = script(reference, { tables: [table('A', { primaryKey: pk('PK_2', ['id']) }), child] });
		inOrder(result, "fk.name = N'FK_B'", "kc.type = 'PK'", 'CONSTRAINT [PK_2]', 'ADD CONSTRAINT [FK_B] FOREIGN KEY');
	});

	test('a function that a table calls is there before it; a check waits for the one that reads the table', () => {
		const fn = (name, body) => mod('function', name, `CREATE FUNCTION dbo.${name}(@x int) RETURNS int AS BEGIN ${body} END`, { code: 'FN' });
		const result = script({}, {
			tables: [table('T', { columns: [column('id'), column('b', { computed: { definition: '([dbo].[f]([id]))', persisted: false } })], checks: [check('CK', '([dbo].[g]([id])>(0))')] })],
			modules: [fn('f', 'RETURN 1'), fn('g', 'RETURN (SELECT COUNT(*) FROM dbo.T)'), mod('procedure', 'p', 'CREATE PROC p AS SELECT dbo.f(1)')]
		});
		inOrder(result, 'FUNCTION dbo.f', 'CREATE TABLE [dbo].[T]', 'FUNCTION dbo.g', 'ADD CONSTRAINT [CK]', 'CREATE OR ALTER PROC p');
	});

	test('a view bound to the column loses its binding for the time of the change, and its indexes come back', () => {
		const view = mod('view', 'v', 'CREATE VIEW dbo.v WITH SCHEMABINDING AS SELECT id FROM dbo.T', { schemaBound: true, indexes: [ix('IXV', ['id'], { clustered: true, unique: true })] });
		const result = script({ tables: [table('T')], modules: [view] }, { tables: [table('T', { columns: [column('id', { type: 'bigint' })] })], modules: [view] });
		inOrder(result, 'ALTER VIEW [dbo].[v]   AS SELECT id', 'ALTER COLUMN [id] bigint', 'ALTER VIEW [dbo].[v] WITH SCHEMABINDING', 'CREATE UNIQUE CLUSTERED INDEX [IXV] ON [dbo].[v]');
	});

	test('the code between quotes keeps its lines as they are', () => {
		const view = mod('view', 'v', "CREATE VIEW dbo.v WITH SCHEMABINDING AS SELECT id, 'a\nb' AS t FROM dbo.T", { schemaBound: true });
		const result = script({ tables: [table('T')], modules: [view] }, { tables: [table('T', { columns: [column('id', { type: 'bigint' })] })], modules: [view] });
		assert.strictEqual(result.script.split("''a\nb''").length, 3, result.script);
	});

	test('a table that becomes a view: only with the destructive changes, and in this order', () => {
		const from = { tables: [table('X')] };
		const to = { modules: [mod('view', 'X', 'CREATE VIEW dbo.X AS SELECT 1 a')] };
		const refused = script(from, to);
		assert.strictEqual(refused.steps, 0);
		assert.ok(refused.skipped.some(s => s.reason.includes('The table dbo.X has its name')));
		inOrder(script(from, to, { allowDestructive: true }), 'DROP TABLE [dbo].[X]', 'VIEW dbo.X');
	});

	test('a disabled constraint comes back disabled, and one that was never checked is not checked', () => {
		const result = script({ tables: [table('T')] }, { tables: [table('T', { checks: [check('CK1', '([id]>(0))', { disabled: true }), check('CK2', '([id]>(1))', { untrusted: true })] })] });
		inOrder(result, 'WITH NOCHECK ADD CONSTRAINT [CK1]', "NOCHECK CONSTRAINT ' + QUOTENAME(@n)");
		assert.ok(result.script.includes('WITH NOCHECK ADD CONSTRAINT [CK2]'));
	});

	test('a table type is replaced under the procedures that use it', () => {
		const type = columns => ({ userTypes: [{ schema: 'dbo', name: 'Ids', kind: 'table', columns }] });
		const result = script(type([{ name: 'id', type: 'int', nullable: false }]), type([{ name: 'id', type: 'bigint', nullable: false }]));
		inOrder(result, "EXEC sys.sp_rename N'[dbo].[Ids]', N'Ids_replaced', N'USERDATATYPE'", 'CREATE TYPE [dbo].[Ids] AS TABLE', 'EXEC sys.sp_refreshsqlmodule @module', 'DROP TYPE [dbo].[Ids_replaced]');
	});
});
