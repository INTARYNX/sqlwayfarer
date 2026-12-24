const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const DacpacHandlers = require('../panels/handlers/DacpacHandlers');

const REPORT = '<DeploymentReport><Operations><Operation Name="Create"><Item Value="[dbo].[A]" Type="SqlTable" /></Operation></Operations></DeploymentReport>';
const valueOf = (args, name) => args.find(arg => arg.startsWith(`/${name}:`)).slice(name.length + 2);

suite('DacpacHandlers', () => {
	let folder;
	setup(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dacpac-test-')); });
	teardown(() => fs.rmSync(folder, { recursive: true, force: true }));

	function create({ run, ui = {}, tool = '/dac/sqlpackage' } = {}) {
		const posted = [], runs = [], said = [];
		let created = 0;
		const handlers = new DacpacHandlers(message => posted.push(message), {
			connectionManager: {
				clientConnection: async database => ({ connectionString: `db=${database}`, accessToken: null }),
				executeQuery: async () => ({ recordset: [{ name: 'Sales' }] }),
				getServerName: () => 'srv'
			},
			ui: {
				offerInstall: async () => said.push('install'),
				openFile: async () => path.join(folder, 'Sales.bacpac'),
				saveFile: async (kind, name) => path.join(folder, name),
				ask: async (prompt, value) => value,
				confirm: async () => true,
				progress: (title, work) => work(new AbortController().signal, () => {}),
				done: async message => said.push(message),
				error: message => said.push(`error: ${message}`),
				...ui
			},
			findTool: () => tool,
			run: async (exe, args, options) => { runs.push(args); return run ? run(args, options) : { stdout: '' }; },
			onDatabaseCreated: () => { created++; }
		});
		return { handlers, posted, runs, said, created: () => created };
	}
	const last = posted => posted[posted.length - 1];

	test('a comparison: the report and the script, and nothing left on the disk', async () => {
		let where;
		const { handlers, posted, runs } = create({ run: async (args, { onLine }) => {
			where = path.dirname(valueOf(args, 'DeployScriptPath'));
			onLine('Generating');
			onLine('*** noise');
			fs.writeFileSync(valueOf(args, 'DeployScriptPath'), '\uFEFFPRINT 1');
			fs.writeFileSync(valueOf(args, 'DeployReportPath'), '\uFEFF' + REPORT);
		} });
		await handlers.handleCompare('Sales', 'C:/x.dacpac', undefined, true);
		assert.deepStrictEqual(posted.map(m => m.command), ['dacpacProgress', 'dacpacResult']);
		assert.strictEqual(last(posted).script, 'PRINT 1');
		assert.strictEqual(last(posted).operations[0].items[0].name, '[dbo].[A]');
		assert.ok(runs[0].includes('/Action:Script') && runs[0].includes('/p:DropObjectsNotInSource=False') && runs[0].includes('/p:BlockOnPossibleDataLoss=False'));
		assert.ok(!fs.existsSync(where));
	});

	test('a comparison that fails, and one that is stopped', async () => {
		const failed = create({ run: async () => { throw new Error('Login failed.'); } });
		await failed.handlers.handleCompare('Sales', 'x.dacpac');
		assert.ok(last(failed.posted).command === 'dacpacFailed' && last(failed.posted).message === 'Login failed.' && !last(failed.posted).cancelled);

		const stopped = create({ run: (args, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled.'), { cancelled: true })))) });
		const running = stopped.handlers.handleCompare('Sales', 'x.dacpac');
		await new Promise(resolve => setTimeout(resolve, 20));
		await stopped.handlers.handleCompare('Sales', 'x.dacpac');
		assert.match(last(stopped.posted).message, /is running/);
		stopped.handlers.handleCancel();
		await running;
		assert.strictEqual(last(stopped.posted).cancelled, true);
	});

	test('without the tool, nothing is run and the install is offered', async () => {
		const { handlers, posted, runs, said } = create({ tool: null });
		await handlers.handleCompare('Sales', 'x.dacpac');
		assert.deepStrictEqual(posted.map(m => m.command), ['dacpacTool', 'dacpacFailed']);
		await handlers.handleExtract('Sales');
		await handlers.handleImport();
		assert.deepStrictEqual([runs, said], [[], ['install', 'install']]);
	});

	test('a file is put in place once it is whole', async () => {
		const target = path.join(folder, 'Sa_les.dacpac');
		fs.writeFileSync(target, 'old');
		const good = create({ run: async args => { assert.strictEqual(fs.readFileSync(target, 'utf8'), 'old'); fs.writeFileSync(valueOf(args, 'TargetFile'), 'new'); } });
		await good.handlers.handleExtract('Sa/les');
		assert.strictEqual(fs.readFileSync(target, 'utf8'), 'new');
		assert.ok(good.runs[0].includes('/Action:Extract') && valueOf(good.runs[0], 'TargetFile').endsWith('.dacpac'));

		const bad = create({ run: async args => { fs.writeFileSync(valueOf(args, 'TargetFile'), 'half'); throw new Error('Broken.'); } });
		await bad.handlers.handleExtract('Sa/les');
		assert.strictEqual(fs.readFileSync(target, 'utf8'), 'new');
		assert.deepStrictEqual(fs.readdirSync(folder), ['Sa_les.dacpac']);
		assert.match(bad.said[0], /error: Sa_les\.dacpac was not written: Broken\./);
	});

	test('a BACPAC goes in a new database, after a yes', async () => {
		let problem, value, confirmed;
		const { handlers, runs, created } = create({ ui: {
			ask: async (prompt, suggested, validate) => { value = suggested; problem = validate; return ' Shop '; },
			confirm: async message => { confirmed = message; return true; }
		} });
		await handlers.handleImport();
		assert.strictEqual(value, 'Sales_import');
		assert.ok(/exists already/.test(problem('SALES')) && problem('') && problem('x'.repeat(129)) && problem('Shop') === null);
		assert.strictEqual(confirmed, 'Create the database Shop on srv?');
		assert.ok(runs[0].includes('/Action:Import') && runs[0].includes('/TargetConnectionString:db=Shop'));
		assert.strictEqual(created(), 1);
	});

	test('an import that is refused runs nothing; one that fails says what may be left', async () => {
		const refused = create({ ui: { confirm: async () => false } });
		await refused.handlers.handleImport();
		assert.deepStrictEqual(refused.runs, []);
		const failed = create({ run: async () => { throw new Error('No space.'); } });
		await failed.handlers.handleImport();
		assert.match(failed.said[0], /No space\.\nIf Sales_import was created, it is not complete/);
		assert.strictEqual(failed.created(), 1);
	});
});
