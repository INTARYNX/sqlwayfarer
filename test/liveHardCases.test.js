'use strict';

// === The hard cases on a real server =======================================
// Opt-in: reads the connection from SQLWAYFARER_TEST_SQL. What a call reaches without its code
// saying it (Service Broker, cascades, history, the triggers of the database), and the scripts of
// the table designer where the server binds a column to something else.
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs').promises;
const sql = require('mssql');
const ConnectionManager = require('../database/ConnectionManager');
const DatabaseService = require('../database/DatabaseService');
const IndexService = require('../database/IndexServices');
const WriteFootprintService = require('../database/WriteFootprintService');
const DependencyService = require('../database/DependencyService');
const DataBrowserHandlers = require('../panels/handlers/DataBrowserHandlers');
const { splitBatches } = require('../database/sqlBatches');
const { liveStorage } = require('./support/liveTabs');

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const DB = 'WayfarerHardCases';
const proc = (name, body) => `CREATE PROCEDURE dbo.${name} AS BEGIN SET NOCOUNT ON; ${body} END`;

const SETUP = [
	// Service Broker: the activated procedure writes later, in another transaction.
	'CREATE TABLE dbo.AsyncTarget (Id int IDENTITY PRIMARY KEY, Body nvarchar(200) NOT NULL)',
	'CREATE MESSAGE TYPE [//wf/Msg] VALIDATION = NONE; CREATE CONTRACT [//wf/Contract] ([//wf/Msg] SENT BY INITIATOR)',
	proc('ReadQueue', 'DECLARE @h uniqueidentifier, @body nvarchar(200); RECEIVE TOP (1) @h = conversation_handle, @body = CAST(message_body AS nvarchar(200)) FROM dbo.AsyncQueue; INSERT INTO dbo.AsyncTarget (Body) VALUES (@body); END CONVERSATION @h;'),
	'CREATE QUEUE dbo.AsyncQueue WITH STATUS = ON, ACTIVATION (STATUS = ON, PROCEDURE_NAME = dbo.ReadQueue, MAX_QUEUE_READERS = 1, EXECUTE AS SELF)',
	'CREATE SERVICE [//wf/InitSvc] ON QUEUE dbo.AsyncQueue; CREATE SERVICE [//wf/TargetSvc] ON QUEUE dbo.AsyncQueue ([//wf/Contract])',
	proc('SendIt', "DECLARE @dlg uniqueidentifier; BEGIN DIALOG CONVERSATION @dlg FROM SERVICE [//wf/InitSvc] TO SERVICE N'//wf/TargetSvc' ON CONTRACT [//wf/Contract] WITH ENCRYPTION = OFF; SEND ON CONVERSATION @dlg MESSAGE TYPE [//wf/Msg] (N'hidden');"),
	// Graph tables, a sequence behind a default.
	'CREATE TABLE dbo.StockNode (Code varchar(20) NOT NULL PRIMARY KEY) AS NODE; CREATE TABLE dbo.TransferEdge (MovedQty int NOT NULL) AS EDGE',
	proc('GraphMatch', "UPDATE e SET e.MovedQty = 1 FROM dbo.StockNode a, dbo.TransferEdge e, dbo.StockNode b WHERE MATCH(a-(e)->b) AND a.Code = 'x';"),
	'CREATE SEQUENCE dbo.seqNo AS bigint START WITH 1000', 'CREATE TABLE dbo.SeqLedger (No bigint NOT NULL CONSTRAINT DF_SeqLedger_No DEFAULT (NEXT VALUE FOR dbo.seqNo), Label varchar(30) NOT NULL)',
	proc('UseSequence', "DECLARE @n bigint = NEXT VALUE FOR dbo.seqNo; INSERT INTO dbo.SeqLedger (No, Label) VALUES (@n, 'manual');"),
	// Cascades, and the trigger at the end of them.
	'CREATE TABLE dbo.Parent (Id int PRIMARY KEY); CREATE TABLE dbo.Child (Id int PRIMARY KEY, P int REFERENCES dbo.Parent ON DELETE CASCADE); CREATE TABLE dbo.GrandChild (Id int, C int REFERENCES dbo.Child ON DELETE CASCADE); CREATE TABLE dbo.GrandLog (Id int)',
	'CREATE TRIGGER dbo.trGrand ON dbo.GrandChild AFTER DELETE AS INSERT dbo.GrandLog SELECT Id FROM deleted', proc('DeleteParent', 'DELETE FROM dbo.Parent WHERE Id = 1;'), proc('InsertParent', 'INSERT dbo.Parent VALUES (1);'),
	// A table with a history.
	'CREATE TABLE dbo.Prices (Sku varchar(20) NOT NULL PRIMARY KEY, Price decimal(10,2) NOT NULL, F datetime2 GENERATED ALWAYS AS ROW START NOT NULL, T datetime2 GENERATED ALWAYS AS ROW END NOT NULL, PERIOD FOR SYSTEM_TIME (F, T)) WITH (SYSTEM_VERSIONING = ON (HISTORY_TABLE = dbo.PricesHistory))',
	"INSERT dbo.Prices (Sku, Price) VALUES ('A', 1.25); UPDATE dbo.Prices SET Price = 2.5", proc('ChangePrice', 'UPDATE dbo.Prices SET Price = 3;'),
	// A security policy, on names that need their brackets.
	"CREATE TABLE dbo.[Odd ]]T'x] (Id int NOT NULL PRIMARY KEY, [Co'de] varchar(10) NOT NULL, Guard varchar(10) NOT NULL)",
	"CREATE FUNCTION dbo.Guard (@a varchar(10), @b varchar(10)) RETURNS TABLE WITH SCHEMABINDING AS RETURN SELECT 1 AS ok WHERE @a <> 'LOCKED' OR @b = 'Guard'",
	"CREATE SECURITY POLICY dbo.pol ADD FILTER PREDICATE dbo.Guard([Co'de], Guard) ON dbo.[Odd ]]T'x], ADD BLOCK PREDICATE dbo.Guard(Guard, 'Guard') ON dbo.[Odd ]]T'x] AFTER INSERT, ADD BLOCK PREDICATE dbo.Guard(Guard, 'Guard') ON dbo.[Odd ]]T'x] AFTER UPDATE WITH (STATE = ON)",
	// Typed xml under its indexes.
	"CREATE XML SCHEMA COLLECTION dbo.DocSchema AS N'<xsd:schema xmlns:xsd=\"http://www.w3.org/2001/XMLSchema\"><xsd:element name=\"doc\" type=\"xsd:string\"/></xsd:schema>'",
	'CREATE TABLE dbo.XmlDocs (Id int PRIMARY KEY, Payload xml(dbo.DocSchema) NOT NULL); CREATE PRIMARY XML INDEX PX ON dbo.XmlDocs (Payload); CREATE XML INDEX SX ON dbo.XmlDocs (Payload) USING XML INDEX PX FOR PATH',
	// Rights on a computed column, a type of another schema, the rest.
	'CREATE USER wf_reader WITHOUT LOGIN', 'CREATE TABLE dbo.Perm (Id int PRIMARY KEY, a int, b AS (a * 2) PERSISTED)', 'DENY SELECT ON dbo.Perm (b) TO wf_reader',
	'CREATE SCHEMA sales', 'CREATE TYPE sales.Phone FROM varchar(20) NOT NULL', 'CREATE TABLE dbo.Udt (Id int PRIMARY KEY, p sales.Phone NOT NULL)',
	'CREATE TABLE dbo.Guids (Id uniqueidentifier ROWGUIDCOL NOT NULL, v int)',
	'CREATE PARTITION FUNCTION pfHard (int) AS RANGE RIGHT FOR VALUES (10)', 'CREATE PARTITION SCHEME psHard AS PARTITION pfHard ALL TO ([PRIMARY])', 'CREATE TABLE dbo.Part (Id int NOT NULL CONSTRAINT PK_Part PRIMARY KEY) ON psHard (Id)',
	// The ghost write: a trigger behind a trigger, a name in a variable, a branch, a synonym, a CATCH.
	'CREATE TABLE dbo.Customers (CustomerId int PRIMARY KEY, Status varchar(20)); CREATE TABLE dbo.CustomerOrders (OrderId int PRIMARY KEY, CustomerId int); CREATE TABLE dbo.OrderHistory (Id int IDENTITY, OrderId int); CREATE TABLE dbo.AuditTrail (Id int IDENTITY, OrderId int); CREATE TABLE dbo.Archive (Id int IDENTITY, CustomerId int, Status varchar(20)); CREATE TABLE dbo.DeletionLog (Id int IDENTITY, CustomerId int); CREATE SYNONYM dbo.ArchiveAlias FOR dbo.Archive',
	'CREATE TRIGGER dbo.trOrdersDelete ON dbo.CustomerOrders AFTER DELETE AS INSERT dbo.OrderHistory (OrderId) SELECT OrderId FROM deleted', 'CREATE TRIGGER dbo.trHistoryInsert ON dbo.OrderHistory AFTER INSERT AS INSERT dbo.AuditTrail (OrderId) SELECT OrderId FROM inserted', 'CREATE TRIGGER dbo.trArchiveUpdate ON dbo.Archive AFTER UPDATE AS IF UPDATE(Status) INSERT dbo.DeletionLog (CustomerId) SELECT CustomerId FROM inserted',
	'CREATE PROCEDURE dbo.ArchiveOne @c int AS INSERT dbo.ArchiveAlias (CustomerId) VALUES (@c)', 'CREATE PROCEDURE dbo.DeleteOrders @c int AS DELETE FROM dbo.CustomerOrders WHERE CustomerId = @c',
	"CREATE PROCEDURE dbo.Cleanup @c int AS BEGIN DECLARE @t sysname = 'OrderHistory'; DECLARE @s nvarchar(max); SET @s = N'DELETE FROM dbo.' + QUOTENAME(@t) + N' WHERE OrderId IN (SELECT OrderId FROM dbo.CustomerOrders WHERE CustomerId = @id);'; EXEC sp_executesql @s, N'@id int', @id = @c; IF EXISTS (SELECT 1 FROM dbo.Customers WHERE CustomerId = @c AND Status = 'BLOCKED') BEGIN EXEC dbo.ArchiveOne @c; END END",
	"CREATE PROCEDURE dbo.DeleteCustomer @c int AS BEGIN BEGIN TRY EXEC dbo.DeleteOrders @c; UPDATE dbo.Customers SET Status = 'DELETED' WHERE CustomerId = @c; EXEC dbo.Cleanup @c; END TRY BEGIN CATCH INSERT INTO dbo.DeletionLog VALUES (@c); THROW; END CATCH END",
	// Last: it fires on every ALTER TABLE from here.
	'CREATE TABLE dbo.DdlAudit (Id int IDENTITY PRIMARY KEY, EventType sysname NOT NULL)', 'CREATE TABLE dbo.Orders (Id int PRIMARY KEY, Status varchar(20))', proc('AlterOrders', 'ALTER TABLE dbo.Orders ADD z int;'),
	"CREATE TRIGGER TR_Audit ON DATABASE FOR ALTER_TABLE AS BEGIN SET NOCOUNT ON; INSERT INTO dbo.DdlAudit (EventType) VALUES (EVENTDATA().value('(/EVENT_INSTANCE/EventType)[1]', 'sysname')); END"
];

