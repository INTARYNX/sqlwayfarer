const assert = require('assert');
const csvImport = require('../database/csvImport');
const CsvImport = require('../database/csvImport');

const COLUMNS = [
	{ name: 'Id', type: 'int', baseType: 'int', nullable: false, identity: true, computed: false },
	{ name: 'Name', type: 'nvarchar(50)', baseType: 'nvarchar', nullable: true, identity: false, computed: false },
	{ name: 'Price', type: 'decimal(18,2)', baseType: 'decimal', nullable: true, identity: false, computed: false },
	{ name: 'CreatedAt', type: 'datetime2', baseType: 'datetime2', nullable: true, identity: false, computed: false },
	{ name: 'Code', type: 'nvarchar(20)', baseType: 'nvarchar', nullable: false, identity: false, computed: false },
	{ name: 'Total', type: 'decimal(18,2)', baseType: 'decimal', nullable: true, identity: false, computed: true }
];
const META = { database: 'Demo', schema: 'dbo', name: 'People', type: 'table', columns: COLUMNS, key: ['Id'], editable: true };

suite('csvImport: decoding, delimiter detection and parsing', () => {
	test('decodeImportBuffer reads UTF-8 with BOM, UTF-16 LE/BE with BOM, and falls back to Windows-1252', () => {
		const text = 'Name,Price\nWidget,1';
		assert.strictEqual(CsvImport.decodeImportBuffer(Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')])), text);
		assert.strictEqual(CsvImport.decodeImportBuffer(Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')])), text);
		const beBody = Buffer.from(text, 'utf16le');
		beBody.swap16();
		assert.strictEqual(CsvImport.decodeImportBuffer(Buffer.concat([Buffer.from([0xFE, 0xFF]), beBody])), text);
		assert.strictEqual(CsvImport.decodeImportBuffer(Buffer.from('café', 'utf8')), 'café');
		assert.strictEqual(CsvImport.decodeImportBuffer(Buffer.from([0x63, 0x61, 0x66, 0xE9])), 'café');
	});

	test('the delimiter is detected from the first records, ignoring delimiters inside quotes', () => {
		assert.strictEqual(CsvImport.parseDelimited('Name,Price\nWidget,1\n').delimiterName, 'comma');
		assert.strictEqual(CsvImport.parseDelimited('Name;Note\nA;"hello, world"\n').delimiterName, 'semicolon');
		assert.strictEqual(CsvImport.parseDelimited('A\tB\n1\t2').delimiterName, 'tab');
		assert.strictEqual(CsvImport.parseDelimited('A|B\n1|2').delimiterName, 'pipe');
		assert.strictEqual(CsvImport.parseDelimited('A;B\n1;2', { delimiter: 'comma' }).delimiterName, 'comma');
		assert.deepStrictEqual(CsvImport.parseDelimited('A;B\n1;2', { delimiter: 'comma' }).rows, [['A;B'], ['1;2']]);
	});

	test('an Excel sep= line sets the delimiter and is not a data row', () => {
		const parsed = CsvImport.parseDelimited('sep=;\r\nName;Price\r\nWidget;12.50\r\n');
		assert.strictEqual(parsed.delimiterName, 'semicolon');
		assert.deepStrictEqual(parsed.rows, [['Name', 'Price'], ['Widget', '12.50']]);
	});

	test('records keep quoted delimiters and newlines, unescape doubled quotes, and ignore blank lines', () => {
		const rows = CsvImport.parseDelimited('A,B,C\r\n\r\n"x, y","say ""hi""","line1\nline2"\r\nlast,2,3\r\n').rows;
		assert.deepStrictEqual(rows, [
			['A', 'B', 'C'],
			['x, y', 'say "hi"', 'line1\nline2'],
			['last', '2', '3']
		]);
	});

	test('an unknown delimiter is refused', () => {
		assert.throws(() => CsvImport.parseDelimited('A,B', { delimiter: 'colon' }), /Unknown delimiter/);
	});
});

suite('csvImport: analysis and default mapping', () => {
	test('header names match table columns regardless of case, spaces, underscores and dashes, and ignore identity/computed columns', () => {
		const analysis = CsvImport.analyzeImport('name,price,code\nWidget,12.50,A1\n', META);
		assert.strictEqual(analysis.hasHeader, true);
		assert.strictEqual(analysis.delimiter, 'comma');
		assert.strictEqual(analysis.rowCount, 1);
		assert.deepStrictEqual(analysis.headers, ['name', 'price', 'code']);
		assert.deepStrictEqual(analysis.mapping, [
			{ column: 'Name', sourceIndex: 0 },
			{ column: 'Price', sourceIndex: 1 },
			{ column: 'CreatedAt', sourceIndex: null },
			{ column: 'Code', sourceIndex: 2 }
		]);
		assert.deepStrictEqual(analysis.sample, [['Widget', '12.50', 'A1']]);
	});

	test('normalized headers match spaced or underscored names', () => {
		const meta = Object.assign({}, META, { columns: [
			{ name: 'FirstName', type: 'nvarchar(50)', baseType: 'nvarchar', nullable: true, identity: false, computed: false },
			{ name: 'Order_Total', type: 'decimal(18,2)', baseType: 'decimal', nullable: true, identity: false, computed: false }
		] });
		const analysis = CsvImport.analyzeImport('First Name,Order-Total\nAlice,10\n', meta);
		assert.deepStrictEqual(analysis.mapping, [
			{ column: 'FirstName', sourceIndex: 0 },
			{ column: 'Order_Total', sourceIndex: 1 }
		]);
	});

	test('without a header, or with headers matching no column, columns map by position', () => {
		const noHeader = CsvImport.analyzeImport('Widget,12.50,A1\n', META);
		assert.strictEqual(noHeader.hasHeader, false);
		assert.deepStrictEqual(noHeader.headers, ['Column 1', 'Column 2', 'Column 3']);
		assert.deepStrictEqual(noHeader.mapping, [
			{ column: 'Name', sourceIndex: 0 },
			{ column: 'Price', sourceIndex: 1 },
			{ column: 'CreatedAt', sourceIndex: 2 },
			{ column: 'Code', sourceIndex: null }
		]);

		const arbitrary = CsvImport.analyzeImport('Col A,Col B\nWidget,12.50\n', META, { hasHeader: true });
		assert.strictEqual(arbitrary.hasHeader, true);
		assert.deepStrictEqual(arbitrary.headers, ['Col A', 'Col B']);
		assert.deepStrictEqual(arbitrary.mapping.map(m => m.sourceIndex), [0, 1, null, null]);
	});

	test('rows shorter than the header are padded in the sample, and dataRows keeps every record', () => {
		const analysis = CsvImport.analyzeImport('Name,Price\nWidget\nGadget,2\n', META, { hasHeader: true });
		assert.strictEqual(analysis.rowCount, 2);
		assert.deepStrictEqual(analysis.sample, [['Widget', ''], ['Gadget', '2']]);
		assert.strictEqual(analysis.dataRows.length, 2);
		const preview = CsvImport.importPreview(analysis);
		assert.strictEqual(preview.dataRows, undefined);
		assert.strictEqual(preview.rowCount, 2);
	});

	test('an empty file, a view, a table with no writable column, and too many rows are refused', () => {
		assert.throws(() => CsvImport.analyzeImport('\n  \n', META), /empty/i);
		assert.throws(() => CsvImport.analyzeImport('Name\nA', Object.assign({}, META, { type: 'view' })), /Only tables/);
		assert.throws(() => CsvImport.analyzeImport('A\n1', Object.assign({}, META, { columns: [COLUMNS[0], COLUMNS[5]] })), /no writable column/);
		const many = Array.from({ length: CsvImport.MAX_IMPORT_ROWS + 1 }, (_, i) => `x${i}`).join('\n');
		assert.throws(() => CsvImport.analyzeImport(many, META, { hasHeader: false }), /at most 10000 rows/);
	});
});

suite('csvImport: building the INSERT script', () => {
	const MAPPING = [
		{ column: 'Name', sourceIndex: 0 },
		{ column: 'Price', sourceIndex: 1 },
		{ column: 'Code', sourceIndex: 2 }
	];

	test('builds one INSERT per row inside the transaction, in table column order, with typed literals', () => {
		const built = CsvImport.buildImportScript(META, [['Widget', '12.50', 'A1'], ['Gadget', '3.5', 'B2']], [
			{ column: 'Code', sourceIndex: 2 },
			{ column: 'Name', sourceIndex: 0 },
			{ column: 'Price', sourceIndex: 1 }
		], { database: 'Demo', now: new Date('2026-12-18T10:00:00Z'), columnCount: 3 });
		assert.strictEqual(built.steps, 2);
		assert.deepStrictEqual(built.summary, { deletes: 0, updates: 0, inserts: 2 });
		assert.ok(built.script.includes('INSERT INTO [dbo].[People] ([Name], [Price], [Code]) VALUES (N\'Widget\', 12.50, N\'A1\');'));
		assert.ok(built.script.includes('INSERT INTO [dbo].[People] ([Name], [Price], [Code]) VALUES (N\'Gadget\', 3.5, N\'B2\');'));
		assert.ok(built.script.includes('BEGIN TRANSACTION;'));
		assert.ok(built.script.includes('-- 0 update(s), 2 insert(s), 0 delete(s)'));
		assert.ok(built.script.includes('Database: Demo'));
	});

	test('an empty cell is NULL on a nullable column and the empty string on a NOT NULL string column', () => {
		const built = CsvImport.buildImportScript(META, [['', '', '']], MAPPING, { columnCount: 3 });
		assert.ok(built.script.includes('INSERT INTO [dbo].[People] ([Name], [Price], [Code]) VALUES (NULL, NULL, N\'\');'));
	});

	test('an invalid value names the data row and the column', () => {
		assert.throws(() => CsvImport.buildImportScript(META, [['Widget', '12.50', 'A1'], ['Gadget', 'abc', 'B2']], MAPPING, { columnCount: 3 }),
			/Row 2: \[Price\] expects a number\./);
	});

	test('mapping entries must name writable columns and valid CSV columns; at least one must be mapped', () => {
		assert.throws(() => CsvImport.buildImportScript(META, [['x', '1', 'A']], [{ column: 'Total', sourceIndex: 0 }], { columnCount: 3 }),
			/Unknown or read-only column: Total/);
		assert.throws(() => CsvImport.buildImportScript(META, [['x', '1', 'A']], [{ column: 'Name', sourceIndex: 5 }], { columnCount: 3 }),
			/does not exist in the file/);
		assert.throws(() => CsvImport.buildImportScript(META, [['x', '1', 'A']], [], { columnCount: 3 }),
			/Map at least one CSV column/);
		assert.throws(() => CsvImport.buildImportScript(META, [], MAPPING, { columnCount: 3 }),
			/no data rows to import/);
	});

	suite('the way another country writes', () => {
		const table = { schema: 'dbo', name: 'T', type: 'table', key: ['id'], columns: [
			{ name: 'price', type: 'decimal(10,2)', baseType: 'decimal', storageType: 'decimal(10,2)', nullable: true },
			{ name: 'day', type: 'date', baseType: 'date', storageType: 'date', nullable: true },
			{ name: 'label', type: 'varchar(5)', baseType: 'varchar', storageType: 'varchar(5)', nullable: true }
		] };
		const mapping = ['price', 'day', 'label'].map((column, sourceIndex) => ({ column, sourceIndex }));
		const script = (rows, delimiter = 'comma') => csvImport.buildImportScript(table, rows, mapping, { delimiter }).script;

		test('a decimal comma and a day with dots, said in the script', () => {
			const text = script([['1\'234,50', '31.12.2026', 'a'], ['12,5', '01.02.2026', 'b'], ['7', '', '']], 'semicolon');
			assert.match(text, /VALUES \(1234\.50, CONVERT\(date, N'2026-12-31', 23\), N'a'\)/);
			assert.match(text, /VALUES \(12\.5, CONVERT\(date, N'2026-02-01', 23\), N'b'\)/);
			assert.match(text, /VALUES \(7, NULL, NULL\)/);
			assert.match(text, /-- \[price\] was read with a decimal comma\./);
			assert.match(text, /-- \[day\] was read with the day before the month\./);
		});

		test('the thousands of an English file, and the month first', () => {
			const text = script([['1,234.50', '12/31/2026', 'a'], ['3', '2/1/2026', 'b']]);
			assert.match(text, /VALUES \(1234\.50, CONVERT\(date, N'2026-12-31', 23\)/);
			assert.match(text, /VALUES \(3, CONVERT\(date, N'2026-02-01', 23\)/);
		});

		test('what can be read in two ways is an error, never a guess', () => {
			assert.throws(() => script([['1,234', '2026-01-01', 'a']]), /\[price\] expects a number/);
			assert.throws(() => script([['1', '03/04/2026', 'a']]), /\[day\] expects a date/);
			assert.throws(() => script([['12.5', '2026-01-01', 'a'], ['12,5', '2026-01-01', 'a']], 'semicolon'), /\[price\] expects a number/);
		});

		test('every error at once, a text too long among them', () => {
			assert.throws(() => script([['x', '2026-01-01', 'a'], ['1', '2026-01-01', 'abcdef']]), error => /Row 1: \[price\]/.test(error.message) && /Row 2: \[label\] holds 5 characters, and this text has 6/.test(error.message));
		});

		test('a letter the column may not hold is said', () => {
			assert.match(script([['1', '2026-01-01', 'Łódź']]), /-- \[label\] is not a Unicode column/);
		});
	});
});
