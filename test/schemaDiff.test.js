const assert = require('assert');
const { diffModels, normalizeExpression, typeChangeRisk, RISK } = require('../database/schemaDiff');

const column = (name, extra) => Object.assign({ name, type: 'int', nullable: false, identity: null, computed: null, default: null, collation: null }, extra);
const table = (name, extra, schema = 'dbo') => Object.assign({ schema, name, columns: [column('id')], primaryKey: null, uniques: [], indexes: [], foreignKeys: [], checks: [] }, extra);
const mod = (type, name, definition, extra, schema = 'dbo') => Object.assign({ schema, name, type, definition, ansiNulls: true, quotedIdentifier: true }, extra);
const model = ({ schemas = [], tables = [], modules = [], synonyms = [], sequences = [], userTypes = [], notCompared = {} } = {}) => ({
	schemas,
	tables: Object.fromEntries(tables.map(t => [`${t.schema}.${t.name}`, t])),
	modules: Object.fromEntries(modules.map(m => [`${m.schema}.${m.name}`, m])),
	synonyms: Object.fromEntries(synonyms.map(s => [`${s.schema}.${s.name}`, s])),
	sequences: Object.fromEntries(sequences.map(s => [`${s.schema}.${s.name}`, s])),
	userTypes: Object.fromEntries(userTypes.map(t => [`${t.schema}.${t.name}`, t])),
	notCompared
});
const ix = (name, columns, extra) => Object.assign({ name, unique: false, clustered: false, columns: columns.map(c => ({ name: c, desc: false })), included: [], filter: null, disabled: false }, extra);
const pk = (name, columns, extra) => Object.assign({ name, systemNamed: false, clustered: true, columns: columns.map(c => ({ name: c, desc: false })) }, extra);
const fk = (name, columns, refTable, refColumns, extra) => Object.assign({ name, systemNamed: false, columns, refSchema: 'dbo', refTable, refColumns, onDelete: 'NO_ACTION', onUpdate: 'NO_ACTION', disabled: false }, extra);
const ops = (diff, name) => diff.changes.find(c => c.name === name).ops.map(o => `${o.op}:${o.risk}`);
const diffOf = (referenceTable, currentTable) => diffModels(model({ tables: [referenceTable] }), model({ tables: [currentTable] }));

suite('schemaDiff: whole objects', () => {
	test('the same model is identical', () => {
		const m = model({ schemas: ['Sales'], tables: [table('T')], modules: [mod('view', 'v', 'CREATE VIEW v AS SELECT 1')] });
		const diff = diffModels(m, JSON.parse(JSON.stringify(m)));
		assert.strictEqual(diff.identical, true);
		assert.deepStrictEqual(diff.changes, []);
	});

	test('what is only in the current model is added, what is only in the reference is removed', () => {
		const diff = diffModels(
			model({ schemas: ['Old'], tables: [table('Gone')], modules: [mod('procedure', 'p_gone', 'CREATE PROC p_gone AS SELECT 1')] }),
			model({ schemas: ['New'], tables: [table('Born')], modules: [mod('view', 'v_born', 'CREATE VIEW v_born AS SELECT 1')] })
		);
		assert.deepStrictEqual(diff.changes.map(c => `${c.kind}:${c.name}:${c.status}`), [
			'schema:New:added', 'schema:Old:removed', 'table:dbo.Born:added', 'table:dbo.Gone:removed', 'view:dbo.v_born:added', 'procedure:dbo.p_gone:removed'
		]);
		assert.strictEqual(diff.changes.find(c => c.name === 'dbo.Gone').ops[0].risk, RISK.DESTRUCTIVE);
		assert.strictEqual(diff.changes.find(c => c.name === 'dbo.p_gone').ops[0].risk, RISK.CAUTION);
		assert.deepStrictEqual([diff.summary.added, diff.summary.removed, diff.summary.modified], [3, 3, 0]);
	});

	test('names are matched whatever their case; the same name of another kind is one removed and one added', () => {
		const diff = diffModels(model({ tables: [table('Orders')] }), model({ tables: [table('ORDERS')] }));
		assert.strictEqual(diff.identical, true);
		const kinds = diffModels(model({ modules: [mod('view', 'x', 'CREATE VIEW x AS SELECT 1')] }), model({ modules: [mod('function', 'x', 'CREATE FUNCTION x() RETURNS int AS BEGIN RETURN 1 END')] }));
		assert.deepStrictEqual(kinds.changes.map(c => `${c.kind}:${c.status}`).sort(), ['function:added', 'view:removed']);
	});

	test('what is not compared is passed along, on both sides', () => {
		const diff = diffModels(model({ notCompared: { synonyms: 1 } }), model({ notCompared: { synonyms: 2, sequences: 1 } }));
		assert.deepStrictEqual(diff.notCompared, { reference: { synonyms: 1 }, current: { synonyms: 2, sequences: 1 } });
	});
});

