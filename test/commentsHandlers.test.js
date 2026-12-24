'use strict';

const assert = require('assert');
const CommentsHandlers = require('../panels/handlers/CommentsHandlers');

suite('CommentsHandlers: what is asked before a description is written', () => {
	const run = async ({ production = false, answer = true }, method, ...args) => {
		const posts = [];
		const asked = [];
		const written = [];
		const service = new Proxy({}, { get: (_target, name) => async (...rest) => { written.push([name, ...rest]); return { success: true, message: 'done' }; } });
		const handlers = new CommentsHandlers(post => posts.push(post), service, { confirm: async question => { asked.push(question); return answer; }, isProduction: () => production, getServerName: () => 'srv' });
		await handlers[method](...args);
		return { posts, asked, written };
	};

	test('a change is written at once, a deletion is asked', async () => {
		const change = await run({}, 'handleUpdateColumnDescription', 'Db', 'dbo.T', 'c', 'text');
		assert.deepStrictEqual([change.asked, change.written.length], [[], 1]);
		const deleted = await run({}, 'handleUpdateColumnDescription', 'Db', 'dbo.T', 'c', '');
		assert.deepStrictEqual([deleted.asked, deleted.written.length], [['Delete the description of dbo.T.c?'], 1]);
	});

	test('on a production connection everything is asked, and "no" writes nothing', async () => {
		const { asked, written, posts } = await run({ production: true, answer: false }, 'handleUpdateTableDescription', 'Db', 'dbo.T', 'text');
		assert.deepStrictEqual([asked, written], [['PRODUCTION: Change the description of dbo.T?'], []]);
		assert.deepStrictEqual(posts, [{ command: 'updateDescriptionResult', success: false, cancelled: true, message: 'Nothing was changed.', type: 'table', tableName: 'dbo.T' }]);
	});
});
