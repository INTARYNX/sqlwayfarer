const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { candidates, findSqlPackage, responseText, errorText, runSqlPackage, scriptArgs } = require('../database/sqlPackage');
const { parseDeployReport } = require('../database/deployReport');
const ConnectionManager = require('../database/ConnectionManager');

// A process that ends as `end` decides, once its arguments were seen.
function fakeSpawn(end) {
	const calls = [];
	const spawnImpl = (exe, args, options) => {
		const child = new EventEmitter();
		child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
		child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
		child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', null)); };
		const file = args[0].slice(1);
		calls.push({ exe, args, options, file, text: fs.readFileSync(file, 'utf8') });
		setImmediate(() => end(child));
		return child;
	};
	return { spawnImpl, calls };
}

suite('SqlPackage: finding it', () => {
	const windows = { platform: 'win32', home: 'C:\\Users\\me', env: { Path: 'C:\\tools;.;relative\\bin;"D:\\with space"', ProgramFiles: 'C:\\Program Files' } };

	test('the PATH, then the .NET tools, then SQL Server; never a relative folder', () => {
		const files = candidates(windows);
		assert.deepStrictEqual(files.slice(0, 3), ['C:\\tools\\sqlpackage.exe', 'D:\\with space\\sqlpackage.exe', 'C:\\Users\\me\\.dotnet\\tools\\sqlpackage.exe']);
		assert.ok(files.includes('C:\\Program Files\\Microsoft SQL Server\\170\\DAC\\bin\\sqlpackage.exe'));
		assert.ok(files.every(file => path.win32.isAbsolute(file)));
	});

	test('Linux and macOS', () => {
		assert.deepStrictEqual(candidates({ platform: 'linux', home: '/home/me', env: { PATH: '/usr/bin:bin' } }), ['/usr/bin/sqlpackage', '/home/me/.dotnet/tools/sqlpackage']);
	});

	test('the setting wins, and nothing replaces it when it is wrong', () => {
		assert.strictEqual(findSqlPackage({ ...windows, configured: 'X:\\dac\\sqlpackage.exe', isFile: () => true }), 'X:\\dac\\sqlpackage.exe');
		assert.strictEqual(findSqlPackage({ ...windows, configured: 'X:\\dac', isFile: file => file.startsWith('C:') }), null);
	});

	test('the first one that exists, or null', () => {
		assert.strictEqual(findSqlPackage({ ...windows, isFile: file => file.includes('.dotnet') }), 'C:\\Users\\me\\.dotnet\\tools\\sqlpackage.exe');
		assert.strictEqual(findSqlPackage({ ...windows, isFile: () => false }), null);
	});
});

suite('SqlPackage: running it', () => {
	test('one argument per line, quoted; a line break is refused', () => {
		assert.strictEqual(responseText(['/a:b c', 'x"y', 'C:\\dir', 'e\\"f']), '"/a:b c"\n"x\\""y"\n"C:\\dir"\n"e\\\\""f"\n');
		assert.throws(() => responseText(['a\nb']), /line break/);
		assert.throws(() => responseText(['a\\']), /backslash/);
	});

	test('no argument on the command line, no telemetry, and the file is removed', async () => {
		const { spawnImpl, calls } = fakeSpawn(child => { child.stdout.emit('data', 'Connec'); child.stdout.emit('data', 'ting\r\nDone\r\n'); child.emit('close', 0); });
		const lines = [];
		await runSqlPackage(path.join(os.tmpdir(), 'sqlpackage'), ['/p:secret'], { spawnImpl, onLine: line => lines.push(line) });
		const [call] = calls;
		assert.deepStrictEqual(lines, ['Connecting', 'Done']);
		assert.strictEqual(call.args.length, 1);
		assert.ok(!call.args[0].includes('secret') && call.text.includes('secret'));
		assert.strictEqual(call.options.env.DACFX_TELEMETRY_OPTOUT, 'true');
		assert.strictEqual(call.options.shell, false);
		assert.ok(!fs.existsSync(path.dirname(call.file)));
	});

	test('a failure says what the tool said, and the file is removed', async () => {
		const { spawnImpl, calls } = fakeSpawn(child => { child.stderr.emit('data', '*** An error occurred.\r\n*** Login failed.\r\n'); child.emit('close', 1); });
		await assert.rejects(runSqlPackage(path.join(os.tmpdir(), 'x'), [], { spawnImpl }), /^Error: An error occurred\.\r?\nLogin failed\.$/);
		assert.ok(!fs.existsSync(path.dirname(calls[0].file)));
	});

	test('stopped by the user', async () => {
		const controller = new AbortController();
		const { spawnImpl } = fakeSpawn(() => controller.abort());
		await assert.rejects(runSqlPackage(path.join(os.tmpdir(), 'x'), [], { spawnImpl, signal: controller.signal }), error => error.cancelled === true);
	});

	test('a missing .NET runtime is explained', () => {
		assert.match(errorText(150, '', "You must install or update .NET to run this application.\nFramework: 'Microsoft.NETCore.App', version '10.0.15' (x64)"), /10\.0\.15.*sqlPackage\.path/s);
		assert.ok(!errorText(1, '', "*** Unrecognized command line argument 'Pass;word'.").includes('word\''));
		assert.strictEqual(errorText(7, '', ''), 'SqlPackage stopped with the code 7.');
	});

	test('nothing is dropped and no data is lost unless it is asked', () => {
		const client = { connectionString: 'c', accessToken: 'tok' };
		const careful = scriptArgs(client, 'f', { scriptPath: 's', reportPath: 'r' });
		assert.ok(careful.includes('/p:DropObjectsNotInSource=False') && careful.includes('/p:BlockOnPossibleDataLoss=True') && careful.includes('/AccessToken:tok'));
		const bold = scriptArgs(client, 'f', { scriptPath: 's', reportPath: 'r', dropExtra: true, allowDataLoss: true });
		assert.ok(bold.includes('/p:DropObjectsNotInSource=True') && bold.includes('/p:BlockOnPossibleDataLoss=False') && bold.some(a => a.startsWith('/p:DoNotDropObjectTypes=Users;')));
	});
});

