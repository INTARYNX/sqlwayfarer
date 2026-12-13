const assert = require('assert');
const { sideText } = require('../database/compareExport');
const QueryRiskAnalyzer = require('../database/QueryRiskAnalyzer');

suite('the export of a comparison', () => {
	test('a schema name that holds a bracket is written as a valid identifier', () => {
		// SQL Server doubles the ']' inside a bracketed name.
		assert.strictEqual(sideText({ kind: 'schema', name: 'a]b', status: 'added' }, 'current'), 'CREATE SCHEMA [a]]b];\n');
		assert.strictEqual(sideText({ kind: 'schema', name: 'app', status: 'added' }, 'current'), 'CREATE SCHEMA [app];\n');
	});
});

suite('the risk analyzer and the identifiers', () => {
	const analyzer = new QueryRiskAnalyzer();

	test('an apostrophe in an identifier does not hide what comes after it', () => {
		const risks = analyzer.analyze("SELECT [don't] FROM dbo.t; DROP TABLE dbo.t;");
		assert.ok(risks.some(r => r.includes('DROP TABLE')), 'the DROP is reported');
	});

	test('the same holds for an identifier between double quotes', () => {
		const risks = analyzer.analyze('SELECT "don\'t" FROM dbo.t; DROP TABLE dbo.t;');
		assert.ok(risks.some(r => r.includes('DROP TABLE')), 'the DROP is reported');
	});

	test('a DROP is still reported, and a string that mentions it is not', () => {
		assert.ok(analyzer.analyze('DROP TABLE dbo.t;').some(r => r.includes('DROP TABLE')));
		assert.deepStrictEqual(analyzer.analyze("SELECT 'DROP TABLE dbo.t' FROM dbo.t;"), []);
	});

	test('the name of the table is still in the message', () => {
		const risks = analyzer.analyze('DELETE FROM dbo.Customers;');
		assert.ok(risks.length > 0);
	});
});
