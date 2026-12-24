'use strict';

// === The table designer on a real server ====================================
// Opt-in: reads the connection from SQLWAYFARER_TEST_SQL. The table is read by the real handler,
// one column changes, the script is run, and everything else of the table is what it was.
const assert = require('assert');
const sql = require('mssql');
const ConnectionManager = require('../database/ConnectionManager');
const DataBrowserHandlers = require('../panels/handlers/DataBrowserHandlers');
const { splitBatches } = require('../database/sqlBatches');
const { liveStorage } = require('./support/liveTabs');

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'WayfarerDesigner';

suite('live SQL Server: the table designer', function () {
	this.timeout(120000);
	let manager;
	let pool;
	const posts = [];
	let handlers;

	const query = async text => {
		try {
			return (await pool.request().batch(text)).recordset || [];
		} catch (error) {
			throw new Error([...(error.precedingErrors || []), error].map(item => item.message).join(' | ') + '\n--- in:\n' + text);
		}
	};
	const run = async script => { for (const batch of splitBatches(script)) if (batch.sql.trim()) await query(batch.sql); };
	const drop = () => query(`USE master; IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END`);

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const config = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager(liveStorage(config));
		await manager.connectWithSaved('live');
		pool = await new sql.ConnectionPool({ ...config, requestTimeout: 60000, pool: { min: 1, max: 1 } }).connect();
		handlers = new DataBrowserHandlers(message => posts.push(message), { connectionManager: manager });
		await drop();
		await query(`CREATE DATABASE ${DB}`);
		await query(`USE ${DB}`);
	});
	suiteTeardown(async () => {
		if (pool) { try { await drop(); } finally { await pool.close(); } }
		if (manager) await manager.dispose();
	});

	// What an index, a key and a column are, whatever their internal ids.
	const picture = async table => JSON.stringify({
		indexes: await query(`SELECT i.name, i.type_desc, i.is_unique, i.is_primary_key, i.is_unique_constraint, i.fill_factor, i.is_padded, i.ignore_dup_key, i.is_disabled, i.allow_row_locks, i.allow_page_locks, i.filter_definition, ds.name AS space,
			(SELECT c.name, ic.key_ordinal, ic.is_descending_key, ic.is_included_column, ic.partition_ordinal FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id ORDER BY ic.is_included_column, ic.key_ordinal, c.name FOR JSON PATH) AS cols,
			(SELECT p.partition_number, p.data_compression_desc FROM sys.partitions p WHERE p.object_id = i.object_id AND p.index_id = i.index_id ORDER BY 1 FOR JSON PATH) AS parts,
			(SELECT ep.name, CAST(ep.value AS nvarchar(200)) AS v FROM sys.extended_properties ep LEFT JOIN sys.key_constraints kc ON kc.parent_object_id = i.object_id AND kc.unique_index_id = i.index_id WHERE (ep.class = 7 AND ep.major_id = i.object_id AND ep.minor_id = i.index_id) OR (ep.class = 1 AND ep.major_id = kc.object_id) FOR JSON PATH) AS props
			FROM sys.indexes i JOIN sys.data_spaces ds ON ds.data_space_id = i.data_space_id WHERE i.object_id = OBJECT_ID('${table}') ORDER BY i.name`),
		keys: await query(`SELECT name, is_disabled, is_not_trusted, delete_referential_action_desc FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID('${table}') ORDER BY name`)
	}, null, 1);
	const columns = table => query(`SELECT name, max_length, collation_name, is_nullable, is_sparse, is_masked FROM sys.columns WHERE object_id = OBJECT_ID('${table}') ORDER BY column_id`);

	// Opens the table in the designer, applies `edit` to its columns, and answers the script.
	const alter = async (name, edit) => {
		posts.length = 0;
		await handlers.handleDesignerLoad(DB, 'dbo', name, 1);
		const { original } = posts[0];
		assert.ok(original, JSON.stringify(posts[0]));
		const design = {
			schema: 'dbo', name, indexes: [], foreignKeys: [], checks: [], dropIndexes: [], dropForeignKeys: [], dropChecks: [],
			columns: original.columns.map(column => ({
				...column, originalName: column.name, default: column.defaultValue || '',
				primaryKey: !!original.primaryKey && original.primaryKey.columns.includes(column.name), ...(edit[column.name] || {})
			}))
		};
		posts.length = 0;
		await handlers.handleDesignerScript(DB, 'alter', design, 2);
		assert.ok(posts[0].script, JSON.stringify(posts[0]));
		return posts[0].script;
	};

	test('what a script loses is said at its top, and what cannot be renamed is made again', async () => {
		await run(`SET ANSI_PADDING OFF;
			CREATE TABLE dbo.Renames (Id int NOT NULL CONSTRAINT PK_Renames PRIMARY KEY, Guid uniqueidentifier ROWGUIDCOL NOT NULL DEFAULT NEWID(), Old varchar(10) NULL, Price decimal(10,4) NULL, Doc xml NULL, Twice AS Id * 2);
			SET ANSI_PADDING ON;
			INSERT dbo.Renames (Id, Old, Price) VALUES (1, 'a', 1.2345);
			GO
			CREATE PRIMARY XML INDEX XI_Renames ON dbo.Renames (Doc);
			CREATE INDEX IX_Twice ON dbo.Renames (Twice);`);
		const script = await alter('Renames', { Id: { name: 'Number' }, Guid: { name: 'RowId' }, Twice: { name: 'Double' }, Old: { type: 'varchar', args: '20' }, Price: { args: '10,2' } });
		assert.match(script, /DATA AT RISK: \[Price\] goes from decimal\(10,\s?4\) to decimal\(10,\s?2\)/);
		assert.match(script, /\[Old\] was made with ANSI_PADDING OFF/);
		assert.ok(!/DATA AT RISK: \[Old\]|DATA LOST/.test(script), script.slice(0, 900));
		await run(script);
		assert.deepStrictEqual((await query("SELECT name, is_rowguidcol, is_computed FROM sys.columns WHERE object_id = OBJECT_ID('dbo.Renames') ORDER BY name")).map(row => `${row.name}${row.is_rowguidcol ? ' guid' : ''}${row.is_computed ? ' computed' : ''}`), ['Doc', 'Double computed', 'Number', 'Old', 'Price', 'RowId guid']);
		assert.deepStrictEqual((await query("SELECT name FROM sys.indexes WHERE object_id = OBJECT_ID('dbo.Renames') ORDER BY name")).map(row => row.name), ['IX_Twice', 'PK_Renames', 'XI_Renames']);
	});

	test('a column that changes gives its indexes and keys back as they were', async () => {
		await run(`CREATE TABLE dbo.Parent (Id int NOT NULL PRIMARY KEY);
GO
CREATE PARTITION FUNCTION WayfarerPf (int) AS RANGE RIGHT FOR VALUES (100, 200);
GO
CREATE PARTITION SCHEME WayfarerPs AS PARTITION WayfarerPf ALL TO ([PRIMARY]);
GO
CREATE TABLE dbo.T (Id int NOT NULL CONSTRAINT PK_T PRIMARY KEY NONCLUSTERED WITH (FILLFACTOR = 70), A int NOT NULL, B varchar(20) COLLATE Latin1_General_BIN2 NOT NULL, C varchar(20) NULL, D int NULL,
	CONSTRAINT UQ_T UNIQUE NONCLUSTERED (A DESC, B) WITH (IGNORE_DUP_KEY = ON),
	CONSTRAINT FK_T FOREIGN KEY (A) REFERENCES dbo.Parent (Id) ON DELETE CASCADE);
GO
INSERT dbo.Parent VALUES (1); INSERT dbo.T VALUES (1, 1, 'b', 'c', 5);
GO
CREATE UNIQUE CLUSTERED INDEX CX_T ON dbo.T (B, Id DESC) WITH (DATA_COMPRESSION = ROW, PAD_INDEX = ON, FILLFACTOR = 60);
CREATE INDEX IX_Rich ON dbo.T (B DESC) INCLUDE (C, D) WHERE C IS NOT NULL WITH (FILLFACTOR = 80, DATA_COMPRESSION = PAGE, STATISTICS_NORECOMPUTE = ON, ALLOW_PAGE_LOCKS = OFF);
CREATE INDEX IX_Off ON dbo.T (B); ALTER INDEX IX_Off ON dbo.T DISABLE;
CREATE INDEX IX_Parts ON dbo.T (B) WITH (DATA_COMPRESSION = ROW ON PARTITIONS (1 TO 2), DATA_COMPRESSION = PAGE ON PARTITIONS (3)) ON WayfarerPs (A);
ALTER TABLE dbo.T NOCHECK CONSTRAINT FK_T;
EXEC sp_addextendedproperty 'MS_Description', N'It''s rich', 'SCHEMA', 'dbo', 'TABLE', 'T', 'INDEX', 'IX_Rich';
EXEC sp_addextendedproperty 'MS_Description', N'One A, one B', 'SCHEMA', 'dbo', 'TABLE', 'T', 'CONSTRAINT', 'UQ_T';`);
		const before = await picture('dbo.T');
		for (const edit of [{ B: { type: 'char', args: '20' } }, { B: { type: 'varchar', args: '30' } }, { D: { type: 'bigint', args: '' } }, { A: { nullable: false, type: 'int' }, C: { type: 'char', args: '20' } }]) {
			await run(await alter('T', edit));
			assert.strictEqual(await picture('dbo.T'), before, JSON.stringify(edit));
		}
		assert.strictEqual((await columns('dbo.T'))[2].collation_name, 'Latin1_General_BIN2', 'the collation of the column is kept');
	});

	test('a longer varchar leaves its indexes in place', async () => {
		const before = await picture('dbo.T');
		const script = await alter('T', { B: { args: '60' }, C: { args: '60', type: 'varchar' } });
		await run(script);
		assert.strictEqual(await picture('dbo.T'), before);
		assert.ok(!/\[(CX_T|UQ_T)\]/.test(await alter('T', { B: { args: '80' } })), 'nothing is dropped to make it longer');
	});

	test('a key column that changes keeps the kind and the options of the key', async () => {
		await run(`CREATE TABLE dbo.K (Id int NOT NULL, P int NULL CONSTRAINT FK_K REFERENCES dbo.Parent (Id), CONSTRAINT PK_K PRIMARY KEY NONCLUSTERED (Id DESC) WITH (FILLFACTOR = 55));
EXEC sp_addextendedproperty 'MS_Description', N'The key', 'SCHEMA', 'dbo', 'TABLE', 'K', 'CONSTRAINT', 'PK_K';`);
		const before = await picture('dbo.K');
		await run(await alter('K', { Id: { type: 'bigint' } }));
		assert.strictEqual(await picture('dbo.K'), before);
	});

	test('the views and functions bound to a column are what they were after it changed', async () => {
		await run(`CREATE TABLE dbo.Bills (Id int NOT NULL PRIMARY KEY, Amount decimal(10,2) NOT NULL CONSTRAINT CK_Amount CHECK (Amount > 0), Note varchar(10) NULL);
CREATE INDEX IX_Bills ON dbo.Bills (Id) INCLUDE (Amount);
INSERT dbo.Bills VALUES (1, 12.5, 'a'), (2, 7, 'b');
GO
-- CREATE VIEW dbo.Wrong WITH SCHEMABINDING AS
CREATE VIEW dbo.vOldName WITH /* it's */ VIEW_METADATA, SCHEMABINDING AS SELECT Id, Amount, Note, 'WITH SCHEMABINDING' AS T FROM dbo.Bills;
GO
EXEC sp_rename 'dbo.vOldName', 'vBills';
GO
SET ARITHABORT ON;
CREATE UNIQUE CLUSTERED INDEX CX_vBills ON dbo.vBills (Id) WITH (FILLFACTOR = 70);
CREATE INDEX IX_vBills ON dbo.vBills (Amount DESC) INCLUDE (Note);
CREATE STATISTICS ST_vBills ON dbo.vBills (Note, Amount);
EXEC sp_addextendedproperty 'MS_Description', N'The index', 'SCHEMA', 'dbo', 'VIEW', 'vBills', 'INDEX', 'CX_vBills';
EXEC sp_addextendedproperty 'MS_Description', N'The view', 'SCHEMA', 'dbo', 'VIEW', 'vBills';
GRANT SELECT ON dbo.vBills TO public; GRANT UPDATE ON dbo.vBills (Amount) TO public;
GO
CREATE TRIGGER dbo.trBills ON dbo.vBills INSTEAD OF DELETE AS SELECT 1 AS x;
GO
CREATE VIEW dbo.vTop WITH SCHEMABINDING AS SELECT Id, Amount FROM dbo.vBills;
GO
SET QUOTED_IDENTIFIER OFF; SET ANSI_NULLS OFF;
GO
CREATE FUNCTION dbo.fTotal (@note varchar(10)) RETURNS decimal(20,4) WITH SCHEMABINDING AS BEGIN RETURN (SELECT SUM(Amount) FROM dbo.Bills WHERE Note = @note OR Note = "it's") END;
GO
SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON;
GO
CREATE VIEW dbo.vNotes WITH SCHEMABINDING AS SELECT Note FROM dbo.Bills;`);
		const facts = async () => JSON.stringify([
			await picture('dbo.vBills'), await picture('dbo.Bills'),
			await query("SELECT OBJECT_NAME(m.object_id) AS n, OBJECTPROPERTY(m.object_id, 'IsSchemaBound') AS b, m.uses_ansi_nulls, m.uses_quoted_identifier FROM sys.sql_modules m WHERE OBJECT_NAME(m.object_id) IN ('vBills', 'vTop', 'fTotal', 'vNotes', 'trBills') ORDER BY 1"),
			await query("SELECT permission_name, minor_id FROM sys.database_permissions WHERE major_id = OBJECT_ID('dbo.vBills') ORDER BY 1, 2"),
			await query("SELECT class, minor_id, CAST(value AS nvarchar(50)) AS v FROM sys.extended_properties WHERE major_id = OBJECT_ID('dbo.vBills') AND class = 1 ORDER BY 1, 2"),
			await query("SELECT name FROM sys.stats WHERE object_id = OBJECT_ID('dbo.vBills') AND auto_created = 0 ORDER BY 1")
		]);
		const before = await facts();
		const script = await alter('Bills', { Amount: { args: '12,4' } });
		await run(script);
		assert.strictEqual(await facts(), before, script);
		assert.ok(!script.includes('vNotes'), 'a view that does not read the column is left alone');
		const [amount] = await query("SELECT precision, scale FROM sys.columns WHERE object_id = OBJECT_ID('dbo.vTop') AND name = 'Amount'");
		assert.deepStrictEqual([amount.precision, amount.scale], [12, 4], 'the views show the new type');
		// A longer varchar and a mask are refused by the server as well.
		await run(await alter('Bills', { Note: { args: '40' } }));
		assert.strictEqual(await facts(), before);
		await assert.rejects(() => alter('Bills', { Note: { name: 'Remark' } }), /bound to the renamed column \[Note\]/);
		await run('CREATE TABLE dbo.UsesF (N varchar(10), CONSTRAINT CK_UsesF CHECK (dbo.fTotal(N) > 0));');
		await assert.rejects(() => alter('Bills', { Amount: { args: '14,4' } }), /CK_UsesF is bound to it.*Drop it first/);
	});

	test('a name with a bracket, a space and a keyword in it stays whole', async () => {
		await run('CREATE TABLE dbo.[Order ]] Items] ([Id] int NOT NULL PRIMARY KEY, [Select From]]End] decimal(10,2) NOT NULL CONSTRAINT [CK_We]]ird] CHECK ([Select From]]End] >= 0));');
		const script = await alter('Order ] Items', { 'Select From]End': { args: '14,4' } });
		assert.ok(script.includes('DROP CONSTRAINT [CK_We]]ird]') && script.includes('ALTER COLUMN [Select From]]End] decimal(14,4)') && script.includes('CHECK ([Select From]]End]>=(0))'), script);
		await run(script);
		assert.match(await alter('Order ] Items', { 'Select From]End': { args: '16,4' } }), /decimal\(16,4\)/);
	});

	test('a sparse or masked column stays so', async () => {
		await run('CREATE TABLE dbo.S (Id int NOT NULL PRIMARY KEY, S int SPARSE NULL, M varchar(20) MASKED WITH (FUNCTION = \'default()\') NULL)');
		await run(await alter('S', { S: { type: 'bigint' }, M: { args: '50' } }));
		const [, sparse, masked] = await columns('dbo.S');
		assert.deepStrictEqual([!!sparse.is_sparse, !!masked.is_masked], [true, true]);
	});

	test('an index the designer cannot make again is named, and nothing is written', async () => {
		await run(`CREATE TABLE dbo.Xm (Id int NOT NULL CONSTRAINT PK_Xm PRIMARY KEY, V xml NULL);
GO
CREATE PRIMARY XML INDEX PXML_V ON dbo.Xm (V);`);
		await assert.rejects(() => alter('Xm', { V: { type: 'nvarchar', args: 'max' } }), /PXML_V.*xml.*drop it first/);
	});

	test('a columnstore index comes back when one of its columns changes', async () => {
		await run('CREATE TABLE dbo.Cs (Id int NOT NULL PRIMARY KEY, V int NULL, W int NULL); CREATE NONCLUSTERED COLUMNSTORE INDEX NCCI ON dbo.Cs (V, W) WHERE V > 1 WITH (COMPRESSION_DELAY = 10); CREATE TABLE dbo.Cci (A int NULL, B int NULL); CREATE CLUSTERED COLUMNSTORE INDEX CCI ON dbo.Cci WITH (DATA_COMPRESSION = COLUMNSTORE_ARCHIVE)');
		for (const [table, edit] of [['Cs', { V: { type: 'bigint' } }], ['Cci', { B: { type: 'bigint' } }]]) {
			const before = await picture('dbo.' + table);
			await run(await alter(table, edit));
			assert.strictEqual(await picture('dbo.' + table), before);
		}
	});

	// === The whole design ===================================================
	// `design` is what the form holds: the table as it is, then `edit(design, original)`.
	const load = async name => {
		posts.length = 0;
		await handlers.handleDesignerLoad(DB, 'dbo', name, 1);
		assert.ok(posts[0].original, JSON.stringify(posts[0]));
		return posts[0].original;
	};
	const formIndex = ix => ({
		originalName: ix.name, name: ix.name, constraint: ix.isConstraint, unique: ix.unique, clustered: ix.definition.type === 1,
		keys: ix.definition.keys, included: ix.definition.included, filter: ix.definition.filter || '', fillFactor: ix.definition.fillFactor || '', compression: ix.definition.compression
	});
	const formOf = original => ({
		schema: original.schema, name: original.name, description: original.description,
		columns: original.columns.map(column => ({
			originalName: column.name, name: column.name, type: column.type, args: column.args, nullable: column.nullable, identity: column.identity,
			identitySeed: column.identitySeed, identityIncrement: column.identityIncrement, default: column.defaultValue, collation: column.collation || '', sparse: !!column.sparse,
			mask: column.mask || '', description: column.description || '', computed: column.computed, expression: column.computedDefinition || '', persisted: !!column.persisted
		})),
		primaryKey: original.primaryKey ? { ...formIndex(original.primaryKey) } : { keys: [] },
		indexes: original.indexes.filter(ix => ix.definition.type < 3).map(formIndex),
		foreignKeys: [], checks: [], dropIndexes: [], dropForeignKeys: [], dropChecks: []
	});
	const scriptOf = async (mode, design) => {
		posts.length = 0;
		await handlers.handleDesignerScript(DB, mode, design, 2);
		if (!posts[0].script) throw new Error(posts[0].message);
		return posts[0].script;
	};
	const redesign = async (name, edit) => {
		const design = formOf(await load(name));
		edit(design);
		await run(await scriptOf('alter', design));
		return load(name);
	};
	const col = (design, name) => design.columns.find(column => column.name === name);
	const nothingLeft = async name => assert.rejects(scriptOf('alter', formOf(await load(name))), /no changes/, `${name} is written as it is read`);

	test('a new table with every option of the form', async () => {
		await run(await scriptOf('create', {
			schema: 'dbo', name: 'Full', description: "What is sold.\nIt's all here",
			columns: [
				{ name: 'Id', type: 'bigint', args: '', nullable: false, identity: true, identitySeed: '1000', identityIncrement: '-5', description: 'The number' },
				{ name: 'Code', type: 'varchar', args: '20', nullable: false, collation: 'Latin1_General_BIN2', default: "'a;b--c'" },
				{ name: 'Qty', type: 'int', args: '', nullable: false, default: '1' },
				{ name: 'Price', type: 'decimal', args: '10,2', nullable: false },
				{ name: 'Note', type: 'nvarchar', args: '100', nullable: true },
				{ name: 'Mail', type: 'nvarchar', args: '100', nullable: true, mask: 'email()' },
				{ name: 'Total', computed: true, expression: '[Qty] * [Price]', persisted: true, description: 'Qty x price' },
				{ name: 'Lower', computed: true, expression: 'LOWER([Code])' }
			],
			primaryKey: { clustered: false, keys: [{ name: 'Id', descending: true }], fillFactor: '90' },
			indexes: [
				{ clustered: true, keys: [{ name: 'Code' }, { name: 'Id', descending: true }], compression: 'PAGE' },
				{ constraint: true, name: 'UQ_Full', keys: [{ name: 'Code' }, { name: 'Qty' }] },
				{ unique: true, keys: [{ name: 'Total', descending: true }], included: ['Note', 'Mail'], filter: '[Qty] > 5', fillFactor: '80', compression: 'ROW' },
				{ columnstore: true, name: 'NCCI_Full', columns: ['Qty', 'Price'] }
			],
			foreignKeys: [], checks: [{ expression: 'Qty > 0' }]
		}));
		const full = await load('Full');
		assert.strictEqual(full.description, "What is sold.\nIt's all here");
		const by = Object.fromEntries(full.columns.map(column => [column.name, column]));
		assert.deepStrictEqual([by.Id.identitySeed, by.Id.identityIncrement, by.Id.description], ['1000', '-5', 'The number']);
		assert.deepStrictEqual([by.Code.collation, by.Code.defaultName, by.Code.defaultValue], ['Latin1_General_BIN2', 'DF_Full_Code', "'a;b--c'"]);
		assert.deepStrictEqual([by.Mail.mask, by.Total.persisted, by.Total.description, by.Lower.computed, !!by.Lower.persisted], ['email()', true, 'Qty x price', true, false]);
		assert.deepStrictEqual(full.primaryKey.definition.keys, [{ name: 'Id', descending: true }]);
		assert.deepStrictEqual([full.primaryKey.definition.type, full.primaryKey.definition.fillFactor], [2, 90]);
		const unique = full.indexes.find(ix => ix.name === 'IX_Full_Total');
		assert.deepStrictEqual([unique.unique, unique.definition.included, unique.definition.filter, unique.definition.fillFactor, unique.definition.compression], [true, ['Note', 'Mail'], '([Qty]>(5))', 80, 'ROW']);
		assert.deepStrictEqual(full.indexes.map(ix => [ix.name, ix.definition.type, ix.isConstraint]).sort(), [['IX_Full_Code_Id', 1, false], ['IX_Full_Total', 2, false], ['NCCI_Full', 6, false], ['UQ_Full', 2, true]]);
		await nothingLeft('Full');
	});

	test('a table with a clustered columnstore index and no key', async () => {
		await run(await scriptOf('create', { schema: 'dbo', name: 'Facts', columns: [{ name: 'A', type: 'int', nullable: true }], indexes: [{ columnstore: true, clustered: true, compression: 'COLUMNSTORE_ARCHIVE' }] }));
		const [index] = (await load('Facts')).indexes;
		assert.deepStrictEqual([index.name, index.definition.type, index.definition.compression], ['CCI_Facts', 5, 'COLUMNSTORE_ARCHIVE']);
	});

	const RICH = `CREATE TABLE dbo.Rich (Id int NOT NULL, B int NOT NULL, Code varchar(20) NOT NULL CONSTRAINT DF_Rich_Code DEFAULT ('x'), Qty int NOT NULL CONSTRAINT DF_Rich_Qty DEFAULT (1), Parent int NULL, Extra int NULL,
	Total AS (Qty * 2) PERSISTED, Label AS (Code + '!'),
	CONSTRAINT PK_Rich PRIMARY KEY (B, Id), CONSTRAINT UQ_Rich UNIQUE (Id), CONSTRAINT CK_Rich CHECK (Qty > 0 AND Code <> '[Qty]'), CONSTRAINT CK_Rich_Off CHECK (Qty < 0),
	CONSTRAINT FK_Rich_Self FOREIGN KEY (Parent) REFERENCES dbo.Rich (Id));`.replace(', CONSTRAINT CK_Rich_Off CHECK (Qty < 0)', '') + `
CREATE TABLE dbo.Child (Id int NOT NULL PRIMARY KEY, RichId int NULL CONSTRAINT FK_Child_Rich REFERENCES dbo.Rich (Id) ON DELETE CASCADE, B int NULL, CONSTRAINT FK_Child_Pk FOREIGN KEY (B, RichId) REFERENCES dbo.Rich (B, Id));
GO
INSERT dbo.Rich (Id, B, Code, Qty, Parent) VALUES (1, 1, 'a', 1, NULL), (2, 1, 'b', 2, 1); INSERT dbo.Child VALUES (1, 1, 1);
ALTER TABLE dbo.Rich WITH NOCHECK ADD CONSTRAINT CK_Rich_Off CHECK (Qty < 0); ALTER TABLE dbo.Rich NOCHECK CONSTRAINT CK_Rich_Off;
ALTER TABLE dbo.Child NOCHECK CONSTRAINT FK_Child_Pk;
CREATE INDEX IX_Rich_Total ON dbo.Rich (Total) INCLUDE (Code) WHERE Qty > 0;
CREATE INDEX IX_Rich_Label ON dbo.Rich (Label);
CREATE STATISTICS ST_Rich ON dbo.Rich (Qty, Code) WHERE Qty > 1 WITH NORECOMPUTE;
EXEC sp_addextendedproperty 'MS_Description', N'positive', 'SCHEMA', 'dbo', 'TABLE', 'Rich', 'CONSTRAINT', 'CK_Rich';
EXEC sp_addextendedproperty 'MS_Description', N'twice', 'SCHEMA', 'dbo', 'TABLE', 'Rich', 'COLUMN', 'Total';
EXEC sp_addextendedproperty 'Owner', N'sales', 'SCHEMA', 'dbo', 'TABLE', 'Rich', 'COLUMN', 'Total';`;
	const rich = () => run(`DROP TABLE IF EXISTS dbo.Child; DROP TABLE IF EXISTS dbo.Rich;\nGO\n${RICH}`);

	test('opening a table and saving it changes nothing, whatever the order of its key', async () => {
		await rich();
		await nothingLeft('Rich');
		const after = await redesign('Rich', design => { col(design, 'Code').args = '30'; });
		assert.deepStrictEqual(after.primaryKey.columns, ['B', 'Id']);
		// The older form, without primaryKey: the ticked columns are in the order of the list.
		const { primaryKey, ...ticked } = formOf(after);
		assert.ok(primaryKey);
		ticked.columns.forEach(column => { column.primaryKey = ['B', 'Id'].includes(column.name); });
		await assert.rejects(scriptOf('alter', ticked), /no changes/);
	});

	test('a type changes under a default, a check, a computed column, statistics and a filter', async () => {
		await rich();
		const before = await load('Rich');
		const after = await redesign('Rich', design => { col(design, 'Qty').type = 'bigint'; });
		assert.strictEqual(after.columns.find(column => column.name === 'Qty').type, 'bigint');
		const without = original => JSON.stringify({ ...original, columns: original.columns.filter(column => !['Qty', 'Total'].includes(column.name)), indexes: [...original.indexes].sort((a, b) => a.name.localeCompare(b.name)), checks: [...original.checks].sort((a, b) => a.name.localeCompare(b.name)) }, null, 1).replace(/CONVERT\(\[?bigint\]?,(\(\d+\))\)/g, '$1');
		assert.strictEqual(without(after), without(before));
		const total = after.columns.find(column => column.name === 'Total');
		assert.deepStrictEqual([total.persisted, total.description, total.properties], [true, 'twice', [{ name: 'Owner', value: 'sales' }]]);
	});

	test('a column is renamed under a check, a computed column, a filter and foreign keys', async () => {
		await rich();
		const after = await redesign('Rich', design => {
			col(design, 'Qty').name = 'Quantity ]x';
			col(design, 'Id').name = 'Key';
			for (const list of [design.primaryKey.keys, ...design.indexes.map(ix => ix.keys)]) for (const key of list) if (key.name === 'Id') key.name = 'Key';
		});
		assert.deepStrictEqual(after.columns.map(column => column.name), ['Key', 'B', 'Code', 'Quantity ]x', 'Parent', 'Extra', 'Label', 'Total']);
		assert.ok(after.checks.every(check => check.expression.includes('[Quantity ]]x]')), JSON.stringify(after.checks));
		assert.ok(after.checks.some(check => check.expression.includes("'[Qty]'")), 'what is between quotes stays');
		assert.deepStrictEqual(after.references.map(fk => [fk.name, fk.refColumns.join()]).sort(), [['FK_Child_Pk', 'B,Key'], ['FK_Child_Rich', 'Key'], ['FK_Rich_Self', 'Key']]);
		await nothingLeft('Rich');
	});

	test('the key changes its order, its kind and its name, with the foreign keys that point to it', async () => {
		await rich();
		const before = await load('Rich');
		const after = await redesign('Rich', design => {
			Object.assign(design.primaryKey, { clustered: false, name: 'PK_New', keys: [{ name: 'Id' }, { name: 'B', descending: true }] });
			design.indexes.find(ix => ix.name === 'UQ_Rich').clustered = true;
		});
		assert.deepStrictEqual([after.primaryKey.name, after.primaryKey.definition.type, after.primaryKey.columns], ['PK_New', 2, ['Id', 'B']]);
		const state = original => original.references.map(fk => [fk.name, fk.columns.map((column, index) => `${column}>${fk.refColumns[index]}`).sort(), fk.onDelete, !!fk.disabled, !!fk.notTrusted]);
		assert.deepStrictEqual(state(after), state(before));
	});

	test('an index changes in place, or only takes another name', async () => {
		await rich();
		const after = await redesign('Rich', design => {
			const label = design.indexes.find(ix => ix.name === 'IX_Rich_Label');
			Object.assign(label, { name: 'IX_Renamed' });
			Object.assign(design.indexes.find(ix => ix.name === 'IX_Rich_Total'), { filter: '', included: ['Code', 'B'], keys: [{ name: 'Total', descending: true }], compression: 'PAGE' });
			design.indexes.find(ix => ix.name === 'UQ_Rich').name = 'UQ_Other';
		});
		const total = after.indexes.find(ix => ix.name === 'IX_Rich_Total').definition;
		assert.deepStrictEqual([total.filter, [...total.included].sort(), total.keys, total.compression], [null, ['B', 'Code'], [{ name: 'Total', descending: true }], 'PAGE']);
		assert.ok(['IX_Renamed', 'UQ_Other'].every(name => after.indexes.some(ix => ix.name === name)));
	});

	test('attributes and descriptions of the columns are added, changed and removed', async () => {
		await run("CREATE TABLE dbo.Att (Id int NOT NULL PRIMARY KEY, A varchar(10) NULL, B int SPARSE NULL, C varchar(10) MASKED WITH (FUNCTION = 'default()') NULL, D varchar(10) COLLATE Latin1_General_BIN2 NULL CONSTRAINT DF_D DEFAULT ('d')); EXEC sp_addextendedproperty 'MS_Description', N'old', 'SCHEMA', 'dbo', 'TABLE', 'Att', 'COLUMN', 'A'; EXEC sp_addextendedproperty 'MS_Description', N'gone', 'SCHEMA', 'dbo', 'TABLE', 'Att', 'COLUMN', 'B'");
		let after = await redesign('Att', design => {
			design.description = 'A table';
			Object.assign(col(design, 'A'), { description: "it's new", sparse: true, collation: 'French_CI_AS', mask: 'partial(1,"x",1)' });
			Object.assign(col(design, 'B'), { description: '', sparse: false });
			Object.assign(col(design, 'C'), { mask: 'email()' });
			Object.assign(col(design, 'D'), { collation: '' });
			design.columns.push({ name: 'E', type: 'varchar', args: '5', nullable: false, default: "'e'", description: 'added' }, { name: 'F', computed: true, expression: "[E] + 'x'", nullable: true });
		});
		const by = () => Object.fromEntries(after.columns.map(column => [column.name, column]));
		assert.deepStrictEqual([after.description, by().A.description, !!by().A.sparse, by().A.collation, by().A.mask], ['A table', "it's new", true, 'French_CI_AS', 'partial(1, "x", 1)']);
		assert.deepStrictEqual([by().B.description, by().B.sparse, by().C.mask, by().D.collation, by().D.defaultName, by().E.description, by().F.computed], [undefined, undefined, 'email()', undefined, 'DF_D', 'added', true]);
		await nothingLeft('Att');
		after = await redesign('Att', design => { Object.assign(col(design, 'C'), { mask: '' }); design.description = ''; });
		assert.deepStrictEqual([by().C.mask, after.description], [undefined, '']);
	});

	test('what the server would refuse is said before', async () => {
		await rich();
		const refused = async (edit, message) => assert.rejects(async () => { const design = formOf(await load('Rich')); edit(design); await scriptOf('alter', design); }, message);
		await refused(design => { col(design, 'Id').type = 'bigint'; }, /FK_Child_\w+\] of dbo\.Child points to \[Id\]: both columns need the same type/);
		await refused(design => { design.dropIndexes = ['UQ_Rich']; design.indexes = design.indexes.filter(ix => ix.name !== 'UQ_Rich'); }, /needs a primary key or a unique index on \(\[Id\]\)/);
		await refused(design => { design.columns = design.columns.filter(column => column.name !== 'Code'); design.dropChecks = ['CK_Rich']; }, /Computed column \[Label\] uses the dropped column \[Code\]/);
		await refused(design => { design.indexes.push({ name: 'CX', clustered: true, keys: [{ name: 'Extra' }] }); }, /only one clustered index: \[PK_Rich\] and \[CX\]/);
	});

	// Random edits of the same rich table: the script runs, and the table read again is the one
	// of the form (nothing is left to change), with its rows, its keys and its references.
	test('random edits give the table of the form', async function () {
		let seed = 20261223;
		const random = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
		const edits = [
			d => { col(d, 'Qty').type = ['bigint', 'smallint', 'decimal'][random(3)]; col(d, 'Qty').args = ''; },
			d => { col(d, 'Qty').default = String(1 + random(9)); },
			d => { col(d, 'Code').args = ['10', '40', 'max'][random(2)]; },
			d => { col(d, 'Code').type = 'nvarchar'; },
			d => { col(d, 'Code').collation = 'Latin1_General_BIN2'; },
			d => { col(d, 'Extra').nullable = true; col(d, 'Extra').name = 'Extra2'; },
			d => { col(d, 'Total').expression = '[Qty] * 3'; },
			d => { col(d, 'Total').persisted = false; },
			d => { col(d, 'Label').description = 'label ' + random(100); },
			d => { d.primaryKey.clustered = false; },
			d => { d.primaryKey.fillFactor = String(50 + random(50)); },
			d => { d.primaryKey.keys = [...d.primaryKey.keys].reverse(); },
			d => { const ix = d.indexes.find(item => item.name === 'IX_Rich_Total'); ix.included = ['Parent']; ix.unique = false; },
			d => { const ix = d.indexes.find(item => item.name === 'IX_Rich_Label'); ix.name = 'IX_L' + random(9); ix.compression = ['NONE', 'ROW', 'PAGE'][random(3)]; },
			d => { d.columns.push({ name: 'New' + random(100), type: 'datetime2', args: '3', nullable: false, default: 'SYSDATETIME()', description: 'n' }); },
			d => { d.columns.push({ name: 'Cmp' + random(100), computed: true, expression: '[B] + 1', persisted: !!random(2), nullable: true }); },
			d => { d.indexes.push({ name: 'IX_N' + random(100), keys: [{ name: 'B', descending: !!random(2) }], included: ['Parent'], filter: '[B] > 0' }); },
			// Last: the indexes above name the column.
			d => { col(d, 'Parent').name = 'ParentId'; for (const ix of d.indexes) ix.included = ix.included.map(name => (name === 'Parent' ? 'ParentId' : name)); }
		];
		for (let round = 0; round < 25; round++) {
			await rich();
			const before = await load('Rich');
			const design = formOf(before);
			const chosen = new Set(Array.from({ length: 1 + random(6) }, () => random(edits.length)));
			for (const index of [...chosen].sort((a, b) => a - b)) edits[index](design);
			const script = await scriptOf('alter', design);
			const where = `round ${round}, edits ${[...chosen]}\n${script}`;
			try { await run(script); } catch (error) { throw new Error(`${error.message}\n${where}`); }
			const after = await load('Rich');
			const again = { ...design, columns: design.columns.map(column => ({ ...column, originalName: column.name })), indexes: design.indexes.map(ix => ({ ...ix, originalName: ix.name })) };
			// The server writes the expressions its own way: compared by themselves.
			const text = value => String(value || '').replace(/[()[\]\s]/g, '').toLowerCase();
			for (const column of again.columns) {
				const now = after.columns.find(item => item.name === column.name);
				assert.ok(now, `${column.name} is there: ${where}`);
				if (column.computed) { assert.strictEqual(text(now.computedDefinition), text(column.expression), where); Object.assign(column, { expression: now.computedDefinition, type: now.type, args: now.args }); }
			}
			for (const ix of again.indexes) if (ix.filter) ix.filter = after.indexes.find(item => item.name === ix.name).definition.filter;
			const left = await scriptOf('alter', again).catch(error => error.message);
			assert.match(left, /no changes/, `left: ${left}\n${where}`);
			const names = original => [original.checks.map(c => [c.name, !!c.disabled]), original.foreignKeys.map(f => f.name), original.references.map(f => [f.name, !!f.disabled]), original.statistics.map(s => s.name)].map(list => JSON.stringify([...list].sort()));
			assert.deepStrictEqual(names(after), names(before), where);
			assert.deepStrictEqual((await query('SELECT COUNT(*) AS n FROM dbo.Rich'))[0].n, 2);
		}
	});
});
