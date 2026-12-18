const assert = require('assert');
const { schemaChangeScope } = require('../database/schemaChange');

const changesSchema = sql => schemaChangeScope(sql) !== null;

suite('schemaChange: statements that change the objects of a database', () => {
	test('reads and writes do not change the schema', () => {
		assert.strictEqual(changesSchema('SELECT 1'), false);
		assert.strictEqual(changesSchema('SELECT * FROM dbo.People WHERE Name LIKE N\'A%\''), false);
		assert.strictEqual(changesSchema('INSERT INTO t VALUES (1); UPDATE t SET x = 2; DELETE FROM t WHERE x = 2'), false);
		assert.strictEqual(changesSchema('TRUNCATE TABLE dbo.T'), false);
		assert.strictEqual(changesSchema('EXEC dbo.SomeProcedure'), false);
		assert.strictEqual(changesSchema(''), false);
		assert.strictEqual(changesSchema(null), false);
	});

	test('creating, altering and dropping objects counts as a schema change', () => {
		assert.strictEqual(changesSchema('CREATE TABLE dbo.T (Id int);'), true);
		assert.strictEqual(changesSchema('CREATE UNIQUE INDEX IX_T ON dbo.T (Id)'), true);
		assert.strictEqual(changesSchema('ALTER TABLE dbo.T ADD C int'), true);
		assert.strictEqual(changesSchema('ALTER PROCEDURE dbo.P AS SELECT 1'), true);
		assert.strictEqual(changesSchema('CREATE OR ALTER VIEW dbo.V AS SELECT 1'), true);
		assert.strictEqual(changesSchema('DROP VIEW dbo.V'), true);
		assert.strictEqual(changesSchema('DROP TABLE IF EXISTS dbo.T'), true);
		assert.strictEqual(changesSchema('CREATE DATABASE [Archive]'), true);
		assert.strictEqual(changesSchema('EXEC sp_rename \'dbo.Old\', \'New\''), true);
		assert.strictEqual(changesSchema('SELECT * INTO dbo.Copy FROM dbo.T'), true);
	});

	test('temporary tables, comments and strings do not count', () => {
		assert.strictEqual(changesSchema('SELECT * INTO #tmp FROM dbo.T'), false);
		assert.strictEqual(changesSchema('SELECT * INTO @t FROM dbo.T'), false);
		assert.strictEqual(changesSchema('-- CREATE TABLE dbo.T (Id int)\nSELECT 1'), false);
		assert.strictEqual(changesSchema('SELECT \'CREATE TABLE dbo.T (Id int)\''), false);
		assert.strictEqual(changesSchema('SELECT [create table] FROM dbo.T'), false);
	});

	test('DDL inside a dynamic statement literal is found', () => {
		assert.strictEqual(changesSchema("EXEC('CREATE TABLE dbo.T (Id int)')"), true);
		assert.strictEqual(changesSchema("EXEC sp_executesql N'ALTER TABLE dbo.T ADD c int'"), true);
		assert.strictEqual(changesSchema("EXEC('SELECT 1')"), false);
	});
});

suite('schemaChange: temporary objects and INSERT INTO', () => {
	test('a statement on a temporary object changes nothing listed', () => {
		for (const sql of [
			'CREATE TABLE #t (id int)',
			'CREATE TABLE ##shared (id int)',
			'CREATE TABLE [#t] (id int)',
			'CREATE TABLE tempdb..#t (id int)',
			'DROP TABLE IF EXISTS #a, #b',
			'ALTER TABLE #t ADD c int',
			'CREATE INDEX IX_t ON #t (id)',
			'CREATE UNIQUE CLUSTERED INDEX [IX t] ON [#t] (id)',
			'CREATE PROCEDURE #p AS SELECT 1',
			'SELECT * INTO [#copy] FROM dbo.T'
		]) assert.strictEqual(changesSchema(sql), false, sql);
	});

	test('a list that also drops a real table counts', () => {
		assert.strictEqual(changesSchema('DROP TABLE #a, dbo.B'), true);
		assert.strictEqual(changesSchema('CREATE TABLE #t (id int); CREATE TABLE dbo.T (id int)'), true);
	});

	test('the INTO of another statement is not the one of a SELECT', () => {
		assert.strictEqual(changesSchema('SELECT @x = 1 INSERT INTO dbo.Log VALUES (@x)'), false);
		assert.strictEqual(changesSchema('SELECT @x = 1\nMERGE INTO dbo.T AS t USING dbo.S AS s ON t.id = s.id WHEN MATCHED THEN DELETE;'), false);
		assert.strictEqual(changesSchema('UPDATE t SET x = (SELECT 1) OUTPUT inserted.x INTO dbo.Audit'), false);
		assert.strictEqual(changesSchema('SELECT CASE WHEN a = 1 THEN 2 END AS b INTO dbo.Copy FROM dbo.T'), true);
		assert.strictEqual(changesSchema('SELECT [set], [values] INTO [dbo].[Copy] FROM dbo.T'), true);
	});
});

suite('schemaChange: which objects may have changed', () => {
	test('objects of the database the query runs on', () => {
		assert.strictEqual(schemaChangeScope('CREATE TABLE dbo.T (id int)'), 'database');
		assert.strictEqual(schemaChangeScope('DROP VIEW [dbo].[V]'), 'database');
		assert.strictEqual(schemaChangeScope('SELECT 1'), null);
		assert.strictEqual(schemaChangeScope('USE Other; SELECT 1'), null);
	});

	test('databases, and objects of another database', () => {
		for (const sql of [
			'CREATE DATABASE Archive',
			'DROP DATABASE [Archive]',
			'USE Other; CREATE TABLE dbo.T (id int)',
			'USE [Other]\nGO\nDROP VIEW dbo.V',
			'ALTER TABLE Other.dbo.T ADD c int',
			'DROP TABLE [Other]..[T]',
			'SELECT * INTO Other.dbo.Copy FROM dbo.T',
			"EXEC('USE Other; CREATE TABLE dbo.T (id int)')"
		]) assert.strictEqual(schemaChangeScope(sql), 'instance', sql);
	});
});
