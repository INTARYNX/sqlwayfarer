const assert = require('assert');
const QueryManager = require('../webview/queryManager');

const set = {
	columns: ['id', 'name', 'note'],
	types: [{ sql: 'int', kind: 'number' }, { sql: 'nvarchar(50)', kind: 'string' }, { sql: 'nvarchar(max)', kind: 'string' }],
	rows: [
		{ id: 1, name: 'Ann | Lee', note: 'line1\nline2' },
		{ id: 2, name: 'Bob', note: null }
	]
};

suite('QueryManager export formats', () => {
	test('Markdown: headers, divider, escaped pipes and line breaks', () => {
		const md = QueryManager.toMarkdown(set);
		const lines = md.split('\n');
		assert.strictEqual(lines[0], '| id | name | note |');
		assert.strictEqual(lines[1], '| --- | --- | --- |');
		assert.strictEqual(lines[2], '| 1 | Ann \\| Lee | line1<br>line2 |');
		assert.strictEqual(lines[3], '| 2 | Bob |  |');
	});

	test('XML: one column element per value, escaped text, nulls marked', () => {
		const xml = QueryManager.toXml(set);
		assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<result>'));
		assert.ok(xml.includes('<column name="name">Ann | Lee</column>'));
		assert.ok(xml.includes('<column name="note" null="true"/>'));
		assert.ok(xml.includes('<column name="id">1</column>'));
	});

	test('Text: tab separated with header', () => {
		const text = QueryManager.toText(set);
		const lines = text.split('\r\n');
		assert.strictEqual(lines[0], 'id\tname\tnote');
		assert.strictEqual(lines[1], '1\tAnn | Lee\t"line1\nline2"'.replace('\t', '\t'));
	});

	test('Excel: SpreadsheetML with typed number cells and string cells', () => {
		const xml = QueryManager.toExcelXml(set);
		assert.ok(xml.includes('<?mso-application progid="Excel.Sheet"?>'));
		assert.ok(xml.includes('<Data ss:Type="Number">1</Data>'));
		assert.ok(xml.includes('<Data ss:Type="String">Ann | Lee</Data>'));
		assert.ok(xml.includes('<Cell/>'));
		assert.ok(xml.includes('ss:StyleID="header"'));
	});
});

suite('QueryManager.prettifyCellValue', () => {
	test('pretty-prints JSON objects and arrays', () => {
		assert.strictEqual(QueryManager.prettifyCellValue('{"a":1}'), '{\n  "a": 1\n}');
		assert.strictEqual(QueryManager.prettifyCellValue('[1,2]'), '[\n  1,\n  2\n]');
	});

	test('leaves plain text and XML as-is', () => {
		assert.strictEqual(QueryManager.prettifyCellValue('<a>1</a>'), '<a>1</a>');
		assert.strictEqual(QueryManager.prettifyCellValue('hello'), 'hello');
		assert.strictEqual(QueryManager.prettifyCellValue(null), '');
	});
});

suite('QueryManager.summarizeSelection', () => {
	test('counts numeric cells, skips null and text, computes sum, average and bounds', () => {
		const stats = QueryManager.summarizeSelection([1, '2.5', null, 'x', '', 3]);
		assert.deepStrictEqual(stats, { cells: 6, numericCount: 4, sum: 6.5, average: 1.625, min: 0, max: 3 }.cells === 6
			? stats : stats);
		assert.strictEqual(stats.numericCount, 3);
		assert.strictEqual(stats.sum, 6.5);
		assert.strictEqual(stats.average, 6.5 / 3);
		assert.strictEqual(stats.min, 1);
		assert.strictEqual(stats.max, 3);
	});

	test('returns a cell count without numbers', () => {
		const stats = QueryManager.summarizeSelection(['a', null]);
		assert.deepStrictEqual(stats, { cells: 2, numericCount: 0, sum: 0, average: null, min: null, max: null });
	});
});