suite('SqlPackage: the report', () => {
	const XML = `<?xml version="1.0" encoding="utf-8"?><DeploymentReport xmlns="http://schemas.microsoft.com/sqlserver/dac/DeployReport/2012/02"><Alerts><Alert Name="DataIssue"><Issue Value="The column [dbo].[T].[a] is being dropped, data loss could occur." Id="1" /></Alert></Alerts><Operations><Operation Name="Create"><Item Value="[dbo].[A&amp;B]" Type="SqlTable" /></Operation><Operation Name="Alter"><Item Value="[dbo].[T]" Type="SqlTable"><Issue Id="1" /></Item><Item Value="[dbo].[f]" Type="SqlTableValuedFunction" /></Operation></Operations></DeploymentReport>`;

	test('the operations, the objects and their warnings', () => {
		const { operations, alerts } = parseDeployReport(XML);
		assert.deepStrictEqual(alerts, ['The column [dbo].[T].[a] is being dropped, data loss could occur.']);
		assert.deepStrictEqual(operations, [
			{ name: 'Create', items: [{ name: '[dbo].[A&B]', type: 'table', issues: [] }] },
			{ name: 'Alter', items: [{ name: '[dbo].[T]', type: 'table', issues: alerts }, { name: '[dbo].[f]', type: 'table valued function', issues: [] }] }
		]);
	});

	test('nothing to do, and a file that is no report', () => {
		assert.deepStrictEqual(parseDeployReport('<DeploymentReport xmlns="x"><Alerts /></DeploymentReport>'), { operations: [], alerts: [], rebuilt: [] });
		assert.throws(() => parseDeployReport('<html></html>'), /could not be read/);
	});
});

suite('SqlPackage: the connection', () => {
	const managerOf = (config, extra = {}) => Object.assign(Object.create(ConnectionManager.prototype), { _activeConfig: config, _connectionStorage: { getConnectionPassword: async () => 'stored' } }, extra);

	test('a SQL login, its port and a password with quotes', async () => {
		const { connectionString, accessToken } = await managerOf({ server: 'srv', port: 1444, username: 'me', password: 'a";\'b', encrypt: false, trustServerCertificate: true }).clientConnection('My Db');
		assert.strictEqual(accessToken, null);
		assert.strictEqual(connectionString, `Data Source='srv,1444';Initial Catalog='My Db';Application Name='SQL Wayfarer';User ID='me';Password='a";''b';Encrypt='False';Trust Server Certificate='True'`);
	});

	test('the password of the secret storage when the connection has none', async () => {
		assert.match((await managerOf({ server: 'srv', name: 'Prod', username: 'me' }).clientConnection('d')).connectionString, /Password='stored'/);
	});

	test('Windows, Entra, and what SqlPackage cannot do', async () => {
		const windows = await managerOf({ server: 'srv', authType: 'windows' }).clientConnection('d');
		assert.ok(windows.connectionString.includes("Integrated Security='True'") && !windows.connectionString.includes('Password'));
		const entra = await managerOf({ server: 'srv', authType: 'entra' }, { _activeTokenSource: { current: 'tok' } }).clientConnection('d');
		assert.ok(entra.accessToken === 'tok' && !entra.connectionString.includes('tok') && entra.connectionString.includes("Encrypt='True'"));
		await assert.rejects(managerOf({ server: 'srv', username: 'DOM\\me', password: 'x' }).clientConnection('d'), /Windows account/);
	});
});
