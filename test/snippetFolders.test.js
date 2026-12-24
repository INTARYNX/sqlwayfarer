const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const GroupPaths = require('../webview/groupPaths');
const SnippetHandlers = require('../panels/handlers/SnippetHandlers');

const source = fs.readFileSync(path.join(__dirname, '..', 'webview', 'snippetManager.js'), 'utf8');
const snippetRows = new Function('GroupPaths', source + '\nreturn snippetRows;')(GroupPaths);

function open(snippets = [], folders = [], ui = null) {
	const store = new Map([['sqlwayfarer.customSnippets', snippets], ['sqlwayfarer.snippetFolders', folders]]);
	const posted = [];
	const handlers = new SnippetHandlers(m => posted.push(m), { get: (k, d) => store.has(k) ? store.get(k) : d, update: async (k, v) => { store.set(k, v); } }, m => posted.push(m), ui);
	return { handlers, posted, saved: () => store.get('sqlwayfarer.customSnippets'), folders: () => handlers._getFolders() };
}
const MINE = [{ name: 'a', sql: 'SELECT 1', folder: 'Team/Docs' }, { name: 'b', sql: 'SELECT 2', folder: 'Team2' }, { name: 'c', sql: 'SELECT 3', abbreviation: 'cc' }];

suite('snippets: folders', () => {
	test('the tree: folders first, the empty ones too, then the built-in snippets', () => {
		const draw = (needle, closed = []) => snippetRows({ snippets: MINE, folders: ['Empty'], builtin: [{ name: 'Built', sql: 'x' }], needle }, key => !closed.includes(key)).map(row => `${'  '.repeat(row.depth)}${row.note || row.label}`);
		assert.deepStrictEqual(draw(''), ['My Code Snippets', '  Empty', '  Team', '    Docs', '      a', '  Team2', '    b', '  c', 'Built-in', '  Built']);
		assert.deepStrictEqual(draw('select 1', ['mine']), ['My Code Snippets', '  Team', '    Docs', '      a', 'Built-in']);
		assert.deepStrictEqual(draw('nope'), ['My Code Snippets', '  No snippet matches.', 'Built-in']);
	});

	test('a folder is made, renamed with what it holds, and moved', async () => {
		const { handlers, saved, folders, posted } = open(MINE);
		await handlers.handleSaveSnippetFolder({ parent: 'Team', name: 'New' });
		assert.deepStrictEqual(folders(), ['Team', 'Team/Docs', 'Team/New', 'Team2']);
		await handlers.handleSaveSnippetFolder({ name: 'Us', original: 'Team' });
		assert.deepStrictEqual([saved().map(s => s.folder), folders()], [['Us/Docs', 'Team2', undefined], ['Team2', 'Us', 'Us/Docs', 'Us/New']]);
		await handlers.handleSaveSnippetFolder({ parent: 'Us/Docs', name: 'Us', original: 'Us' });
		await handlers.handleSaveSnippetFolder({ name: 'us' });
		assert.deepStrictEqual(posted.filter(m => m.command === 'snippetError').map(m => m.message), ['A folder cannot be moved into itself.', "There is already a folder named 'us' here."]);
	});

	test('a moved snippet leaves its folder behind; a deleted folder takes its snippets', async () => {
		const { handlers, saved, folders } = open(MINE);
		await handlers.handleMoveSnippet('a', '');
		assert.deepStrictEqual([saved()[0].folder, folders()], [undefined, ['Team', 'Team/Docs', 'Team2']]);
		await handlers.handleMoveSnippet('a', 'Team2');
		await handlers.handleDeleteSnippetFolder('Team2');
		assert.deepStrictEqual([saved().map(s => s.name), folders()], [['c'], ['Team', 'Team/Docs']]);
	});

	test('a rename in the tree keeps the shortcut, the description and the folder', async () => {
		const { handlers, saved } = open([{ name: 'a', sql: 'x', abbreviation: 'aa', description: 'd', folder: 'F' }]);
		await handlers.handleUpdateSnippet('a', 'z', 'x');
		const { createdAt, ...rest } = saved()[0];
		assert.ok(createdAt);
		assert.deepStrictEqual(rest, { name: 'z', sql: 'x', abbreviation: 'aa', description: 'd', folder: 'F' });
	});

	test('the snippets of SSMS are imported with their folders, their fields and their caret', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlwf-ssms-'));
		try {
			fs.mkdirSync(path.join(dir, 'Table'));
			fs.writeFileSync(path.join(dir, 'Table', 'Create.snippet'), `<?xml version="1.0"?><CodeSnippets xmlns="http://schemas.microsoft.com/VisualStudio/2005/CodeSnippet"><CodeSnippet Format="1.0.0"><Header><Title>Create Table</Title><Shortcut></Shortcut><Description>Creates a table.</Description></Header>
<Snippet><Declarations><Literal><ID>Name</ID><ToolTip>the name</ToolTip><Default>Sample</Default></Literal></Declarations><Code Language="SQL"><![CDATA[CREATE TABLE $Name$ ($selected$$end$)]]></Code></Snippet></CodeSnippet></CodeSnippets>`);
			const ui = { pickSource: async () => 'folder', pickPaths: async () => [dir], confirmImport: async () => 'import', info() {} };
			const { handlers, saved } = open([], [], ui);
			await handlers.handleImportSnippets('SSMS');
			const [snippet] = saved();
			assert.deepStrictEqual([snippet.name, snippet.description, snippet.folder], ['Create Table', 'Creates a table.', 'SSMS/Table']);
			assert.strictEqual(snippet.sql, 'CREATE TABLE $Name$ ($SELECTEDTEXT$$CURSOR$)');
			assert.strictEqual(snippet.placeholders[0].default, 'Sample');
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});
});
