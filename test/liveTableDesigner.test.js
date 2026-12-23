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

	test('a sparse or masked column stays so', async () => {
		await run('CREATE TABLE dbo.S (Id int NOT NULL PRIMARY KEY, S int SPARSE NULL, M varchar(20) MASKED WITH (FUNCTION = \'default()\') NULL)');
		await run(await alter('S', { S: { type: 'bigint' }, M: { args: '50' } }));
		const [, sparse, masked] = await columns('dbo.S');
		assert.deepStrictEqual([!!sparse.is_sparse, !!masked.is_masked], [true, true]);
	});

	test('an index the designer cannot make again is named, and nothing is written', async () => {
		await run('CREATE TABLE dbo.Cs (Id int NOT NULL PRIMARY KEY, V int NULL); CREATE NONCLUSTERED COLUMNSTORE INDEX NCCI ON dbo.Cs (V)');
		await assert.rejects(() => alter('Cs', { V: { type: 'bigint' } }), /NCCI.*columnstore.*drop it first/);
	});
});