suite('schemaDiff: code objects', () => {
	const diff = (a, b) => diffModels(model({ modules: [a] }), model({ modules: [b] }));

	test('CREATE or ALTER, line ends and trailing blanks are not changes; the body is', () => {
		assert.strictEqual(diff(mod('procedure', 'p', 'CREATE PROC p AS\r\nSELECT 1  '), mod('procedure', 'p', 'ALTER PROC p AS\nSELECT 1')).identical, true);
		const changed = diff(mod('procedure', 'p', 'CREATE PROC p AS SELECT 1'), mod('procedure', 'p', 'CREATE PROC p AS SELECT 2'));
		assert.deepStrictEqual(ops(changed, 'dbo.p'), ['alter:safe']);
		assert.deepStrictEqual(changed.changes[0].ops[0].what, ['definition']);
	});

	test('the SET options a module was created with are a change', () => {
		const changed = diff(mod('view', 'v', 'CREATE VIEW v AS SELECT 1'), mod('view', 'v', 'CREATE VIEW v AS SELECT 1', { quotedIdentifier: false }));
		assert.deepStrictEqual(changed.changes[0].ops[0].what, ['options']);
	});

	test('a trigger: disabled is a change; another table is a recreation', () => {
		const t = (extra) => mod('trigger', 'trg', 'CREATE TRIGGER trg ON T AFTER INSERT AS SELECT 1', Object.assign({ parent: 'dbo.T', disabled: false }, extra));
		assert.deepStrictEqual(diff(t(), t({ disabled: true })).changes[0].ops[0].what, ['disabled']);
		const moved = diff(t(), t({ parent: 'dbo.U' }));
		assert.deepStrictEqual(moved.changes[0].ops.map(o => `${o.op}:${o.risk}`), ['recreate:caution']);
	});

	test('a definition that cannot be read is not compared, and is said so', () => {
		const result = diff(mod('procedure', 'p', null), mod('procedure', 'p', 'CREATE PROC p AS SELECT 1'));
		assert.strictEqual(result.identical, true);
		assert.deepStrictEqual(result.skipped.map(s => s.name), ['dbo.p']);
	});
});

