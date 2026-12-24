const assert = require('assert');
const { buildDatabaseScript, emptyModel } = require('../database/databaseScript');

const column = (name, extra) => Object.assign({ name, type: 'int', nullable: false, identity: null, computed: null, default: null, collation: null }, extra);
const model = () => ({
	formatVersion: 2,
	database: 'Demo',
	serverVersion: '16.0.1000.6',
	collation: 'Latin1_General_CI_AS',
	schemas: ['sales'],
	tables: {
		'dbo.Orders': {
			schema: 'dbo', name: 'Orders',
			columns: [
				column('id', { identity: { seed: '1', increment: '1' } }),
				column('customer', { type: 'nvarchar(50)', nullable: true })
			],
			primaryKey: { name: 'PK_Orders', systemNamed: false, clustered: true, columns: [{ name: 'id', desc: false }] },
			uniques: [],
			indexes: [{ name: 'IX_Orders_Customer', unique: false, clustered: false, columns: [{ name: 'customer', desc: false }], included: [], filter: null, disabled: false }],
			foreignKeys: [{ name: 'FK_Orders_Customers', systemNamed: false, columns: ['customer'], refSchema: 'dbo', refTable: 'Customers', refColumns: ['name'], onDelete: 'NO_ACTION', onUpdate: 'NO_ACTION', disabled: false }],
			checks: [{ name: 'CK_Orders_Id', systemNamed: false, definition: '([id]>(0))', disabled: false }]
		},
		'dbo.Customers': {
			schema: 'dbo', name: 'Customers',
			columns: [column('id'), column('name', { type: 'nvarchar(50)', nullable: true })],
			primaryKey: null, uniques: [], indexes: [], foreignKeys: [], checks: []
		}
	},
	modules: {
		'dbo.vOrders': { schema: 'dbo', name: 'vOrders', type: 'view', definition: 'CREATE VIEW dbo.vOrders AS SELECT id FROM dbo.Orders', ansiNulls: true, quotedIdentifier: true }
	},
	synonyms: { 'sales.OldOrders': { schema: 'sales', name: 'OldOrders', baseObject: '[dbo].[Orders]' } },
	sequences: { 'sales.OrderNo': { schema: 'sales', name: 'OrderNo', type: 'bigint', start: '1', increment: '1', min: '-9223372036854775808', max: '9223372036854775807', cycling: false, cached: true, cacheSize: null } },
	userTypes: { 'dbo.Code': { schema: 'dbo', name: 'Code', kind: 'alias', type: 'varchar(10)', nullable: false } },
	notCompared: { temporalTables: 1, otherIndexes: 2 }
});

suite('databaseScript: the whole database as a script', () => {
	test('the empty reference has no object and the same version and collation', () => {
		const empty = emptyModel(model());
		assert.strictEqual(empty.serverVersion, '16.0.1000.6');
		assert.strictEqual(empty.collation, 'Latin1_General_CI_AS');
		assert.deepStrictEqual(empty.tables, {});
		assert.deepStrictEqual(empty.schemas, []);
	});

	test('the script creates every kind of object, in the order that makes them possible', () => {
		const script = buildDatabaseScript(model(), { now: new Date('2026-12-18T10:00:00Z') });
		assert.ok(script.startsWith("-- SQL Wayfarer: full script of the database Demo\n-- Generated from the catalog of the database. Run it on an empty database with collation Latin1_General_CI_AS."));
		assert.ok(script.includes('-- Not scripted (to be made by hand): 1 temporal table, 2 columnstore, XML or hash indexes.'));
		for (const fragment of [
			'CREATE SCHEMA [sales]',
			'CREATE TYPE [dbo].[Code] FROM varchar(10) NOT NULL',
			'CREATE SYNONYM [sales].[OldOrders] FOR [dbo].[Orders]',
			'CREATE SEQUENCE [sales].[OrderNo]',
			'CREATE TABLE [dbo].[Orders]',
			'CREATE NONCLUSTERED INDEX [IX_Orders_Customer] ON [dbo].[Orders] ([customer])',
			'ADD CONSTRAINT [CK_Orders_Id] CHECK ([id]>(0))',
			'ADD CONSTRAINT [FK_Orders_Customers] FOREIGN KEY ([customer]) REFERENCES [dbo].[Customers] ([name])',
			'CREATE OR ALTER VIEW dbo.vOrders AS SELECT id FROM dbo.Orders'
		]) {
			assert.ok(script.includes(fragment), fragment);
		}
		// The type and the sequence exist before the table that uses them, at least before the foreign key.
		assert.ok(script.indexOf('CREATE TYPE [dbo].[Code]') < script.indexOf('CREATE TABLE [dbo].[Orders]'));
		assert.ok(script.indexOf('CREATE SEQUENCE [sales].[OrderNo]') < script.indexOf('CREATE TABLE [dbo].[Orders]'));
	});

	test('a database that cannot be read is refused instead of scripted empty', () => {
		assert.throws(() => buildDatabaseScript(null), /schema of the database was not read/);
	});

	test('an empty model gives the header alone, without a body', () => {
		const empty = Object.assign(emptyModel(model()), { database: 'Empty', notCompared: {} });
		const script = buildDatabaseScript(empty, { now: new Date('2026-12-18T10:00:00Z') });
		assert.ok(script.includes('full script of the database Empty'));
		assert.ok(!script.includes('Not scripted'));
		assert.ok(script.includes('0 step(s)'));
	});
});
