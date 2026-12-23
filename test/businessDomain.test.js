const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readDomain, serializeDomain, objectsOf, collectFacts, checkDomain } = require('../database/businessDomain');
const DomainStorage = require('../storage/DomainStorage');
const DomainHandlers = require('../panels/handlers/DomainHandlers');

const examplePath = path.join(__dirname, '..', 'examples', 'adventureworks-sales.domain.json');
const example = () => JSON.parse(fs.readFileSync(examplePath, 'utf8'));

const small = () => ({
	format: 'sqlwayfarer.domain', formatVersion: 1, id: 'orders', title: 'Orders', database: 'Shop', summary: '',
	tables: [{ name: 'dbo.Orders', role: '', columns: ['Id', 'Total'] }], links: [],
	rules: [{ kind: 'trap', title: 'Frozen', text: 'x', about: [{ object: 'dbo.Orders', column: 'Total' }], on: ['read', 'nonsense'], instead: 'Real total',
		sources: [{ type: 'code', object: 'dbo.trg', quote: 'SET Total = 0' }] }],
	snippets: [{ title: 'Real total', why: '', about: [{ object: 'dbo.Orders' }], parameters: [], sql: 'SELECT 1' }]
});
const facts = () => ({
	columns: new Map([['dbo.orders', new Set(['id', 'total'])], ['dbo.trg', new Set()]]),
	code: new Map([['dbo.trg', 'create trigger x as set total = 0']]),
	constraints: new Map(), descriptions: new Map(), foreignKeys: [], snippets: [null]
});
const read = value => readDomain(JSON.stringify(value)).domain;

suite('Business domains: the file', () => {
	test('the example is read whole, and written back the same', () => {
		const { domain, problems } = readDomain(fs.readFileSync(examplePath, 'utf8'));
		assert.deepStrictEqual(problems, []);
		assert.strictEqual(domain.rules.length, example().rules.length);
		assert.ok(domain.rules.every(rule => rule.about.length && rule.sources.length));
		assert.deepStrictEqual(readDomain(serializeDomain(domain)).domain, domain);
	});

	test('what is not a domain is refused, what is unknown in one is left out', () => {
		assert.throws(() => readDomain('{'));
		assert.throws(() => readDomain('{"format":"other"}'));
		assert.throws(() => readDomain(JSON.stringify({ ...small(), tables: [] })));
		assert.deepStrictEqual(read(small()).rules[0].on, ['read']);
	});

	test('the objects of the rules and of the queries are looked up too', () => {
		assert.deepStrictEqual(objectsOf(read(small())), ['dbo.Orders', 'dbo.trg']);
	});
});

suite('Business domains: the check against the database', () => {
	const problemsOf = change => { const domain = small(); change(domain); const result = checkDomain(read(domain), facts()); return JSON.stringify(result); };

	test('what is true passes', () => assert.strictEqual(checkDomain(read(small()), facts()).problems, 0));

	test('every invention is told', () => {
		assert.match(problemsOf(d => { d.tables[0].name = 'dbo.Nope'; }), /dbo\.Nope does not exist/);
		assert.match(problemsOf(d => { d.rules[0].sources[0].quote = 'SET Total = 1'; }), /not in the code/);
		assert.match(problemsOf(d => { d.rules[0].sources = []; }), /no source is given/);
		assert.match(problemsOf(d => { d.rules[0].about[0].column = 'Nope'; }), /has no column Nope/);
		assert.match(problemsOf(d => { d.rules[0].instead = 'Another'; }), /no snippet/);
		assert.match(problemsOf(d => { d.snippets[0].about[0].object = 'dbo.Nope'; }), /dbo\.Nope does not exist/);
	});

	test('the server only describes the queries, and is only asked for metadata', async () => {
		const asked = [];
		await collectFacts(async sql => { asked.push(sql); return []; }, read(small()));
		assert.ok(asked.length);
		for (const sql of asked) assert.ok(/\bsys\./.test(sql) && !/dbo\.Orders/.test(sql), sql);
	});
});

