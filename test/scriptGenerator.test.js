const assert = require('assert');
const ScriptGeneratorService = require('../database/ScriptGeneratorService');

// INFORMATION_SCHEMA-style column rows as returned by getTableDetails
function col(name, overrides = {}) {
	return {
		COLUMN_NAME: name, DATA_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null,
		CHARACTER_MAXIMUM_LENGTH: null, NUMERIC_PRECISION: 10, NUMERIC_SCALE: 0,
		DATETIME_PRECISION: null, IS_IDENTITY: 0, IS_COMPUTED: 0,
		IDENTITY_SEED: null, IDENTITY_INCREMENT: null, COMPUTED_DEFINITION: null,
		...overrides
	};
}

const employeeColumns = [
	col('Id', { IS_IDENTITY: 1, IDENTITY_SEED: 1, IDENTITY_INCREMENT: 1 }),
	col('Name', { DATA_TYPE: 'nvarchar', CHARACTER_MAXIMUM_LENGTH: 50 }),
	col('HireDate', { DATA_TYPE: 'datetime', IS_NULLABLE: 'YES' }),
	col('FullName', { IS_COMPUTED: 1, COMPUTED_DEFINITION: "([Name]+' ')" })
];

const pkIndex = {
	index_name: 'PK_Employee', type_desc: 'CLUSTERED', is_unique: true,
	is_primary_key: true, is_unique_constraint: false, columns: 'Id',
	fill_factor: 0, has_filter: false, filter_definition: null
};

