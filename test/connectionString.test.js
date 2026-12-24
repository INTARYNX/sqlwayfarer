const assert = require('assert');
const { parseConnectionString, removePassword, isAzureHost } = require('../database/connectionString');
const ConnectionManager = require('../database/ConnectionManager');

suite('parseConnectionString', () => {
	test('reads the usual keys and their aliases', () => {
		assert.deepStrictEqual(
			parseConnectionString('Server=localhost,14330;Database=Demo;User Id=sa;Password=p@ss;Encrypt=True;TrustServerCertificate=False'),
			{ server: 'localhost', port: '14330', database: 'Demo', username: 'sa', password: 'p@ss', authType: 'sql', encrypt: true, trustServerCertificate: false }
		);
		assert.deepStrictEqual(
			parseConnectionString('Data Source=tcp:db.example.com,1433;Initial Catalog="Sales;2026";Integrated Security=SSPI'),
			{ server: 'db.example.com', port: '1433', database: 'Sales;2026', authType: 'windows' }
		);
	});

	test('a connection string without credentials uses Windows authentication', () => {
		assert.strictEqual(parseConnectionString('Server=.\\SQLEXPRESS;Database=master').authType, 'windows');
		assert.strictEqual(parseConnectionString('Server=host;User ID=u;PWD=p').authType, 'sql');
	});

	test('quoted values keep semicolons and doubled quotes', () => {
		assert.strictEqual(parseConnectionString('Server=h;Password="a;b""c"').password, 'a;b"c');
	});

	test('the braces of ODBC quote a value, and nothing of a password stays in the saved string', () => {
		const odbc = 'Driver={ODBC Driver 18 for SQL Server};Server=h;Uid=u;Pwd={a;b}}c};Database=D';
		assert.deepStrictEqual([parseConnectionString(odbc).password, parseConnectionString(odbc).database], ['a;b}c', 'D']);
		assert.strictEqual(removePassword(odbc), 'Driver={ODBC Driver 18 for SQL Server};Server=h;Uid=u;Database=D');
		assert.strictEqual(parseConnectionString('Driver={x};Server=h;Uid=u;Pwd={abc}').password, 'abc');
		assert.strictEqual(removePassword('Server=h;Uid=u;Pwd={abc;rest}'), 'Server=h;Uid=u');
		assert.strictEqual(parseConnectionString('Server=h;User Id=u;Password={abc}').password, '{abc}', 'ADO.NET keeps them');
	});

	test('Integrated Security=SSPI is Windows, even with a user in the string', () => {
		assert.strictEqual(parseConnectionString('Server=h;Integrated Security=SSPI;User ID=u').authType, 'windows');
	});

	test('removePassword drops the secret and keeps the other options', () => {
		const clean = removePassword('Server=localhost;User ID=sa;Password="a;b";Database=Demo;Trust Server Certificate=True');
		assert.strictEqual(clean, 'Server=localhost;User ID=sa;Database=Demo;Trust Server Certificate=True');
		assert.ok(!/password|pwd/i.test(clean));
	});
});
suite('the certificate of a connection entered as a connection string', () => {
	test('a string that says nothing about the certificate gets the default of the extension', () => {
		const effective = ConnectionManager.effectiveConnectionConfig({
			useConnectionString: true,
			connectionString: 'Server=localhost;Database=Demo;User Id=sa;Password=p@ss'
		});
		assert.strictEqual(effective.encrypt, true);
		assert.strictEqual(effective.trustServerCertificate, true);
	});

	test('what the string says about the certificate wins', () => {
		const effective = ConnectionManager.effectiveConnectionConfig({
			useConnectionString: true,
			connectionString: 'Server=localhost;Encrypt=False;TrustServerCertificate=False'
		});
		assert.strictEqual(effective.encrypt, false);
		assert.strictEqual(effective.trustServerCertificate, false);
	});

	test('a saved connection keeps the values it carries', () => {
		const effective = ConnectionManager.effectiveConnectionConfig({
			useConnectionString: true,
			connectionString: 'Server=localhost',
			encrypt: false,
			trustServerCertificate: true
		});
		assert.strictEqual(effective.encrypt, false);
		assert.strictEqual(effective.trustServerCertificate, true);
	});

	test('the certificate of an Azure host is validated, not trusted', () => {
		const effective = ConnectionManager.effectiveConnectionConfig({
			useConnectionString: true,
			connectionString: 'Server=contoso.database.windows.net;Database=Demo'
		});
		assert.strictEqual(effective.encrypt, true);
		assert.strictEqual(effective.trustServerCertificate, false);
	});

	test('an Azure host is told apart from an ordinary one', () => {
		assert.strictEqual(isAzureHost('contoso.database.windows.net'), true);
		assert.strictEqual(isAzureHost('contoso.database.usgovcloudapi.net'), true);
		assert.strictEqual(isAzureHost('contoso.database.chinacloudapi.cn'), true);
		assert.strictEqual(isAzureHost('contoso.database.cloudapi.de'), true);
		assert.strictEqual(isAzureHost('contoso.sql.azuresynapse.net'), true);
		assert.strictEqual(isAzureHost('contoso.database.windows.net,1433'), true);
		assert.strictEqual(isAzureHost('sql-host'), false);
		assert.strictEqual(isAzureHost('sql-host.database.windows.net.example.com'), false);
	});
});
