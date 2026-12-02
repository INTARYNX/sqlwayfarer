const assert = require('assert');
const DependencyVisualizer = require('../webview/dependencyVisualizer');

// The edges of the dependency graph say what one object does to the other, in
// the words of the Operations column of the lists. They used to carry the
// dependency_type, a constant ('REFERENCE') on every row, so the graph never
// told a SELECT from an UPDATE.

function edges(dependencies, mode = 'both') {
	const dot = DependencyVisualizer.prototype.generateDotSource.call(
		{ currentMode: mode, getNodeColorDark: () => '#000' }, 'dbo.Orders', dependencies);
	return dot.split('\n').filter(line => line.includes('->') && line.includes('label=')).map(line => line.trim());
}

suite('DependencyVisualizer.edgeLabel', () => {
	test('the operations the object performs, in the order given', () => {
		assert.strictEqual(DependencyVisualizer.edgeLabel({ operations: ['INSERT', 'UPDATE'], dependency_type: 'REFERENCE' }, 'x'), 'INSERT, UPDATE');
	});

	test('REFERENCE stands only when no operation could be read', () => {
		assert.strictEqual(DependencyVisualizer.edgeLabel({ operations: [], dependency_type: 'REFERENCE' }, 'x'), 'REFERENCE');
		assert.strictEqual(DependencyVisualizer.edgeLabel({ dependency_type: 'REFERENCE' }, 'x'), 'REFERENCE');
		assert.strictEqual(DependencyVisualizer.edgeLabel({}, 'references'), 'references');
	});
});

suite('DependencyVisualizer.generateDotSource', () => {
	test('a "depends on" edge carries the operations, not the dependency type', () => {
		const found = edges({
			dependsOn: [{ referenced_object: 'dbo.Inventory', referenced_object_type: 'Table', dependency_type: 'REFERENCE', operations: ['UPDATE'] }],
			referencedBy: []
		});
		assert.strictEqual(found.length, 1);
		assert.ok(found[0].includes('label="UPDATE"'), found[0]);
	});

	test('a "referenced by" edge carries the operations, and falls back to the dependency type', () => {
		const found = edges({
			dependsOn: [],
			referencedBy: [
				{ referencing_object: 'uspPlace', referencing_object_type: 'Procedure', dependency_type: 'REFERENCE', operations: ['SELECT', 'INSERT'] },
				{ referencing_object: 'trgStats', referencing_object_type: 'Trigger', dependency_type: 'REFERENCE' }
			]
		});
		assert.strictEqual(found.length, 2);
		assert.ok(found[0].includes('label="SELECT, INSERT"'), found[0]);
		assert.ok(found[1].includes('label="REFERENCE"'), found[1]);
	});
});
