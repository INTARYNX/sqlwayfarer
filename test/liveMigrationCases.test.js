const assert = require('assert');
const ConnectionManager = require('../database/ConnectionManager');
const { readSchemaModel } = require('../database/schemaCatalog');
const { diffModels } = require('../database/schemaDiff');
const { buildMigrationScript } = require('../database/migrationScript');
const { applyScript } = require('../database/migrationApply');
const { dropDatabase, runScript } = require('./support/schemaFixture');

// === Live: one small database per hard case of a migration ===
//
// Each case is the schema a database is in, the schema it has to reach, and what
// is looked at afterwards. The script of the comparison is applied to a database in the
// first state: it must run without an error, reach the second, and change
// nothing when it is run again. Opt-in through SQLWAYFARER_TEST_SQL.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const WORKERS = 6;

// Drops every object, again and again until what holds the others is gone.
const EMPTY_DATABASE = `
	SET NOCOUNT ON;
	DECLARE @round int = 0, @sql nvarchar(max) = N'';
	SELECT @sql = @sql + N'ALTER TABLE ' + QUOTENAME(OBJECT_SCHEMA_NAME(parent_object_id)) + N'.' + QUOTENAME(OBJECT_NAME(parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(name) + N';' FROM sys.foreign_keys;
	EXEC (@sql);
	WHILE @round < 8 AND (EXISTS (SELECT 1 FROM sys.objects WHERE is_ms_shipped = 0 AND parent_object_id = 0 AND type <> 'TT') OR EXISTS (SELECT 1 FROM sys.types WHERE is_user_defined = 1))
	BEGIN
		SELECT @sql = N'', @round = @round + 1;
		SELECT @sql = @sql + N'BEGIN TRY DROP ' + CASE RTRIM(type) WHEN 'U' THEN N'TABLE' WHEN 'V' THEN N'VIEW' WHEN 'P' THEN N'PROCEDURE' WHEN 'SO' THEN N'SEQUENCE' WHEN 'SN' THEN N'SYNONYM' ELSE N'FUNCTION' END + N' ' + QUOTENAME(SCHEMA_NAME(schema_id)) + N'.' + QUOTENAME(name) + N' END TRY BEGIN CATCH END CATCH;'
		FROM sys.objects WHERE is_ms_shipped = 0 AND parent_object_id = 0 AND type <> 'TT';
		SELECT @sql = @sql + N'BEGIN TRY DROP TYPE ' + QUOTENAME(SCHEMA_NAME(schema_id)) + N'.' + QUOTENAME(name) + N' END TRY BEGIN CATCH END CATCH;' FROM sys.types WHERE is_user_defined = 1;
		EXEC (@sql);
	END
	SET @sql = N'';
	SELECT @sql = @sql + N'DROP SCHEMA ' + QUOTENAME(name) + N';' FROM sys.schemas WHERE schema_id > 4 AND schema_id < 16384;
	EXEC (@sql);
	IF EXISTS (SELECT 1 FROM sys.objects WHERE is_ms_shipped = 0) THROW 50000, 'The database could not be emptied.', 1;`;