suite('schemaDiff: columns', () => {
	test('a new column: safe when it can fill itself, a caution when it is NOT NULL with nothing to fill it', () => {
		const base = table('T');
		const add = c => ops(diffOf(base, table('T', { columns: [column('id'), c] })), 'dbo.T');
		assert.deepStrictEqual(add(column('a', { nullable: true })), ['addColumn:safe']);
		assert.deepStrictEqual(add(column('a', { default: { name: 'DF', definition: '((0))', systemNamed: false } })), ['addColumn:safe']);
		assert.deepStrictEqual(add(column('a', { identity: { seed: '1', increment: '1' } })), ['addColumn:safe']);
		assert.deepStrictEqual(add(column('a', { computed: { definition: '([id])', persisted: false } })), ['addColumn:safe']);
		const bare = diffOf(base, table('T', { columns: [column('id'), column('a')] }));
		assert.deepStrictEqual(ops(bare, 'dbo.T'), ['addColumn:caution']);
		assert.strictEqual(bare.changes[0].ops[0].needsDefault, true);
	});

	test('a column that is gone is destructive', () => {
		assert.deepStrictEqual(ops(diffOf(table('T', { columns: [column('id'), column('a')] }), table('T')), 'dbo.T'), ['dropColumn:destructive']);
	});

	test('the order of the columns is not a change', () => {
		const a = table('T', { columns: [column('a'), column('b')] });
		const b = table('T', { columns: [column('b'), column('a')] });
		assert.strictEqual(diffOf(a, b).identical, true);
	});

	test('a type: wider is safe, narrower destroys', () => {
		const change = (from, to) => diffOf(table('T', { columns: [column('c', { type: from })] }), table('T', { columns: [column('c', { type: to })] })).changes[0].ops[0];
		assert.strictEqual(change('varchar(50)', 'varchar(100)').risk, RISK.SAFE);
		assert.strictEqual(change('varchar(50)', 'varchar(max)').risk, RISK.SAFE);
		assert.strictEqual(change('varchar(max)', 'varchar(50)').risk, RISK.DESTRUCTIVE);
		assert.strictEqual(change('nvarchar(100)', 'nvarchar(10)').risk, RISK.DESTRUCTIVE);
		assert.strictEqual(change('int', 'bigint').risk, RISK.SAFE);
		assert.strictEqual(change('bigint', 'int').risk, RISK.DESTRUCTIVE);
		assert.strictEqual(change('decimal(10,2)', 'decimal(12,2)').risk, RISK.SAFE);
		assert.strictEqual(change('decimal(10,2)', 'decimal(10,4)').risk, RISK.DESTRUCTIVE);
		assert.strictEqual(change('decimal(10,2)', 'decimal(8,2)').risk, RISK.DESTRUCTIVE);
		assert.strictEqual(change('datetime2(3)', 'datetime2(7)').risk, RISK.SAFE);
		assert.strictEqual(change('datetime2(7)', 'datetime2(0)').risk, RISK.DESTRUCTIVE);
		assert.strictEqual(change('int', 'varchar(20)').risk, RISK.SAFE);
		assert.deepStrictEqual(change('int', 'bigint').changes, ['type']);
		assert.strictEqual(typeChangeRisk('float', 'float(24)'), RISK.DESTRUCTIVE);
		assert.strictEqual(typeChangeRisk('float(24)', 'float'), RISK.SAFE);
	});

	test('a type of another family is destructive as soon as it rounds or cuts a value', () => {
		const lossy = [
			['datetime', 'date'], ['datetime2(7)', 'smalldatetime'], ['datetime', 'datetime2(0)'], ['datetimeoffset(7)', 'datetime2(7)'], ['datetime2(7)', 'datetime'],
			['decimal(10,2)', 'int'], ['money', 'int'], ['float', 'int'], ['money', 'decimal(19,2)'], ['decimal(38,10)', 'float'], ['bigint', 'float'], ['int', 'real'],
			['nvarchar(50)', 'varchar(50)'], ['varchar(50)', 'nvarchar(20)'], ['text', 'varchar(8000)'], ['int', 'varchar(5)'], ['money', 'varchar(50)'], ['varchar(20)', 'int'],
			['datetime', 'varchar(50)'], ['int', 'bit'], ['uniqueidentifier', 'char(30)'], ['varbinary(4)', 'binary(8)'], ['float', 'varchar(50)']
		];
		for (const [from, to] of lossy) assert.strictEqual(typeChangeRisk(from, to), RISK.DESTRUCTIVE, `${from} -> ${to}`);
		const kept = [
			['int', 'decimal(10,0)'], ['int', 'float'], ['int', 'money'], ['money', 'decimal(19,4)'], ['bit', 'int'], ['real', 'float'],
			['varchar(50)', 'nvarchar(50)'], ['text', 'varchar(max)'], ['ntext', 'nvarchar(max)'], ['image', 'varbinary(max)'], ['int', 'varchar(11)'],
			['date', 'datetime2(0)'], ['smalldatetime', 'datetime'], ['datetime', 'datetime2(7)'], ['datetime2(3)', 'datetimeoffset(3)'], ['uniqueidentifier', 'nvarchar(36)']
		];
		for (const [from, to] of kept) assert.strictEqual(typeChangeRisk(from, to), RISK.SAFE, `${from} -> ${to}`);
		const refused = [['bigint', 'decimal(10,0)'], ['date', 'datetime'], ['money', 'smallmoney'], ['varchar(5)', 'char(10)']];
		for (const [from, to] of refused) assert.strictEqual(typeChangeRisk(from, to), RISK.CAUTION, `${from} -> ${to}`);
	});

	test('an alias type is judged by the type it stands for, a collation by its code page', () => {
		const typed = (type, base) => Object.assign(model({ tables: [table('T', { columns: [column('c', { type })] })], userTypes: [{ schema: 'dbo', name: 'Label', kind: 'alias', type: base, nullable: true }] }), {});
		const risk = (before, after) => diffModels(before, after).changes.find(c => c.kind === 'table').ops[0].risk;
		assert.strictEqual(risk(typed('nvarchar(20)', 'varchar(20)'), typed('[dbo].[Label]', 'varchar(20)')), RISK.DESTRUCTIVE);
		assert.strictEqual(risk(typed('nvarchar(20)', 'nvarchar(20)'), typed('[dbo].[Label]', 'nvarchar(20)')), RISK.SAFE);
		const collated = (collation, type = 'varchar(5)') => model({ tables: [table('T', { columns: [column('c', { type, collation })] })] });
		assert.strictEqual(risk(collated('Polish_CI_AS'), collated('French_CI_AS')), RISK.DESTRUCTIVE);
		assert.strictEqual(risk(collated('SQL_Latin1_General_CP1_CI_AS'), collated('French_CI_AS')), RISK.CAUTION);
		assert.strictEqual(risk(collated('Polish_CI_AS', 'nvarchar(5)'), collated('French_CI_AS', 'nvarchar(5)')), RISK.CAUTION);
	});

	test('NULL to NOT NULL can fail on the data; NOT NULL to NULL cannot', () => {
		const withNull = table('T', { columns: [column('c', { nullable: true })] });
		const notNull = table('T', { columns: [column('c')] });
		assert.deepStrictEqual(ops(diffOf(withNull, notNull), 'dbo.T'), ['alterColumn:caution']);
		assert.deepStrictEqual(ops(diffOf(notNull, withNull), 'dbo.T'), ['alterColumn:safe']);
	});

	test('identity cannot be changed in place; collation is a caution', () => {
		const plain = table('T', { columns: [column('c')] });
		const identity = table('T', { columns: [column('c', { identity: { seed: '1', increment: '1' } })] });
		assert.deepStrictEqual(ops(diffOf(plain, identity), 'dbo.T'), ['alterColumn:manual']);
		const seed = table('T', { columns: [column('c', { identity: { seed: '100', increment: '1' } })] });
		assert.deepStrictEqual(ops(diffOf(identity, seed), 'dbo.T'), ['alterColumn:manual']);
		const collated = table('T', { columns: [column('c', { type: 'varchar(5)', collation: 'Latin1_General_CS_AS' })] });
		assert.deepStrictEqual(ops(diffOf(table('T', { columns: [column('c', { type: 'varchar(5)' })] }), collated), 'dbo.T'), ['alterColumn:caution']);
	});

	test('computed: the expression is compared without blanks or case; becoming computed loses what the column held', () => {
		const computed = d => table('T', { columns: [column('c', { computed: { definition: d, persisted: true } })] });
		assert.strictEqual(diffOf(computed('(upper([name]))'), computed('( UPPER( [name] ) )')).identical, true);
		assert.deepStrictEqual(ops(diffOf(computed('([a]+(1))'), computed('([a]+(2))')), 'dbo.T'), ['alterColumn:caution']);
		assert.deepStrictEqual(ops(diffOf(table('T', { columns: [column('c')] }), computed('([a])')), 'dbo.T'), ['alterColumn:destructive']);
		assert.deepStrictEqual(ops(diffOf(computed('([a])'), table('T', { columns: [column('c')] })), 'dbo.T'), ['alterColumn:caution']);
	});

	test('defaults: added, dropped, changed; a name the server made up is not a difference', () => {
		const withDefault = (name, definition, systemNamed) => table('T', { columns: [column('c', { default: { name, definition, systemNamed } })] });
		const none = table('T', { columns: [column('c')] });
		assert.deepStrictEqual(ops(diffOf(none, withDefault('DF_c', '((0))', false)), 'dbo.T'), ['addDefault:safe']);
		assert.deepStrictEqual(ops(diffOf(withDefault('DF_c', '((0))', false), none), 'dbo.T'), ['dropDefault:safe']);
		assert.deepStrictEqual(ops(diffOf(withDefault('DF_c', '((0))', false), withDefault('DF_c', '((1))', false)), 'dbo.T'), ['alterDefault:safe']);
		assert.deepStrictEqual(ops(diffOf(withDefault('DF_c', '((0))', false), withDefault('DF_other', '((0))', false)), 'dbo.T'), ['alterDefault:safe']);
		assert.strictEqual(diffOf(withDefault('DF__T__c__1A2B3C4D', '((0))', true), withDefault('DF__T__c__99887766', '(( 0 ))', true)).identical, true);
	});
});

