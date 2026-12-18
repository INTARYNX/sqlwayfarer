const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prepareSqlcmd, preprocessSqlcmd } = require('../database/sqlcmd');

function tempDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-sqlcmd-'));
}

suite('SQLCMD preprocessing', () => {
	test('directive lines become blank lines and variables are substituted', async () => {
		const r = await preprocessSqlcmd(':setvar X 1\nSELECT $(X)', {});
		assert.strictEqual(r.ok, true);
		assert.strictEqual(r.text, '\nSELECT 1');
	});

	test(':setvar defines a variable and $(var) substitutes it case-insensitively', async () => {
		const r = await prepareSqlcmd(':setvar TableName Users\nSELECT * FROM $(tablename);', {});
		assert.strictEqual(r.ok, true);
		assert.strictEqual(r.text, '\nSELECT * FROM Users;');
		assert.strictEqual(r.batches.length, 1);
		assert.strictEqual(r.batches[0].sql.trim(), 'SELECT * FROM Users;');
		assert.strictEqual(r.batches[0].startLine, 1);
		assert.deepStrictEqual(r.origins, [{ line: 1, file: null }, { line: 2, file: null }]);
	});

	test('a quoted :setvar value keeps spaces and doubled quotes', async () => {
		const r = await prepareSqlcmd(':Setvar Greeting "hello ""world"""\nSELECT \'$(greeting)\';', {});
		assert.strictEqual(r.ok, true);
		assert.strictEqual(r.text.trim(), "SELECT 'hello \"world\"';");
	});

	test(':setvar without a value clears the variable', async () => {
		const r = await prepareSqlcmd(':setvar X 1\n:setvar X\nSELECT $(x)', {});
		assert.strictEqual(r.ok, false);
		assert.strictEqual(r.error.line, 3);
		assert.strictEqual(r.error.file, null);
		assert.ok(r.error.message.includes("'x' scripting variable not defined."));
	});

	test('an undefined variable is an error on its own line', async () => {
		const r = await preprocessSqlcmd('SELECT 1\nSELECT $(missing)', {});
		assert.strictEqual(r.ok, false);
		assert.strictEqual(r.error.line, 2);
		assert.ok(r.error.message.includes("'missing' scripting variable not defined."));
	});

	test(':on error attaches to the batches that follow, ignore by default', async () => {
		const r = await prepareSqlcmd('SELECT 1\nGO\n:on error exit\nSELECT 2\nGO\n:on error ignore\nSELECT 3', {});
		assert.strictEqual(r.ok, true);
		assert.strictEqual(r.batches.length, 3);
		assert.strictEqual(r.batches[0].onError, 'ignore');
		assert.strictEqual(r.batches[1].onError, 'exit');
		assert.strictEqual(r.batches[2].onError, 'ignore');
		assert.strictEqual(r.batches[1].sql.trim(), 'SELECT 2');
	});

	test('unsupported directives are rejected, never sent as SQL', async () => {
		for (const [script, command] of [
			[':connect other', ':connect'],
			[':!! dir', ':!!'],
			[':out file.txt', ':out'],
			[':xml', ':xml']
		]) {
			const r = await prepareSqlcmd(`SELECT 1\n${script}`, {});
			assert.strictEqual(r.ok, false, script);
			assert.strictEqual(r.error.line, 2);
			assert.ok(r.error.message.includes(`SQLCMD directive ${command} is not supported`), r.error.message);
		}
	});

	test(':on error rejects anything but exit or ignore', async () => {
		const r = await preprocessSqlcmd(':on error sometimes\nSELECT 1', {});
		assert.strictEqual(r.ok, false);
		assert.strictEqual(r.error.line, 1);
		assert.ok(r.error.message.includes("expects 'exit' or 'ignore'"));
	});

	test(':r includes a file, shares variables and maps each line to its file', async () => {
		const dir = tempDir();
		try {
			const child = path.join(dir, 'child.sql');
			fs.writeFileSync(child, ':setvar Col Id\nSELECT $(col) FROM t', 'utf8');
			const r = await prepareSqlcmd(":r child.sql\nSELECT '$(col)'", { baseDir: dir });
			assert.strictEqual(r.ok, true);
			assert.strictEqual(r.text, "\n\nSELECT Id FROM t\nSELECT 'Id'");
			assert.deepStrictEqual(r.origins, [
				{ line: 1, file: null },
				{ line: 1, file: child },
				{ line: 2, file: child },
				{ line: 2, file: null }
			]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test(':r resolves nested includes relative to the file that names them', async () => {
		const dir = tempDir();
		try {
			fs.mkdirSync(path.join(dir, 'sub'));
			fs.writeFileSync(path.join(dir, 'sub', 'inner.sql'), 'SELECT 2', 'utf8');
			fs.writeFileSync(path.join(dir, 'child.sql'), ':r sub/inner.sql', 'utf8');
			const r = await prepareSqlcmd(':r child.sql\nGO\nSELECT 1', { baseDir: dir });
			assert.strictEqual(r.ok, true);
			assert.strictEqual(r.batches.length, 2);
			assert.strictEqual(r.batches[0].sql.trim(), 'SELECT 2');
			assert.strictEqual(r.batches[1].sql.trim(), 'SELECT 1');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test(':r expands variables in the file name', async () => {
		const dir = tempDir();
		try {
			fs.writeFileSync(path.join(dir, 'child.sql'), 'SELECT 1', 'utf8');
			const r = await prepareSqlcmd(':setvar Name child\n:r $(Name).sql', { baseDir: dir });
			assert.strictEqual(r.ok, true);
			assert.strictEqual(r.text.includes('SELECT 1'), true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test(':r reports a missing file on the directive line', async () => {
		const dir = tempDir();
		try {
			const r = await prepareSqlcmd('SELECT 1\n:r nope.sql', { baseDir: dir });
			assert.strictEqual(r.ok, false);
			assert.strictEqual(r.error.line, 2);
			assert.strictEqual(r.error.file, null);
			assert.ok(r.error.message.includes("Cannot open file for :r: 'nope.sql'"));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test(':r refuses a circular include', async () => {
		const dir = tempDir();
		try {
			const a = path.join(dir, 'a.sql');
			const b = path.join(dir, 'b.sql');
			fs.writeFileSync(a, ':r b.sql', 'utf8');
			fs.writeFileSync(b, ':r a.sql', 'utf8');
			const r = await prepareSqlcmd(':r b.sql', { baseDir: dir, sourcePath: a });
			assert.strictEqual(r.ok, false);
			assert.strictEqual(r.error.file, b);
			assert.strictEqual(r.error.line, 1);
			assert.ok(r.error.message.includes('Circular :r include'));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('an error inside an included file carries that file and its line', async () => {
		const dir = tempDir();
		try {
			const child = path.join(dir, 'child.sql');
			fs.writeFileSync(child, 'SELECT 1\nSELECT $(missing)', 'utf8');
			const r = await prepareSqlcmd(':r child.sql', { baseDir: dir });
			assert.strictEqual(r.ok, false);
			assert.strictEqual(r.error.file, child);
			assert.strictEqual(r.error.line, 2);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