suite('ScriptGeneratorService builders', () => {
	test('SELECT lists every column, bracketed', () => {
		const sql = ScriptGeneratorService.buildSelect('[dbo].[Employee]', employeeColumns);
		assert.ok(sql.startsWith('SELECT'));
		assert.ok(sql.includes('    [Id],'));
		assert.ok(sql.includes('    [FullName]\n'));
		assert.ok(sql.endsWith('FROM [dbo].[Employee];'));
	});

	test('INSERT skips identity and computed columns and annotates types', () => {
		const sql = ScriptGeneratorService.buildInsert('[dbo].[Employee]', employeeColumns);
		assert.ok(!sql.includes('[Id]'), 'identity column excluded');
		assert.ok(!sql.includes('[FullName]'), 'computed column excluded');
		assert.ok(sql.includes('[Name]'));
		assert.ok(sql.includes("N'' -- Name nvarchar(50) NOT NULL"));
		assert.ok(sql.includes('NULL -- HireDate datetime'));
	});

	test('UPDATE uses the primary key in the WHERE clause', () => {
		const sql = ScriptGeneratorService.buildUpdate('[dbo].[Employee]', employeeColumns, [pkIndex]);
		assert.ok(sql.includes("SET [Name] = N''"));
		assert.ok(sql.includes('WHERE [Id] = 0;'));
		assert.ok(!sql.includes('SET [Id]'), 'identity not in SET');
	});

	test('DELETE uses the primary key, or leaves a placeholder that does not run', () => {
		assert.strictEqual(ScriptGeneratorService.buildDelete('[dbo].[Employee]', employeeColumns, [pkIndex]), 'DELETE FROM [dbo].[Employee]\nWHERE [Id] = 0;');
		assert.ok(ScriptGeneratorService.buildDelete('[dbo].[Employee]', employeeColumns, []).includes('WHERE /* no primary key'));
	});

	test('ALTER keeps the text and its comments, whatever word it was last submitted with', () => {
		for (const word of ['CREATE', 'ALTER', 'create or alter']) {
			assert.strictEqual(ScriptGeneratorService.buildAlter({ schemaName: 'dbo', objectName: 'p', definition: `-- CREATE me\n${word} PROCEDURE dbo.p AS SELECT 1\n` }), '-- CREATE me\nALTER PROCEDURE dbo.p AS SELECT 1');
		}
	});

	test('DROP of each type of object', () => {
		assert.strictEqual(ScriptGeneratorService.buildDrop("[dbo].[O'x]", 'Table'), "IF OBJECT_ID(N'[dbo].[O''x]') IS NOT NULL\n    DROP TABLE [dbo].[O'x];");
	});

	test('UPDATE without a primary key leaves an explicit placeholder', () => {
		const sql = ScriptGeneratorService.buildUpdate('[dbo].[Employee]', employeeColumns, []);
		assert.ok(sql.includes('WHERE /* no primary key'));
	});

	test('CREATE TABLE renders identity, nullability, computed column and PK', () => {
		const details = { columns: employeeColumns, indexes: [pkIndex], foreignKeys: [] };
		const sql = ScriptGeneratorService.buildCreateTable('[dbo].[Employee]', details);
		assert.ok(sql.includes('[Id] int IDENTITY(1,1) NOT NULL'));
		assert.ok(sql.includes('[Name] nvarchar(50) NOT NULL'));
		assert.ok(sql.includes('[HireDate] datetime NULL'));
		assert.ok(sql.includes("[FullName] AS ([Name]+' ')"));
		assert.ok(sql.includes('CONSTRAINT [PK_Employee] PRIMARY KEY CLUSTERED ([Id])'));
	});

	test('CREATE TABLE emits secondary indexes and grouped multi-column FKs', () => {
		const details = {
			columns: employeeColumns,
			indexes: [pkIndex, {
				index_name: 'IX_Name', type_desc: 'NONCLUSTERED', is_unique: true,
				is_primary_key: false, is_unique_constraint: false, columns: 'Name',
				fill_factor: 0, has_filter: true, filter_definition: '([Name] IS NOT NULL)'
			}],
			foreignKeys: [
				{ fk_name: 'FK_Emp_Dept', column_name: 'DeptId', referenced_table: 'dbo.Dept', referenced_column: 'Id', delete_referential_action_desc: 'CASCADE', update_referential_action_desc: 'NO_ACTION' },
				{ fk_name: 'FK_Emp_Dept', column_name: 'DeptRegion', referenced_table: 'dbo.Dept', referenced_column: 'Region', delete_referential_action_desc: 'CASCADE', update_referential_action_desc: 'NO_ACTION' }
			]
		};
		const sql = ScriptGeneratorService.buildCreateTable('[dbo].[Employee]', details);
		assert.ok(sql.includes('CREATE UNIQUE NONCLUSTERED INDEX [IX_Name] ON [dbo].[Employee] ([Name]) WHERE ([Name] IS NOT NULL);'));
		assert.ok(sql.includes('FOREIGN KEY ([DeptId], [DeptRegion]) REFERENCES [dbo].[Dept] ([Id], [Region]) ON DELETE CASCADE;'));
		assert.strictEqual((sql.match(/FK_Emp_Dept/g) || []).length, 1, 'multi-column FK emitted once');
	});

	// Regression for F16: DatabaseService.getTableDetails separates key columns
	// from INCLUDE-d columns (STRING_AGG filtered on is_included_column) - an
	// INCLUDE-d column must render in its own clause, never folded into the key
	// column list where it would silently change uniqueness/key order/storage.
	test('CREATE TABLE puts INCLUDE-d columns in their own clause, not the key list', () => {
		const details = {
			columns: employeeColumns,
			indexes: [pkIndex, {
				index_name: 'IX_Dept_Include', type_desc: 'NONCLUSTERED', is_unique: false,
				is_primary_key: false, is_unique_constraint: false,
				columns: 'Name', included_columns: 'HireDate',
				fill_factor: 0, has_filter: false, filter_definition: null
			}],
			foreignKeys: []
		};
		const sql = ScriptGeneratorService.buildCreateTable('[dbo].[Employee]', details);
		assert.ok(sql.includes('CREATE NONCLUSTERED INDEX [IX_Dept_Include] ON [dbo].[Employee] ([Name]) INCLUDE ([HireDate]);'));
		assert.ok(!sql.includes('([HireDate], [Name])'), 'the included column must never be sorted into the key list');
	});

	test('CREATE TABLE emits CHECK constraints as-is (sys.check_constraints.definition is already parenthesized)', () => {
		const details = {
			columns: employeeColumns, indexes: [pkIndex], foreignKeys: [],
			checkConstraints: [{ check_name: 'CK_Employee_HireDate', definition: '([HireDate]>=\'2000-01-01\')' }]
		};
		const sql = ScriptGeneratorService.buildCreateTable('[dbo].[Employee]', details);
		assert.ok(sql.includes("ALTER TABLE [dbo].[Employee] ADD CONSTRAINT [CK_Employee_HireDate] CHECK ([HireDate]>='2000-01-01');"));
	});

	test('CREATE TABLE with no checkConstraints at all (older callers) adds none', () => {
		const details = { columns: employeeColumns, indexes: [pkIndex], foreignKeys: [] };
		const sql = ScriptGeneratorService.buildCreateTable('[dbo].[Employee]', details);
		assert.ok(!sql.includes('CHECK'));
	});

	test('EXEC declares OUTPUT parameters and selects them back', () => {
		const sql = ScriptGeneratorService.buildExec('[dbo].[uspHire]', [
			{ name: '@Name', data_type: 'nvarchar', max_length: 100, precision: 0, scale: 0, is_output: false },
			{ name: '@NewId', data_type: 'int', max_length: 4, precision: 10, scale: 0, is_output: true }
		]);
		assert.ok(sql.includes('DECLARE @NewId int;'));
		assert.ok(sql.includes("@Name = N'', -- nvarchar(50)"));
		assert.ok(sql.includes('@NewId = @NewId OUTPUT; -- int'));
		assert.ok(sql.includes('SELECT @NewId AS [NewId];'));
	});

	test('EXEC without parameters is a single line', () => {
		assert.strictEqual(ScriptGeneratorService.buildExec('[dbo].[uspNoArgs]', []), 'EXEC [dbo].[uspNoArgs];');
	});

	test('function SELECT: scalar vs table-valued call shape', () => {
		const params = [{ name: '@Y', data_type: 'int', max_length: 4, precision: 10, scale: 0, is_output: false }];
		assert.ok(ScriptGeneratorService.buildFunctionSelect('[dbo].[fnAge]', params, true).startsWith('SELECT [dbo].[fnAge]('));
		assert.ok(ScriptGeneratorService.buildFunctionSelect('[dbo].[fnList]', params, false).includes('FROM [dbo].[fnList]('));
	});

	test('nvarchar parameter lengths are converted from bytes to characters', () => {
		assert.strictEqual(
			ScriptGeneratorService.formatParamType({ data_type: 'nvarchar', max_length: 100, precision: 0, scale: 0 }),
			'nvarchar(50)'
		);
		assert.strictEqual(
			ScriptGeneratorService.formatParamType({ data_type: 'varchar', max_length: -1, precision: 0, scale: 0 }),
			'varchar(MAX)'
		);
	});
});

