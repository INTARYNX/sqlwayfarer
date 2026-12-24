const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const DraftStore = require('../storage/draftStore');

suite('DraftStore', () => {
	let folder;
	const running = new Set();
	const open = (pid, extra = {}) => {
		running.add(pid);
		return new DraftStore(folder, { pid, runs: p => running.has(p), ...extra });
	};
	const files = () => fs.readdirSync(folder);

	setup(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlwayfarer-drafts-')); running.clear(); });
	teardown(() => fs.rmSync(folder, { recursive: true, force: true }));

	test('two windows on the same connection keep each its own, and both come back', async () => {
		const one = open(1);
		const two = open(2);
		await one.save('srv:sa', ['SELECT 1']);
		await two.save('srv:sa', ['SELECT 2']);
		await one.save('srv:sa', ['SELECT 1, 1']);
		assert.deepStrictEqual(open(3).load('srv:sa'), [], 'the ones of the windows that are open are theirs');
		running.delete(1);
		running.delete(2);
		assert.deepStrictEqual(open(3).load('srv:sa').sort(), ['SELECT 1, 1', 'SELECT 2']);
		assert.deepStrictEqual(open(3).load('other:sa'), []);
	});

	test('what was offered is only removed once it is kept again', async () => {
		const gone = open(1);
		await gone.save('srv', ['SELECT 1']);
		running.delete(1);
		const next = open(2);
		assert.deepStrictEqual(next.load('srv'), ['SELECT 1']);
		await next.save('srv', ['mine']);
		assert.strictEqual(files().length, 2, 'the page did not take them: they stay for the next tab');
		await next.save('srv', ['SELECT 1', 'mine'], true);
		assert.strictEqual(files().length, 1);
		assert.deepStrictEqual(next.load('srv'), ['SELECT 1', 'mine'], 'a page that is rebuilt gets its own back');
	});

	test('a tab that is closed gives its drafts to the next one of the same window', async () => {
		const first = open(1);
		await first.save('srv', ['SELECT 1']);
		first.release();
		assert.deepStrictEqual(open(1).load('srv'), ['SELECT 1']);
	});

	test('a process number that was taken by another program does not hold the drafts for ever', async () => {
		const first = open(1);
		await first.save('srv', ['SELECT 1']);
		assert.deepStrictEqual(open(2, { now: () => Date.now() + 60 * 60 * 1000 }).load('srv'), ['SELECT 1']);
	});

	test('nothing left to keep: no file; a file cut short is left alone', async () => {
		const first = open(1);
		await first.save('srv', ['SELECT 1']);
		await first.save('srv', []);
		assert.deepStrictEqual(files(), []);
		first.release();
		fs.writeFileSync(path.join(folder, 'x.json'), '{"identity":"srv","dra');
		assert.deepStrictEqual(open(2).load('srv'), []);
	});

	test('the drafts kept the way of the previous versions come once', async () => {
		const older = { srv: ['OLD'] };
		const store = open(1, { older: { get: id => older[id], clear: async id => { delete older[id]; } } });
		assert.deepStrictEqual(store.load('srv'), ['OLD']);
		await store.save('srv', ['OLD'], true);
		assert.deepStrictEqual(older, {});
		assert.deepStrictEqual(store.load('srv'), ['OLD']);
	});
});
