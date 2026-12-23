const assert = require('assert');
const { parentOf, splitPath, joinPath, browse } = require('../database/serverFiles');
const { visibleEntries, namedPath, fileSizeText } = require('../webview/serverFileDialog');

const TREE = {
	'C:\\Backups': [['Old', 1], ['a.bak', 0], ['notes.txt', 0]],
	'C:\\': [['Backups', 1], ['System Volume Information', 1]]
};
const FILES = ['C:\\Backups\\a.bak', 'E:\\Far\\c.bak'];
let old = false;
const rows = async (_database, sql, params) => {
	if (/xp_dirtree/.test(sql)) return (TREE[params.folder] || []).map(([subdirectory, folder]) => ({ subdirectory, depth: 1, file: folder ? 0 : 1 }));
	// The date and the size: not on SQL Server 2016.
	if (/dm_os_enumerate_filesystem/.test(sql)) {
		if (old) throw new Error('Invalid object name');
		return (TREE[params.folder] || []).map(([name, folder]) => ({ name, folder, system: name === 'System Volume Information' ? 1 : 0, size: 2048, date: '2026-12-23 10:00' }));
	}
	if (/xp_fileexist/.test(sql)) return [{ 'File Exists': FILES.includes(params.path) ? 1 : 0, 'File is a Directory': params.path === 'C:\\Empty' || TREE[params.path.replace(/([^:])\\$/, '$1')] ? 1 : 0 }];
	if (/xp_fixeddrives/.test(sql)) return [{ drive: 'C', 'MB free': 1 }];
	if (/backupset/.test(sql)) return ['E:\\Far\\deleted.bak', 'E:\\Far\\c.bak'].map(path => ({ path, database_name: 'Shop', type: 'D', date: '2026-12-22 10:00' }));
	throw new Error(sql);
};

suite('The files of the server', () => {
	test('a folder is opened with or without its last separator, a file opens its folder', async () => {
		for (const [path, name] of [['C:\\Backups', ''], ['C:\\Backups\\', ''], ['C:\\Backups\\a.bak', 'a.bak'], ['C:\\Backups\\new.bak', 'new.bak']]) {
			const found = await browse(rows, { path, file: true });
			assert.deepStrictEqual([found.folder, found.name, found.parent, found.problem], ['C:\\Backups', name, 'C:\\', ''], path);
			assert.deepStrictEqual(found.entries.map(entry => entry.name), ['Old', 'a.bak', 'notes.txt']);
		}
	});

	test('nothing named: the drives; an empty folder is not a missing one', async () => {
		const top = await browse(rows, { path: '', places: true, backups: true });
		assert.deepStrictEqual([top.folder, top.entries.length, top.drives, top.recent.map(item => item.path).join()], ['C:\\', 1, ['C:\\'], 'E:\\Far\\c.bak']);
		assert.strictEqual((await browse(rows, { path: 'C:\\Empty' })).problem, '');
		assert.match((await browse(rows, { path: 'C:\\Nowhere' })).problem, /C:\\Nowhere.*service/);
		assert.strictEqual((await browse(rows, { path: 'C:\\Backups' })).drives, undefined);
	});

	test('an old server lists its files without their date', async () => {
		old = true;
		try {
			const { entries, problem } = await browse(rows, { path: 'C:\\Backups' });
			assert.deepStrictEqual(entries[1], { name: 'a.bak', folder: false, size: null, date: null });
			assert.strictEqual(problem, '');
		} finally { old = false; }
	});

	test('the paths of Windows, of a share and of Linux', () => {
		assert.deepStrictEqual(['C:\\a\\b', 'C:\\a', 'C:\\', '\\\\s\\share\\a', '\\\\s\\share', '/var/opt', '/var', '/'].map(parentOf), ['C:\\a', 'C:\\', null, '\\\\s\\share', null, '/var', '/', null]);
		assert.deepStrictEqual(splitPath('C:\\a.bak'), { folder: 'C:\\', name: 'a.bak' });
		assert.strictEqual(joinPath('/', 'var'), '/var');
		assert.strictEqual(joinPath('\\\\s\\share', 'a'), '\\\\s\\share\\a');
	});

	test('the list: folders first, the files of the type, sorted and searched', () => {
		const entries = [
			{ name: 'b10.bak', size: 5, date: '2026-01-03' }, { name: 'b2.bak', size: 9, date: '2026-01-01' }, { name: 'x.txt', size: 1, date: '2026-01-02' }, { name: 'Old', folder: true }
		].map(entry => ({ folder: false, ...entry }));
		const names = options => visibleEntries(entries, { extensions: ['bak'], sort: 'name', ...options }).map(entry => entry.name);
		assert.deepStrictEqual(names({}), ['Old', 'b2.bak', 'b10.bak']);
		assert.deepStrictEqual(names({ sort: 'date', descending: true }), ['Old', 'b10.bak', 'b2.bak']);
		assert.deepStrictEqual(names({ sort: 'size' }), ['Old', 'b10.bak', 'b2.bak']);
		assert.deepStrictEqual(names({ extensions: [], search: 'X' }), ['x.txt']);
		assert.deepStrictEqual(names({ wantsFolder: true }), ['Old']);
	});

	test('a name is a file of the folder, or a whole path; a new one takes its extension', () => {
		assert.strictEqual(namedPath('C:\\Backups', 'a', 'save', ['bak']), 'C:\\Backups\\a.bak');
		assert.strictEqual(namedPath('C:\\Backups', 'a', 'open', ['bak']), 'C:\\Backups\\a');
		assert.strictEqual(namedPath('/var/opt', 'a.trn', 'save', ['bak']), '/var/opt/a.trn');
		for (const whole of ['D:\\x.bak', '\\\\s\\share\\x.bak', '/tmp/x.bak']) assert.strictEqual(namedPath('C:\\Backups', whole, 'open', []), whole);
		assert.deepStrictEqual([0, 1536, 5 * 1024 ** 3, null].map(fileSizeText), ['0 B', '1.5 KB', '5.0 GB', '']);
	});
});