suite('schemaDiff: keys, indexes, constraints', () => {
	test('primary key: added and dropped are cautions; a renamed system-named one is not a change', () => {
		const plain = table('T');
		assert.deepStrictEqual(ops(diffOf(plain, table('T', { primaryKey: pk('PK_T', ['id']) })), 'dbo.T'), ['addPrimaryKey:caution']);
		assert.deepStrictEqual(ops(diffOf(table('T', { primaryKey: pk('PK_T', ['id']) }), plain), 'dbo.T'), ['dropPrimaryKey:caution']);
		assert.strictEqual(diffOf(table('T', { primaryKey: pk('PK__T__1', ['id'], { systemNamed: true }) }), table('T', { primaryKey: pk('PK__T__2', ['id'], { systemNamed: true }) })).identical, true);
		assert.deepStrictEqual(ops(diffOf(table('T', { primaryKey: pk('PK_T', ['id']) }), table('T', { primaryKey: pk('PK_T', ['id', 'b']) })), 'dbo.T'), ['alterPrimaryKey:caution']);
		assert.deepStrictEqual(ops(diffOf(table('T', { primaryKey: pk('PK_T', ['id']) }), table('T', { primaryKey: pk('PK_T', ['id'], { clustered: false }) })), 'dbo.T'), ['alterPrimaryKey:caution']);
	});

	test('unique constraints follow the same rules', () => {
		const u = (name, columns, systemNamed = false) => ({ name, systemNamed, clustered: false, columns: columns.map(c => ({ name: c, desc: false })) });
		assert.deepStrictEqual(ops(diffOf(table('T'), table('T', { uniques: [u('UQ', ['a'])] })), 'dbo.T'), ['addUnique:caution']);
		assert.deepStrictEqual(ops(diffOf(table('T', { uniques: [u('UQ', ['a'])] }), table('T')), 'dbo.T'), ['dropUnique:safe']);
		assert.deepStrictEqual(ops(diffOf(table('T', { uniques: [u('UQ', ['a'])] }), table('T', { uniques: [u('UQ', ['b'])] })), 'dbo.T'), ['alterUnique:caution']);
		assert.strictEqual(diffOf(table('T', { uniques: [u('UQ__T__1', ['a'], true)] }), table('T', { uniques: [u('UQ__T__2', ['a'], true)] })).identical, true);
	});

	test('indexes: by name; key order, INCLUDE (as a set), filter and direction count', () => {
		const alter = (a, b) => ops(diffOf(table('T', { indexes: [a] }), table('T', { indexes: [b] })), 'dbo.T');
		assert.deepStrictEqual(ops(diffOf(table('T'), table('T', { indexes: [ix('IX', ['a'])] })), 'dbo.T'), ['addIndex:safe']);
		assert.deepStrictEqual(ops(diffOf(table('T'), table('T', { indexes: [ix('IX', ['a'], { unique: true })] })), 'dbo.T'), ['addIndex:caution']);
		assert.deepStrictEqual(ops(diffOf(table('T', { indexes: [ix('IX', ['a'])] }), table('T')), 'dbo.T'), ['dropIndex:safe']);
		assert.deepStrictEqual(alter(ix('IX', ['a', 'b']), ix('IX', ['b', 'a'])), ['alterIndex:safe']);
		assert.deepStrictEqual(alter(ix('IX', ['a']), ix('IX', ['a'], { included: ['c'] })), ['alterIndex:safe']);
		assert.deepStrictEqual(alter(ix('IX', ['a']), ix('IX', ['a'], { filter: '([a]>(0))' })), ['alterIndex:safe']);
		assert.deepStrictEqual(alter(ix('IX', ['a']), ix('IX', ['a'], { unique: true })), ['alterIndex:caution']);
		assert.deepStrictEqual(alter(ix('IX', ['a']), ix('IX', ['a'], { disabled: true })), ['alterIndex:safe']);
		assert.strictEqual(diffOf(table('T', { indexes: [ix('IX', ['a'], { included: ['c', 'b'] })] }), table('T', { indexes: [ix('ix', ['A'], { included: ['B', 'C'] })] })).identical, true);
		const desc = ix('IX', ['a']);
		desc.columns[0].desc = true;
		assert.deepStrictEqual(alter(ix('IX', ['a']), desc), ['alterIndex:safe']);
	});

	test('foreign keys: added is a caution (the data may not fit), dropped is safe, a changed action is a caution', () => {
		const parent = fk('FK', ['p'], 'P', ['id']);
		assert.deepStrictEqual(ops(diffOf(table('T'), table('T', { foreignKeys: [parent] })), 'dbo.T'), ['addForeignKey:caution']);
		assert.deepStrictEqual(ops(diffOf(table('T', { foreignKeys: [parent] }), table('T')), 'dbo.T'), ['dropForeignKey:safe']);
		assert.deepStrictEqual(ops(diffOf(table('T', { foreignKeys: [parent] }), table('T', { foreignKeys: [fk('FK', ['p'], 'P', ['id'], { onDelete: 'CASCADE' })] })), 'dbo.T'), ['alterForeignKey:caution']);
		assert.deepStrictEqual(ops(diffOf(table('T', { foreignKeys: [parent] }), table('T', { foreignKeys: [fk('FK', ['p'], 'Q', ['id'])] })), 'dbo.T'), ['alterForeignKey:caution']);
		assert.deepStrictEqual(ops(diffOf(table('T', { foreignKeys: [parent] }), table('T', { foreignKeys: [fk('FK', ['p'], 'P', ['id'], { disabled: true })] })), 'dbo.T'), ['alterForeignKey:caution']);
		assert.strictEqual(diffOf(table('T', { foreignKeys: [fk('FK__T__1', ['p'], 'P', ['id'], { systemNamed: true })] }), table('T', { foreignKeys: [fk('FK__T__2', ['p'], 'P', ['id'], { systemNamed: true })] })).identical, true);
	});

	test('check constraints: by name, or by expression when the server named them', () => {
		const ck = (name, definition, systemNamed = false) => ({ name, systemNamed, definition, disabled: false });
		assert.deepStrictEqual(ops(diffOf(table('T'), table('T', { checks: [ck('CK', '([a]>(0))')] })), 'dbo.T'), ['addCheck:caution']);
		assert.deepStrictEqual(ops(diffOf(table('T', { checks: [ck('CK', '([a]>(0))')] }), table('T')), 'dbo.T'), ['dropCheck:safe']);
		assert.deepStrictEqual(ops(diffOf(table('T', { checks: [ck('CK', '([a]>(0))')] }), table('T', { checks: [ck('CK', '([a]>(1))')] })), 'dbo.T'), ['alterCheck:caution']);
		assert.strictEqual(diffOf(table('T', { checks: [ck('CK__T__1', '([a]>(0))', true)] }), table('T', { checks: [ck('CK__T__2', '( [a] > (0) )', true)] })).identical, true);
	});

	test('several changes of one table come out together, in one change', () => {
		const diff = diffOf(table('T', { columns: [column('id'), column('old')] }), table('T', { columns: [column('id'), column('new', { nullable: true })], indexes: [ix('IX', ['id'])] }));
		assert.strictEqual(diff.changes.length, 1);
		assert.deepStrictEqual(ops(diff, 'dbo.T'), ['dropColumn:destructive', 'addColumn:safe', 'addIndex:safe']);
		assert.deepStrictEqual(diff.summary.risks, { safe: 2, caution: 0, destructive: 1, manual: 0 });
	});
});

