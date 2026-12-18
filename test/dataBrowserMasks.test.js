const assert = require('assert');
const db = require('../webview/dataBrowserManager');
const literal = require('../database/dataBrowser');

const col = (name, baseType, extra = {}) => Object.assign({ name, type: baseType, baseType, nullable: true }, extra);
const maskOf = (baseType, extra = {}) => db.dbMaskForColumn(col('C', baseType, extra));
const apply = (baseType, value, extra = {}) => db.dbApplyMask(maskOf(baseType, extra), value);

suite('dataBrowser masks: which mask a column gets', () => {
	test('integers take digits only, with a sign except tinyint', () => {
		assert.deepStrictEqual(maskOf('int'), { kind: 'integer', signed: true, maxDigits: 10, hint: 'int whole number' });
		assert.strictEqual(maskOf('bigint').maxDigits, 19);
		assert.strictEqual(maskOf('smallint').maxDigits, 5);
		assert.strictEqual(maskOf('tinyint').signed, false);
		assert.strictEqual(maskOf('tinyint').maxDigits, 3);
	});

	test('strings cap their length; max, text and ntext are free', () => {
		assert.deepStrictEqual(maskOf('nvarchar', { type: 'nvarchar(50)' }), { kind: 'text', maxLength: 50 });
		assert.deepStrictEqual(maskOf('varchar', { type: 'varchar(20)' }), { kind: 'text', maxLength: 20 });
		assert.deepStrictEqual(maskOf('char', { type: 'char(10)' }), { kind: 'text', maxLength: 10 });
		assert.strictEqual(maskOf('varchar', { type: 'varchar(max)' }), null);
		assert.strictEqual(maskOf('text'), null);
		assert.strictEqual(maskOf('ntext'), null);
		assert.deepStrictEqual(maskOf('sysname'), { kind: 'text', maxLength: 128 });
	});

	test('decimals carry their scale and integer digits', () => {
		assert.strictEqual(maskOf('decimal', { type: 'decimal(18,2)' }).kind, 'decimal');
		assert.strictEqual(maskOf('decimal', { type: 'decimal(18,2)' }).scale, 2);
		assert.strictEqual(maskOf('decimal', { type: 'decimal(18,2)' }).intDigits, 16);
		assert.strictEqual(maskOf('numeric', { type: 'numeric(9,3)' }).scale, 3);
		assert.strictEqual(maskOf('numeric', { type: 'numeric(9,3)' }).intDigits, 6);
		assert.strictEqual(maskOf('decimal').scale, 0);
		assert.strictEqual(maskOf('decimal').intDigits, 18);
		assert.strictEqual(maskOf('money').scale, 4);
		assert.strictEqual(maskOf('money').intDigits, 15);
		assert.strictEqual(maskOf('smallmoney').scale, 4);
		assert.strictEqual(maskOf('smallmoney').intDigits, 6);
	});

	test('date/time, GUID, bit and binary columns get their own mask', () => {
		assert.strictEqual(maskOf('float').kind, 'float');
		assert.strictEqual(maskOf('real').kind, 'float');
		assert.strictEqual(maskOf('bit').kind, 'bit');
		assert.strictEqual(maskOf('date').kind, 'date');
		assert.deepStrictEqual(maskOf('time', { type: 'time(3)' }), { kind: 'time', scale: 3, hint: 'hh:mm:ss.fff' });
		assert.strictEqual(maskOf('time').scale, 7);
		assert.strictEqual(maskOf('datetime').scale, 3);
		assert.strictEqual(maskOf('datetime2').scale, 7);
		assert.strictEqual(maskOf('datetime2', { type: 'datetime2(4)' }).scale, 4);
		assert.strictEqual(maskOf('smalldatetime').scale, 0);
		assert.strictEqual(maskOf('datetimeoffset').kind, 'datetimeoffset');
		assert.strictEqual(maskOf('datetimeoffset', { type: 'datetimeoffset(2)' }).scale, 2);
		assert.strictEqual(maskOf('uniqueidentifier').kind, 'guid');
		assert.deepStrictEqual(maskOf('binary', { type: 'binary(4)' }), { kind: 'hex', maxBytes: 4, hint: '0x hex digits (up to 4 bytes)' });
		assert.strictEqual(maskOf('varbinary', { type: 'varbinary(max)' }).maxBytes, null);
		assert.strictEqual(maskOf('image').maxBytes, null);
		assert.strictEqual(maskOf('xml'), null);
		assert.strictEqual(db.dbMaskForColumn(null), null);
		assert.strictEqual(db.dbMaskForColumn(col('X', 'geometry')), null);
	});
});