// { name, from, to, data (run on the first after its schema), check (a query of one row), expect, left (what stays different), skipped }
const CASES = [
	{
		name: 'a sequence whose START changed keeps its counter when it is already past it',
		from: 'CREATE SEQUENCE s AS int START WITH 1;\nGO\nDECLARE @i int = 0, @n int; WHILE @i < 1500 BEGIN SET @n = NEXT VALUE FOR s; SET @i += 1 END',
		to: 'CREATE SEQUENCE s AS int START WITH 1000;',
		left: ['sequence:dbo.s'],
		check: 'SELECT NEXT VALUE FOR dbo.s AS v', expect: { v: 1501 }
	},
	{
		name: 'a sequence whose START is ahead of its counter moves to it',
		from: 'CREATE SEQUENCE s AS int START WITH 1;', to: 'CREATE SEQUENCE s AS int START WITH 1000;',
		check: 'SELECT NEXT VALUE FOR dbo.s AS v', expect: { v: 1000 }
	},
	{
		name: 'a sequence of another type goes on after its last number',
		from: 'CREATE SEQUENCE s AS int START WITH 1;\nGO\nDECLARE @i int = 0, @n int; WHILE @i < 20 BEGIN SET @n = NEXT VALUE FOR s; SET @i += 1 END',
		to: 'CREATE SEQUENCE s AS bigint START WITH 1;',
		left: ['sequence:dbo.s'],
		check: 'SELECT CONVERT(int, NEXT VALUE FOR dbo.s) AS v', expect: { v: 21 }
	},
	{
		name: 'a sequence that counts down does not go back up',
		from: 'CREATE SEQUENCE s AS int START WITH -1 INCREMENT BY -1;\nGO\nDECLARE @i int = 0, @n int; WHILE @i < 20 BEGIN SET @n = NEXT VALUE FOR s; SET @i += 1 END',
		to: 'CREATE SEQUENCE s AS int START WITH -10 INCREMENT BY -1;',
		left: ['sequence:dbo.s'],
		check: 'SELECT NEXT VALUE FOR dbo.s AS v', expect: { v: -21 }
	},
	{
		name: 'modules renamed by sp_rename are created under the name they have, and leave the others alone',
		from: 'CREATE PROC Price AS SELECT 1 AS v;\nGO\nCREATE TABLE T(a int);\nGO\nCREATE TRIGGER tr ON T AFTER INSERT AS RETURN',
		to: "CREATE PROC Price AS SELECT 1 AS v;\nGO\nEXEC sp_rename 'Price', 'Price_OLD';\nGO\nCREATE PROC Price AS SELECT 2 AS v;\nGO\nCREATE TABLE T(a int);\nGO\nCREATE TABLE T2(a int);\nGO\nCREATE TRIGGER tr2 ON T2 AFTER INSERT AS RETURN;\nGO\nEXEC sp_rename 'T2', 'T3';\nGO\nCREATE TRIGGER tr ON T AFTER INSERT AS RETURN",
		check: "SELECT CASE WHEN OBJECT_DEFINITION(OBJECT_ID('Price')) LIKE '%SELECT 2%' THEN 2 END AS price, CASE WHEN OBJECT_DEFINITION(OBJECT_ID('Price_OLD')) LIKE '%SELECT 1%' THEN 1 END AS old", expect: { price: 2, old: 1 }
	},
	{
		name: 'two tables that go, one pointing to the other',
		from: 'CREATE TABLE A(id int primary key, b int);CREATE TABLE B(id int primary key, a int references A(id));ALTER TABLE A ADD CONSTRAINT FK_AB FOREIGN KEY (b) REFERENCES B(id)',
		to: ''
	},
	{
		name: 'a check that calls a new function',
		from: 'CREATE TABLE T(a int)',
		to: 'CREATE FUNCTION f(@x int) RETURNS bit AS BEGIN RETURN 1 END\nGO\nCREATE TABLE T(a int, constraint ck check(dbo.f(a)=1))'
	},
	{
		name: 'a new table whose computed column and default call new functions',
		from: '',
		to: 'CREATE FUNCTION g(@x int) RETURNS int AS BEGIN RETURN @x END\nGO\nCREATE FUNCTION f(@x int) RETURNS int AS BEGIN RETURN dbo.g(@x) END\nGO\nCREATE TABLE T(a int, b as dbo.f(a), c int NOT NULL CONSTRAINT df DEFAULT (dbo.g(1)))'
	},
	{
		name: 'a computed column that calls a function which reads another new table',
		from: '',
		to: 'CREATE TABLE R(v int)\nGO\nCREATE FUNCTION f(@x int) RETURNS int AS BEGIN RETURN (SELECT MAX(v) FROM dbo.R) END\nGO\nCREATE TABLE T(a int, b as dbo.f(a), c int NOT NULL CONSTRAINT df DEFAULT (dbo.f(1)))'
	},
	{
		name: 'a function that is altered while a check, a computed column and a default call it',
		from: 'CREATE FUNCTION f(@x int) RETURNS int AS BEGIN RETURN @x END\nGO\nCREATE TABLE T(a int, b as dbo.f(a), c int NOT NULL CONSTRAINT df DEFAULT (dbo.f(1)), CONSTRAINT ck CHECK (dbo.f(a) > 0));INSERT T(a) VALUES (5)',
		to: 'CREATE FUNCTION f(@x int) RETURNS int AS BEGIN RETURN @x * 2 END\nGO\nCREATE TABLE T(a int, b as dbo.f(a), c int NOT NULL CONSTRAINT df DEFAULT (dbo.f(1)), CONSTRAINT ck CHECK (dbo.f(a) > 0))',
		check: 'SELECT b, c FROM T',
		expect: { b: 10, c: 1 }
	},
	{
		name: 'a type change under a computed column with its own index',
		from: 'CREATE TABLE T(a int, b as (a+1) PERSISTED);CREATE INDEX i ON T(b);CREATE INDEX i2 ON T(a) INCLUDE (b)',
		to: 'CREATE TABLE T(a bigint, b as (a+1) PERSISTED);CREATE INDEX i ON T(b);CREATE INDEX i2 ON T(a) INCLUDE (b)'
	},
	{
		name: 'a computed column whose expression changes',
		from: 'CREATE TABLE T(a int, b as (a+1));CREATE INDEX i ON T(b)',
		to: 'CREATE TABLE T(a int, b as (a*2));CREATE INDEX i ON T(b)'
	},
	{
		name: 'a wider column under a check',
		from: 'CREATE TABLE T(a varchar(5), constraint ck check(a<>\'\'))',
		to: 'CREATE TABLE T(a varchar(9), constraint ck check(a<>\'\'))'
	},
	{
		name: 'a type change under a check, with one that is disabled',
		from: 'CREATE TABLE T(a int, constraint ck check(a>0), constraint ck2 check(a>100));ALTER TABLE T NOCHECK CONSTRAINT ck2;INSERT T VALUES (5)',
		to: 'CREATE TABLE T(a bigint, constraint ck check(a>0), constraint ck2 check(a>100));ALTER TABLE T NOCHECK CONSTRAINT ck2'
	},
	{
		name: 'the key of a table that others point to',
		from: 'CREATE TABLE A(id int not null constraint pa primary key);CREATE TABLE B(a int constraint fb references A(id));INSERT A VALUES (1);INSERT B VALUES (1)',
		to: 'CREATE TABLE A(id bigint not null constraint pa primary key);CREATE TABLE B(a bigint constraint fb references A(id))',
		check: 'SELECT COUNT(*) AS n FROM A JOIN B ON B.a = A.id',
		expect: { n: 1 }
	},
	{
		name: 'NULL to NOT NULL under a default',
		from: 'CREATE TABLE T(a int null constraint d default 0)',
		to: 'CREATE TABLE T(a int not null constraint d default 0)'
	},
	{
		name: 'a type change under a statistic, which comes back',
		from: 'CREATE TABLE T(a int, b int);CREATE STATISTICS s ON T(a, b) WHERE a > 0',
		to: 'CREATE TABLE T(a bigint, b int);CREATE STATISTICS s ON T(a, b)',
		check: 'SELECT COUNT(*) AS n FROM sys.stats WHERE name = \'s\' AND has_filter = 1',
		expect: { n: 1 }
	},
	{
		name: 'a type change under a chain of bound views with an index',
		from: 'CREATE TABLE T(a int not null, b int)\nGO\nCREATE VIEW v WITH SCHEMABINDING AS SELECT a FROM dbo.T\nGO\nCREATE UNIQUE CLUSTERED INDEX i ON v(a)\nGO\nCREATE VIEW v2 WITH SCHEMABINDING AS SELECT a FROM dbo.v\nGO\nCREATE FUNCTION f() RETURNS TABLE WITH SCHEMABINDING AS RETURN SELECT a FROM dbo.v2',
		to: 'CREATE TABLE T(a bigint not null, b int)\nGO\nCREATE VIEW v WITH SCHEMABINDING AS SELECT a FROM dbo.T\nGO\nCREATE UNIQUE CLUSTERED INDEX i ON v(a)\nGO\nCREATE VIEW v2 WITH SCHEMABINDING AS SELECT a FROM dbo.v\nGO\nCREATE FUNCTION f() RETURNS TABLE WITH SCHEMABINDING AS RETURN SELECT a FROM dbo.v2'
	},
	{
		name: 'a column that goes with the computed column made of it',
		from: 'CREATE TABLE T(a int, z int, b as (z+1))',
		to: 'CREATE TABLE T(a int)'
	},
	{
		name: 'the same, the computed column named last',
		from: 'CREATE TABLE T(a int, z int, y as (z+1))',
		to: 'CREATE TABLE T(a int)'
	},
	{
		name: 'a column that goes with its statistic',
		from: 'CREATE TABLE T(a int, z int);CREATE STATISTICS s ON T(z)',
		to: 'CREATE TABLE T(a int)'
	},
	{
		name: 'the clustered index moves from the key to another',
		from: 'CREATE TABLE T(a int not null constraint p primary key clustered, b int);CREATE INDEX i ON T(b)',
		to: 'CREATE TABLE T(a int not null constraint p primary key nonclustered, b int);CREATE CLUSTERED INDEX i ON T(b)'
	},
	{
		name: 'a foreign key to a new unique constraint',
		from: 'CREATE TABLE A(a int not null);CREATE TABLE B(a int)',
		to: 'CREATE TABLE A(a int not null constraint u unique);CREATE TABLE B(a int constraint f references A(a))'
	},
	{
		name: 'a unique index that a foreign key relies on',
		from: 'CREATE TABLE A(a int not null);CREATE UNIQUE INDEX i ON A(a);CREATE TABLE B(a int constraint f references A(a))',
		to: 'CREATE TABLE A(a int not null, c int);CREATE UNIQUE INDEX i ON A(a) INCLUDE(c);CREATE TABLE B(a int constraint f references A(a))'
	},
	{
		name: 'an alias type in use is left out, and said',
		from: 'CREATE TYPE ty FROM varchar(5)\nGO\nCREATE TABLE T(a ty)',
		to: 'CREATE TYPE ty FROM varchar(9)\nGO\nCREATE TABLE T(a ty)',
		left: ['userType:dbo.ty'],
		skipped: ['alterUserType']
	},
	{
		name: 'a table type that procedures use',
		from: 'CREATE TYPE ty AS TABLE(a int)\nGO\nCREATE PROC p @x ty readonly AS SELECT COUNT(*) b FROM @x\nGO\nCREATE PROC p2 AS DECLARE @t ty; INSERT @t VALUES (1); EXEC p @t',
		to: 'CREATE TYPE ty AS TABLE(a bigint NOT NULL PRIMARY KEY, b int DEFAULT 3 CHECK (b > 0), c AS (a + 1))\nGO\nCREATE PROC p @x ty readonly AS SELECT COUNT(*) b FROM @x\nGO\nCREATE PROC p2 AS DECLARE @t ty; INSERT @t (a) VALUES (1); EXEC p @t',
		check: 'EXEC p2',
		expect: { b: 1 }
	},
	{
		name: 'a scalar function that becomes a table',
		from: 'CREATE FUNCTION f() RETURNS int AS BEGIN RETURN 1 END',
		to: 'CREATE FUNCTION f() RETURNS TABLE AS RETURN SELECT 1 a'
	},
	{
		name: 'a view that becomes a table',
		from: 'CREATE VIEW x AS SELECT 1 a',
		to: 'CREATE TABLE x(a int)'
	},
	{
		name: 'a table that becomes a view',
		from: 'CREATE TABLE x(a int);CREATE TABLE y(a int primary key);ALTER TABLE x ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES y(a)',
		to: 'CREATE TABLE y(a int primary key)\nGO\nCREATE VIEW x AS SELECT 1 a'
	},
	{
		name: 'a procedure that becomes a function',
		from: 'CREATE PROC x AS SELECT 1 a',
		to: 'CREATE FUNCTION x() RETURNS int AS BEGIN RETURN 1 END'
	},
	{
		name: 'a table that becomes a synonym',
		from: 'CREATE TABLE x(a int);CREATE TABLE y(a int)',
		to: 'CREATE TABLE y(a int);CREATE SYNONYM x FOR dbo.y'
	},
	{
		name: 'a computed column that becomes a plain one is left out, and said',
		from: 'CREATE TABLE T(a int, b as (a+1))',
		to: 'CREATE TABLE T(a int, b int)',
		left: ['table:dbo.T'],
		skipped: ['alterColumn']
	},
	{
		name: 'a table that moves to another schema',
		from: 'CREATE SCHEMA s\nGO\nCREATE TABLE s.T(a int constraint pk primary key)',
		to: 'CREATE TABLE T(a int constraint pk primary key)'
	},
	{
		name: 'text to varchar(max)',
		from: 'CREATE TABLE T(a text)',
		to: 'CREATE TABLE T(a varchar(max))'
	},
	{
		name: 'another collation, under a new index',
		from: 'CREATE TABLE T(a varchar(5) collate French_CI_AS)',
		to: 'CREATE TABLE T(a varchar(5) collate French_BIN);CREATE INDEX i ON T(a)'
	},
	{
		name: 'a default that is renamed',
		from: 'CREATE TABLE T(a int constraint d1 default 0)',
		to: 'CREATE TABLE T(a int constraint d2 default 0)'
	},
	{
		name: 'a key that is renamed while a foreign key relies on it',
		from: 'CREATE TABLE A(id int not null constraint p1 primary key);CREATE TABLE B(a int constraint fb references A(id))',
		to: 'CREATE TABLE A(id int not null constraint p2 primary key);CREATE TABLE B(a int constraint fb references A(id))'
	},
	{
		name: 'an indexed view that changes keeps its indexes',
		from: 'CREATE TABLE T(a int not null, b int not null)\nGO\nCREATE VIEW v WITH SCHEMABINDING AS SELECT a, b FROM dbo.T\nGO\nCREATE UNIQUE CLUSTERED INDEX i ON v(a)\nGO\nCREATE INDEX i2 ON v(b)',
		to: 'CREATE TABLE T(a int not null, b int not null)\nGO\nCREATE VIEW v WITH SCHEMABINDING AS SELECT a, b FROM dbo.T WHERE a>0\nGO\nCREATE UNIQUE CLUSTERED INDEX i ON v(a)\nGO\nCREATE INDEX i2 ON v(b)',
		check: 'SELECT COUNT(*) AS n FROM sys.indexes WHERE object_id = OBJECT_ID(\'v\')',
		expect: { n: 2 }
	},
	{
		name: 'only the indexes of a view change',
		from: 'CREATE TABLE T(a int not null, b int not null)\nGO\nCREATE VIEW v WITH SCHEMABINDING AS SELECT a, b FROM dbo.T\nGO\nCREATE UNIQUE CLUSTERED INDEX i ON v(a)\nGO\nCREATE INDEX i2 ON v(b)',
		to: 'CREATE TABLE T(a int not null, b int not null)\nGO\nCREATE VIEW v WITH SCHEMABINDING AS SELECT a, b FROM dbo.T\nGO\nCREATE UNIQUE CLUSTERED INDEX i ON v(a, b)\nGO\nCREATE INDEX i3 ON v(b)'
	},
	{
		name: 'a trigger on a new table',
		from: '',
		to: 'CREATE TABLE T(a int)\nGO\nCREATE TRIGGER tr ON T AFTER INSERT AS SELECT 1 b'
	},
	{
		name: 'a trigger that goes with its table',
		from: 'CREATE TABLE T(a int)\nGO\nCREATE TRIGGER tr ON T AFTER INSERT AS SELECT 1 b',
		to: ''
	},
	{
		name: 'a sequence of another type that a default uses',
		from: 'CREATE SEQUENCE s AS int START WITH 1\nGO\nCREATE TABLE T(a int NOT NULL CONSTRAINT d DEFAULT (NEXT VALUE FOR dbo.s), b int);INSERT T(b) VALUES (1),(2)',
		to: 'CREATE SEQUENCE s AS bigint START WITH 1\nGO\nCREATE TABLE T(a int NOT NULL CONSTRAINT d DEFAULT (NEXT VALUE FOR dbo.s), b int)',
		left: ['sequence:dbo.s'],
		check: 'INSERT dbo.T (b) OUTPUT inserted.a VALUES (3)',
		expect: { a: 3 }
	},
	{
		name: 'the options of indexes, columns and constraints',
		from: 'CREATE TABLE T(a int not null, b int null, c uniqueidentifier not null)\nGO\nCREATE UNIQUE INDEX i ON T(a)',
		to: 'CREATE TABLE T(a int not null, b int sparse null, c uniqueidentifier rowguidcol not null)\nGO\nCREATE UNIQUE INDEX i ON T(a) WITH (IGNORE_DUP_KEY = ON, FILLFACTOR = 80)\nGO\nCREATE TABLE U(a int identity(1,1) not for replication not null, b int sparse null, constraint p primary key (a) with (ignore_dup_key = on), constraint ck check not for replication (b > 0))',
		check: 'SELECT COUNT(*) AS n FROM sys.indexes WHERE ignore_dup_key = 1',
		expect: { n: 2 }
	},
	{
		name: 'only the default parentheses differ: nothing to do',
		from: 'CREATE TABLE T(a int, b as 0);ALTER TABLE T ADD CONSTRAINT d DEFAULT 1 FOR a',
		to: 'CREATE TABLE T(a int, b as (0));ALTER TABLE T ADD CONSTRAINT d DEFAULT (1) FOR a'
	}
];

