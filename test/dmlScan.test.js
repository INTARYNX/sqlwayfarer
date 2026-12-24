const assert = require('assert');
const QueryRiskAnalyzer = require('../database/QueryRiskAnalyzer');
const { splitBatches } = require('../database/sqlBatches');
const { dmlStatements } = require('../database/dmlScan');

// What is said before a query runs: the UPDATE and DELETE that touch every row. A script of an old
// application has no semicolon, and one of them is easily hidden between two statements.
suite('UPDATE and DELETE of a script', () => {
	const analyzer = new QueryRiskAnalyzer();
	const risks = sql => analyzer.analyze(sql);

	test('without semicolons, each statement ends where the next one begins', () => {
		assert.deepStrictEqual(risks('SET NOCOUNT ON UPDATE dbo.A SET x = 1 SELECT * FROM dbo.B WHERE id = 1'), ['UPDATE without WHERE on dbo.A']);
		assert.deepStrictEqual(risks('IF @a = 1 DELETE dbo.A ELSE DELETE dbo.B WHERE id = 1'), ['DELETE without WHERE on dbo.A']);
		assert.deepStrictEqual(risks('DELETE dbo.A\nGO\nSELECT 1 FROM dbo.B WHERE id = 1'), ['DELETE without WHERE on dbo.A']);
		assert.deepStrictEqual(risks('CREATE TRIGGER t ON dbo.A FOR INSERT, UPDATE AS UPDATE p SET a = i.a FROM dbo.P p JOIN inserted i ON i.id = p.id'), ['UPDATE without WHERE on dbo.P']);
	});

	test('a value or a text before the verb does not hide it', () => {
		for (const before of ['WHERE id = 2', "WHERE name = 'x'", "EXEC dbo.p 1, 'x'", "EXEC dbo.p @a = N'x'", 'PRINT 1']) {
			assert.deepStrictEqual(risks(`SELECT 1 FROM dbo.B ${before} DELETE dbo.A`), ['DELETE without WHERE on dbo.A'], before);
		}
	});

	test('a WHERE counts when it is the one of the statement', () => {
		assert.deepStrictEqual(risks('UPDATE dbo.A SET x = (SELECT MAX(y) FROM dbo.B WHERE id = 1)'), ['UPDATE without WHERE on dbo.A']);
		assert.deepStrictEqual(risks('UPDATE dbo.A SET x = CASE WHEN y = 1 THEN 2 ELSE 3 END, z = 1 WHERE id = 1'), []);
		assert.deepStrictEqual(risks('DELETE TOP (10) FROM dbo.A OUTPUT deleted.id INTO @t WHERE id > 1'), []);
		assert.deepStrictEqual(risks('DELETE FROM dbo.fw_A(@p) WHERE id = 1'), []);
		assert.deepStrictEqual(risks('WITH c AS (SELECT 1 a FROM dbo.B WHERE b = 1) DELETE FROM dbo.A'), ['DELETE without WHERE on dbo.A']);
		assert.deepStrictEqual(risks('UPDATE a SET x = 1 FROM dbo.A a INNER MERGE JOIN dbo.B b ON b.id = a.id WHERE b.k = 1'), []);
		assert.deepStrictEqual(risks('DECLARE c CURSOR FOR SELECT 1 FETCH NEXT FROM c UPDATE dbo.A SET x = 1 WHERE CURRENT OF c'), []);
		assert.deepStrictEqual(risks('SELECT 1 UPDATE dbo.A SET x = 1 WHERE 1 = 1 SELECT 2'), ['UPDATE with an always-true WHERE']);
	});

	test('the table is named, whatever its alias, and a temporary one is not a risk', () => {
		assert.deepStrictEqual(risks('DELETE t FROM dbo.Task AS t (NOLOCK)'), ['DELETE without WHERE on dbo.Task']);
		assert.deepStrictEqual(risks('UPDATE [my t] SET a = 1 FROM [dbo].[My Task] [my t]'), ['UPDATE without WHERE on [dbo].[My Task]']);
		for (const sql of ['UPDATE c SET a = 1 FROM #w c JOIN dbo.T t ON t.id = c.id', 'DELETE #w', 'UPDATE @t SET a = 1', 'UPDATE x SET a = 1 FROM @t AS x']) assert.deepStrictEqual(risks(sql), [], sql);
	});

	test('what only looks like a statement is not one', () => {
		for (const sql of [
			'ALTER TABLE dbo.C ADD CONSTRAINT f FOREIGN KEY (p) REFERENCES dbo.P ON DELETE CASCADE ON UPDATE SET NULL', 'GRANT DELETE ON dbo.A TO u', 'UPDATE STATISTICS dbo.A',
			'CREATE TRIGGER t ON dbo.A AFTER UPDATE, DELETE AS IF UPDATE(x) SELECT 1', 'SELECT t.[update], t.delete_date FROM dbo.A t', "SELECT 'DELETE dbo.A' -- UPDATE dbo.A SET x = 1"
		]) assert.deepStrictEqual(risks(sql), [], sql);
	});

	test('a comment in a comment does not end it: nothing in it runs', () => {
		const sql = '/* a /* b */ DELETE dbo.A\nGO\nDROP TABLE dbo.B\nGO */\nSELECT 1';
		assert.deepStrictEqual(risks(sql), []);
		assert.deepStrictEqual(splitBatches(sql).map(batch => batch.sql), [sql]);
		assert.deepStrictEqual(risks('/* a */ DELETE dbo.A /* never closed /* '), ['DELETE without WHERE on dbo.A']);
	});

	test('a script of a megabyte is read at once', () => {
		const text = 'UPDATE dbo.A SET x = 1 WHERE id = 1 INSERT dbo.B (a) SELECT a FROM dbo.C WHERE id = 2\n'.repeat(12000) + 'DELETE dbo.A';
		const start = Date.now();
		assert.deepStrictEqual(risks(text), ['DELETE without WHERE on dbo.A']);
		assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
		assert.strictEqual(dmlStatements('').length, 0);
	});
});
