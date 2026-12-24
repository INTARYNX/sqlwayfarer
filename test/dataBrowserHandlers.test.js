const assert = require('assert');
const fs = require('fs');
const path = require('path');
const DataBrowserHandlers = require('../panels/handlers/DataBrowserHandlers');

const DEFAULT_COLUMNS = [
	{ name: 'Id', data_type: 'int', base_type: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: false, is_identity: true, is_computed: false },
	{ name: 'Name', data_type: 'nvarchar', base_type: 'nvarchar', max_length: 100, precision: 0, scale: 0, is_nullable: true, is_identity: false, is_computed: false },
	{ name: 'Price', data_type: 'decimal', base_type: 'decimal', max_length: 9, precision: 18, scale: 2, is_nullable: true, is_identity: false, is_computed: false },
	{ name: 'CreatedAt', data_type: 'datetime2', base_type: 'datetime2', max_length: 8, precision: 27, scale: 7, is_nullable: true, is_identity: false, is_computed: false },
	{ name: 'Code', data_type: 'nvarchar', base_type: 'nvarchar', max_length: 20, precision: 0, scale: 0, is_nullable: false, is_identity: false, is_computed: false },
	{ name: 'Total', data_type: 'decimal', base_type: 'decimal', max_length: 9, precision: 18, scale: 2, is_nullable: true, is_identity: false, is_computed: true }
];
const DEFAULT_KEYS = [
	{ index_id: 1, index_name: 'PK_People', is_primary_key: 1, column_name: 'Id', key_ordinal: 1, is_included_column: 0, is_nullable: 0 }
];
const DEFAULT_PAGE_ROWS = [
	{ c0: 1, c1: 'Alpha', c2: '10.50', c3: '2024-01-02T03:04:05', c4: 'A1', c5: '99.00' },
	{ c0: 2, c1: null, c2: '0.00', c3: null, c4: 'B2', c5: null }
];
function harness(options = {}) {
	const posts = [];
	const calls = [];
	let scriptCalls = 0;
	const executeQueryInDatabase = async (database, sql, params) => {
		const text = String(sql);
		calls.push({ database, sql: text, params: params || null });
		if (options.route) {
			const routed = await options.route(text, database, params || null);
			if (routed !== undefined) return routed;
		}
		if (text.startsWith('-- SQL Wayfarer: Data Browser changes')
			|| text.startsWith('-- SQL Wayfarer: new table')
			|| text.startsWith('-- SQL Wayfarer: alter table')) {
			scriptCalls++;
			throw new Error('The Data Browser must never execute a modification script.');
		}
		if (text.includes('SELECT o.object_id AS object_id, RTRIM(o.type) AS object_type')) {
			if (options.noObject) return { recordset: [] };
			return { recordset: [{ object_id: options.objectId || 42, object_type: options.objectType || 'U' }] };
		}
		if (text.includes('FROM sys.check_constraints cc')) return { recordset: options.checks || [] };
		if (text.includes('AS computed_definition')) return { recordset: options.designColumns || [] };
		if (text.includes('AS history_id')) return { recordset: [] };
		if (text.includes('FROM sys.triggers t')) return { recordset: options.ddlTriggers || [] };
		if (text.includes('FROM sys.server_triggers t')) return { recordset: [] };
		if (text.includes('AS bound_to')) return { recordset: options.bound || [] };
		if (text.includes('AS reference_name')) return { recordset: options.references || [] };
		if (text.includes('AS statistics_name')) return { recordset: options.statistics || [] };
		if (text.includes('AS table_description')) return { recordset: options.description ? [{ table_description: options.description }] : [] };
		if (text.includes('fn_helpcollations')) return { recordset: [{ collation: 'French_CI_AS' }, { collation: 'Latin1_General_BIN2' }] };
		if (text.includes('fk.delete_referential_action_desc')) return { recordset: options.foreignKeys || [] };
		if (text.includes('i.is_unique_constraint')) return { recordset: options.designIndexes || [] };
		if (text.includes("o.type = 'U'")) return { recordset: options.targetColumns || [] };
		if (text.includes('c.is_computed')) return { recordset: options.columns || DEFAULT_COLUMNS };
		if (text.includes('FROM sys.indexes i')) return { recordset: options.keys || DEFAULT_KEYS };
		if (text.includes('COUNT_BIG(*) AS total')) return { recordset: [{ total: options.totalRows !== undefined ? options.totalRows : 2 }] };
		if (text.includes('OFFSET @dbOffset')) return { recordset: options.pageRows || DEFAULT_PAGE_ROWS };
		throw new Error('Unexpected SQL in the fake: ' + text.slice(0, 100));
	};
	const handler = new DataBrowserHandlers(message => posts.push(message), {
		connectionManager: { executeQueryInDatabase },
		now: () => new Date('2026-12-18T10:00:00Z'),
		importFileUi: options.importFileUi !== undefined ? options.importFileUi : null,
		readFile: options.readFile || (async () => Buffer.from(''))
	});
	return { handler, posts, calls, scriptCalls: () => scriptCalls };
}

const CHANGES = {
	updates: [{ rowId: 'r1', cells: [{ column: 'Name', value: "Bob's" }] }],
	deletes: ['r2'],
	inserts: [{ cells: [{ column: 'Name', value: 'Gamma' }] }]
};

