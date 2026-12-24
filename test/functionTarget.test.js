const assert = require('assert');
const BabelfishSqlParser = require('../database/BabelfishSqlParser');
const { readableTargets } = require('../database/functionTarget');

// The code of an old application: hints without WITH, writes through an inline function, procedures
// called by a name in a variable.
suite('Legacy syntax read by the analysis', () => {
	const parser = new BabelfishSqlParser();
	parser.setEnabled(true);
	const analyze = sql => {
		const { columns, writeOps, errors, dynamicUnread } = parser.analyzeDefinition(sql);
		assert.deepStrictEqual(errors, [], sql);
		return { columns: Object.fromEntries(Object.entries(columns).map(([table, cols]) => [table, Object.keys(cols).sort().join()])), writeOps, dynamicUnread };
	};

	test('a hint after an alias is not part of the alias', () => {
		for (const hint of ['(NOLOCK)', 'WITH (NOLOCK)', '(HOLDLOCK)']) {
			assert.deepStrictEqual(analyze(`SELECT x.b FROM dbo.W x ${hint} JOIN dbo.Z AS z ${hint} ON z.k = x.k`).columns, { 'dbo.w': 'b,k', 'dbo.z': 'k' }, hint);
		}
		assert.deepStrictEqual(analyze('UPDATE x SET c = 1 FROM dbo.W x (ROWLOCK)').writeOps, { 'dbo.w': ['update'] });
		assert.deepStrictEqual(parser.analyzeJoins('SELECT 1 FROM dbo.W x (NOLOCK) JOIN dbo.Z z (NOLOCK) ON z.k = x.k').joins.map(join => join.columns), parser.analyzeJoins('SELECT 1 FROM dbo.W x JOIN dbo.Z z ON z.k = x.k').joins.map(join => join.columns));
	});

	test('a write through an inline function with arguments is a write, and the code after it is read', () => {
		assert.deepStrictEqual(analyze('UPDATE dbo.fw(@p, (SELECT 1)) SET c = 1 WHERE k = 2; DELETE dbo.T WHERE i = 1').writeOps, { 'dbo.fw': ['update'], 'dbo.t': ['delete'] });
		assert.deepStrictEqual(analyze('DELETE FROM dbo.fw(@p) WHERE k = 2').writeOps, { 'dbo.fw': ['delete'] });
		assert.deepStrictEqual(analyze('INSERT INTO dbo.fw(1) (a, b) VALUES (1, 2)').columns, { 'dbo.fw': 'a,b' });
		assert.deepStrictEqual(analyze('MERGE dbo.fw(1) t USING dbo.S s ON t.a = s.a WHEN MATCHED THEN UPDATE SET t.b = s.b;').writeOps, { 'dbo.fw': ['update'] });
		assert.deepStrictEqual(parser.analyzeRisks('DELETE FROM dbo.fw(@p) WHERE k = 2'), []);
		assert.deepStrictEqual(parser.analyzeRisks('DELETE FROM dbo.fw(@p)').map(risk => risk.table), ['dbo.fw']);
	});

	test('the arguments are the only thing taken out, at the same length', () => {
		assert.strictEqual(readableTargets('UPDATE [d b].[f ](1) SET a=1'), 'UPDATE [d b].[f ]    SET a=1');
		assert.strictEqual(readableTargets('UPDATE TOP (5) dbo.f(@a) SET a=1'), 'UPDATE TOP (5) dbo.f     SET a=1');
		assert.strictEqual(readableTargets('DELETE /*(*/ FROM f(1)'), 'DELETE /*(*/ FROM f   ');
		for (const sql of [
			'INSERT dbo.T (a,b) VALUES (1,2)', 'INSERT dbo.T ([a b],b) SELECT 1,2', 'INSERT dbo.T (a) (SELECT 1)', 'INSERT T(a) EXEC(@s)', 'IF UPDATE(a) SELECT 1',
			'SELECT 1 FROM x INNER MERGE JOIN (SELECT 1 a) y ON 1=1', 'WHEN NOT MATCHED THEN INSERT VALUES (1)', 'UPDATE STATISTICS dbo.T (ix)', "SELECT 'UPDATE f(1) SET'",
			'DELETE FROM T OUTPUT deleted.a INTO @x(a) WHERE 1=1', "DELETE OPENQUERY(srv, 'x')"
		]) assert.strictEqual(readableTargets(sql), sql);
	});

	test('EXEC of a procedure named by a variable is a call the code does not say', () => {
		assert.strictEqual(analyze('DECLARE @p sysname; EXEC @p').dynamicUnread, true);
		assert.strictEqual(analyze('DECLARE @r int; EXEC @r = @p 1, 2').dynamicUnread, true);
		assert.strictEqual(analyze('DECLARE @r int; EXEC @r = dbo.q').dynamicUnread, false);
	});
});
