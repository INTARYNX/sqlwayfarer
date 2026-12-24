const assert = require('assert');
const {
	splitColumnType, defaultArgsForType, normalizeColumnType, isIdentityType,
	unwrapDefault, defaultKey, validateDefaultExpression,
	buildCreateTableScript, buildAlterTableScript
} = require('../database/tableDesigner');

const NOW = new Date('2026-12-18T10:00:00Z');

function originalItems(overrides = {}) {
	return {
		schema: 'dbo',
		name: 'Items',
		columns: [
			{ name: 'Id', type: 'int', args: '', nullable: false, identity: true, computed: false, defaultName: null, defaultValue: '' },
			{ name: 'Name', type: 'nvarchar', args: '50', nullable: true, identity: false, computed: false, defaultName: null, defaultValue: '' },
			{ name: 'Price', type: 'decimal', args: '18,2', nullable: false, identity: false, computed: false, defaultName: 'DF_Items_Price', defaultValue: '((0))' },
			{ name: 'Legacy', type: 'int', args: '', nullable: true, identity: false, computed: false, defaultName: null, defaultValue: '' },
			{ name: 'Disc', type: 'tinyint', args: '', nullable: true, identity: false, computed: false, defaultName: null, defaultValue: '' }
		],
		primaryKey: { name: 'PK_Items', columns: ['Id'] },
		indexes: [
			{ name: 'IX_Items_Name', unique: false, columns: ['Name'], isConstraint: false },
			{ name: 'UQ_Items_Price', unique: true, columns: ['Price'], isConstraint: true }
		],
		foreignKeys: [
			{ name: 'FK_Items_Parent', columns: ['Disc'], refSchema: 'dbo', refTable: 'Parents', refColumns: ['Id'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' }
		],
		...overrides
	};
}

const designColumn = (overrides = {}) => ({
	name: 'Col', type: 'int', args: '', nullable: true, identity: false, primaryKey: false, default: '', computed: false,
	...overrides
});

suite('tableDesigner: types and defaults', () => {
	test('splits a written type into its name and arguments', () => {
		assert.deepStrictEqual(splitColumnType('nvarchar(50)'), { type: 'nvarchar', args: '50' });
		assert.deepStrictEqual(splitColumnType('decimal(18, 2)'), { type: 'decimal', args: '18, 2' });
		assert.deepStrictEqual(splitColumnType('datetime2'), { type: 'datetime2', args: '' });
		assert.deepStrictEqual(splitColumnType('varchar(max)'), { type: 'varchar', args: 'max' });
	});

	test('normalizes the types and fills their usual arguments', () => {
		assert.strictEqual(normalizeColumnType('nvarchar'), 'nvarchar(50)');
		assert.strictEqual(normalizeColumnType('nvarchar', '120'), 'nvarchar(120)');
		assert.strictEqual(normalizeColumnType('varchar', 'max'), 'varchar(max)');
		assert.strictEqual(normalizeColumnType('char'), 'char(10)');
		assert.strictEqual(normalizeColumnType('decimal'), 'decimal(18,2)');
		assert.strictEqual(normalizeColumnType('decimal', '10, 0'), 'decimal(10,0)');
		assert.strictEqual(normalizeColumnType('numeric', '8'), 'numeric(8,0)');
		assert.strictEqual(normalizeColumnType('datetime2'), 'datetime2(7)');
		assert.strictEqual(normalizeColumnType('time', '3'), 'time(3)');
		assert.strictEqual(normalizeColumnType('datetimeoffset', '0'), 'datetimeoffset(0)');
		assert.strictEqual(normalizeColumnType('float'), 'float');
		assert.strictEqual(normalizeColumnType('float', '24'), 'float(24)');
		assert.strictEqual(normalizeColumnType('int', ''), 'int');
		assert.strictEqual(normalizeColumnType('INT'), 'int');
		assert.strictEqual(normalizeColumnType('nvarchar(20)'), 'nvarchar(20)');
		assert.strictEqual(normalizeColumnType('MyAliasType', ''), 'MyAliasType');
		assert.strictEqual(defaultArgsForType('nvarchar'), '50');
		assert.strictEqual(defaultArgsForType('int'), '');
	});

	test('refuses invalid types and arguments', () => {
		assert.throws(() => normalizeColumnType('nvarchar', '0'), /length between 1 and 4000/);
		assert.throws(() => normalizeColumnType('nvarchar', '4001'), /length between 1 and 4000/);
		assert.throws(() => normalizeColumnType('char', 'max'), /does not allow \(max\)/);
		assert.throws(() => normalizeColumnType('varchar', 'abc'), /length such as 50 or max/);
		assert.throws(() => normalizeColumnType('decimal', '39,0'), /precision between 1 and 38/);
		assert.throws(() => normalizeColumnType('decimal', '10,11'), /scale between 0 and the precision/);
		assert.throws(() => normalizeColumnType('datetime2', '8'), /scale between 0 and 7/);
		assert.throws(() => normalizeColumnType('float', '54'), /precision between 1 and 53/);
		assert.throws(() => normalizeColumnType('int', '5'), /does not take arguments/);
		assert.throws(() => normalizeColumnType('MyAliasType', '5'), /does not take arguments/);
		assert.throws(() => normalizeColumnType('not a type', ''), /Invalid type/);
	});

	test('identity accepts integer types and decimal with scale 0', () => {
		assert.strictEqual(isIdentityType('int'), true);
		assert.strictEqual(isIdentityType('bigint'), true);
		assert.strictEqual(isIdentityType('decimal(10,0)'), true);
		assert.strictEqual(isIdentityType('numeric(10,0)'), true);
		assert.strictEqual(isIdentityType('decimal(10,2)'), false);
		assert.strictEqual(isIdentityType('nvarchar(50)'), false);
		assert.strictEqual(isIdentityType('float'), false);
	});

	test('unwraps the server parentheses around a default', () => {
		assert.strictEqual(unwrapDefault('((0))'), '0');
		assert.strictEqual(unwrapDefault('(getdate())'), 'getdate()');
		assert.strictEqual(unwrapDefault('((1)+(2))'), '(1)+(2)');
		assert.strictEqual(unwrapDefault("(N'a(b)')"), "N'a(b)'");
		assert.strictEqual(unwrapDefault(' 42 '), '42');
		assert.strictEqual(defaultKey("((N'x'))"), "n'x'");
		assert.strictEqual(defaultKey('(GETDATE())'), 'getdate()');
	});

	test('checks the shape of a default expression without judging SQL', () => {
		assert.strictEqual(validateDefaultExpression(' 0 '), '0');
		assert.strictEqual(validateDefaultExpression("(N'it''s (ok)')"), "N'it''s (ok)'");
		assert.strictEqual(validateDefaultExpression('(1)+(2)'), '(1)+(2)');
		assert.strictEqual(validateDefaultExpression('  '), '');
		assert.throws(() => validateDefaultExpression('0; DROP TABLE x'), /without ; or comments/);
		assert.throws(() => validateDefaultExpression('0 -- comment'), /without ; or comments/);
		assert.throws(() => validateDefaultExpression('(1'), /unbalanced parentheses/);
		assert.throws(() => validateDefaultExpression("N'unterminated"), /unterminated string/);
		assert.throws(() => validateDefaultExpression('(1))'), /unbalanced parentheses/);
	});
});

suite('tableDesigner: CREATE TABLE', () => {
	function ordersDesign(overrides = {}) {
		return {
			schema: 'dbo',
			name: 'Orders',
			columns: [
				{ name: 'Id', type: 'int', args: '', nullable: false, identity: true, primaryKey: true, default: '' },
				{ name: 'CustomerId', type: 'int', args: '', nullable: false, primaryKey: false, identity: false, default: '' },
				{ name: 'Code', type: 'nvarchar', args: '20', nullable: false, identity: false, primaryKey: false, default: "N'none'" },
				{ name: 'Total', type: 'decimal', args: '18,2', nullable: true, identity: false, primaryKey: false, default: '' },
				{ name: 'CreatedAt', type: 'datetime2', args: '', nullable: false, identity: false, primaryKey: false, default: 'GETDATE()' }
			],
			indexes: [
				{ name: '', unique: false, columns: ['CustomerId', 'CreatedAt'] },
				{ name: 'UQ_Orders_Code', unique: true, columns: ['Code'] }
			],
			foreignKeys: [
				{ name: '', columns: ['CustomerId'], refSchema: 'dbo', refTable: 'Customers', refColumns: ['Id'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' }
			],
			...overrides
		};
	}

	test('writes the table, its primary key, indexes and foreign key in order', () => {
		const built = buildCreateTableScript(ordersDesign(), { database: 'Demo', now: NOW });
		assert.strictEqual(built.steps, 4);
		assert.strictEqual(built.schema, 'dbo');
		assert.strictEqual(built.name, 'Orders');
		assert.strictEqual(built.script, [
			'-- SQL Wayfarer: new table dbo.Orders',
			'-- Database: Demo   Generated: 2026-12-18 10:00:00 UTC',
			'-- 4 statement(s)',
			'',
			'BEGIN TRY',
			'    BEGIN TRANSACTION;',
			'',
			'CREATE TABLE [dbo].[Orders] (',
			'    [Id] int IDENTITY(1,1) NOT NULL,',
			'    [CustomerId] int NOT NULL,',
			"    [Code] nvarchar(20) NOT NULL CONSTRAINT [DF_Orders_Code] DEFAULT (N'none'),",
			'    [Total] decimal(18,2) NULL,',
			'    [CreatedAt] datetime2(7) NOT NULL CONSTRAINT [DF_Orders_CreatedAt] DEFAULT (GETDATE()),',
			'    CONSTRAINT [PK_Orders] PRIMARY KEY CLUSTERED ([Id])',
			');',
			'',
			'CREATE NONCLUSTERED INDEX [IX_Orders_CustomerId_CreatedAt] ON [dbo].[Orders] ([CustomerId], [CreatedAt]);',
			'',
			'CREATE UNIQUE NONCLUSTERED INDEX [UQ_Orders_Code] ON [dbo].[Orders] ([Code]);',
			'',
			'ALTER TABLE [dbo].[Orders] ADD CONSTRAINT [FK_Orders_Customers] FOREIGN KEY ([CustomerId]) REFERENCES [dbo].[Customers] ([Id]) ON DELETE CASCADE;',
			'',
			'    COMMIT TRANSACTION;',
			'END TRY',
			'BEGIN CATCH',
			'    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;',
			'    THROW;',
			'END CATCH;',
			''
		].join('\n'));
	});

	test('a composite primary key follows the column order; no key means no PRIMARY KEY line', () => {
		const design = ordersDesign({
			columns: [
				{ name: 'A', type: 'int', args: '', nullable: false, primaryKey: true, identity: false, default: '' },
				{ name: 'B', type: 'int', args: '', nullable: false, primaryKey: true, identity: false, default: '' }
			],
			indexes: [],
			foreignKeys: []
		});
		const built = buildCreateTableScript(design, { now: NOW });
		assert.match(built.script, /CONSTRAINT \[PK_Orders\] PRIMARY KEY CLUSTERED \(\[A\], \[B\]\)/);
		const noKey = buildCreateTableScript({ ...design, columns: design.columns.map(c => ({ ...c, primaryKey: false })) }, { now: NOW });
		assert.strictEqual(noKey.script.includes('PRIMARY KEY'), false);
		assert.strictEqual(noKey.steps, 1);
	});

	test('quotes names containing brackets and generates unique names', () => {
		const design = {
			schema: 'odd schema',
			name: 'Weird]Name',
			columns: [
				{ name: 'Id', type: 'int', args: '', nullable: false, identity: true, primaryKey: true, default: '' }
			],
			indexes: [
				{ name: '', unique: false, columns: ['Id'] },
				{ name: '', unique: false, columns: ['Id'] }
			],
			foreignKeys: [
				{ name: '', columns: ['Id'], refSchema: 'dbo', refTable: 'Other]Table', refColumns: ['Id'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' },
				{ name: '', columns: ['Id'], refSchema: 'dbo', refTable: 'Other]Table', refColumns: ['Id'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' }
			]
		};
		const built = buildCreateTableScript(design, { now: NOW });
		assert.match(built.script, /CREATE TABLE \[odd schema\]\.\[Weird\]\]Name\]/);
		assert.match(built.script, /CONSTRAINT \[PK_Weird\]\]Name\] PRIMARY KEY/);
		assert.match(built.script, /CREATE NONCLUSTERED INDEX \[IX_Weird\]\]Name_Id\]/);
		assert.match(built.script, /CREATE NONCLUSTERED INDEX \[IX_Weird\]\]Name_Id_2\]/);
		assert.match(built.script, /REFERENCES \[dbo\]\.\[Other\]\]Table\]/);
		assert.match(built.script, /CONSTRAINT \[FK_Weird\]\]Name_Other\]\]Table\]/);
		assert.match(built.script, /CONSTRAINT \[FK_Weird\]\]Name_Other\]\]Table_2\]/);
	});

	test('refuses a table without a valid column or with an impossible column', () => {
		const base = { schema: 'dbo', name: 'T', columns: [designColumn({ name: 'A', nullable: true })], indexes: [], foreignKeys: [] };
		assert.throws(() => buildCreateTableScript({ ...base, name: '' }), /Table name is required/);
		assert.throws(() => buildCreateTableScript({ ...base, schema: '  ' }), /Schema name is required/);
		assert.throws(() => buildCreateTableScript({ ...base, columns: [] }), /at least one column/);
		assert.throws(() => buildCreateTableScript({ ...base, columns: [designColumn({ name: '' })] }), /Column 1 needs a name/);
		assert.throws(() => buildCreateTableScript({ ...base, columns: [designColumn({ name: 'A' }), designColumn({ name: 'a' })] }), /used twice/);
		assert.throws(() => buildCreateTableScript({ ...base, columns: [designColumn({ name: 'A', type: 'nvarchar', args: '0' })] }), /\[A\] has an invalid type/);
		assert.throws(() => buildCreateTableScript({ ...base, columns: [designColumn({ name: 'A', identity: true, type: 'nvarchar', args: '10', nullable: false })] }), /must be an integer type/);
		assert.throws(() => buildCreateTableScript({ ...base, columns: [designColumn({ name: 'A', identity: true, type: 'int', nullable: true })] }), /identity column and must be NOT NULL/);
		assert.throws(() => buildCreateTableScript({ ...base, columns: [designColumn({ name: 'A', identity: true, type: 'int', nullable: false, default: '1' })] }), /cannot have a default/);
		assert.throws(() => buildCreateTableScript({ ...base, columns: [designColumn({ name: 'A', primaryKey: true, nullable: true })] }), /primary key and must be NOT NULL/);
		assert.throws(() => buildCreateTableScript({
			...base,
			columns: [
				designColumn({ name: 'A', identity: true, type: 'int', nullable: false }),
				designColumn({ name: 'B', identity: true, type: 'int', nullable: false })
			]
		}), /only one identity column/);
		assert.throws(() => buildCreateTableScript({ ...base, columns: [designColumn({ name: 'A', default: '0; DROP TABLE x' })] }), /invalid default value/);
		assert.throws(() => buildCreateTableScript({ ...base, columns: [designColumn({ name: 'A', computed: true })] }), /\[A\] is computed: it needs an expression/);
	});
});

