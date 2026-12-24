const assert = require('assert');
const { parameterDefaults } = require('../database/parameterDefaults');

suite('parameterDefaults: read in the text of the module', () => {
	const cases = [
		['CREATE PROC dbo.p @a int = 1, @b decimal(10,2) = -4.5, @c nvarchar(max) = N\'it\'\'s, ok\' OUTPUT, @d date, @e varchar(10) = abc AS SELECT @x = 3',
			{ '@a': '1', '@b': '-4.5', '@c': "N'it''s, ok'", '@e': 'abc' }],
		['-- @z int = 9\nCREATE PROCEDURE p (@A int = null /* x, y */, @b dbo.T READONLY, @f float = 1e-5) WITH RECOMPILE AS BEGIN SELECT 1 END', { '@a': 'null', '@f': '1e-5' }],
		['CREATE FUNCTION dbo.f(@i int = 5, @j AS varchar(3) = \'x\') RETURNS int AS BEGIN DECLARE @k int = 3 RETURN 1 END', { '@i': '5', '@j': "'x'" }],
		['CREATE FUNCTION f() RETURNS @t TABLE (a int DEFAULT 3) AS BEGIN RETURN END', {}],
		['CREATE PROC p AS DECLARE @z int = 4', {}],
		['CREATE PROC p @q int AS DECLARE @z int = 4', {}],
		['CREATE PROC p @q numeric(18, 2) = .5, @r varbinary(8) = 0xAB, @s [dbo].[ty] = "d" AS SELECT 1', { '@q': '.5', '@r': '0xAB', '@s': '"d"' }]
	];
	for (const [text, expected] of cases) test(text.slice(0, 60), () => assert.deepStrictEqual(parameterDefaults(text), expected));

	test('no text, or a text that is not a module, has none', () => {
		for (const text of [null, undefined, '', 'SELECT 1', 'CREATE PROC']) assert.deepStrictEqual(parameterDefaults(text), {});
	});
});