suite('DataBrowserHandlers: metadata', () => {
	test('opening a table reads its columns, key and first page', async () => {
		const h = harness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 7);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserTable');
		assert.strictEqual(msg.requestId, 7);
		assert.strictEqual(msg.meta.editable, true);
		assert.strictEqual(msg.meta.readOnlyReason, null);
		assert.deepStrictEqual(msg.meta.key, ['Id']);
		assert.strictEqual(msg.meta.type, 'table');
		const byName = Object.fromEntries(msg.meta.columns.map(c => [c.name, c]));
		assert.strictEqual(byName.Name.type, 'nvarchar(50)');
		assert.strictEqual(byName.Name.editable, true);
		assert.strictEqual(byName.Price.type, 'decimal(18,2)');
		assert.strictEqual(byName.CreatedAt.type, 'datetime2');
		assert.strictEqual(byName.Id.editable, false);
		assert.match(byName.Id.readOnlyReason, /Identity/);
		assert.strictEqual(byName.Total.editable, false);
		assert.match(byName.Total.readOnlyReason, /Computed/);
		assert.strictEqual(msg.meta.columns.find(c => c.name === 'Code').nullable, false);

		assert.deepStrictEqual(msg.rows, [
			{ id: 'r1', cells: ['1', 'Alpha', '10.50', '2024-01-02T03:04:05', 'A1', '99.00'] },
			{ id: 'r2', cells: ['2', null, '0.00', null, 'B2', null] }
		]);
		assert.strictEqual(msg.totalRows, 2);
		assert.strictEqual(msg.offset, 0);
		assert.strictEqual(msg.limit, 100);
		assert.strictEqual(msg.search, '');
		assert.match(h.calls[0].sql, /SELECT o\.object_id AS object_id, RTRIM\(o\.type\) AS object_type/);
		assert.deepStrictEqual(h.calls[0].params, { schema: 'dbo', name: 'People' });
	});

	test('a view is browsable but read-only, and has no key', async () => {
		const h = harness({ objectType: 'V' });
		await h.handler.handleOpen('Demo', 'sales', 'PeopleView', 1);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserTable');
		assert.strictEqual(msg.meta.type, 'view');
		assert.strictEqual(msg.meta.editable, false);
		assert.deepStrictEqual(msg.meta.key, []);
		assert.match(msg.meta.readOnlyReason, /Views are read-only/);
		assert.strictEqual(msg.meta.columns.every(c => c.editable === false && c.readOnlyReason), true);
		assert.strictEqual(h.calls.some(c => c.sql.includes('FROM sys.indexes i')), false);
	});

	test('a table without a key is read-only and says why', async () => {
		const h = harness({ keys: [] });
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		const msg = h.posts[0];
		assert.strictEqual(msg.meta.editable, false);
		assert.deepStrictEqual(msg.meta.key, []);
		assert.match(msg.meta.readOnlyReason, /No primary key or unique key/);
	});

	test('a unique index with a nullable key column is skipped; a NOT NULL unique key is used', async () => {
		const nullableUnique = harness({ keys: [{ index_id: 2, index_name: 'UQ_Name', is_primary_key: 0, column_name: 'Name', key_ordinal: 1, is_included_column: 0, is_nullable: 1 }] });
		await nullableUnique.handler.handleOpen('Demo', 'dbo', 'People', 1);
		assert.deepStrictEqual(nullableUnique.posts[0].meta.key, []);
		assert.strictEqual(nullableUnique.posts[0].meta.editable, false);

		const solidUnique = harness({ keys: [{ index_id: 2, index_name: 'UQ_Code', is_primary_key: 0, column_name: 'Code', key_ordinal: 1, is_included_column: 0, is_nullable: 0 }] });
		await solidUnique.handler.handleOpen('Demo', 'dbo', 'People', 1);
		assert.deepStrictEqual(solidUnique.posts[0].meta.key, ['Code']);
		assert.strictEqual(solidUnique.posts[0].meta.editable, true);
	});

	test('a table whose columns are all generated is read-only', async () => {
		const columns = [
			{ name: 'Id', data_type: 'int', base_type: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: false, is_identity: true, is_computed: false },
			{ name: 'Total', data_type: 'decimal', base_type: 'decimal', max_length: 9, precision: 18, scale: 2, is_nullable: true, is_identity: false, is_computed: true }
		];
		const h = harness({ columns });
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		assert.strictEqual(h.posts[0].meta.editable, false);
		assert.match(h.posts[0].meta.readOnlyReason, /Every column is computed, identity/);
	});

	test('an unknown object is reported on the open action', async () => {
		const h = harness({ noObject: true });
		await h.handler.handleOpen('Demo', 'dbo', 'Nope', 9);
		assert.strictEqual(h.posts[0].command, 'dataBrowserError');
		assert.strictEqual(h.posts[0].action, 'open');
		assert.strictEqual(h.posts[0].requestId, 9);
		assert.match(h.posts[0].message, /was not found in Demo/);
	});
});

suite('DataBrowserHandlers: pages and search', () => {
	test('a page runs the search filter and echoes it', async () => {
		const h = harness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		await h.handler.handlePage('Demo', 'dbo', 'People', { search: ' 50% ', offset: 0, limit: 100, resetCache: true }, 5);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserPage');
		assert.strictEqual(msg.requestId, 5);
		assert.strictEqual(msg.search, '50%');
		const count = h.calls.filter(c => c.sql.includes('COUNT_BIG(*)')).pop();
		assert.deepStrictEqual(count.params, { dbSearch: '%50\\%%' });
		const page = h.calls.filter(c => c.sql.includes('OFFSET @dbOffset')).pop();
		assert.deepStrictEqual(page.params, { dbSearch: '%50\\%%', dbOffset: 0, dbLimit: 100 });
		assert.match(msg.rows[0].id, /^r\d+$/);
	});

	test('row ids follow the key across reloads; a fresh cache gives new ids', async () => {
		const h = harness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		const firstIds = h.posts[0].rows.map(r => r.id);
		await h.handler.handlePage('Demo', 'dbo', 'People', { search: '', offset: 0, limit: 100 }, 2);
		assert.deepStrictEqual(h.posts[1].rows.map(r => r.id), firstIds, 'the same keys keep the same ids');
		await h.handler.handlePage('Demo', 'dbo', 'People', { search: '', offset: 0, limit: 100, resetCache: true }, 3);
		const freshIds = h.posts[2].rows.map(r => r.id);
		assert.notDeepStrictEqual(freshIds, firstIds, 'a fresh cache assigns new ids');
	});

	test('a page past the end is pulled back to the last page', async () => {
		const rows = [{ c0: 1, c1: 'Alpha', c2: '1.00', c3: null, c4: 'A1', c5: null }];
		const h = harness({ totalRows: 250, pageRows: rows });
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		await h.handler.handlePage('Demo', 'dbo', 'People', { search: '', offset: 400, limit: 100 }, 2);
		assert.strictEqual(h.posts[0].offset, 200);
		const page = h.calls.filter(c => c.sql.includes('OFFSET @dbOffset')).pop();
		assert.strictEqual(page.params.dbOffset, 200);
	});

	test('a page for a table that is not the open one is refused', async () => {
		const h = harness();
		await h.handler.handlePage('Demo', 'dbo', 'People', { offset: 0, limit: 100 }, 4);
		assert.strictEqual(h.posts[0].command, 'dataBrowserError');
		assert.strictEqual(h.posts[0].action, 'page');
		assert.match(h.posts[0].message, /Reload the table first/);
	});
});