suite('ScriptGeneratorService: changing a code object', () => {
	const moduleOf = (objectName, definition, extra) => Object.assign({ schemaName: 'dbo', objectName, definition, ansiNulls: true, quotedIdentifier: true }, extra);
	const DEFINITION = '\n-- a comment\nCREATE   PROCEDURE [dbo].[p] @a int AS\nBEGIN SELECT @a END\n';

	test('DROP and CREATE: dropped if it is there, then created again, in its own batch', () => {
		const sql = ScriptGeneratorService.buildDropCreate('[dbo].[p]', 'Procedure', moduleOf('p', DEFINITION.replace('CREATE   ', 'ALTER ')));
		assert.strictEqual(sql, "IF OBJECT_ID(N'[dbo].[p]') IS NOT NULL\n    DROP PROCEDURE [dbo].[p];\nGO\n-- a comment\nCREATE PROCEDURE [dbo].[p] @a int AS\nBEGIN SELECT @a END");
		assert.ok(ScriptGeneratorService.buildDropCreate('[dbo].[v]', 'View', moduleOf('v', 'CREATE VIEW v AS SELECT 1')).includes('DROP VIEW [dbo].[v];'));
		assert.ok(ScriptGeneratorService.buildDropCreate('[dbo].[f]', 'Function', moduleOf('f', 'CREATE FUNCTION f() RETURNS int AS BEGIN RETURN 1 END')).includes('DROP FUNCTION [dbo].[f];'));
	});

	test('an object renamed by sp_rename is scripted under the name it has now', () => {
		const renamed = moduleOf('p_OLD', DEFINITION);
		assert.ok(ScriptGeneratorService.buildAlter(renamed).includes('ALTER   PROCEDURE [dbo].[p_OLD] @a int AS'.replace('ALTER   ', 'ALTER   ')));
		const sql = ScriptGeneratorService.buildDropCreate('[dbo].[p_OLD]', 'Procedure', renamed);
		assert.ok(sql.includes('CREATE   PROCEDURE [dbo].[p_OLD] @a int AS') && !sql.includes('[dbo].[p] '), sql);
	});

	test('the options the code was created with go before it, and the session comes back to its defaults', () => {
		const sql = ScriptGeneratorService.buildAlter(moduleOf('p', DEFINITION, { ansiNulls: false, quotedIdentifier: false }));
		assert.ok(sql.includes('SET ANSI_NULLS OFF;\nSET QUOTED_IDENTIFIER OFF;\nGO\n-- a comment\nALTER   PROCEDURE'), sql);
		assert.ok(sql.endsWith('GO\nSET ANSI_NULLS ON;\nSET QUOTED_IDENTIFIER ON;'), sql);
	});

	test('the generator offers them for procedures, views and functions', async () => {
		const service = new ScriptGeneratorService(null, { getObjectModule: async () => moduleOf('p', DEFINITION) });
		for (const type of ['Procedure', 'View', 'Function']) {
			assert.ok((await service.generateScript('Db', 'dbo.p', type, 'dropcreate')).startsWith('IF OBJECT_ID(N\'[dbo].[p]\') IS NOT NULL'));
		}
		const none = new ScriptGeneratorService(null, { getObjectModule: async () => null });
		await assert.rejects(() => none.generateScript('Db', 'dbo.p', 'Procedure', 'dropcreate'), /No definition available/);
	});
});
