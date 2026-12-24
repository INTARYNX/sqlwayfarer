const assert = require('assert');
const reader = require('../database/claudeReader');

suite('Claude: what is held back', () => {
	test('the patterns of the hidden objects', () => {
		const hidden = reader.hider('Payroll.*, *Salary*; [dbo].[Secret]\nhr.x');
		for (const name of ['Payroll.Run', 'dbo.EmployeeSalary', 'HR.salaryHistory', 'dbo.Secret', 'HR.X']) assert.ok(hidden(name), name);
		for (const name of ['dbo.Payroll', 'dbo.SecretX', 'hr.xy', 'Salary.Other']) assert.ok(!hidden(name), name);
		assert.ok(!reader.hider('')('dbo.x'));
		// Not a regular expression.
		assert.ok(!reader.hider('dbo.a+')('dbo.aa'));
	});

	test('the passwords written in the code are masked, the rest is untouched', () => {
		for (const code of [
			"CREATE LOGIN x WITH PASSWORD = 'hunter2'", "EXEC p @password = N'hunter2'", "DECLARE @pwd varchar(20) = 'hunter2'",
			"SET @apiKey='hunter2'", "'Server=a;User Id=b;Password=hunter2;Database=c'", "'Server=a;Pwd=hunter2'",
			"DECRYPTBYPASSPHRASE('hunter2', x)", "SET @mdp = 'hunter2'", "DECLARE @mot_de_passe varchar(20) = 'hunter2'", "WHERE UTI_MDP <> 'hunter2'", "IF [UTI_PWD] LIKE 'hunter2'",
			"EXEC sp_addlogin 'bob', 'hunter2'", "EXEC sp_addlinkedsrvlogin 'srv', 'false', NULL, 'bob', 'hunter2'", "EXEC sp_password 'hunter2', 'hunter2', 'bob'", "OPENROWSET('SQLNCLI', 'srv'; 'sa'; 'hunter2', 'SELECT 1')",
			"-- mot de passe : hunter2", "PWDENCRYPT(N'hunter2')", "INSERT dbo.T_UTIL (UTI_NOM, UTI_PWD, X) VALUES ('Bob', 'hunter2', 1), (N'A''b, c', N'hunter2', NULL)", "PASSWORD = 'it''s hunter2'", "[Password] = 'hunter2'"
		]) {
			const masked = reader.mask(code);
			assert.ok(!masked.includes('hunter2') && masked.includes('***'), masked);
		}
		for (const code of ["WHERE Status = 'open'", 'SET @token = @other', 'WHERE u.Password = l.Password AND x = 1', "IF @password = ''", "INSERT dbo.T (a, b) VALUES ('Password', 'x')", 'EXEC sp_addlogin @login, @password']) assert.strictEqual(reader.mask(code), code);
	});

	test('a hidden object is missing, like one that does not exist, and so is the trigger of a hidden table', async () => {
		const rows = [{ id: 1, name: 'dbo.A', type: 'P', parent: null }, { id: 2, name: 'dbo.tr', type: 'TR', parent: 'dbo.Hidden' }, { id: 3, name: 'dbo.Hidden', type: 'U', parent: null }];
		const run = async sql => (/sql_modules/.test(sql) ? [{ definition: 'CREATE PROC a AS SELECT 1' }] : /extended_properties/.test(sql) ? [] : rows);
		const answer = await reader.readObjects(run, { names: ['dbo.A', 'dbo.tr', 'dbo.Hidden', 'dbo.None'] }, reader.hider('Hidden'));
		assert.deepStrictEqual(answer.objects, ['dbo.A']);
		assert.match(answer.text, /Not found: dbo\.tr, dbo\.Hidden, dbo\.None/);
	});

	test('a long code comes in parts, none of it lost', async () => {
		const lines = Array.from({ length: 5000 }, (_, index) => `SELECT ${index} -- ${'x'.repeat(30)}`);
		const run = async sql => (/sql_modules/.test(sql) ? [{ definition: lines.join('\r\n') }] : /extended_properties/.test(sql) ? [] : [{ id: 1, name: 'dbo.Long', type: 'P', parent: null }]);
		const seen = [];
		let from = 1;
		for (let turn = 0; turn < 20 && from; turn++) {
			const { text } = await reader.readObjects(run, { names: ['dbo.Long'], from_line: from }, () => false);
			assert.ok(text.length < 62000);
			seen.push(...text.split('\n').filter(line => line.startsWith('SELECT ')));
			const next = /from_line (\d+)/.exec(text);
			from = next ? Number(next[1]) : 0;
		}
		assert.deepStrictEqual(seen, lines);
	});

	test('a search does not find a password by guessing it', async () => {
		const run = async sql => (/m\.object_id AS id/.test(sql) ? [{ id: 1, definition: "x\nPASSWORD = 'hunter2'" }] : /major_id AS id|c\.object_id AS id/.test(sql) ? [] : [{ id: 1, name: 'dbo.P', type: 'P', parent: null }]);
		const { text, objects } = await reader.search(run, { text: 'hunter2' }, () => false);
		assert.ok(!/line \d/.test(text));
		assert.deepStrictEqual(objects, []);
	});

	test('what Claude claims for the user is taken out, and a hidden object fails the domain', async () => {
		const domain = {
			format: 'sqlwayfarer.domain', formatVersion: 1, id: 'x', title: 'X', database: 'Other', summary: '',
			tables: [{ name: 'dbo.A', role: '', columns: [] }], links: [], snippets: [],
			rules: [{ kind: 'trap', title: 'T', text: 't', status: 'accepted', tested: 'yes', about: [{ object: 'dbo.A' }], sources: [{ type: 'code', object: 'dbo.P', quote: 'SELECT' }] }]
		};
		const asked = [];
		const read = await reader.checkWritten(async sql => { asked.push(sql); return []; }, 'Shop', domain, reader.hider('P'));
		assert.strictEqual(read.domain.database, 'Shop');
		assert.strictEqual(read.domain.rules[0].status, 'proposed');
		assert.ok(!('tested' in read.domain.rules[0]));
		assert.deepStrictEqual(read.problems, ['dbo.P does not exist']);
		assert.deepStrictEqual(asked, []);
	});

	test('a schema needs links, all proved and between its own tables, and no rule', async () => {
		const problems = async change => {
			const domain = {
				format: 'sqlwayfarer.domain', formatVersion: 1, title: 'S', summary: '', schemaOnly: true, rules: [], snippets: [], tables: [{ name: 'dbo.A', columns: [] }, { name: 'dbo.B', columns: [] }],
				links: [{ from: { table: 'dbo.A', column: 'x' }, to: { table: 'dbo.B', column: 'y' }, kind: 'deduced', source: { type: 'code', object: 'dbo.Hidden', quote: 'JOIN' } }]
			};
			change(domain);
			return (await reader.checkWritten(async () => [], 'Shop', domain, reader.hider('Hidden, A'))).problems.filter(text => !text.endsWith('does not exist'));
		};
		assert.deepStrictEqual(await problems(() => {}), []);
		assert.match((await problems(d => { d.links = []; })).join(), /no link/);
		assert.match((await problems(d => { delete d.links[0].source; })).join(), /needs its source/);
		assert.match((await problems(d => { d.tables.pop(); })).join(), /dbo\.B is not in "tables"/);
		assert.match((await problems(d => { d.schemaOnly = false; })).join(), /no rule/);
	});
});