suite('Business domains: the handlers', () => {
	let folder, posted, handlers, ui, connection;
	setup(() => {
		folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-domains-'));
		posted = [];
		ui = { pickFile: async () => null, saveFile: async () => null, confirm: async () => true };
		connection = { isConnected: () => true, executeQueryInDatabase: async () => ({ recordset: [] }) };
		handlers = new DomainHandlers(message => posted.push(message), { storage: new DomainStorage(path.join(folder, 'store')), connectionManager: connection, examplePath, ui });
	});
	teardown(() => fs.rmSync(folder, { recursive: true, force: true }));
	const last = command => posted.filter(message => message.command === command).pop();

	test('the example is listed until it is reviewed: an answer makes it a copy of the user', async () => {
		await handlers.handleList();
		assert.strictEqual(last('domainsList').domains[0].example, true);
		await Promise.all([0, 1].map(index => handlers.handleRuleStatus('AdventureWorks', 'sales', index, example().rules[index].title, index ? 'accepted' : 'rejected')));
		const { domains } = last('domainsList');
		assert.strictEqual(domains.length, 1);
		assert.ok(!domains[0].example);
		assert.deepStrictEqual(domains[0].rules.slice(0, 3).map(rule => rule.status), ['rejected', 'accepted', 'proposed']);
	});

	test('the example leaves its place to the domains of the user on that database', async () => {
		const store = new DomainStorage(path.join(folder, 'store'));
		await store.save(read(small()));
		await handlers.handleList();
		assert.strictEqual(last('domainsList').domains.length, 2);
		await store.save(read({ ...small(), database: 'ADVENTUREWORKS' }));
		await handlers.handleList();
		assert.ok(!last('domainsList').domains.some(domain => domain.example));
	});

	test('an answer to a rule that changed meanwhile is refused', async () => {
		await handlers.handleRuleStatus('AdventureWorks', 'sales', 0, 'another title', 'accepted');
		assert.strictEqual(last('domainMessage').kind, 'error');
	});

	test('a file is opened, exported and deleted', async () => {
		const file = path.join(folder, 'in.json');
		fs.writeFileSync(file, JSON.stringify(small()));
		ui.pickFile = async () => file;
		await handlers.handleOpenFile();
		assert.deepStrictEqual(last('domainsList').select, { database: 'Shop', id: 'orders' });
		ui.saveFile = async name => path.join(folder, name);
		await handlers.handleExport('Shop', 'orders');
		assert.strictEqual(readDomain(fs.readFileSync(path.join(folder, 'Shop-orders.domain.json'), 'utf8')).domain.title, 'Orders');
		ui.confirm = async () => false;
		await handlers.handleDelete('Shop', 'orders');
		assert.ok(last('domainsList').domains.some(domain => domain.id === 'orders'));
		ui.confirm = async () => true;
		await handlers.handleDelete('Shop', 'orders');
		assert.ok(!last('domainsList').domains.some(domain => domain.id === 'orders'));
	});

	test('a check answers, connected or not', async () => {
		await handlers.handleCheck('AdventureWorks', 'sales', 'Copy');
		assert.ok(last('domainChecked').result.problems > 0);
		connection.isConnected = () => false;
		await handlers.handleCheck('AdventureWorks', 'sales', 'Copy');
		assert.match(last('domainChecked').error, /no active connection/);
	});

	test('a broken file in the folder does not hide the others', async () => {
		fs.mkdirSync(path.join(folder, 'store', 'db_Shop'), { recursive: true });
		fs.writeFileSync(path.join(folder, 'store', 'db_Shop', 'd_bad.domain.json'), '{');
		await handlers.handleList();
		assert.strictEqual(last('domainsList').unreadable.length, 1);
		assert.strictEqual(last('domainsList').domains.length, 1);
	});
});