suite('live SQL Server: the hard cases', function () {
	this.timeout(120000);
	let manager;
	let pool;
	let index;
	let indexDir;
	let footprint;
	let dependencies;
	let handlers;
	const posts = [];

	const query = async text => {
		try {
			return (await pool.request().batch(text)).recordset || [];
		} catch (error) {
			throw new Error([...(error.precedingErrors || []), error].map(item => item.message).join(' | ') + '\n--- in:\n' + text);
		}
	};
	const drop = () => query(`USE master; IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END`);

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const config = JSON.parse(LIVE_CONFIG);
		pool = await new sql.ConnectionPool({ ...config, requestTimeout: 60000, pool: { min: 1, max: 1 } }).connect();
		await drop();
		await query(`CREATE DATABASE ${DB}`);
		await query(`USE ${DB}`);
		for (const text of SETUP) await query(text);
		manager = new ConnectionManager(liveStorage(config));
		await manager.connectWithSaved('live');
		const databaseService = new DatabaseService(manager);
		index = new IndexService(manager, databaseService);
		indexDir = path.join(os.tmpdir(), `sqlwayfarer-live-hard-${Date.now()}`);
		index._indexDir = indexDir;
		await index.forceReindex(DB);
		footprint = new WriteFootprintService(manager, index, databaseService);
		dependencies = new DependencyService();
		dependencies.setIndexService(index);
		dependencies.setConnectionManager(manager);
		dependencies.setDatabaseService(databaseService);
		handlers = new DataBrowserHandlers(message => posts.push(message), { connectionManager: manager });
	});
	suiteTeardown(async () => {
		if (index) await index.dispose();
		if (indexDir) await fs.rm(indexDir, { recursive: true, force: true }).catch(() => {});
		if (manager) await manager.dispose();
		if (pool) { try { await drop(); } finally { await pool.close(); } }
	});

	const footprints = {
		SendIt: ['AsyncTarget:write*'], GraphMatch: ['StockNode:read', 'TransferEdge:write'], UseSequence: ['SeqLedger:write'],
		DeleteParent: ['Child:write*', 'GrandChild:write*', 'GrandLog:write*', 'Parent:write'], InsertParent: ['Parent:write'], ChangePrice: ['Prices:write', 'PricesHistory:write*']
	};
	for (const [name, expected] of Object.entries(footprints)) {
		test(`the footprint of ${name}`, async () => {
			const result = await footprint.analyze(DB, `dbo.${name}`);
			assert.deepStrictEqual(result.tables.map(table => `${table.name}:${table.access}${table.viaTriggerOnly ? '*' : ''}`).sort(), expected);
			assert.deepStrictEqual([result.unresolved, result.parseIssues], [[], []]);
		});
	}

	test('the ghost write: every way in, and what is not on every run', async () => {
		const result = await footprint.analyze(DB, 'dbo.DeleteCustomer');
		assert.deepStrictEqual(result.tables.map(table => [table.name, table.access, table.conditional]), [
			['Archive', 'write', true], ['AuditTrail', 'write', false], ['CustomerOrders', 'write', false], ['Customers', 'write', false], ['DeletionLog', 'write', true], ['OrderHistory', 'write', false]
		]);
		assert.deepStrictEqual(result.triggersFired, ['dbo.trHistoryInsert', 'dbo.trOrdersDelete'], 'an INSERT does not fire the AFTER UPDATE of the archive');
		assert.deepStrictEqual(result.tables.find(table => table.name === 'OrderHistory').alsoVia, { table: 'dbo.CustomerOrders', trigger: 'dbo.trOrdersDelete' });
		assert.deepStrictEqual(result.dynamic, []);
	});

	test('a procedure that changes a table fires the trigger of the database', async () => {
		const audit = (await footprint.analyze(DB, 'dbo.AlterOrders')).tables.find(table => table.name === 'DdlAudit');
		assert.deepStrictEqual([audit.access, audit.viaTriggerFrom.trigger, audit.viaTriggerFrom.ddl], ['write', 'TR_Audit', true]);
	});

	test('used by: a sequence, its default, and the trigger of the database', async () => {
		const users = async name => (await dependencies.getDependencies(DB, name)).referencedBy.map(item => [item.referencing_object, item.referencing_object_type, item.via_default || null]);
		assert.deepStrictEqual(await users('dbo.seqNo'), [['dbo.UseSequence', 'Procedure', null], ['dbo.SeqLedger', 'Table', 'DF_SeqLedger_No']]);
		assert.deepStrictEqual(await users('dbo.DdlAudit'), [['TR_Audit', 'DDL trigger', null]]);
		assert.strictEqual((await dependencies.getDependencies(DB, 'dbo.UseSequence')).dependsOn.find(item => /seqNo/i.test(item.referenced_object)).referenced_object_type, 'Sequence');
		assert.ok((await index.getColumnUsage(DB, 'dbo.DdlAudit')).eventtype.some(item => item.ddl && item.write));
	});

	// Opens the table, applies `edit` to its columns, and answers the script or the refusal.
	const alter = async (name, edit) => {
		posts.length = 0;
		await handlers.handleDesignerLoad(DB, 'dbo', name, 1);
		const { original } = posts[0];
		assert.ok(original, JSON.stringify(posts[0]));
		posts.length = 0;
		await handlers.handleDesignerScript(DB, 'alter', {
			schema: 'dbo', name, indexes: [], foreignKeys: [], checks: [], dropIndexes: [], dropForeignKeys: [], dropChecks: [],
			columns: original.columns.map(column => ({
				...column, originalName: column.name, default: column.defaultValue || '', expression: column.computedDefinition || undefined,
				primaryKey: !!original.primaryKey && original.primaryKey.columns.includes(column.name), ...(edit[column.name] || {})
			}))
		}, 2);
		return posts[0];
	};
	// Runs it, and what `check` reads is what it was; the table read again has nothing to change.
	const keeps = async (name, edit, check) => {
		assert.match((await alter(name, {})).message, /no changes/);
		const before = await query(check);
		const answer = await alter(name, edit);
		assert.ok(answer.script, JSON.stringify(answer));
		for (const batch of splitBatches(answer.script)) if (batch.sql.trim()) await query(batch.sql);
		assert.deepStrictEqual(await query(check), before, answer.script);
		assert.match((await alter(name, {})).message, /no changes/);
		return answer.script;
	};
	const POLICY = 'SELECT p.name, p.is_enabled, sp.predicate_type_desc, sp.predicate_definition, sp.operation_desc FROM sys.security_policies p JOIN sys.security_predicates sp ON sp.object_id = p.object_id ORDER BY 3, 5';

	test('a column of a security policy changes its type, and the policy comes back', async () => {
		const script = await keeps("Odd ]T'x", { "Co'de": { args: '20' }, Guard: { type: 'nvarchar', args: '20' } }, POLICY);
		assert.match(script, /keeps the type of its parameters/);
	});

	test('a column of a security policy is renamed, not the function of the same name', async () => {
		const { script } = await alter("Odd ]T'x", { Guard: { name: 'Code2' } });
		for (const batch of splitBatches(script)) if (batch.sql.trim()) await query(batch.sql);
		assert.deepStrictEqual([...new Set((await query(POLICY)).map(row => row.predicate_definition))].sort(), ["([dbo].[Guard]([Co'de],[Code2]))", "([dbo].[Guard]([Code2],'Guard'))"]);
	});

	test('a typed xml column gives its indexes back', async () => {
		await keeps('XmlDocs', { Payload: { nullable: true } }, "SELECT i.name, i.type_desc, x.secondary_type_desc FROM sys.indexes i LEFT JOIN sys.xml_indexes x ON x.object_id = i.object_id AND x.index_id = i.index_id WHERE i.object_id = OBJECT_ID('dbo.XmlDocs') AND i.is_primary_key = 0 ORDER BY 1");
	});

	test('a table with a history changes with it', async () => {
		const script = await keeps('Prices', { Price: { args: '14,4' } }, "SELECT temporal_type_desc, OBJECT_NAME(history_table_id) AS history FROM sys.tables WHERE name = 'Prices'");
		assert.doesNotMatch(script, /SYSTEM_VERSIONING = OFF/, 'the server carries the change to the history');
		await keeps('Prices', { Sku: { type: 'nvarchar', args: '30' } }, "SELECT temporal_type_desc, OBJECT_NAME(history_table_id) AS history, (SELECT COUNT(*) FROM dbo.PricesHistory) AS n FROM sys.tables WHERE name = 'Prices'");
		assert.strictEqual((await query("SELECT COUNT(DISTINCT CONCAT(system_type_id, '/', max_length)) AS n FROM sys.columns WHERE name = 'Sku'"))[0].n, 1);
	});

	test('the rights on a computed column, a type of another schema and ROWGUIDCOL stay', async () => {
		await keeps('Perm', { a: { type: 'bigint' } }, "SELECT p.state_desc, p.permission_name, COL_NAME(p.major_id, p.minor_id) AS c FROM sys.database_permissions p WHERE p.class = 1 AND p.major_id = OBJECT_ID('dbo.Perm')");
		await keeps('Udt', { p: { nullable: true } }, "SELECT TYPE_NAME(user_type_id) AS t FROM sys.columns WHERE object_id = OBJECT_ID('dbo.Udt') AND name = 'p'");
		await keeps('Guids', { Id: { nullable: true } }, "SELECT is_rowguidcol FROM sys.columns WHERE object_id = OBJECT_ID('dbo.Guids') AND name = 'Id'");
	});

	test('what the server cannot do is refused before', async () => {
		assert.match((await alter('Part', { Id: { type: 'bigint' } })).message, /column of the partitions/);
		assert.match((await alter('Prices', { F: { args: '3' } })).message, /period/);
	});

	test('the script says which trigger it fires, and it does', async () => {
		await query('DELETE dbo.DdlAudit');
		const { script } = await alter('Orders', { Status: { args: '40' } });
		assert.match(script, /-- Fires TR_Audit, a DDL trigger of the database, which writes dbo\.DdlAudit/);
		for (const batch of splitBatches(script)) if (batch.sql.trim()) await query(batch.sql);
		assert.deepStrictEqual(await query('SELECT EventType FROM dbo.DdlAudit'), [{ EventType: 'ALTER_TABLE' }]);
	});
});