suite('DataBrowserHandlers: preview, validation and generating the script', () => {
	test('preview builds the script without running anything', async () => {
		const h = harness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		await h.handler.handlePreview('Demo', 'dbo', 'People', CHANGES, 11);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserPreview');
		assert.strictEqual(msg.requestId, 11);
		assert.deepStrictEqual(msg.summary, { deletes: 1, updates: 1, inserts: 1 });
		assert.strictEqual(msg.steps, 3);
		assert.match(msg.script, /DELETE FROM \[dbo\]\.\[People\] WHERE \[Id\] = 2;/);
		assert.match(msg.script, /UPDATE \[dbo\]\.\[People\] SET \[Name\] = N'Bob''s' WHERE \[Id\] = 1 AND \[Name\] = N'Alpha';/);
		assert.match(msg.script, /INSERT INTO \[dbo\]\.\[People\] \(\[Name\]\) VALUES \(N'Gamma'\);/);
		assert.match(msg.script, /BEGIN TRY\n    BEGIN TRANSACTION;/);
		assert.match(msg.script, /    COMMIT TRANSACTION;\nEND TRY\nBEGIN CATCH\n    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;\n    THROW;\nEND CATCH;\n$/);
		assert.strictEqual(h.scriptCalls(), 0);
	});

	test('validation errors name the column and nothing runs', async () => {
		const h = harness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		await h.handler.handlePreview('Demo', 'dbo', 'People', {
			updates: [{ rowId: 'r1', cells: [{ column: 'Total', value: '5' }] }]
		}, 1);
		assert.strictEqual(h.posts[0].command, 'dataBrowserError');
		assert.strictEqual(h.posts[0].action, 'preview');
		assert.match(h.posts[0].message, /\[Total\] is read-only/);

		await h.handler.handlePreview('Demo', 'dbo', 'People', {
			updates: [{ rowId: 'r1', cells: [{ column: 'Code', value: null }] }]
		}, 2);
		assert.match(h.posts[1].message, /\[Code\] does not allow NULL/);

		await h.handler.handlePreview('Demo', 'dbo', 'People', {
			updates: [{ rowId: 'r1', cells: [{ column: 'Price', value: 'abc' }] }]
		}, 3);
		assert.match(h.posts[2].message, /\[Price\] expects a number/);

		await h.handler.handlePreview('Demo', 'dbo', 'People', {
			deletes: ['r999']
		}, 4);
		assert.match(h.posts[3].message, /stale/);

		await h.handler.handlePreview('Demo', 'dbo', 'People', {
			updates: [{ rowId: 'r1', cells: [{ column: 'Name', value: 'Alpha' }] }]
		}, 5);
		assert.match(h.posts[4].message, /There are no changes to generate/);
		assert.strictEqual(h.scriptCalls(), 0);
	});

	test('a read-only table refuses edits', async () => {
		const h = harness({ objectType: 'V' });
		await h.handler.handleOpen('Demo', 'sales', 'PeopleView', 1);
		h.posts.length = 0;
		await h.handler.handlePreview('Demo', 'sales', 'PeopleView', { inserts: [{ cells: [] }] }, 1);
		assert.strictEqual(h.posts[0].command, 'dataBrowserError');
		assert.match(h.posts[0].message, /Views are read-only/);
	});

	test('preview and open in query only build the same script and send nothing to the server', async () => {
		const h = harness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		const reads = h.calls.length;
		h.posts.length = 0;
		await h.handler.handlePreview('Demo', 'dbo', 'People', CHANGES, 2);
		const previewScript = h.posts[0].script;
		h.posts.length = 0;
		await h.handler.handleOpenQuery('Demo', 'dbo', 'People', CHANGES, 3);
		assert.strictEqual(h.posts[0].command, 'scriptGenerated');
		assert.strictEqual(h.posts[0].script, previewScript);
		assert.strictEqual(h.posts[1].command, 'dataBrowserScriptOpened');
		assert.strictEqual(h.calls.length, reads, 'generating the script runs no SQL');
		assert.strictEqual(h.scriptCalls(), 0);

		// Generating the SQL does not consume the staged rows: the preview can be asked again.
		h.posts.length = 0;
		await h.handler.handlePreview('Demo', 'dbo', 'People', CHANGES, 4);
		assert.strictEqual(h.posts[0].command, 'dataBrowserPreview');
		assert.strictEqual(h.posts[0].script, previewScript);
		assert.strictEqual(h.calls.length, reads);
	});

	test('the Data Browser uses the shared side panel instead of a table list of its own', () => {
		const root = path.join(__dirname, '..');
		const html = fs.readFileSync(path.join(root, 'webview', 'index.html'), 'utf8');
		const manager = fs.readFileSync(path.join(root, 'webview', 'dataBrowserManager.js'), 'utf8');
		const panel = fs.readFileSync(path.join(root, 'panels', 'SqlWayfarerPanel.js'), 'utf8');
		const main = fs.readFileSync(path.join(root, 'webview', 'main.js'), 'utf8');
		const tree = fs.readFileSync(path.join(root, 'webview', 'instanceTree.js'), 'utf8');
		assert.strictEqual(/dbObjectList|db-sidebar|dbObjectSearch|dbRefreshObjects/.test(html), false, 'no table list of its own in the page');
		assert.strictEqual((html.match(/id="sqlFilesPanel"/g) || []).length, 1, 'the existing side panel is kept once');
		assert.strictEqual(/dataBrowserObjects|renderObjectList|requestObjects/.test(manager), false, 'the page does not ask for a second list');
		assert.strictEqual(/dataBrowserObjects/.test(panel + main), false, 'no separate object list message');
		assert.match(tree, /openInDataBrowser/, 'the instance tree opens tables in the Data Browser');
	});

	test('the handler and the page expose no direct execution entry point', async () => {
		const h = harness();
		assert.strictEqual(h.handler.handleApply, undefined, 'the handler has no apply method');
		assert.strictEqual(h.handler.apply, undefined);
		assert.strictEqual(h.handler.execute, undefined);

		const root = path.join(__dirname, '..');
		const html = fs.readFileSync(path.join(root, 'webview', 'index.html'), 'utf8');
		const manager = fs.readFileSync(path.join(root, 'webview', 'dataBrowserManager.js'), 'utf8');
		const panel = fs.readFileSync(path.join(root, 'panels', 'SqlWayfarerPanel.js'), 'utf8');
		const main = fs.readFileSync(path.join(root, 'webview', 'main.js'), 'utf8');
		assert.strictEqual(/dbPreviewRun|dbApply\b/.test(html), false, 'no Run or Apply control in the page');
		assert.strictEqual(/dataBrowserApply|dbPreviewRun|dbApply\b/.test(manager), false, 'the page never requests an execution');
		assert.strictEqual(/dataBrowserApply/.test(panel), false, 'the panel has no handler for an execution message');
		assert.strictEqual(/dataBrowserApplied|dataBrowserApplyDeclined/.test(main), false, 'the page has no execution result case');
	});

	test('open in query tab posts the script for a new query tab and runs nothing', async () => {
		const h = harness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		await h.handler.handleOpenQuery('Demo', 'dbo', 'People', CHANGES, 6);
		assert.strictEqual(h.posts.length, 2);
		const generated = h.posts[0];
		assert.strictEqual(generated.command, 'scriptGenerated');
		assert.strictEqual(generated.preview, false);
		assert.strictEqual(generated.database, 'Demo');
		assert.strictEqual(generated.objectName, 'dbo.People');
		assert.strictEqual(generated.scriptType, 'data-browser');
		assert.match(generated.script, /UPDATE \[dbo\]\.\[People\]/);
		assert.strictEqual(h.posts[1].command, 'dataBrowserScriptOpened');
		assert.strictEqual(h.posts[1].requestId, 6);
		assert.strictEqual(h.scriptCalls(), 0);
	});

	test('after reset the loaded rows are gone: a preview is refused until the table is opened again', async () => {
		const h = harness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		h.handler.reset();
		h.posts.length = 0;
		await h.handler.handlePreview('Demo', 'dbo', 'People', CHANGES, 7);
		assert.strictEqual(h.posts[0].command, 'dataBrowserError');
		assert.match(h.posts[0].message, /reloaded or closed/);
	});
});

