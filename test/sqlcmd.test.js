const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prepareSqlcmd, preprocessSqlcmd, MAX_INCLUDE_BYTES } = require('../database/sqlcmd');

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

	test(':on error applies to the batch it stands in, wherever it is written', async () => {
		for (const script of [
			':on error exit\nSELECT 1',
			'\n:on error exit\nSELECT 1',
			'-- a comment\n:on error exit\nSELECT 1',
			'GO\n\n:on error exit\nSELECT 1',
			'GO\n:on error exit\nSELECT 1'
		]) {
			const r = await prepareSqlcmd(script, {});
			assert.strictEqual(r.ok, true, script);
			assert.deepStrictEqual(r.batches.map(b => b.onError), ['exit'], script);
		}
	});

	test(':on error still attaches to the batches that follow', async () => {
		const r = await prepareSqlcmd('\n:on error exit\nSELECT 1\nGO\nSELECT 2', {});
		assert.strictEqual(r.ok, true);
		assert.deepStrictEqual(r.batches.map(b => b.onError), ['exit', 'exit']);
	});

	test(':on error written after the statements of a batch applies to the next ones', async () => {
		const r = await prepareSqlcmd('SELECT 1\n:on error exit\nGO\nSELECT 2', {});
		assert.strictEqual(r.ok, true);
		assert.deepStrictEqual(r.batches.map(b => b.onError), ['ignore', 'exit']);
	});

	test(':r reads a file of the folder of the script', async () => {
		const dir = tempDir();
		try {
			fs.writeFileSync(path.join(dir, 'child.sql'), 'SELECT 1', 'utf8');
			const r = await prepareSqlcmd(':r child.sql', { baseDir: dir });
			assert.strictEqual(r.ok, true);
			assert.ok(r.text.includes('SELECT 1'));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test(':r refuses a file outside the folder of the script', async () => {
		const dir = tempDir();
		const outside = tempDir();
		try {
			const secret = path.join(outside, 'secret.sql');
			fs.writeFileSync(secret, 'SELECT 1', 'utf8');
			const r = await prepareSqlcmd(`:r "${secret}"`, { baseDir: dir });
			assert.strictEqual(r.ok, false);
			assert.strictEqual(r.error.line, 1);
			assert.ok(r.error.message.includes('must be inside the folder of the script or of a workspace folder'), r.error.message);
			// A file of the folder above the script is refused as well.
			fs.mkdirSync(path.join(dir, 'sub'));
			fs.writeFileSync(path.join(dir, 'secret.sql'), 'SELECT 1', 'utf8');
			const above = await prepareSqlcmd(':r ../secret.sql', { baseDir: path.join(dir, 'sub') });
			assert.strictEqual(above.ok, false);
			assert.ok(above.error.message.includes('must be inside the folder of the script'), above.error.message);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});

	test(':r reads a file of a workspace folder', async () => {
		const dir = tempDir();
		const workspace = tempDir();
		try {
			const shared = path.join(workspace, 'shared.sql');
			fs.writeFileSync(shared, 'SELECT 1', 'utf8');
			const r = await prepareSqlcmd(`:r "${shared}"`, { baseDir: dir, workspaceFolders: [workspace] });
			assert.strictEqual(r.ok, true);
			assert.ok(r.text.includes('SELECT 1'));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
			fs.rmSync(workspace, { recursive: true, force: true });
		}
	});

	test(':r refuses a file above the size cap', async () => {
		const dir = tempDir();
		try {
			fs.writeFileSync(path.join(dir, 'big.sql'), 'x'.repeat(4096), 'utf8');
			const r = await prepareSqlcmd(':r big.sql', { baseDir: dir, maxIncludeBytes: 1024 });
			assert.strictEqual(r.ok, false);
			assert.strictEqual(r.error.line, 1);
			assert.ok(r.error.message.includes('is larger than'), r.error.message);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('the size cap of an included file is 5 MB', () => {
		assert.strictEqual(MAX_INCLUDE_BYTES, 5 * 1024 * 1024);
	});
});