suite('schemaDiff: synonyms, sequences and user-defined types', () => {
	const synonym = (name, baseObject, schema = 'dbo') => ({ schema, name, baseObject });
	const sequence = (name, extra = {}, schema = 'dbo') => Object.assign({ schema, name, type: 'bigint', start: '1', increment: '1', min: '-9223372036854775808', max: '9223372036854775807', cycling: false, cached: false, cacheSize: null }, extra);
	const alias = (name, type = 'varchar(10)', nullable = false, schema = 'dbo') => ({ schema, name, kind: 'alias', type, nullable });
	const tableType = (name, columns, schema = 'dbo') => ({ schema, name, kind: 'table', columns });

	test('a synonym added, removed, or pointed elsewhere; brackets and case do not count', () => {
		const added = diffModels(model({}), model({ synonyms: [synonym('S', '[dbo].[T]')] }));
		assert.deepStrictEqual(added.changes.map(c => `${c.kind}:${c.name}:${c.status}`), ['synonym:dbo.S:added']);
		assert.deepStrictEqual(ops(added, 'dbo.S'), ['createSynonym:safe']);
		const removed = diffModels(model({ synonyms: [synonym('S', 'dbo.T')] }), model({}));
		assert.deepStrictEqual(ops(removed, 'dbo.S'), ['dropSynonym:safe']);
		assert.strictEqual(diffModels(model({ synonyms: [synonym('S', '[dbo].[T]')] }), model({ synonyms: [synonym('s', 'dbo.t')] })).identical, true);
		const altered = diffModels(model({ synonyms: [synonym('S', 'dbo.T')] }), model({ synonyms: [synonym('S', 'dbo.U')] }));
		assert.deepStrictEqual(ops(altered, 'dbo.S'), ['alterSynonym:safe']);
	});

	test('a sequence added, removed or altered; changing its type is a caution', () => {
		const base = sequence('Seq');
		const added = diffModels(model({}), model({ sequences: [base] }));
		assert.deepStrictEqual(ops(added, 'dbo.Seq'), ['createSequence:safe']);
		const removed = diffModels(model({ sequences: [base] }), model({}));
		assert.deepStrictEqual(ops(removed, 'dbo.Seq'), ['dropSequence:caution']);
		const altered = diffModels(model({ sequences: [base] }), model({ sequences: [sequence('Seq', { increment: '2', cycling: true })] }));
		assert.deepStrictEqual(ops(altered, 'dbo.Seq'), ['alterSequence:safe']);
		const retyped = diffModels(model({ sequences: [base] }), model({ sequences: [sequence('Seq', { type: 'int', max: '2147483647' })] }));
		assert.deepStrictEqual(ops(retyped, 'dbo.Seq'), ['alterSequence:caution']);
	});

	test('a user-defined type added, removed or changed; another kind is removed and added', () => {
		const code = alias('Code');
		const added = diffModels(model({}), model({ userTypes: [code] }));
		assert.deepStrictEqual(ops(added, 'dbo.Code'), ['createUserType:safe']);
		const removed = diffModels(model({ userTypes: [code] }), model({}));
		assert.deepStrictEqual(ops(removed, 'dbo.Code'), ['dropUserType:caution']);
		const wider = diffModels(model({ userTypes: [code] }), model({ userTypes: [alias('Code', 'varchar(20)')] }));
		assert.deepStrictEqual(ops(wider, 'dbo.Code'), ['alterUserType:caution']);
		const nullable = diffModels(model({ userTypes: [code] }), model({ userTypes: [alias('Code', 'varchar(10)', true)] }));
		assert.deepStrictEqual(ops(nullable, 'dbo.Code'), ['alterUserType:caution']);
		const ids = tableType('Ids', [{ name: 'id', type: 'int', nullable: false }]);
		const ids2 = tableType('Ids', [{ name: 'id', type: 'bigint', nullable: false }]);
		assert.deepStrictEqual(ops(diffModels(model({ userTypes: [ids] }), model({ userTypes: [ids2] })), 'dbo.Ids'), ['alterUserType:caution']);
		const kinds = diffModels(model({ userTypes: [code] }), model({ userTypes: [tableType('Code', [{ name: 'id', type: 'int', nullable: false }])] }));
		assert.deepStrictEqual(kinds.changes.map(c => `${c.kind}:${c.name}:${c.status}`), ['userType:dbo.Code:removed', 'userType:dbo.Code:added']);
	});
});

