const assert = require('assert');
const { formatSqlScript } = require('../webview-build/formatSql');

suite('formatSqlScript', () => {
	test('upper-cases the keywords and lays the clauses out', () => {
		const out = formatSqlScript('select e.ID from dbo.Employees e join dbo.Depts d on d.DeptID=e.DeptID where e.Salary>1000');
		assert.ok(out.includes('SELECT\n    e.ID'));
		assert.ok(out.includes('JOIN dbo.Depts d ON d.DeptID = e.DeptID'));
		assert.ok(out.includes('WHERE\n    e.Salary > 1000'));
	});

	test('GO lines are kept as they are, each batch formatted on its own', () => {
		const out = formatSqlScript('select 1\nGO\nselect 2\ngo 3\nselect 3');
		const lines = out.split('\n');
		assert.ok(lines.includes('GO'));
		assert.ok(lines.includes('go 3'), 'GO keeps its text and its repeat count');
		assert.strictEqual(lines.filter(l => /^SELECT/.test(l)).length, 3);
	});

	test('comments survive', () => {
		const out = formatSqlScript('select 1 -- one\n/* block */ from t');
		assert.ok(out.includes('-- one') && out.includes('/* block */'));
	});

	test('a comment of several lines keeps its shape, moved as a whole, and is stable', () => {
		const source = 'CREATE PROC a AS\nBEGIN\n    /* Title\n         - list\nGO\n       end */\n    SELECT 1\nEND';
		const out = formatSqlScript(source);
		assert.ok(out.includes('\n/* Title\n     - list\nGO\n   end */\n'), out);
		assert.strictEqual(formatSqlScript(out), out);
		assert.ok(formatSqlScript("select '/* a\n   b', 2").includes("'/* a\n   b'"));
	});

	test('T-SQL specifics: variables, temp tables, CTE, OUTPUT', () => {
		const out = formatSqlScript('declare @id int=1; with c as (select 1 as x) insert #t (a) output inserted.a select x from c where x=@id');
		assert.ok(out.includes('@id') && out.includes('#t') && /output/i.test(out));
	});

	test('an unparseable batch returns null, so the text is left alone', () => {
		assert.strictEqual(formatSqlScript('select from where ((('), null);
	});


	test('honours the style options: lowercase keywords, tab width, tabs and line breaks', () => {
		const lower = formatSqlScript('SELECT a, b FROM t WHERE a = 1', { keywordCase: 'lower' });
		assert.ok(lower.startsWith('select') && lower.includes('from') && lower.includes('where'));
		const tabs = formatSqlScript('SELECT a, b FROM t WHERE a = 1', { useTabs: true, tabWidth: 2, linesBetweenQueries: 2 });
		assert.ok(tabs.includes('\t'));
		assert.ok(tabs.includes('a,\n\t'));
		const spaced = formatSqlScript('SELECT 1; SELECT 2;', { linesBetweenQueries: 3 });
		assert.ok(spaced.includes('\n\n\n'));
	});

	test('a blank script is returned unchanged', () => {
		assert.strictEqual(formatSqlScript('  \n'), '  \n');
	});
});
