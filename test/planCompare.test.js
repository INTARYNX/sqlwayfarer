const assert = require('assert');
const PlanCompare = require('../webview/planCompare');

function row(spec) {
	return Object.assign({
		physicalOp: 'Index Seek', logicalOp: '', object: 'dbo.T1',
		estimatedRows: 10, actualRows: null, costPercent: 50, warnings: []
	}, spec);
}

suite('planCompare: comparing two execution plans', () => {
	test('pairs operators by operation and object, and lists cost and row changes', () => {
		const left = { rows: [
			row({ physicalOp: 'Nested Loops', logicalOp: 'Inner Join', object: '', estimatedRows: 10, costPercent: 20 }),
			row({ object: 'dbo.T1', estimatedRows: 10, costPercent: 30 }),
			row({ physicalOp: 'Index Scan', object: 'dbo.T2', estimatedRows: 100, costPercent: 50 })
		], hasActual: false };
		const right = { rows: [
			row({ physicalOp: 'Nested Loops', logicalOp: 'Inner Join', object: '', estimatedRows: 10, costPercent: 20 }),
			row({ object: 'dbo.T1', estimatedRows: 500, costPercent: 40 }),
			row({ physicalOp: 'Index Scan', object: 'dbo.T2', estimatedRows: 100, costPercent: 40 })
		], hasActual: false };
		const result = PlanCompare.compare(left, right);
		assert.strictEqual(result.rows.length, 3);
		assert.deepStrictEqual(result.summary, { leftCount: 3, rightCount: 3, same: 1, changed: 2, onlyLeft: 0, onlyRight: 0 });

		// Differences first: cost change of 10 points for T1 comes before T2's, then the unchanged join.
		assert.deepStrictEqual(result.rows.map(r => r.status), ['changed', 'changed', 'same']);
		const t1 = result.rows.find(r => r.object === 'dbo.T1');
		assert.deepStrictEqual(t1.changes, ['cost', 'estimatedRows']);
		assert.strictEqual(t1.costDelta, 10);
		const join = result.rows.find(r => r.operation === 'Nested Loops (Inner Join)');
		assert.deepStrictEqual(join.changes, []);
	});

	test('a difference under the tolerance is not a change', () => {
		const left = { rows: [row({ costPercent: 50, estimatedRows: 1000, actualRows: 1000 })], hasActual: true };
		const right = { rows: [row({ costPercent: 50.05, estimatedRows: 1003, actualRows: 1000 })], hasActual: true };
		const result = PlanCompare.compare(left, right);
		assert.strictEqual(result.rows[0].status, 'same');
		assert.deepStrictEqual(result.rows[0].changes, []);
	});

	test('actual rows, warnings and operators present on one side only are differences', () => {
		const left = { rows: [
			row({ object: 'dbo.T1', actualRows: 100, warnings: [] }),
			row({ object: 'dbo.OnlyLeft' })
		], hasActual: true };
		const right = { rows: [
			row({ object: 'dbo.T1', actualRows: 900, warnings: ['ColumnsWithNoStatistics'] }),
			row({ object: 'dbo.OnlyRight' })
		], hasActual: true };
		const result = PlanCompare.compare(left, right);
		const summary = result.summary;
		assert.strictEqual(summary.changed, 1);
		assert.strictEqual(summary.onlyLeft, 1);
		assert.strictEqual(summary.onlyRight, 1);
		assert.strictEqual(result.hasActual, true);
		const t1 = result.rows.find(r => r.object === 'dbo.T1');
		assert.deepStrictEqual(t1.changes, ['actualRows', 'warnings']);
		assert.strictEqual(t1.right.actualRows, 900);
		const onlyLeft = result.rows.find(r => r.status === 'only-left');
		assert.strictEqual(onlyLeft.right, null);
		assert.strictEqual(onlyLeft.costDelta, null);
		const onlyRight = result.rows.find(r => r.status === 'only-right');
		assert.strictEqual(onlyRight.left, null);
	});

	test('duplicate operations pair by occurrence, and leftovers stay one-sided', () => {
		const left = { rows: [row({ object: 'dbo.T1', costPercent: 10 }), row({ object: 'dbo.T1', costPercent: 20 })] };
		const right = { rows: [row({ object: 'dbo.T1', costPercent: 10 }), row({ object: 'dbo.T1', costPercent: 25 }), row({ object: 'dbo.T1', costPercent: 30 })] };
		const result = PlanCompare.compare(left, right);
		assert.strictEqual(result.summary.same, 1);
		assert.strictEqual(result.summary.changed, 1);
		assert.strictEqual(result.summary.onlyRight, 1);
		assert.strictEqual(result.summary.onlyLeft, 0);
	});

	test('null estimated rows against a number count as a change', () => {
		const left = { rows: [row({ estimatedRows: null })] };
		const right = { rows: [row({ estimatedRows: 10 })] };
		assert.deepStrictEqual(PlanCompare.compare(left, right).rows[0].changes, ['estimatedRows']);
	});
});