suite('tableDesigner: ALTER TABLE', () => {
	function alterDesign(overrides = {}) {
		return {
			schema: 'dbo',
			name: 'Items',
			columns: [
				{ originalName: 'Id', name: 'Id', type: 'int', args: '', nullable: false, identity: true, primaryKey: true, default: '' },
				{ originalName: 'Name', name: 'Title', type: 'nvarchar', args: '100', nullable: false, identity: false, primaryKey: false, default: '' },
				{ originalName: 'Price', name: 'Price', type: 'decimal', args: '18,2', nullable: false, identity: false, primaryKey: false, default: '10.00' },
				{ originalName: null, name: 'CreatedAt', type: 'datetime2', args: '', nullable: false, identity: false, primaryKey: false, default: 'GETDATE()' },
				{ originalName: 'Disc', name: 'Disc', type: 'tinyint', args: '', nullable: true, identity: false, primaryKey: false, default: '' }
			],
			dropIndexes: ['UQ_Items_Price'],
			dropForeignKeys: ['FK_Items_Parent'],
			indexes: [{ name: '', unique: false, columns: ['Title', 'CreatedAt'] }],
			foreignKeys: [{ name: '', columns: ['Disc'], refSchema: 'dbo', refTable: 'ParentType', refColumns: ['Code'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' }],
			...overrides
		};
	}

	test('drops, renames, alters, adds, then creates keys and indexes in a safe order', () => {
		const built = buildAlterTableScript(originalItems(), alterDesign(), { database: 'Demo', now: NOW });
		assert.strictEqual(built.steps, 12);
		assert.strictEqual(built.script, [
			'-- SQL Wayfarer: alter table dbo.Items',
			'-- Database: Demo   Generated: 2026-12-18 10:00:00 UTC',
			'-- 12 statement(s)',
			'-- DATA LOST: what the column [Legacy] holds goes with it.',
			'',
			'BEGIN TRY',
			'    BEGIN TRANSACTION;',
			'',
			'ALTER TABLE [dbo].[Items] DROP CONSTRAINT [FK_Items_Parent];',
			'',
			'ALTER TABLE [dbo].[Items] DROP CONSTRAINT [DF_Items_Price];',
			'',
			'ALTER TABLE [dbo].[Items] DROP CONSTRAINT [UQ_Items_Price];',
			'',
			'DROP INDEX [IX_Items_Name] ON [dbo].[Items];',
			'',
			'ALTER TABLE [dbo].[Items] DROP COLUMN [Legacy];',
			'',
			"EXEC sp_rename N'[dbo].[Items].[Name]', N'Title', N'COLUMN';",
			'',
			'ALTER TABLE [dbo].[Items] ALTER COLUMN [Title] nvarchar(100) NOT NULL;',
			'',
			'ALTER TABLE [dbo].[Items] ADD [CreatedAt] datetime2(7) NOT NULL CONSTRAINT [DF_Items_CreatedAt] DEFAULT (GETDATE());',
			'',
			'ALTER TABLE [dbo].[Items] ADD CONSTRAINT [DF_Items_Price] DEFAULT (10.00) FOR [Price];',
			'',
			'CREATE NONCLUSTERED INDEX [IX_Items_Name] ON [dbo].[Items] ([Title]);',
			'',
			'CREATE NONCLUSTERED INDEX [IX_Items_Title_CreatedAt] ON [dbo].[Items] ([Title], [CreatedAt]);',
			'',
			'ALTER TABLE [dbo].[Items] ADD CONSTRAINT [FK_Items_ParentType] FOREIGN KEY ([Disc]) REFERENCES [dbo].[ParentType] ([Code]);',
			'',
			'    COMMIT TRANSACTION;',
			'END TRY',
			'BEGIN CATCH',
			'    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;',
			'    THROW;',
			'END CATCH;',
			''
		].join('\n'));
	});

	test('nothing changed is refused', () => {
		const original = originalItems();
		const same = {
			schema: 'dbo', name: 'Items',
			columns: original.columns.map(c => ({
				originalName: c.name, name: c.name, type: c.type, args: c.args,
				nullable: c.nullable, identity: c.identity, primaryKey: c.name === 'Id',
				default: unwrapDefault(c.defaultValue)
			})),
			dropIndexes: [], dropForeignKeys: [], indexes: [], foreignKeys: []
		};
		assert.throws(() => buildAlterTableScript(original, same), /There are no changes to generate/);
	});

	test('adds or drops the primary key, and recreates it when its columns change', () => {
		const noPk = originalItems({ primaryKey: null });
		const designPk = {
			schema: 'dbo', name: 'Items',
			columns: noPk.columns.map(c => ({
				originalName: c.name, name: c.name, type: c.type, args: c.args,
				nullable: c.nullable, identity: c.identity, primaryKey: c.name === 'Id',
				default: unwrapDefault(c.defaultValue)
			})),
			dropIndexes: [], dropForeignKeys: [], indexes: [], foreignKeys: []
		};
		const added = buildAlterTableScript(noPk, designPk, { now: NOW });
		assert.strictEqual(added.script, [
			'-- SQL Wayfarer: alter table dbo.Items',
			'-- Generated: 2026-12-18 10:00:00 UTC',
			'-- 1 statement(s)',
			'',
			'BEGIN TRY',
			'    BEGIN TRANSACTION;',
			'',
			'ALTER TABLE [dbo].[Items] ADD CONSTRAINT [PK_Items] PRIMARY KEY CLUSTERED ([Id]);',
			'',
			'    COMMIT TRANSACTION;',
			'END TRY',
			'BEGIN CATCH',
			'    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;',
			'    THROW;',
			'END CATCH;',
			''
		].join('\n'));

		const original = originalItems();
		const dropDesign = { ...designPk, columns: designPk.columns.map(c => ({ ...c, primaryKey: false })) };
		const dropped = buildAlterTableScript(original, dropDesign, { now: NOW });
		assert.match(dropped.script, /ALTER TABLE \[dbo\]\.\[Items\] DROP CONSTRAINT \[PK_Items\];/);

		const composite = originalItems({ primaryKey: { name: 'PK_Items', columns: ['Id'] } });
		const compositeDesign = {
			...designPk,
			columns: designPk.columns.map(c => (c.name === 'Id' ? { ...c, primaryKey: true } : c.name === 'Disc' ? { ...c, primaryKey: true, nullable: false } : c))
		};
		const changed = buildAlterTableScript(composite, compositeDesign, { now: NOW });
		assert.match(changed.script, /DROP CONSTRAINT \[PK_Items\];[\s\S]*ADD CONSTRAINT \[PK_Items\] PRIMARY KEY CLUSTERED \(\[Id\], \[Disc\]\);/);
	});

	test('drops an index with DROP INDEX or DROP CONSTRAINT depending on what it is', () => {
		const original = originalItems({ foreignKeys: [] });
		const design = {
			schema: 'dbo', name: 'Items',
			columns: original.columns.map(c => ({
				originalName: c.name, name: c.name, type: c.type, args: c.args,
				nullable: c.nullable, identity: c.identity, primaryKey: c.name === 'Id',
				default: unwrapDefault(c.defaultValue)
			})),
			dropIndexes: ['IX_Items_Name'],
			dropForeignKeys: [], indexes: [], foreignKeys: []
		};
		const built = buildAlterTableScript(original, design, { now: NOW });
		assert.match(built.script, /DROP INDEX \[IX_Items_Name\] ON \[dbo\]\.\[Items\];/);
		assert.throws(() => buildAlterTableScript(original, { ...design, dropIndexes: ['Nope'] }), /index \[Nope\] does not exist/);
	});

	test('removing a default drops its constraint; adding one attaches a new default', () => {
		const original = originalItems({ foreignKeys: [], indexes: [] });
		const design = {
			schema: 'dbo', name: 'Items',
			columns: original.columns.map(c => ({
				originalName: c.name, name: c.name, type: c.type, args: c.args,
				nullable: c.nullable, identity: c.identity, primaryKey: c.name === 'Id',
				default: c.name === 'Price' ? '' : (c.name === 'Legacy' ? '7' : '')
			})),
			dropIndexes: [], dropForeignKeys: [], indexes: [], foreignKeys: []
		};
		const built = buildAlterTableScript(original, design, { now: NOW });
		assert.match(built.script, /DROP CONSTRAINT \[DF_Items_Price\];/);
		assert.match(built.script, /ALTER TABLE \[dbo\]\.\[Items\] ADD CONSTRAINT \[DF_Items_Legacy\] DEFAULT \(7\) FOR \[Legacy\];/);
		assert.strictEqual(built.script.includes('FOR [Price]'), false);
	});

	test('orders column renames so a name is free before it is taken', () => {
		const original = originalItems({
			columns: [
				{ name: 'A', type: 'int', args: '', nullable: true, identity: false, computed: false, defaultName: null, defaultValue: '' },
				{ name: 'B', type: 'int', args: '', nullable: true, identity: false, computed: false, defaultName: null, defaultValue: '' }
			],
			primaryKey: null, indexes: [], foreignKeys: []
		});
		const design = {
			schema: 'dbo', name: 'Items',
			columns: [
				{ originalName: 'A', name: 'B', type: 'int', args: '', nullable: true, identity: false, primaryKey: false, default: '' },
				{ originalName: 'B', name: 'C', type: 'int', args: '', nullable: true, identity: false, primaryKey: false, default: '' }
			],
			dropIndexes: [], dropForeignKeys: [], indexes: [], foreignKeys: []
		};
		const built = buildAlterTableScript(original, design, { now: NOW });
		const first = built.script.indexOf("EXEC sp_rename N'[dbo].[Items].[B]', N'C'");
		const second = built.script.indexOf("EXEC sp_rename N'[dbo].[Items].[A]', N'B'");
		assert.ok(first !== -1 && second !== -1 && first < second, built.script);

		const swap = {
			...design,
			columns: [
				{ ...design.columns[0], name: 'A', originalName: 'B' },
				{ ...design.columns[1], name: 'B', originalName: 'A' }
			]
		};
		assert.throws(() => buildAlterTableScript(original, { ...swap, columns: [
			{ originalName: 'A', name: 'B', type: 'int', args: '', nullable: true, identity: false, primaryKey: false, default: '' },
			{ originalName: 'B', name: 'A', type: 'int', args: '', nullable: true, identity: false, primaryKey: false, default: '' }
		] }), /swap names/);
	});

	test('refuses dropping a column still used by a kept index or foreign key', () => {
		const original = originalItems();
		const base = {
			schema: 'dbo', name: 'Items',
			columns: original.columns.filter(c => c.name !== 'Disc').map(c => ({
				originalName: c.name, name: c.name, type: c.type, args: c.args,
				nullable: c.nullable, identity: c.identity, primaryKey: c.name === 'Id',
				default: unwrapDefault(c.defaultValue)
			})),
			dropIndexes: [], dropForeignKeys: [], indexes: [], foreignKeys: []
		};
		assert.throws(() => buildAlterTableScript(original, base), /Foreign key \[FK_Items_Parent\] uses the dropped column \[Disc\]: drop the foreign key too/);

		const noFk = originalItems({ foreignKeys: [] });
		const dropName = {
			...base,
			columns: noFk.columns.filter(c => c.name !== 'Name').map(c => ({
				originalName: c.name, name: c.name, type: c.type, args: c.args,
				nullable: c.nullable, identity: c.identity, primaryKey: c.name === 'Id',
				default: unwrapDefault(c.defaultValue)
			}))
		};
		assert.throws(() => buildAlterTableScript(noFk, dropName), /Index \[IX_Items_Name\] uses the dropped column \[Name\]: drop the index too/);
	});

	test('refuses touching identity or computed columns, and a NOT NULL new column without default', () => {
		const original = originalItems({ foreignKeys: [], indexes: [] });
		const baseColumns = original.columns.map(c => ({
			originalName: c.name, name: c.name, type: c.type, args: c.args,
			nullable: c.nullable, identity: c.identity, primaryKey: c.name === 'Id',
			default: unwrapDefault(c.defaultValue)
		}));
		const design = overrides => ({ schema: 'dbo', name: 'Items', columns: baseColumns, dropIndexes: [], dropForeignKeys: [], indexes: [], foreignKeys: [], ...overrides });

		assert.throws(() => buildAlterTableScript(original, design({
			columns: baseColumns.map(c => c.name === 'Id' ? { ...c, identity: false } : c)
		})), /identity cannot be removed from an existing column/);
		assert.throws(() => buildAlterTableScript(original, design({
			columns: baseColumns.map(c => c.name === 'Legacy' ? { ...c, identity: true, nullable: false } : c)
		})), /identity cannot be added to an existing column/);
		assert.throws(() => buildAlterTableScript(original, design({
			columns: baseColumns.map(c => c.name === 'Id' ? { ...c, type: 'bigint' } : c)
		})), /identity column: only its name can be changed/);
		assert.throws(() => buildAlterTableScript(original, design({
			columns: [...baseColumns, designColumn({ name: 'Needed', nullable: false })]
		})), /NOT NULL with no default/);

		const computedOriginal = originalItems({
			columns: [
				{ name: 'A', type: 'int', args: '', nullable: false, identity: false, computed: false, defaultName: null, defaultValue: '' },
				{ name: 'Total', type: 'decimal', args: '18,2', nullable: true, identity: false, computed: true, defaultName: null, defaultValue: '' }
			],
			primaryKey: null, indexes: [], foreignKeys: []
		});
		const computedColumns = computedOriginal.columns.map(c => ({
			originalName: c.name, name: c.name, type: c.type, args: c.args,
			nullable: c.nullable, identity: false, primaryKey: false, computed: c.computed,
			default: ''
		}));
		const kept = buildAlterTableScript(computedOriginal, design({
			columns: computedColumns.map(c => c.name === 'A' ? { ...c, nullable: true } : c)
		}), { now: NOW });
		assert.match(kept.script, /ALTER COLUMN \[A\] int NULL;/);
		assert.strictEqual(kept.script.includes('Total'), false);
		assert.throws(() => buildAlterTableScript(computedOriginal, design({
			columns: computedColumns.map(c => c.name === 'Total' ? { ...c, type: 'decimal', args: '10,2' } : c)
		})), /computed column: its type is the one of its expression/);
		// The server renames no computed column: it is made again.
		computedOriginal.columns[1].computedDefinition = '([A]*(2))';
		const renamed = buildAlterTableScript(computedOriginal, design({
			columns: computedColumns.map(c => c.name === 'Total' ? { ...c, name: 'Renamed' } : c)
		}), { now: NOW });
		assert.match(renamed.script, /DROP COLUMN \[Total\];[\s\S]*ADD \[Renamed\] AS \(\[A\]\*\(2\)\)/);
		assert.ok(!/sp_rename|DATA LOST/.test(renamed.script), renamed.script);
	});

	test('refuses invalid indexes and foreign keys', () => {
		const original = originalItems({ foreignKeys: [] });
		const columns = original.columns.map(c => ({
			originalName: c.name, name: c.name, type: c.type, args: c.args,
			nullable: c.nullable, identity: c.identity, primaryKey: c.name === 'Id',
			default: unwrapDefault(c.defaultValue)
		}));
		const design = overrides => ({ schema: 'dbo', name: 'Items', columns, dropIndexes: [], dropForeignKeys: [], indexes: [], foreignKeys: [], ...overrides });
		assert.throws(() => buildAlterTableScript(original, design({
			indexes: [{ name: '', unique: false, columns: [] }]
		})), /needs at least one column/);
		assert.throws(() => buildAlterTableScript(original, design({
			indexes: [{ name: '', unique: false, columns: ['Nope'] }]
		})), /unknown column \[Nope\]/);
		assert.throws(() => buildAlterTableScript(original, design({
			indexes: [{ name: 'IX_Items_Name', unique: false, columns: ['Name'] }]
		})), /already exists/);
		assert.throws(() => buildAlterTableScript(original, design({
			foreignKeys: [{ name: '', columns: ['Disc'], refSchema: 'dbo', refTable: 'T', refColumns: ['A', 'B'] }]
		})), /pairs 1 column\(s\) with 2 referenced column\(s\)/);
		assert.throws(() => buildAlterTableScript(original, design({
			foreignKeys: [{ name: '', columns: ['Disc'], refSchema: '', refTable: 'T', refColumns: ['Id'] }]
		})), /needs the schema of the referenced table/);
		assert.throws(() => buildAlterTableScript(original, design({
			foreignKeys: [{ name: '', columns: ['Disc'], refSchema: 'dbo', refTable: 'T', refColumns: ['Id'], onDelete: 'EXPLODE' }]
		})), /Unknown foreign key action/);
	});
});

suite('tableDesigner: check constraints', () => {
	function tableDesign(overrides = {}) {
		return {
			schema: 'dbo',
			name: 'Orders',
			columns: [
				{ name: 'Id', type: 'int', args: '', nullable: false, primaryKey: true, identity: true, default: '' },
				{ name: 'Total', type: 'decimal', args: '18,2', nullable: false, identity: false, primaryKey: false, default: '0' }
			],
			indexes: [],
			foreignKeys: [],
			...overrides
		};
	}

	function alterDesign(overrides = {}) {
		return {
			schema: 'dbo', name: 'Items',
			columns: [
				{ originalName: 'Id', name: 'Id', type: 'int', args: '', nullable: false, identity: true, primaryKey: true, default: '' },
				{ originalName: 'Name', name: 'Name', type: 'nvarchar', args: '50', nullable: true, identity: false, primaryKey: false, default: '' },
				{ originalName: 'Price', name: 'Price', type: 'decimal', args: '18,2', nullable: false, identity: false, primaryKey: false, default: '0' },
				{ originalName: 'Legacy', name: 'Legacy', type: 'int', args: '', nullable: true, identity: false, primaryKey: false, default: '' },
				{ originalName: 'Disc', name: 'Disc', type: 'tinyint', args: '', nullable: true, identity: false, primaryKey: false, default: '' }
			],
			dropIndexes: [], dropForeignKeys: [], dropChecks: [], indexes: [], foreignKeys: [], checks: [],
			...overrides
		};
	}

	test('writes check constraints inside CREATE TABLE and generates their names', () => {
		const built = buildCreateTableScript(tableDesign({
			checks: [
				{ name: '', expression: 'Total >= 0' },
				{ name: 'CK_Orders_Total', expression: '[Total] < 1000000' }
			]
		}), { now: NOW });
		assert.strictEqual(built.steps, 1);
		assert.match(built.script, /    \[Total\] decimal\(18,2\) NOT NULL CONSTRAINT \[DF_Orders_Total\] DEFAULT \(0\),\n    CONSTRAINT \[PK_Orders\] PRIMARY KEY CLUSTERED \(\[Id\]\),\n    CONSTRAINT \[CK_Orders\] CHECK \(Total >= 0\),\n    CONSTRAINT \[CK_Orders_Total\] CHECK \(\[Total\] < 1000000\)\n\);/);
	});

	test('refuses an empty or malformed check expression and duplicate constraint names', () => {
		assert.throws(() => buildCreateTableScript(tableDesign({ checks: [{ name: '', expression: '  ' }] }), { now: NOW }), /check constraint needs an expression/);
		assert.throws(() => buildCreateTableScript(tableDesign({ checks: [{ name: 'CK_Orders', expression: '(Total' }] }), { now: NOW }), /invalid expression: unbalanced parentheses/);
		assert.throws(() => buildCreateTableScript(tableDesign({ checks: [{ name: 'CK_Orders', expression: 'Total > 0; DROP TABLE x' }] }), { now: NOW }), /without ; or comments/);
		assert.throws(() => buildCreateTableScript(tableDesign({
			checks: [{ name: 'CK_Orders', expression: 'Total > 0' }, { name: 'ck_orders', expression: 'Total < 9' }]
		}), { now: NOW }), /A constraint named \[ck_orders\] already exists/);
		assert.throws(() => buildCreateTableScript(tableDesign({
			checks: [{ name: 'PK_Orders', expression: 'Total > 0' }]
		}), { now: NOW }), /A constraint named \[PK_Orders\] already exists/);
	});

	test('drops and adds check constraints on an existing table', () => {
		const original = originalItems({
			foreignKeys: [],
			checks: [{ name: 'CK_Items_Price', expression: '[Price] >= 0' }]
		});
		const built = buildAlterTableScript(original, alterDesign({
			dropChecks: ['CK_Items_Price'],
			checks: [{ name: 'CK_Items_Disc', expression: '[Disc] BETWEEN 0 AND 100' }]
		}), { now: NOW });
		assert.strictEqual(built.steps, 2);
		assert.match(built.script, /ALTER TABLE \[dbo\]\.\[Items\] DROP CONSTRAINT \[CK_Items_Price\];/);
		assert.match(built.script, /ALTER TABLE \[dbo\]\.\[Items\] ADD CONSTRAINT \[CK_Items_Disc\] CHECK \(\[Disc\] BETWEEN 0 AND 100\);/);
	});

	test('refuses a kept check that still uses a dropped column, unless it is dropped too', () => {
		const original = originalItems({
			foreignKeys: [],
			checks: [
				{ name: 'CK_Items_Legacy', expression: '[Legacy] > 0' },
				{ name: 'CK_Items_Literal', expression: "[Name] <> 'Legacy'" }
			]
		});
		const base = alterDesign();
		const droppingLegacy = alterDesign({ columns: base.columns.filter(col => col.name !== 'Legacy') });
		assert.throws(() => buildAlterTableScript(original, droppingLegacy, { now: NOW }), /Check \[CK_Items_Legacy\] uses the dropped column \[Legacy\]: drop the check constraint too/);
		const built = buildAlterTableScript(original, { ...droppingLegacy, dropChecks: ['CK_Items_Legacy'] }, { now: NOW });
		assert.match(built.script, /DROP CONSTRAINT \[CK_Items_Legacy\];/);
		assert.match(built.script, /DROP COLUMN \[Legacy\];/);
	});

	test('refuses an unknown drop check and a duplicate check name', () => {
		const original = originalItems({ foreignKeys: [], checks: [{ name: 'CK_Items_Price', expression: '[Price] >= 0' }] });
		assert.throws(() => buildAlterTableScript(original, alterDesign({ dropChecks: ['CK_Nope'] }), { now: NOW }), /check constraint \[CK_Nope\] does not exist/);
		assert.throws(() => buildAlterTableScript(original, alterDesign({ checks: [{ name: 'CK_ITEMS_PRICE', expression: '[Disc] > 0' }] }), { now: NOW }), /A constraint named \[CK_ITEMS_PRICE\] already exists/);
	});
});
