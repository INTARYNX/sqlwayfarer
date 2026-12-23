'use strict';

// === The form of the table designer, and the script it leads to =============
// The draft the dialog holds (webview/tableDesigner.js) goes through the builder that writes the
// script (database/tableDesigner.js), without a page and without a server.
const assert = require('assert');
const { buildCreateTableScript, buildAlterTableScript, COLUMN_TYPES } = require('../database/tableDesigner');
const { designerNewDraft, designerDraftFrom, designerPayload, designerIndexText, designerColumn, designerIndex, designerColumnNotes, designerUnwrap, DESIGNER_TYPES } = require('../webview/tableDesigner');

const column = (name, more = {}) => ({ name, type: 'int', args: '', nullable: true, identity: false, computed: false, computedDefinition: null, defaultName: null, defaultValue: '', ...more });
const index = (name, type, keys, more = {}) => ({
	name, unique: false, isConstraint: false, columns: keys,
	definition: { type, kind: type === 1 ? 'CLUSTERED' : 'NONCLUSTERED', keys: keys.map(key => ({ name: key, descending: false })), included: [], others: [], filter: null, order: [], fillFactor: null, compression: 'NONE', options: [], disabled: false, space: null, partitionColumn: null, properties: [] },
	...more
});
const orders = () => {
	const total = index('IX_Total', 2, ['Total']);
	Object.assign(total.definition, { included: ['Code'], filter: '([Qty]>(0))', fillFactor: 80, options: ['FILLFACTOR = 80', 'PAD_INDEX = ON'] });
	return {
		schema: 'dbo', name: 'Orders', description: 'Sales ',
		columns: [
			column('Line', { nullable: false }), column('Id', { nullable: false, description: 'The \r\nnumber ' }), column('Code', { type: 'varchar', args: '20', collation: 'French_CI_AS' }),
			column('Qty', { nullable: false, defaultName: 'DF_Qty', defaultValue: '1' }), column('Total', { computed: true, computedDefinition: '([Qty]*(2))', persisted: true })
		],
		primaryKey: index('PK_Orders', 1, ['Id', 'Line']),
		indexes: [total, index('NCCI', 6, [], { definition: { ...index('x', 6, []).definition, kind: 'NONCLUSTERED COLUMNSTORE', included: ['Qty'], compression: 'COLUMNSTORE' } })],
		foreignKeys: [], checks: [{ name: 'CK_Qty', expression: '[Qty]>(0)' }],
		references: [{ name: 'FK_Line', schema: 'dbo', table: 'Line', self: false, keyIndex: 'PK_Orders', columns: ['OrderId', 'LineId'], refColumns: ['Id', 'Line'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' }],
		statistics: []
	};
};
const alter = edit => {
	const original = orders();
	const draft = designerDraftFrom(original, 'Demo');
	edit(draft, name => draft.columns.find(item => item.name === name));
	const { script } = buildAlterTableScript(original, designerPayload(draft));
	return script.split('BEGIN TRANSACTION;\n\n')[1].split('\n\n    COMMIT')[0].split('\n\n');
};

suite('Table designer: the form', () => {
	test('every type the builder knows is offered', () => {
		assert.deepStrictEqual(COLUMN_TYPES.filter(type => !DESIGNER_TYPES.includes(type)), []);
	});

	test('a table that is opened and not touched leads to no change', () => {
		assert.throws(() => alter(() => {}), /no changes to generate/);
	});

	test('a new table starts with an identity in its primary key', () => {
		const draft = designerNewDraft('Demo');
		draft.name = 'T';
		assert.match(buildCreateTableScript(designerPayload(draft)).script, /\[Id\] int IDENTITY\(1,1\) NOT NULL,\n {4}CONSTRAINT \[PK_T\] PRIMARY KEY CLUSTERED \(\[Id\]\)/);
	});

	test('the new table with everything in it', () => {
		const draft = designerNewDraft('Demo');
		Object.assign(draft, { name: 'T', description: "It's a table" });
		Object.assign(draft.columns[0], { identitySeed: '10', identityIncrement: '5' });
		const code = designerColumn({ name: 'Code', type: 'varchar', args: '20', collation: 'French_CI_AS', mask: 'default()', default: "'x'", nullable: false, description: 'A code' });
		const label = designerColumn({ name: 'Label', computed: true, expression: 'UPPER([Code])', persisted: true });
		draft.columns.push(code, label);
		draft.indexes.push(
			designerIndex({ kind: 'unique', keys: [{ column: code.key, descending: true }], included: [label.key], filter: '[Id] > 1', fillFactor: '70', compression: 'PAGE' }),
			designerIndex({ kind: 'constraint', name: 'UQ', keys: [{ column: label.key }], filter: 'left from another kind', included: [code.key] }),
			designerIndex({ kind: 'columnstore', keys: [{ column: draft.columns[0].key }], compression: 'COLUMNSTORE_ARCHIVE' })
		);
		const { script } = buildCreateTableScript(designerPayload(draft));
		for (const line of [
			'[Id] int IDENTITY(10,5) NOT NULL,',
			"[Code] varchar(20) COLLATE French_CI_AS MASKED WITH (FUNCTION = 'default()') NOT NULL CONSTRAINT [DF_T_Code] DEFAULT ('x'),",
			'[Label] AS (UPPER([Code])) PERSISTED,',
			'CREATE UNIQUE NONCLUSTERED INDEX [IX_T_Code] ON [dbo].[T] ([Code] DESC) INCLUDE ([Label]) WHERE [Id] > 1 WITH (FILLFACTOR = 70, DATA_COMPRESSION = PAGE);',
			'ALTER TABLE [dbo].[T] ADD CONSTRAINT [UQ] UNIQUE NONCLUSTERED ([Label]);',
			'CREATE NONCLUSTERED COLUMNSTORE INDEX [NCCI_T] ON [dbo].[T] ([Id]) WITH (DATA_COMPRESSION = COLUMNSTORE_ARCHIVE);',
			"@value = N'It''s a table', @level0type = N'SCHEMA', @level0name = N'dbo', @level1type = N'TABLE', @level1name = N'T';"
		]) assert.ok(script.includes(line), `${line}\n${script}`);
	});

	test('a changed index keeps the options the form does not show', () => {
		const steps = alter(draft => { Object.assign(draft.indexes[0], { fillFactor: '60', touched: true }); });
		assert.deepStrictEqual(steps, [
			'DROP INDEX [IX_Total] ON [dbo].[Orders];',
			'CREATE NONCLUSTERED INDEX [IX_Total] ON [dbo].[Orders] ([Total]) INCLUDE ([Code]) WHERE [Qty]>(0) WITH (FILLFACTOR = 60, PAD_INDEX = ON);'
		]);
		assert.deepStrictEqual(alter(draft => { Object.assign(draft.indexes[0], { name: 'IX_New', touched: true }); }), ["EXEC sp_rename N'[dbo].[Orders].[IX_Total]', N'IX_New', N'INDEX';"]);
	});

	test('what reads a column that is added or renamed is bound when its turn comes', () => {
		const steps = alter((draft, find) => { find('Qty').name = 'Quantity'; });
		assert.deepStrictEqual(steps.map(step => step.replace(/\[dbo\]\.\[Orders\]/g, 'T')), [
			'ALTER TABLE T DROP CONSTRAINT [CK_Qty];',
			'DROP INDEX [IX_Total] ON T;',
			'ALTER TABLE T DROP COLUMN [Total];',
			"EXEC sp_rename N'T.[Qty]', N'Quantity', N'COLUMN';",
			"EXEC sys.sp_executesql N'ALTER TABLE T ADD [Total] AS ([Quantity]*(2)) PERSISTED;';",
			"EXEC sys.sp_executesql N'CREATE NONCLUSTERED INDEX [IX_Total] ON T ([Total]) INCLUDE ([Code]) WHERE ([Quantity]>(0)) WITH (FILLFACTOR = 80, PAD_INDEX = ON);';",
			"EXEC sys.sp_executesql N'ALTER TABLE T ADD CONSTRAINT [CK_Qty] CHECK ([Quantity]>(0));';"
		]);
	});

	test('the primary key follows its own order, and takes the foreign keys that point to it along', () => {
		const steps = alter(draft => { draft.primaryKey.keys.reverse(); });
		assert.deepStrictEqual(steps, [
			'ALTER TABLE [dbo].[Line] DROP CONSTRAINT [FK_Line];',
			'ALTER TABLE [dbo].[Orders] DROP CONSTRAINT [PK_Orders];',
			'ALTER TABLE [dbo].[Orders] ADD CONSTRAINT [PK_Orders] PRIMARY KEY CLUSTERED ([Line], [Id]);',
			'ALTER TABLE [dbo].[Line] ADD CONSTRAINT [FK_Line] FOREIGN KEY ([LineId], [OrderId]) REFERENCES [dbo].[Orders] ([Line], [Id]);'
		]);
		assert.throws(() => alter(draft => { draft.primaryKey.keys.pop(); }), /FK_Line\] of dbo\.Line needs a primary key or a unique index on \(\[Id\], \[Line\]\)/);
	});

	test('a column that is removed leaves the indexes nobody touched to say so', () => {
		assert.throws(() => alter(draft => { draft.columns = draft.columns.filter(item => item.name !== 'Code'); }), /Index \[IX_Total\] uses the dropped column \[Code\]: drop the index too/);
		const steps = alter(draft => { draft.columns = draft.columns.filter(item => item.name !== 'Code'); draft.dropIndexes.add('IX_Total'); });
		assert.deepStrictEqual(steps, ['DROP INDEX [IX_Total] ON [dbo].[Orders];', 'ALTER TABLE [dbo].[Orders] DROP COLUMN [Code];']);
	});

	test('what cannot be made is refused before the server does', () => {
		const make = (columns, more = {}) => () => buildCreateTableScript({ schema: 'dbo', name: 'T', columns, ...more });
		const a = { name: 'A', type: 'int', nullable: true };
		assert.throws(make([{ ...a, collation: 'French_CI_AS' }]), /not a character column/);
		assert.throws(make([{ ...a, type: 'varchar', collation: 'x; DROP' }]), /invalid collation/);
		assert.throws(make([{ ...a, nullable: false, sparse: true }]), /sparse and must allow NULL/);
		assert.throws(make([{ ...a, nullable: false, identity: true, identityIncrement: '0' }]), /step of \[A\] cannot be 0/);
		assert.throws(make([{ ...a, nullable: false, identity: true, identitySeed: '1; x' }]), /must be a whole number/);
		assert.throws(make([{ name: 'C', computed: true, expression: '1' }]), /at least one column that is not computed/);
		assert.throws(make([a, { name: 'C', computed: true, expression: 'A+1' }], { primaryKey: { keys: [{ name: 'C' }] } }), /persisted/);
		const withIndex = (ix, message) => assert.throws(make([a, { ...a, name: 'B' }], { indexes: [ix] }), message);
		withIndex({ keys: [{ name: 'A' }], included: ['A'] }, /both in its key and in INCLUDE/);
		withIndex({ keys: [{ name: 'A' }], clustered: true, included: ['B'] }, /INCLUDE is for a nonclustered/);
		withIndex({ keys: [{ name: 'A' }], constraint: true, filter: 'A > 1' }, /a filter is for an index/);
		withIndex({ keys: [{ name: 'A' }], fillFactor: '101' }, /between 1 and 100/);
		withIndex({ keys: [{ name: 'A' }], compression: 'ZIP' }, /unknown compression/);
		withIndex({ keys: [{ name: 'A' }], filter: 'A > 1; DROP TABLE x' }, /invalid filter/);
	});

	test('one line says what an index and the details of a column are', () => {
		const draft = designerDraftFrom(orders(), 'Demo');
		assert.deepStrictEqual(draft.indexes.map(ix => designerIndexText(draft, ix)), ['(Total) include (Code) where [Qty]>(0) fill 80%', '(Qty)']);
		assert.deepStrictEqual(draft.columns.map(designerColumnNotes), [[], ['description'], ['collation French_CI_AS'], [], ['persisted']]);
		assert.strictEqual(designerUnwrap("(([a]='(')) "), "[a]='('");
		assert.strictEqual(designerUnwrap('([a]>(0)) OR ([b]>(1))'), '([a]>(0)) OR ([b]>(1))');
	});
});