suite('schemaDiff.normalizeExpression', () => {
	test('blanks and case are ignored outside string literals, kept inside', () => {
		assert.strictEqual(normalizeExpression('( UPPER( [Name] ) )'), 'upper([name])');
		assert.strictEqual(normalizeExpression("([a]='Hello  World')"), "[a]='Hello  World'");
		assert.strictEqual(normalizeExpression("([a] = 'It''s  Ok')"), "[a]='It''s  Ok'");
		assert.notStrictEqual(normalizeExpression("([a]='X')"), normalizeExpression("([a]='x')"));
		assert.strictEqual(normalizeExpression(null), null);
	});
});

suite('schemaDiff: what is the same, and what is not', () => {
	test('the parentheses the server adds are not a difference', () => {
		for (const [a, b] of [['((0))', '(0)'], ['(0)', '0'], ["([a]=((1)))", '([a]=(1))'], ["('O')", "(('O'))"], ['((-1))', '(-1)']]) assert.strictEqual(normalizeExpression(a), normalizeExpression(b), `${a} ${b}`);
		for (const [a, b] of [['(1)+(2)', '1)+(2'], ['abs(1)', 'abs1'], ["'(0)'", "'0'"], ['([a]+(1))*(2)', '[a]+(1)*(2)']]) assert.notStrictEqual(normalizeExpression(a), normalizeExpression(b), `${a} ${b}`);
	});

	test('in a case-sensitive database, names that differ by the case are other objects', () => {
		const sensitive = tables => Object.assign(model({ tables }), { collation: 'French_CS_AS' });
		const diff = diffModels(sensitive([table('Client')]), sensitive([table('Client'), table('CLIENT', { columns: [column('ID')] })]));
		assert.deepStrictEqual(diff.changes.map(c => `${c.name}:${c.status}`), ['dbo.CLIENT:added']);
		assert.deepStrictEqual(ops(diffModels(sensitive([table('T', { columns: [column('nom')] })]), sensitive([table('T', { columns: [column('NOM')] })])), 'dbo.T'), ['dropColumn:destructive', 'addColumn:caution']);
		assert.strictEqual(diffModels(model({ tables: [table('Client')] }), model({ tables: [table('CLIENT')] })).identical, true);
	});

	test('the indexes of a view, and a function that becomes a table, are differences', () => {
		const view = indexes => model({ modules: [mod('view', 'v', 'CREATE VIEW v AS SELECT 1 a', { indexes })] });
		assert.deepStrictEqual(diffModels(view([ix('IX', ['a'], { clustered: true, unique: true })]), view([])).changes[0].ops[0].what, ['indexes']);
		const fn = (code, text) => model({ modules: [mod('function', 'f', text, { code })] });
		const op = diffModels(fn('FN', 'CREATE FUNCTION f() RETURNS int AS BEGIN RETURN 1 END'), fn('IF', 'CREATE FUNCTION f() RETURNS TABLE AS RETURN SELECT 1 a')).changes[0].ops[0];
		assert.deepStrictEqual([op.op, op.what], ['recreate', ['definition', 'kind']]);
	});
});
