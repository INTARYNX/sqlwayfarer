const assert = require('assert');
const { readParts } = require('../database/instanceParts');
const { linksOfPart } = require('../webview/managementLinks');
const { liveSuite } = require('./support/liveManagement');

// === Live: the menus under a table of the instance tree =====================
// Every entry, of every folder and of every item, on a table that has one of each: its form takes
// the values (the lists of the server offer them), and its script runs or its report answers.

const TABLE = `CREATE TABLE dbo.Orders (Id int IDENTITY CONSTRAINT PK_Orders PRIMARY KEY, Code nvarchar(20) NOT NULL CONSTRAINT UQ_Orders UNIQUE,
	[Full name, odd] nvarchar(50) NULL, Mail nvarchar(50) MASKED WITH (FUNCTION = 'email()') NULL, Amount decimal(9,2) NOT NULL CONSTRAINT DF_Orders DEFAULT (0), Twice AS (Amount * 2),
	ParentId int NULL CONSTRAINT FK_Orders REFERENCES dbo.Orders (Id), CONSTRAINT CK_Orders CHECK (Amount >= 0))`;

liveSuite('the menus under a table', { ACTIONS: {} }, {
	db: 'WayfarerParts',
	batches: [
		TABLE, "INSERT dbo.Orders (Code) VALUES (N'a'), (N'b')",
		'CREATE INDEX IX_Orders ON dbo.Orders (Amount) INCLUDE (Code)', 'CREATE INDEX IX_Off ON dbo.Orders (ParentId)', 'ALTER INDEX IX_Off ON dbo.Orders DISABLE',
		'CREATE NONCLUSTERED COLUMNSTORE INDEX CS_Orders ON dbo.Orders (Amount, Code)',
		'CREATE STATISTICS ST_Orders ON dbo.Orders (Amount, Code)', 'CREATE STATISTICS ST_Still ON dbo.Orders (Code, Amount) WITH NORECOMPUTE',
		'CREATE TRIGGER dbo.trOrders ON dbo.Orders AFTER INSERT AS RETURN', 'CREATE TRIGGER dbo.trOff ON dbo.Orders AFTER UPDATE AS RETURN', 'DISABLE TRIGGER dbo.trOff ON dbo.Orders',
		'ALTER TABLE dbo.Orders NOCHECK CONSTRAINT FK_Orders, CK_Orders',
		'CREATE TABLE dbo.Facts (Id int, Amount int, ParentId int)', 'CREATE CLUSTERED COLUMNSTORE INDEX CCI_Facts ON dbo.Facts',
		'CREATE VIEW dbo.vOrders AS SELECT Id, Code FROM dbo.Orders', 'CREATE TRIGGER dbo.trView ON dbo.vOrders INSTEAD OF INSERT AS RETURN'
	]
}, live => {
	const parts = (name, type) => readParts({ executeQueryInDatabase: async (database, text, params) => {
		await live.tab.query(`USE [${database}]`);
		const request = live.tab.pool.request();
		for (const [key, value] of Object.entries(params)) request.input(key, value);
		return request.query(text);
	} }, live.db, 'dbo', name, type);

	test('the statistics are listed, and what the menus depend on is read', async () => {
		const table = Object.fromEntries((await parts('Orders', 'Table')).map(part => [part.id, new Map(part.items.map(item => [item.name, item]))]));
		assert.deepStrictEqual([table.columns.get('Id').identity, table.columns.get('Mail').masked, table.columns.get('Twice').computed], [true, true, true]);
		assert.deepStrictEqual([table.indexes.get('IX_Off').disabled, table.indexes.get('CS_Orders').kind, table.keys.get('PK_Orders').kind], [true, 'nonclustered columnstore', 'clustered']);
		assert.deepStrictEqual([table.keys.get('FK_Orders').unchecked, table.constraints.get('CK_Orders').unchecked, table.constraints.get('DF_Orders').unchecked], [true, true, undefined]);
		assert.deepStrictEqual([table.statistics.get('ST_Still').noRecompute, table.statistics.get('PK_Orders').ofIndex, table.statistics.get('ST_Orders').ofIndex], [true, true, undefined]);
		assert.deepStrictEqual([table.triggers.get('trOff').disabled, table.triggers.get('trOff').qualified], [true, 'dbo.trOff']);
	});

	test('every entry of every menu gives a script that runs, or a report', async () => {
		const { tab, db } = live;
		// What the server refuses for a reason of the table itself, and tells well.
		const REFUSED = /is dependent on column 'Amount'|is being referenced by table|Multiple columnstore indexes/;
		// What the user still has to type.
		const typed = { I13: { columns: 'Amount' }, I14: { kind: 'NONCLUSTERED', columns: 'Amount' }, I20: { columns: 'ParentId' }, SEC10: { principal: 'public' }, I19: {}, P20: {} };
		let driven = 0;
		const problems = [];
		for (const [name, type] of [['Orders', 'Table'], ['Facts', 'Table'], ['vOrders', 'View']]) {
			for (const part of await parts(name, type)) {
				for (const item of [null, ...part.items]) {
					for (const link of linksOfPart(type, part.id, `dbo.${name}`, item)) {
						const where = `${name} ${part.label} ${item ? item.name : ''} ${link.label}`;
						const values = Object.assign({}, link.action === 'I20' && link.values.mode !== 'CREATE' ? {} : typed[link.action], link.values);
						if (link.action === 'I19' && values.option === 'NAME') values.value = 'Renamed';
						if (link.action === 'P20' && name === 'Facts') continue; // no trigger on a clustered columnstore
						if (link.action === 'P20' && !values.triggerName) values.triggerName = `tr${name}`;
						if (link.action === 'P20') values.event = values.triggerName === 'trOff' ? 'UPDATE' : 'INSERT';
						try {
							if (tab.actions.get(link.action).kind === 'script') {
								if (tab.missing(link.action)) continue;
								const script = await tab.script(link.action, values, db);
								// Run for real, then undone: each entry starts from the same table. What a script
								// creates again is dropped before.
								await tab.query('BEGIN TRAN');
								if (link.action === 'P10' && values.mode === 'CREATE') await tab.query(`USE [${db}]; DROP TRIGGER ${values.objectName}`);
								if (link.action === 'I5') await tab.query(`USE [${db}]; ALTER TABLE dbo.Orders DROP CONSTRAINT FK_Orders; ${item.name.startsWith('IX') ? `DROP INDEX ${item.name} ON dbo.Orders` : `ALTER TABLE dbo.Orders DROP CONSTRAINT ${item.name}`}`);
								try { await tab.execute(script.text, db); } finally { await tab.query(`USE [${db}]; IF @@TRANCOUNT > 0 ROLLBACK`); }
							} else await tab.report(link.action, values, db);
							driven++;
						} catch (error) { if (!REFUSED.test(error.message)) problems.push(`${where}: ${error.message}`); }
					}
				}
			}
		}
		assert.deepStrictEqual(problems, []);
		assert.ok(driven > 60, `${driven} entries`);
	});
});
