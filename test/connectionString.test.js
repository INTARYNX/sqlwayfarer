const assert = require('assert');
const { parseConnectionString, removePassword } = require('../database/connectionString');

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

	test('removePassword drops the secret and keeps the other options', () => {
		const clean = removePassword('Server=localhost;User ID=sa;Password="a;b";Database=Demo;Trust Server Certificate=True');
		assert.strictEqual(clean, 'Server=localhost;User ID=sa;Database=Demo;Trust Server Certificate=True');
		assert.ok(!/password|pwd/i.test(clean));
	});
});