const DESIGN_COLUMNS = [
	{ name: 'Id', data_type: 'int', base_type: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: false, is_identity: true, is_computed: false, seed_value: 1, increment_value: 1, computed_definition: null, default_name: null, default_definition: null },
	{ name: 'Name', data_type: 'nvarchar', base_type: 'nvarchar', max_length: 100, precision: 0, scale: 0, is_nullable: true, is_identity: false, is_computed: false, seed_value: null, increment_value: null, computed_definition: null, default_name: null, default_definition: null }
];
const DESIGN_INDEXES = [
	{ index_id: 1, index_name: 'PK_People', is_primary_key: true, is_unique: true, is_unique_constraint: false, column_name: 'Id', key_ordinal: 1, is_included_column: 0 }
];

suite('DataBrowserHandlers: table designer', () => {
	test('reading a table for the designer collects columns, defaults, keys, indexes and foreign keys', async () => {
		const h = harness({
			designColumns: [
				...DESIGN_COLUMNS,
				{ name: 'Total', data_type: 'decimal', base_type: 'decimal', max_length: 9, precision: 18, scale: 2, is_nullable: false, is_identity: false, is_computed: false, seed_value: null, increment_value: null, computed_definition: null, default_name: 'DF_People_Total', default_definition: '((0))' },
				{ name: 'Double', data_type: 'int', base_type: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: true, is_identity: false, is_computed: true, seed_value: null, increment_value: null, computed_definition: '([Id]*(2))', default_name: null, default_definition: null }
			],
			designIndexes: [
				...DESIGN_INDEXES,
				{ index_id: 2, index_name: 'IX_People_Name', is_primary_key: false, is_unique: false, is_unique_constraint: false, column_name: 'Name', key_ordinal: 1, is_included_column: 0 },
				{ index_id: 3, index_name: 'UQ_People_Name', is_primary_key: false, is_unique: true, is_unique_constraint: true, column_name: 'Name', key_ordinal: 1, is_included_column: 0 }
			],
			foreignKeys: [
				{ fk_name: 'FK_People_Other', on_delete: 'CASCADE', on_update: 'NO_ACTION', ref_schema: 'dbo', ref_table: 'Other', column_name: 'Name', ref_column: 'Name', constraint_column_id: 1 }
			],
			checks: [
				{ check_name: 'CK_People_Total', check_definition: '([Total]>=(0))' }
			]
		});
		await h.handler.handleDesignerLoad('Demo', 'dbo', 'People', 7);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserDesignerTable');
		assert.strictEqual(msg.requestId, 7);
		assert.strictEqual(msg.database, 'Demo');
		const original = msg.original;
		assert.strictEqual(original.schema, 'dbo');
		assert.strictEqual(original.name, 'People');
		const byName = Object.fromEntries(original.columns.map(c => [c.name, c]));
		assert.strictEqual(byName.Id.type, 'int');
		assert.strictEqual(byName.Id.identity, true);
		assert.strictEqual(byName.Id.identitySeed, '1');
		assert.strictEqual(byName.Id.identityIncrement, '1');
		assert.strictEqual(byName.Name.type, 'nvarchar');
		assert.strictEqual(byName.Name.args, '50');
		assert.strictEqual(byName.Name.typeText, 'nvarchar(50)');
		assert.strictEqual(byName.Total.defaultValue, '0');
		assert.strictEqual(byName.Total.defaultName, 'DF_People_Total');
		assert.strictEqual(byName.Double.computed, true);
		assert.strictEqual(byName.Double.computedDefinition, '([Id]*(2))');
		assert.deepStrictEqual(original.primaryKey, { name: 'PK_People', columns: ['Id'] });
		assert.deepStrictEqual(original.indexes, [
			{ name: 'IX_People_Name', unique: false, columns: ['Name'], isConstraint: false },
			{ name: 'UQ_People_Name', unique: true, columns: ['Name'], isConstraint: true }
		]);
		assert.deepStrictEqual(original.foreignKeys, [
			{ name: 'FK_People_Other', columns: ['Name'], refSchema: 'dbo', refTable: 'Other', refColumns: ['Name'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' }
		]);
		assert.deepStrictEqual(original.checks, [
			{ name: 'CK_People_Total', expression: '[Total]>=(0)' }
		]);
	});

	test('reading a table for the designer collects what its script would have to drop and make again', async () => {
		const reference = { reference_name: 'FK_Child', parent_schema: 'dbo', parent_table: 'Child', is_self: 0, on_delete: 'SET_NULL', on_update: 'NO_ACTION', key_index: 'PK_People', is_not_trusted: true };
		const h = harness({
			designColumns: [{ ...DESIGN_COLUMNS[0], properties_json: '[{"name":"Owner","value":"hr"},{"name":"MS_Description","value":"The number"}]' }, { ...DESIGN_COLUMNS[1], is_computed: true, computed_definition: '(upper([x]))', is_persisted: true }],
			designIndexes: DESIGN_INDEXES,
			references: [{ ...reference, column_name: 'A', ref_column: 'Id' }, { ...reference, column_name: 'B', ref_column: 'Name' }, { ...reference, reference_name: 'FK_Self', parent_table: 'People', is_self: 1, column_name: 'Name', ref_column: 'Id' }],
			statistics: [{ statistics_name: 'ST', column_name: 'Id', filter_definition: '([Id]>(1))', no_recompute: true }, { statistics_name: 'ST', column_name: 'Name', filter_definition: '([Id]>(1))', no_recompute: true }],
			checks: [{ check_name: 'CK', check_definition: '([Id]>(0))', is_disabled: true, is_not_trusted: true, properties_json: '[{"name":"MS_Description","value":"c"}]' }],
			description: 'People'
		});
		await h.handler.handleDesignerLoad('Demo', 'dbo', 'People', 7);
		const { original } = h.posts[0];
		assert.strictEqual(original.description, 'People');
		assert.deepStrictEqual([original.columns[0].description, original.columns[0].properties, original.columns[1].persisted], ['The number', [{ name: 'Owner', value: 'hr' }], true]);
		assert.deepStrictEqual(original.references.map(fk => [fk.name, fk.table, fk.self, fk.keyIndex, fk.columns, fk.refColumns, fk.onDelete, !!fk.notTrusted]), [
			['FK_Child', 'Child', false, 'PK_People', ['A', 'B'], ['Id', 'Name'], 'SET NULL', true],
			['FK_Self', 'People', true, 'PK_People', ['Name'], ['Id'], 'SET NULL', true]
		]);
		assert.deepStrictEqual(original.statistics, [{ name: 'ST', columns: ['Id', 'Name'], filter: '([Id]>(1))', noRecompute: true }]);
		assert.deepStrictEqual(original.checks, [{ name: 'CK', expression: '[Id]>(0)', disabled: true, notTrusted: true, properties: [{ name: 'MS_Description', value: 'c' }] }]);
	});

	test('the collations of the server are listed when they are asked for', async () => {
		const h = harness();
		await h.handler.handleDesignerCollations('Demo', 4);
		assert.deepStrictEqual(h.posts[0], { command: 'dataBrowserDesignerCollations', requestId: 4, collations: ['French_CI_AS', 'Latin1_General_BIN2'] });
	});

	test('a view cannot be designed, and a missing table is reported', async () => {
		const view = harness({ objectType: 'V', designColumns: DESIGN_COLUMNS });
		await view.handler.handleDesignerLoad('Demo', 'sales', 'PeopleView', 1);
		assert.strictEqual(view.posts[0].command, 'dataBrowserError');
		assert.strictEqual(view.posts[0].action, 'designerLoad');
		assert.match(view.posts[0].message, /only tables can be designed/);

		const missing = harness({ noObject: true });
		await missing.handler.handleDesignerLoad('Demo', 'dbo', 'Nope', 2);
		assert.strictEqual(missing.posts[0].action, 'designerLoad');
		assert.match(missing.posts[0].message, /was not found in Demo/);
	});

	test('lists the columns of a referenced table for the foreign key picker', async () => {
		const h = harness({
			targetColumns: [
				{ name: 'Id', data_type: 'int', base_type: 'int', max_length: 4, precision: 10, scale: 0 },
				{ name: 'Label', data_type: 'nvarchar', base_type: 'nvarchar', max_length: 100, precision: 0, scale: 0 }
			]
		});
		await h.handler.handleDesignerColumns('Demo', 'dbo', 'Parents', 8);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserDesignerColumns');
		assert.strictEqual(msg.requestId, 8);
		assert.deepStrictEqual(msg.columns, [
			{ name: 'Id', type: 'int' },
			{ name: 'Label', type: 'nvarchar(50)' }
		]);
		assert.deepStrictEqual(h.calls[0].params, { schema: 'dbo', name: 'Parents' });
	});

	test('generating a CREATE TABLE script only builds text and runs nothing', async () => {
		const h = harness();
		const design = {
			schema: 'dbo', name: 'NewT',
			columns: [
				{ name: 'Id', type: 'int', args: '', nullable: false, identity: true, primaryKey: true, default: '' },
				{ name: 'Label', type: 'nvarchar', args: '50', nullable: true, identity: false, primaryKey: false, default: '' }
			],
			indexes: [], foreignKeys: []
		};
		await h.handler.handleDesignerScript('Demo', 'create', design, 9);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserDesignerPreview');
		assert.strictEqual(msg.requestId, 9);
		assert.strictEqual(msg.mode, 'create');
		assert.strictEqual(msg.schema, 'dbo');
		assert.strictEqual(msg.name, 'NewT');
		assert.strictEqual(msg.steps, 1);
		assert.match(msg.script, /CREATE TABLE \[dbo\]\.\[NewT\] \(/);
		assert.deepStrictEqual(h.calls.filter(call => !/sys\.(server_)?triggers t/.test(call.sql)), [], 'nothing is executed, only the DDL triggers are read');
	});

	test('a validation error is reported on the designer action and nothing runs', async () => {
		const h = harness();
		await h.handler.handleDesignerScript('Demo', 'create', {
			schema: 'dbo', name: '',
			columns: [{ name: 'Id', type: 'int', args: '', nullable: false, identity: false, primaryKey: false, default: '' }],
			indexes: [], foreignKeys: []
		}, 3);
		assert.strictEqual(h.posts[0].command, 'dataBrowserError');
		assert.strictEqual(h.posts[0].action, 'designerScript');
		assert.strictEqual(h.posts[0].requestId, 3);
		assert.match(h.posts[0].message, /Table name is required/);
		assert.strictEqual(h.calls.length, 0);
	});

	test('altering a table uses the definition loaded by the designer', async () => {
		const h = harness({ designColumns: DESIGN_COLUMNS, designIndexes: DESIGN_INDEXES });
		await h.handler.handleDesignerLoad('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		const design = {
			schema: 'dbo', name: 'People',
			columns: [
				{ originalName: 'Id', name: 'Id', type: 'int', args: '', nullable: false, identity: true, primaryKey: true, default: '' },
				{ originalName: 'Name', name: 'Name', type: 'nvarchar', args: '100', nullable: false, identity: false, primaryKey: false, default: '' }
			],
			dropIndexes: [], dropForeignKeys: [], indexes: [], foreignKeys: []
		};
		await h.handler.handleDesignerScript('Demo', 'alter', design, 2);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserDesignerPreview');
		assert.strictEqual(msg.mode, 'alter');
		assert.match(msg.script, /ALTER TABLE \[dbo\]\.\[People\] ALTER COLUMN \[Name\] nvarchar\(100\) NOT NULL;/);
		assert.strictEqual(msg.steps, 1);
		assert.strictEqual(h.calls.some(c => c.sql.startsWith('-- SQL Wayfarer:')), false, 'the generated script is never run');
	});

	test('altering without a loaded designer is refused, before and after reset', async () => {
		const design = {
			schema: 'dbo', name: 'People',
			columns: [{ originalName: 'Name', name: 'Name', type: 'nvarchar', args: '100', nullable: true, identity: false, primaryKey: false, default: '' }],
			dropIndexes: [], dropForeignKeys: [], indexes: [], foreignKeys: []
		};
		const h = harness();
		await h.handler.handleDesignerScript('Demo', 'alter', design, 1);
		assert.strictEqual(h.posts[0].action, 'designerScript');
		assert.match(h.posts[0].message, /Open the table in the designer again/);

		const loaded = harness({ designColumns: DESIGN_COLUMNS, designIndexes: DESIGN_INDEXES });
		await loaded.handler.handleDesignerLoad('Demo', 'dbo', 'People', 1);
		loaded.handler.reset();
		loaded.posts.length = 0;
		await loaded.handler.handleDesignerScript('Demo', 'alter', design, 2);
		assert.match(loaded.posts[0].message, /Open the table in the designer again/);
	});

	test('open in query tab posts the generated script for a new query tab and runs nothing', async () => {
		const h = harness();
		const design = {
			schema: 'dbo', name: 'NewT',
			columns: [{ name: 'Id', type: 'int', args: '', nullable: false, identity: false, primaryKey: true, default: '' }],
			indexes: [], foreignKeys: []
		};
		await h.handler.handleDesignerOpenQuery('Demo', 'create', design, 6);
		assert.strictEqual(h.posts.length, 2);
		const generated = h.posts[0];
		assert.strictEqual(generated.command, 'scriptGenerated');
		assert.strictEqual(generated.objectName, 'dbo.NewT');
		assert.strictEqual(generated.scriptType, 'table-designer');
		assert.strictEqual(generated.preview, false);
		assert.strictEqual(generated.database, 'Demo');
		assert.match(generated.script, /CREATE TABLE \[dbo\]\.\[NewT\]/);
		assert.strictEqual(h.posts[1].command, 'dataBrowserScriptOpened');
		assert.strictEqual(h.posts[1].requestId, 6);
		assert.deepStrictEqual(h.calls.filter(call => !/sys\.(server_)?triggers t/.test(call.sql)), [], 'nothing runs, only the DDL triggers are read');
	});
});

suite('DataBrowserHandlers: the structure of the open table', () => {
	test('an alias type says the arguments of its system type', async () => {
		const columns = [
			DEFAULT_COLUMNS[0],
			{ name: 'Price', data_type: 'Price', base_type: 'decimal', max_length: 9, precision: 10, scale: 2, is_nullable: true, is_identity: false, is_computed: false }
		];
		const h = harness({ columns, pageRows: [{ c0: 1, c1: '10.50' }] });
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		const price = h.posts[0].meta.columns[1];
		assert.strictEqual(price.type, 'price');
		assert.strictEqual(price.storageType, 'decimal(10,2)');
	});

	test('a refresh reads the columns again', async () => {
		let columns = DEFAULT_COLUMNS;
		const h = harness({ route: async sql => (sql.includes('c.is_computed') ? { recordset: columns } : undefined) });
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		columns = DEFAULT_COLUMNS.concat([{ name: 'Added', data_type: 'int', base_type: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: true, is_identity: false, is_computed: false }]);
		await h.handler.handlePage('Demo', 'dbo', 'People', { offset: 0, limit: 100, resetCache: true, reloadStructure: true }, 2);
		const msg = h.posts[1];
		assert.strictEqual(msg.command, 'dataBrowserPage');
		assert.strictEqual(msg.meta.columns.length, DEFAULT_COLUMNS.length + 1);
		assert.strictEqual(msg.rows[0].cells.length, DEFAULT_COLUMNS.length + 1);
		// A page that only moves keeps the structure already read.
		await h.handler.handlePage('Demo', 'dbo', 'People', { offset: 0, limit: 100 }, 3);
		assert.strictEqual(h.posts[2].meta, undefined);
	});

	test('a refresh of a dropped table is reported', async () => {
		const options = {};
		const h = harness(options);
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		options.noObject = true;
		await h.handler.handlePage('Demo', 'dbo', 'People', { resetCache: true, reloadStructure: true }, 2);
		assert.strictEqual(h.posts[1].command, 'dataBrowserError');
		assert.strictEqual(h.posts[1].action, 'page');
		assert.match(h.posts[1].message, /not found/);
	});
});

const IMPORT_CSV = 'name,price,code\nWidget,12.50,A1\nGadget,3.5,B2\n';

function importHarness(csv = IMPORT_CSV, extra = {}) {
	return harness(Object.assign({
		importFileUi: { pickFile: async () => 'C:\\Temp\\people.csv' },
		readFile: async () => Buffer.from(csv, 'utf8')
	}, extra));
}

suite('DataBrowserHandlers: CSV/TXT import', () => {
	test('picking a CSV proposes a mapping and a preview and runs no SQL', async () => {
		const h = importHarness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		const reads = h.calls.length;
		await h.handler.handleImportPick('Demo', 'dbo', 'People', 5);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserImportReady');
		assert.strictEqual(msg.requestId, 5);
		assert.strictEqual(msg.database, 'Demo');
		assert.strictEqual(msg.schema, 'dbo');
		assert.strictEqual(msg.name, 'People');
		assert.strictEqual(msg.fileName, 'people.csv');
		assert.strictEqual(msg.preview.delimiter, 'comma');
		assert.strictEqual(msg.preview.hasHeader, true);
		assert.strictEqual(msg.preview.columnCount, 3);
		assert.strictEqual(msg.preview.rowCount, 2);
		assert.deepStrictEqual(msg.preview.headers, ['name', 'price', 'code']);
		assert.deepStrictEqual(msg.preview.sample, [['Widget', '12.50', 'A1'], ['Gadget', '3.5', 'B2']]);
		assert.deepStrictEqual(msg.preview.mapping, [
			{ column: 'Name', sourceIndex: 0 },
			{ column: 'Price', sourceIndex: 1 },
			{ column: 'CreatedAt', sourceIndex: null },
			{ column: 'Code', sourceIndex: 2 }
		]);
		assert.strictEqual(msg.preview.dataRows, undefined, 'the full rows stay on the extension side');
		assert.strictEqual(h.calls.length, reads, 'reading a CSV runs no SQL');
	});

	test('a semicolon file is detected as such', async () => {
		const h = importHarness('Name;Price\nWidget;12.50\n');
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		await h.handler.handleImportPick('Demo', 'dbo', 'People', 1);
		const msg = h.posts[0];
		assert.strictEqual(msg.preview.delimiter, 'semicolon');
		assert.deepStrictEqual(msg.preview.headers, ['Name', 'Price']);
		assert.deepStrictEqual(msg.preview.mapping, [
			{ column: 'Name', sourceIndex: 0 },
			{ column: 'Price', sourceIndex: 1 },
			{ column: 'CreatedAt', sourceIndex: null },
			{ column: 'Code', sourceIndex: null }
		]);
	});

	test('cancelling the file dialog posts dataBrowserImportCancelled', async () => {
		const h = harness({ importFileUi: { pickFile: async () => undefined } });
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		await h.handler.handleImportPick('Demo', 'dbo', 'People', 3);
		assert.strictEqual(h.posts.length, 1);
		assert.strictEqual(h.posts[0].command, 'dataBrowserImportCancelled');
		assert.strictEqual(h.posts[0].requestId, 3);
	});

	test('changing the delimiter or the header option re-analyzes the file', async () => {
		const h = importHarness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		await h.handler.handleImportPick('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		await h.handler.handleImportOptions('Demo', 'dbo', 'People', { delimiter: 'comma', hasHeader: false }, 2);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserImportReady');
		assert.strictEqual(msg.requestId, 2);
		assert.strictEqual(msg.fileName, 'people.csv');
		assert.strictEqual(msg.preview.hasHeader, false);
		assert.strictEqual(msg.preview.rowCount, 3);
		assert.deepStrictEqual(msg.preview.headers, ['Column 1', 'Column 2', 'Column 3']);
		assert.deepStrictEqual(msg.preview.mapping, [
			{ column: 'Name', sourceIndex: 0 },
			{ column: 'Price', sourceIndex: 1 },
			{ column: 'CreatedAt', sourceIndex: 2 },
			{ column: 'Code', sourceIndex: null }
		]);
	});

	test('generating the INSERT script runs nothing and open in query posts the same script', async () => {
		const h = importHarness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		await h.handler.handleImportPick('Demo', 'dbo', 'People', 1);
		const reads = h.calls.length;
		h.posts.length = 0;
		const mapping = [
			{ column: 'Name', sourceIndex: 0 },
			{ column: 'Price', sourceIndex: 1 },
			{ column: 'Code', sourceIndex: 2 }
		];
		await h.handler.handleImportScript('Demo', 'dbo', 'People', mapping, 7);
		const msg = h.posts[0];
		assert.strictEqual(msg.command, 'dataBrowserImportPreview');
		assert.strictEqual(msg.requestId, 7);
		assert.strictEqual(msg.fileName, 'people.csv');
		assert.strictEqual(msg.steps, 2);
		assert.deepStrictEqual(msg.summary, { deletes: 0, updates: 0, inserts: 2 });
		assert.match(msg.script, /INSERT INTO \[dbo\]\.\[People\] \(\[Name\], \[Price\], \[Code\]\) VALUES \(N'Widget', 12.50, N'A1'\);/);
		assert.match(msg.script, /BEGIN TRANSACTION;/);
		assert.strictEqual(h.calls.length, reads, 'generating the script runs no SQL');
		assert.strictEqual(h.scriptCalls(), 0);

		h.posts.length = 0;
		await h.handler.handleImportOpenQuery('Demo', 'dbo', 'People', 8);
		assert.strictEqual(h.posts.length, 2);
		const generated = h.posts[0];
		assert.strictEqual(generated.command, 'scriptGenerated');
		assert.strictEqual(generated.objectName, 'dbo.People');
		assert.strictEqual(generated.scriptType, 'csv-import');
		assert.strictEqual(generated.preview, false);
		assert.strictEqual(generated.database, 'Demo');
		assert.strictEqual(generated.script, msg.script);
		assert.strictEqual(h.posts[1].command, 'dataBrowserScriptOpened');
		assert.strictEqual(h.posts[1].requestId, 8);
		assert.strictEqual(h.calls.length, reads, 'opening the script runs no SQL');
		assert.strictEqual(h.scriptCalls(), 0);
	});

	test('errors are reported on the import action and open query needs a generated script', async () => {
		const noDialog = harness();
		await noDialog.handler.handleOpen('Demo', 'dbo', 'People', 1);
		noDialog.posts.length = 0;
		await noDialog.handler.handleImportPick('Demo', 'dbo', 'People', 1);
		assert.strictEqual(noDialog.posts[0].command, 'dataBrowserError');
		assert.strictEqual(noDialog.posts[0].action, 'importPick');
		assert.match(noDialog.posts[0].message, /No file dialog/);

		const view = importHarness(IMPORT_CSV, { objectType: 'V' });
		await view.handler.handleOpen('Demo', 'sales', 'People', 1);
		view.posts.length = 0;
		await view.handler.handleImportPick('Demo', 'sales', 'People', 2);
		assert.strictEqual(view.posts[0].action, 'importPick');
		assert.match(view.posts[0].message, /Only tables/);

		const h = importHarness();
		await h.handler.handleOpen('Demo', 'dbo', 'People', 1);
		h.posts.length = 0;
		await h.handler.handleImportScript('Demo', 'dbo', 'People', [{ column: 'Name', sourceIndex: 0 }], 3);
		assert.strictEqual(h.posts[0].action, 'importScript');
		assert.match(h.posts[0].message, /Choose a CSV or TXT file first/);

		await h.handler.handleImportPick('Demo', 'dbo', 'People', 4);
		h.posts.length = 0;
		await h.handler.handleImportOpenQuery('Demo', 'dbo', 'People', 5);
		assert.strictEqual(h.posts[0].action, 'importQuery');
		assert.match(h.posts[0].message, /Generate the SQL from the import dialog first/);

		h.handler.reset();
		h.posts.length = 0;
		await h.handler.handleImportOptions('Demo', 'dbo', 'People', { delimiter: 'comma' }, 6);
		assert.strictEqual(h.posts[0].action, 'importOptions');
		assert.match(h.posts[0].message, /reloaded or closed/);

		const bad = importHarness('name,price,code\nWidget,abc,A1\n');
		await bad.handler.handleOpen('Demo', 'dbo', 'People', 1);
		await bad.handler.handleImportPick('Demo', 'dbo', 'People', 1);
		bad.posts.length = 0;
		await bad.handler.handleImportScript('Demo', 'dbo', 'People', [
			{ column: 'Name', sourceIndex: 0 },
			{ column: 'Price', sourceIndex: 1 },
			{ column: 'Code', sourceIndex: 2 }
		], 7);
		assert.strictEqual(bad.posts[0].command, 'dataBrowserError');
		assert.strictEqual(bad.posts[0].action, 'importScript');
		assert.match(bad.posts[0].message, /Row 1: \[Price\] expects a number/);
		assert.strictEqual(bad.scriptCalls(), 0);
	});

	test('the page carries the import dialog and the manager posts its messages', () => {
		const root = path.join(__dirname, '..');
		const html = fs.readFileSync(path.join(root, 'webview', 'index.html'), 'utf8');
		const manager = fs.readFileSync(path.join(root, 'webview', 'dataBrowserManager.js'), 'utf8');
		assert.match(html, /id="dbImportCsv"/);
		assert.match(html, /id="dbImportModal"/);
		assert.match(html, /id="dbImportGenerate"/);
		for (const command of ['dataBrowserImportPick', 'dataBrowserImportOptions', 'dataBrowserImportScript', 'dataBrowserImportOpenQuery']) {
			assert.match(manager, new RegExp("command: '" + command + "'"), command + ' is posted by the page');
		}
	});
});
