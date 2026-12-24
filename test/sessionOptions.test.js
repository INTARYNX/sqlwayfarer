const assert = require('assert');
const { buildSessionSetSql, readSessionOptions } = require('../database/sessionOptions');

suite('session SET options', () => {
	test('the defaults send nothing: the server keeps its own settings', () => {
		assert.strictEqual(buildSessionSetSql(readSessionOptions(null)), '');
		assert.strictEqual(buildSessionSetSql({ isolationLevel: 'serverDefault' }), '');
	});

	test('builds the SET statements for the chosen options', () => {
		assert.strictEqual(
			buildSessionSetSql({ isolationLevel: 'snapshot', statisticsIo: true, statisticsTime: true }),
			'SET TRANSACTION ISOLATION LEVEL SNAPSHOT;\nSET STATISTICS IO ON;\nSET STATISTICS TIME ON;'
		);
	});

	test('ignores unknown isolation levels instead of writing bad SQL', () => {
		assert.strictEqual(buildSessionSetSql({ isolationLevel: 'chaos' }), '');
	});

	test('reads a VS Code configuration shape', () => {
		const values = { isolationLevel: 'readUncommitted', statisticsIo: true, statisticsTime: false, timeout: 0 };
		const config = { get: (key, fallback) => (key in values ? values[key] : fallback) };
		assert.deepStrictEqual(readSessionOptions(config), values);
	});
});
