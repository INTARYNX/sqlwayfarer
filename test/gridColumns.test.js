const assert = require('assert');
const QueryManager = require('../webview/queryManager');

suite('QueryManager grid: hidden, frozen and selected columns', () => {
	function makeGrid(state, rows) {
		const grid = Object.create(QueryManager.prototype);
		grid._gridState = [state];
		return grid.buildResultSetTableHtml(rows, ['id', 'name', 'note'], 0);
	}

	test('hides a column from the header and the cells', () => {
		const html = makeGrid({ hiddenCols: ['name'], types: {} }, [{ id: 1, name: 'a', note: 'x' }]);
		assert.ok(!html.includes('data-sort-col="name"') && !html.includes('data-col-name="name"'));
		assert.ok(html.includes('data-sort-col="id"') && html.includes('data-col-name="note"'));
	});

	test('freezes a prefix of columns with left offsets', () => {
		const html = makeGrid({ widths: { id: 80, name: 120, note: 100 }, frozenCount: 2, types: {} }, [{ id: 1, name: 'a', note: 'x' }]);
		assert.ok(/class="[^"]*rs-frozen" style="left:0px"/.test(html));
		assert.ok(/class="[^"]*rs-frozen" style="left:80px"/.test(html));
		assert.ok(html.includes('data-col-name="note"'));
		assert.ok(!/data-col-name="note"[^>]*rs-frozen/.test(html));
	});

	test('marks the selected rectangle of cells', () => {
		const rows = [{ id: 1, name: 'a', note: 10 }, { id: 2, name: 'b', note: 20 }, { id: 3, name: 'c', note: 30 }];
		const html = makeGrid({ selection: { anchorRow: 0, anchorCol: 'id', focusRow: 1, focusCol: 'name' }, types: {} }, rows);
		assert.ok((html.match(/rs-selected/g) || []).length === 4, 'two rows by two columns are selected');
	});

	test('the actions bar offers the extra export formats and the summary slot', () => {
		const grid = Object.create(QueryManager.prototype);
		grid._gridState = [{ types: {} }];
		grid.lastResultSets = [];
		const html = grid.buildResultSetActionsHtml({ columns: ['id'], rows: [{ id: 1 }], totalRows: 1 }, 0);
		assert.ok(html.includes('data-rs-export-format="0"'));
		for (const ext of ['Markdown (.md)', 'XML (.xml)', 'Text (.txt)', 'Excel (.xls)']) assert.ok(html.includes(ext), ext);
		assert.ok(html.includes('data-rs-summary="0"'));
	});
});
