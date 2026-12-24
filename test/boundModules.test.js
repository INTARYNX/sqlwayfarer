'use strict';

const assert = require('assert');
const { readBoundModules, modulesInTheWay, alterModuleText, alterModuleSql, cannotUnbind } = require('../database/boundModules');
const { buildAlterTableScript } = require('../database/tableDesigner');

const module_ = (definition, more = {}) => ({ id: 1, schema: 'dbo', name: 'V', type: 'V', definition, quotedIdentifier: true, ansiNulls: true, columns: ['A'], boundTo: [], indexes: [], statistics: [], ...more });
const squeeze = text => text.replace(/\s+/g, ' ').trim();

suite('boundModules', () => {
	test('SCHEMABINDING goes away wherever it is written, and nothing else does', () => {
		const cases = [
			['CREATE VIEW dbo.V WITH SCHEMABINDING AS SELECT A FROM dbo.T', 'ALTER VIEW [dbo].[V] AS SELECT A FROM dbo.T'],
			['create or alter view [dbo] . [V] (A) with schemabinding, view_metadata as select A from dbo.T', 'ALTER view [dbo].[V] (A) with view_metadata as select A from dbo.T'],
			['CREATE VIEW V WITH VIEW_METADATA, SCHEMABINDING AS SELECT 1 AS x', 'ALTER VIEW [dbo].[V] WITH VIEW_METADATA AS SELECT 1 AS x'],
			['CREATE VIEW V WITH VIEW_METADATA, SCHEMABINDING, ENCRYPTION AS SELECT 1 AS x', 'ALTER VIEW [dbo].[V] WITH VIEW_METADATA, ENCRYPTION AS SELECT 1 AS x'],
			['/* CREATE VIEW x WITH SCHEMABINDING */ CREATE VIEW dbo.[with schemabinding] WITH SCHEMABINDING AS SELECT \'WITH SCHEMABINDING\' AS x', '/* CREATE VIEW x WITH SCHEMABINDING */ ALTER VIEW [dbo].[V] AS SELECT \'WITH SCHEMABINDING\' AS x'],
			['CREATE FUNCTION dbo.V (@s varchar(9) = \')\') RETURNS TABLE WITH SCHEMABINDING AS RETURN (WITH c AS (SELECT 1 AS x) SELECT x FROM c)', 'ALTER FUNCTION [dbo].[V] (@s varchar(9) = \')\') RETURNS TABLE AS RETURN (WITH c AS (SELECT 1 AS x) SELECT x FROM c)']
		];
		for (const [text, expected] of cases) {
			assert.strictEqual(squeeze(alterModuleText(module_(text), false)), expected);
			assert.match(alterModuleText(module_(text), true), /SCHEMABINDING/i);
		}
	});

	test('the settings a module was created with are given back', () => {
		assert.strictEqual(alterModuleSql(module_("CREATE VIEW V WITH SCHEMABINDING AS SELECT 'a' AS x", { quotedIdentifier: false }), true),
			"EXEC sys.sp_executesql N'SET QUOTED_IDENTIFIER OFF; EXEC (N''ALTER VIEW [dbo].[V] WITH SCHEMABINDING AS SELECT ''''a'''' AS x'');';");
	});

	test('what is bound to another object lets go first', () => {
		const row = (id, name, more) => ({ id, schema_name: 'dbo', object_name: name, object_type: 'V', definition: 'x', ...more });
		const bound = readBoundModules([row(1, 'V1', { table_column: 'A' }), row(1, 'V1', { table_column: 'B' }), row(2, 'V2', { bound_to: 1 }), row(3, 'V3', { bound_to: 2 }), row(3, 'V3', { bound_to: 1 }), row(4, 'V4', { table_column: 'C' })]);
		assert.deepStrictEqual(modulesInTheWay(bound, ['a']).map(item => item.name), ['V3', 'V2', 'V1']);
		assert.deepStrictEqual(modulesInTheWay(bound, ['Z']), []);
	});

	test('what cannot be given back is named, and no script is written', () => {
		assert.match(cannotUnbind(module_(null)), /cannot be read/);
		assert.match(cannotUnbind(module_('x', { type: 'P' })), /bound/);
		const table = more => ({ schema: 'dbo', name: 'T', columns: [{ name: 'A', type: 'int', args: '', nullable: true }, { name: 'B', type: 'int', args: '', nullable: true }], bound: [module_('CREATE VIEW V WITH SCHEMABINDING AS SELECT A FROM dbo.T', more)] });
		const design = edit => ({ columns: [{ originalName: 'A', name: 'A', type: 'int', args: '', nullable: true, ...edit }, { originalName: 'B', name: 'B', type: 'int', args: '', nullable: true }] });
		const { script } = buildAlterTableScript(table(), design({ type: 'bigint' }));
		assert.ok(script.indexOf('ALTER VIEW [dbo].[V]  AS') < script.indexOf('ALTER COLUMN') && script.indexOf('ALTER COLUMN') < script.indexOf('WITH SCHEMABINDING AS'), script);
		assert.throws(() => buildAlterTableScript(table({ definition: null }), design({ type: 'bigint' })), /view dbo\.V is bound to it, and its code cannot be read/);
		assert.throws(() => buildAlterTableScript(table({ fullText: true }), design({ type: 'bigint' })), /full-text/);
		assert.throws(() => buildAlterTableScript(table(), { columns: design({}).columns.slice(1) }), /bound to the dropped column \[A\]/);
	});
});