suite('live SQL Server: the hard cases of a migration', function () {
	this.timeout(300000);
	let manager;
	const results = new Map();
	const databases = Array.from({ length: WORKERS }, (_, i) => [`WayfarerMigCase${i}A`, `WayfarerMigCase${i}B`]);

	// Emptied rather than made again: creating a database is what takes the time.
	async function fresh(database, script) {
		await manager.executeQueryInDatabase(database, EMPTY_DATABASE);
		if (script) await runScript(manager, database, script);
	}

	async function play({ from, to, data, check }, [target, wanted]) {
		await Promise.all([fresh(target, from), fresh(wanted, to)]);
		if (data) await runScript(manager, target, data);
		const [before, after] = [await readSchemaModel(manager, target), await readSchemaModel(manager, wanted)];
		const diff = diffModels(before, after);
		const built = buildMigrationScript(diff, { allowDestructive: true, models: { reference: before, current: after } });
		const run = await applyScript(manager, target, built.script);
		const reached = await readSchemaModel(manager, target);
		const again = await applyScript(manager, target, built.script);
		return {
			script: built.script, warnings: built.warnings, skipped: built.skipped.map(s => s.op),
			errors: run.errors.map(e => e.message), left: diffModels(reached, after).changes.map(c => `${c.kind}:${c.name}`),
			errorsAgain: again.errors.map(e => e.message), stable: diffModels(reached, await readSchemaModel(manager, target)).identical,
			row: check ? (await manager.executeQueryInDatabase(target, check)).recordset[0] : null
		};
	}

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		manager = new ConnectionManager({
			getConnection: () => ({ name: 'live', server: live.server, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
			getConnectionPassword: async () => live.password
		});
		await manager.connectWithSaved('live');
		const wanted = process.env.MIGRATION_CASE ? CASES.filter(c => c.name.includes(process.env.MIGRATION_CASE)) : CASES;
		const waiting = [...wanted];
		for (const db of databases.flat()) { await dropDatabase(manager, db); await manager.executeQuery(`CREATE DATABASE [${db}]`); }
		await Promise.all(databases.map(async pair => {
			while (waiting.length > 0) {
				const next = waiting.shift();
				results.set(next.name, await play(next, pair).catch(error => ({ failed: error })));
			}
		}));
	});
	suiteTeardown(async () => {
		if (!manager) return;
		for (const db of databases.flat()) { try { await dropDatabase(manager, db); } catch { /* ignore */ } }
		await manager.dispose();
	});

	for (const item of CASES) {
		test(item.name, function () {
			const result = results.get(item.name);
			if (!result) return this.skip();
			if (result.failed) throw result.failed;
			const said = `\n${result.script}`;
			assert.deepStrictEqual(result.errors, [], said);
			assert.deepStrictEqual(result.errorsAgain, [], `run again${said}`);
			assert.deepStrictEqual(result.left, item.left || [], said);
			assert.strictEqual(result.stable, true, `the second run changed something${said}`);
			assert.deepStrictEqual(result.skipped, item.skipped || [], said);
			if (item.expect) for (const [key, value] of Object.entries(item.expect)) assert.strictEqual(result.row[key], value, `${key}${said}`);
			if (item.warns) assert.ok(result.warnings.some(w => item.warns.test(w)), result.warnings.join('\n'));
		});
	}
});
