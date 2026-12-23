const assert = require('assert');
const { parentOf, splitPath, joinPath } = require('../database/serverFiles');
const { pickServerPath, LOCAL } = require('../panels/handlers/serverFilePicker');

const BAK = { 'Backup files': ['bak', 'trn'] };
const TREE = {
	'C:\\Backups': [['Old', 1], ['a.bak', 0], ['notes.txt', 0]],
	'C:\\Backups\\Old': [['b.trn', 0]],
	'C:\\': [['Backups', 1]]
};
const rows = async (_database, sql, params) => {
	if (/dm_os_enumerate_filesystem/.test(sql)) return (TREE[params.folder] || []).map(([name, folder]) => ({ name, folder, size: 2048, date: '2026-12-23 10:00' }));
	if (/fixed_drives/.test(sql)) return [{ path: 'C:\\' }];
	if (/backupset/.test(sql)) return [{ path: 'E:\\Far\\c.bak', database_name: 'Shop', type: 'D', date: '2026-12-22 10:00' }];
	if (/xp_dirtree/.test(sql)) return [];
	throw new Error(sql);
};
// Chooses the items one after the other, by their label.
const ui = (...labels) => {
	const shown = [];
	return { shown, pick: async (items, options) => {
		shown.push({ items: items.map(item => item.label), ...options });
		const wanted = labels.shift();
		const found = wanted && items.find(item => item.label.includes(wanted));
		assert.ok(!wanted || found, `${wanted} is in ${items.map(item => item.label).join(' | ')}`);
		return found;
	} };
};

suite('The file picker of the server', () => {
	test('a backup is chosen in the folder proposed, with or without its last separator', async () => {
		for (const defaultPath of ['C:\\Backups', 'C:\\Backups\\', 'C:\\Backups\\Demo.bak']) {
			const list = ui('a.bak');
			assert.strictEqual(await pickServerPath(list, rows, { mode: 'open', defaultPath, filters: BAK, title: 'Choose backup file' }), 'C:\\Backups\\a.bak', defaultPath);
			assert.ok(!list.shown[0].items.some(label => label.includes('notes.txt')), 'the other files are left out');
		}
	});

	test('the folders are gone through, up to the drives and down again', async () => {
		assert.strictEqual(await pickServerPath(ui('..', '..', 'C:\\', 'Backups', 'Old', 'b.trn'), rows, { mode: 'open', defaultPath: 'C:\\Backups', filters: BAK }), 'C:\\Backups\\Old\\b.trn');
		assert.strictEqual(await pickServerPath(ui('Show the 1 other file', 'notes.txt'), rows, { mode: 'open', defaultPath: 'C:\\Backups', filters: BAK }), 'C:\\Backups\\notes.txt');
	});

	test('the last backups are offered wherever they are, and an empty folder says so', async () => {
		const list = ui('c.bak');
		assert.strictEqual(await pickServerPath(list, rows, { mode: 'open', defaultPath: 'C:\\Empty', filters: BAK }), 'E:\\Far\\c.bak');
		assert.match(list.shown[0].placeholder, /no \.bak \/ \.trn file here/);
	});

	test('a folder is chosen from inside it', async () => {
		const list = ui('Old', 'Use this folder');
		assert.strictEqual(await pickServerPath(list, rows, { mode: 'folder', defaultPath: 'C:\\Backups' }), 'C:\\Backups\\Old');
		assert.ok(!list.shown[0].items.some(label => label.includes('a.bak')));
	});

	test('closing it chooses nothing, and this computer stays one choice away', async () => {
		assert.strictEqual(await pickServerPath(ui(), rows, { mode: 'open', defaultPath: null, filters: BAK }), null);
		assert.strictEqual(await pickServerPath(ui('Browse this computer'), rows, { mode: 'open', defaultPath: null }), LOCAL);
	});

	test('the paths of Windows, of a share and of Linux', () => {
		assert.deepStrictEqual(['C:\\a\\b', 'C:\\a', 'C:\\', '\\\\s\\share\\a', '\\\\s\\share', '/var/opt', '/var', '/'].map(parentOf), ['C:\\a', 'C:\\', null, '\\\\s\\share', null, '/var', '/', null]);
		assert.deepStrictEqual(splitPath('C:\\a.bak'), { folder: 'C:\\', name: 'a.bak' });
		assert.strictEqual(joinPath('/', 'var'), '/var');
		assert.strictEqual(joinPath('\\\\s\\share', 'a'), '\\\\s\\share\\a');
	});
});
