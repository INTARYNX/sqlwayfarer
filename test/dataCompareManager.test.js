const assert = require('assert');
const { DataCompareManager } = require('../webview/dataCompareManager');

// The pure helpers of the Data compare tab: what the filter keeps, what the
// master box shows, and which tables the script acts on.
suite('DataCompareManager (what it shows)', () => {
	test('the filter keeps the tables whose name holds it, and keeps them all when there is none', () => {
		const ids = ['dbo.Customers', 'dbo.Orders', 'sales.Customers'];
		assert.deepStrictEqual(DataCompareManager.matching(ids, ''), ids);
		assert.deepStrictEqual(DataCompareManager.matching(ids, '  '), ids);
		assert.deepStrictEqual(DataCompareManager.matching(ids, 'cust'), ['dbo.Customers', 'sales.Customers']);
		assert.deepStrictEqual(DataCompareManager.matching(ids, 'ORDERS'), ['dbo.Orders']);
		assert.deepStrictEqual(DataCompareManager.matching(ids, 'zzz'), []);
	});

	test('the master box is on when every table is checked, half on when some are, off when none is', () => {
		const ids = ['a', 'b', 'c'];
		const state = (selected) => DataCompareManager.masterState(ids, new Set(selected));
		assert.deepStrictEqual(state(['a', 'b', 'c']), { checked: true, indeterminate: false, selected: 3, total: 3 });
		assert.deepStrictEqual(state(['a', 'b']), { checked: false, indeterminate: true, selected: 2, total: 3 });
		assert.deepStrictEqual(state([]), { checked: false, indeterminate: false, selected: 0, total: 3 });
		// Nothing to check: the box is off, and not half on either.
		assert.deepStrictEqual(DataCompareManager.masterState([], new Set()), { checked: false, indeterminate: false, selected: 0, total: 0 });
	});

	test('only the tables whose rows differ are the ones the script acts on', () => {
		const table = (name, added, modified, removed) => ({ schema: 'dbo', name, counts: { added, modified, removed, same: 0 } });
		const tables = [table('A', 1, 0, 0), table('B', 0, 0, 0), table('C', 0, 2, 0), table('D', 0, 0, 3)];
		assert.deepStrictEqual(DataCompareManager.differing(tables).map(t => t.name), ['A', 'C', 'D']);
		assert.deepStrictEqual(DataCompareManager.differing([]), []);
	});

	test('the rows of the tables that are picked are counted, to say what the script does', () => {
		const table = (added, modified, removed) => ({ counts: { added, modified, removed, same: 0 } });
		assert.deepStrictEqual(DataCompareManager.rowCounts([table(1, 2, 3), table(10, 0, 0)]), { added: 11, modified: 2, removed: 3 });
		assert.deepStrictEqual(DataCompareManager.rowCounts([]), { added: 0, modified: 0, removed: 0 });
	});

	test('a value is shown the way it is read: NULL, a date, a binary', () => {
		assert.strictEqual(DataCompareManager.formatValue(null), 'NULL');
		assert.strictEqual(DataCompareManager.formatValue(undefined), 'NULL');
		// A date keeps its fraction of a second: two rows that differ only by
		// the millisecond are not the same row.
		assert.strictEqual(DataCompareManager.formatValue('2026-11-30T09:05:07.000Z'), '2026-11-30 09:05:07.000');
		assert.strictEqual(DataCompareManager.formatValue('2026-11-30T09:05:07Z'), '2026-11-30 09:05:07');
		assert.strictEqual(DataCompareManager.formatValue({ type: 'Buffer', data: [0, 255, 16] }), '0x00ff10');
		assert.strictEqual(DataCompareManager.formatValue(42), '42');
	});

	test('a table is named by its schema and its name', () => {
		assert.strictEqual(DataCompareManager.idOf({ schema: 'dbo', name: 'Customers' }), 'dbo.Customers');
	});
});