suite('dataBrowser masks: what each mask keeps', () => {
	test('integers drop letters and extra digits; the sign is only kept at the start', () => {
		assert.strictEqual(apply('int', 'a12b'), '12');
		assert.strictEqual(apply('int', ' -12x'), '-12');
		assert.strictEqual(apply('int', '12-3'), '123');
		assert.strictEqual(apply('int', '12345678901'), '1234567890');
		assert.strictEqual(apply('tinyint', '-7'), '7');
		assert.strictEqual(apply('bigint', '123456789012345678901'), '1234567890123456789');
	});

	test('decimals keep one dot, the scale and the integer digits', () => {
		assert.strictEqual(apply('decimal', '1a2.3.4', { type: 'decimal(18,2)' }), '12.34');
		assert.strictEqual(apply('decimal', '12.345', { type: 'decimal(18,2)' }), '12.34');
		assert.strictEqual(apply('decimal', '-12.345', { type: 'decimal(18,2)' }), '-12.34');
		assert.strictEqual(apply('decimal', '.5', { type: 'decimal(18,2)' }), '.5');
		assert.strictEqual(apply('decimal', 'abc', { type: 'decimal(18,2)' }), '');
		assert.strictEqual(apply('decimal', '12.5', { type: 'decimal(4,0)' }), '12');
		assert.strictEqual(apply('decimal', '123.45', { type: 'decimal(4,2)' }), '12.45');
		assert.strictEqual(apply('money', '12.34567'), '12.3456');
	});

	test('floats keep a decimal point and an exponent', () => {
		assert.strictEqual(apply('float', '1a.2.3e-4x'), '1.23e-4');
		assert.strictEqual(apply('float', '1e'), '1e');
		assert.strictEqual(apply('float', '1.5E+2'), '1.5e+2');
		assert.strictEqual(apply('float', '--5'), '-5');
		assert.strictEqual(apply('float', 'abc'), '');
	});

	test('bit accepts 0, 1, true and false only', () => {
		assert.strictEqual(apply('bit', '1'), '1');
		assert.strictEqual(apply('bit', '0'), '0');
		assert.strictEqual(apply('bit', 'true'), '1');
		assert.strictEqual(apply('bit', 'FALSE'), '0');
		assert.strictEqual(apply('bit', '2'), '');
		assert.strictEqual(apply('bit', '10'), '1');
	});

	test('dates and times get their separators as the digits come', () => {
		assert.strictEqual(apply('date', '20240102'), '2024-01-02');
		assert.strictEqual(apply('date', '2024-01-02'), '2024-01-02');
		assert.strictEqual(apply('date', '2024'), '2024');
		assert.strictEqual(apply('date', '2024-01'), '2024-01');
		assert.strictEqual(apply('date', '202401029'), '2024-01-02');
		assert.strictEqual(apply('time', '093045', { type: 'time(3)' }), '09:30:45');
		assert.strictEqual(apply('time', '093045123', { type: 'time(3)' }), '09:30:45.123');
		assert.strictEqual(apply('time', '0930451234', { type: 'time(3)' }), '09:30:45.123');
		assert.strictEqual(apply('time', '093045', { type: 'time(0)' }), '09:30:45');
	});

	test('datetimes use the T separator, with the fraction of the declared scale', () => {
		assert.strictEqual(apply('datetime', '20240102030405', { type: 'datetime' }), '2024-01-02T03:04:05');
		assert.strictEqual(apply('datetime', '20240102030405123', { type: 'datetime' }), '2024-01-02T03:04:05.123');
		assert.strictEqual(apply('datetime2', '202401020304051239', { type: 'datetime2(3)' }), '2024-01-02T03:04:05.123');
		assert.strictEqual(apply('datetime2', '202401020304051234567', { type: 'datetime2' }), '2024-01-02T03:04:05.1234567');
		assert.strictEqual(apply('smalldatetime', '202401020304059', { type: 'smalldatetime' }), '2024-01-02T03:04:05');
	});

	test('datetimeoffset keeps its time zone (Z or a signed hh:mm)', () => {
		assert.strictEqual(apply('datetimeoffset', '2024-01-02T03:04:05+01:00', { type: 'datetimeoffset(7)' }), '2024-01-02T03:04:05+01:00');
		assert.strictEqual(apply('datetimeoffset', '202401020304051234567+0100', { type: 'datetimeoffset(7)' }), '2024-01-02T03:04:05.1234567+01:00');
		assert.strictEqual(apply('datetimeoffset', '2024-01-02T03:04:05-05:30', { type: 'datetimeoffset(7)' }), '2024-01-02T03:04:05-05:30');
		assert.strictEqual(apply('datetimeoffset', '20240102030405Z', { type: 'datetimeoffset(7)' }), '2024-01-02T03:04:05Z');
		assert.strictEqual(apply('datetimeoffset', '2024010203040525+02:00', { type: 'datetimeoffset(2)' }), '2024-01-02T03:04:05.25+02:00');
		assert.strictEqual(apply('datetimeoffset', '2024', { type: 'datetimeoffset(7)' }), '2024');
	});

	test('a GUID gets its dashes and stops at 32 hex digits', () => {
		assert.strictEqual(apply('uniqueidentifier', 'a1b2c3d4e5f60718293a4b5c6d7e8f90'), 'a1b2c3d4-e5f6-0718-293a-4b5c6d7e8f90');
		assert.strictEqual(apply('uniqueidentifier', '{A1B2C3D4-E5F6-0718-293A-4B5C6D7E8F90}'), 'A1B2C3D4-E5F6-0718-293A-4B5C6D7E8F90');
		assert.strictEqual(apply('uniqueidentifier', '1234567890'), '12345678-90');
		assert.strictEqual(apply('uniqueidentifier', 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4'), 'a1b2c3d4-e5f6-0718-293a-4b5c6d7e8f90');
		assert.strictEqual(apply('uniqueidentifier', 'xyz'), '');
	});

	test('binary data keeps 0x and hex digits up to the declared length', () => {
		assert.strictEqual(apply('binary', 'AB', { type: 'binary(4)' }), '0xAB');
		assert.strictEqual(apply('binary', '0x12ab', { type: 'binary(4)' }), '0x12ab');
		assert.strictEqual(apply('binary', '0xA1B2C3D4E5F6', { type: 'binary(4)' }), '0xA1B2C3D4');
		assert.strictEqual(apply('binary', '0xAB CD', { type: 'binary(4)' }), '0xABCD');
		assert.strictEqual(apply('binary', 'zz', { type: 'binary(4)' }), '');
		assert.strictEqual(apply('binary', '0x', { type: 'binary(4)' }), '0x');
		assert.strictEqual(apply('varbinary', 'A1B2C3D4E5F60718293A4B5C6D7E8F90', { type: 'varbinary(max)' }), '0xA1B2C3D4E5F60718293A4B5C6D7E8F90');
	});

	test('text columns stop at their declared length, counting characters', () => {
		assert.strictEqual(apply('nvarchar', 'abcdefgh', { type: 'nvarchar(5)' }), 'abcde');
		assert.strictEqual(apply('nvarchar', 'ééé', { type: 'nvarchar(2)' }), 'éé');
		assert.strictEqual(apply('nvarchar', '😀x', { type: 'nvarchar(1)' }), '😀');
		assert.strictEqual(db.dbApplyMask(null, 'anything'), 'anything');
	});
});

suite('dataBrowser masks: the generated SQL accepts the masked value', () => {
	test('masked values become valid T-SQL literals', () => {
		const dateCol = col('D', 'date', { nullable: false });
		assert.strictEqual(literal.literalFromText(dateCol, db.dbApplyMask(db.dbMaskForColumn(dateCol), '20240102')), "CONVERT(date, N'2024-01-02', 23)");
		const guidCol = col('G', 'uniqueidentifier', { nullable: false });
		assert.strictEqual(literal.literalFromText(guidCol, db.dbApplyMask(db.dbMaskForColumn(guidCol), 'A1B2C3D4E5F60718293A4B5C6D7E8F90')), "CONVERT(uniqueidentifier, N'A1B2C3D4-E5F6-0718-293A-4B5C6D7E8F90')");
		const bitCol = col('B', 'bit', { nullable: false });
		assert.strictEqual(literal.literalFromText(bitCol, db.dbApplyMask(db.dbMaskForColumn(bitCol), 'true')), '1');
		const priceCol = col('P', 'decimal', { type: 'decimal(18,2)', nullable: false });
		assert.strictEqual(literal.literalFromText(priceCol, db.dbApplyMask(db.dbMaskForColumn(priceCol), '1a2.345')), '12.34');
		const atCol = col('A', 'datetime2', { type: 'datetime2(3)', nullable: false });
		assert.strictEqual(literal.literalFromText(atCol, db.dbApplyMask(db.dbMaskForColumn(atCol), '20240102030405123')), "CONVERT(datetime2, N'2024-01-02T03:04:05.123', 126)");
	});
});

// The field as an edit leaves it, with | for the caret.
const editField = (mask, typed, previous) => {
	const caret = typed.indexOf('|');
	const next = db.dbMaskEdit(mask, typed.replace('|', ''), caret, previous);
	return next.value.slice(0, next.caret) + '|' + next.value.slice(next.caret);
};
// Types one character after the other where the caret is.
const typeAt = (mask, field, keys) => {
	for (const key of keys) {
		const caret = field.indexOf('|');
		const previous = field.replace('|', '');
		field = editField(mask, field.slice(0, caret) + key + '|' + field.slice(caret + 1), previous);
	}
	return field;
};

suite('dataBrowser masks: alias types', () => {
	test('the arguments come from the system type', () => {
		const price = maskOf('decimal', { type: 'price', storageType: 'decimal(10,2)' });
		assert.strictEqual(price.scale, 2);
		assert.strictEqual(db.dbApplyMask(price, '10.50'), '10.50');
		assert.deepStrictEqual(maskOf('nvarchar', { type: 'code', storageType: 'nvarchar(8)' }), { kind: 'text', maxLength: 8 });
		assert.strictEqual(maskOf('varbinary', { type: 'digest', storageType: 'varbinary(4)' }).maxBytes, 4);
	});
});

suite('dataBrowser masks: typing', () => {
	test('0x can be typed before the hex digits', () => {
		const hex = maskOf('varbinary', { type: 'varbinary(4)' });
		assert.strictEqual(typeAt(hex, '|', '0xABC'), '0xABC|');
		assert.strictEqual(typeAt(hex, '|', '0'), '0|');
		assert.strictEqual(typeAt(hex, '|', 'AB'), '0xAB|');
	});

	test('the caret stays where the text is typed', () => {
		const date = maskOf('date');
		// The month "01" of 2024-01-02 selected, then "12" typed over it.
		assert.strictEqual(typeAt(date, '2024-|-02', '12'), '2024-12|-02');
		assert.strictEqual(typeAt(maskOf('int'), '1|4', '23'), '123|4');
		assert.strictEqual(typeAt(maskOf('int'), '1|4', 'x'), '1|4');
	});

	test('a full field refuses what would push its end off', () => {
		const text = maskOf('nvarchar', { type: 'nvarchar(5)' });
		assert.strictEqual(typeAt(text, '|abcde', 'X'), '|abcde');
		assert.strictEqual(typeAt(text, 'abcde|', 'X'), 'abcde|');
		assert.strictEqual(typeAt(maskOf('date'), '2024-|01-02', '9'), '2024-|01-02');
		assert.strictEqual(typeAt(maskOf('decimal', { type: 'decimal(4,2)' }), '|12.34', '9'), '|12.34');
		assert.strictEqual(typeAt(maskOf('decimal', { type: 'decimal(4,2)' }), '12.3|4', '9'), '12.3|4');
	});
});
