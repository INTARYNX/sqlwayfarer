const assert = require('assert');
const { readCall, parseExec, fingerprint, withValues } = require('../database/callText');
const { readRing, CallReader } = require('../database/recorderEvents');
const Recorder = require('../database/Recorder');
const RecorderHandlers = require('../panels/handlers/RecorderHandlers');

suite('callText: what a driver sent, as a developer would write it', () => {
	test('sp_executesql becomes the query with its values', () => {
		const call = readCall("exec sp_executesql N'SELECT * FROM dbo.T WHERE a = @a AND b = @b AND c = ''x''',N'@a int,@b decimal(10,2)',@a=5,@b=1.5");
		assert.strictEqual(call.text, "DECLARE @a int = 5,\n        @b decimal(10,2) = 1.5;\n\nSELECT * FROM dbo.T WHERE a = @a AND b = @b AND c = 'x'");
		assert.strictEqual(call.label, 'SELECT * FROM dbo.T WHERE a = @a AND b = @b AND c = ?');
		assert.strictEqual(readCall("exec sp_executesql @statement=N'SELECT @c',@params=N'@c nvarchar(9)',@c=N'l''été, (a'").text, "DECLARE @c nvarchar(9) = N'l''été, (a';\n\nSELECT @c");
		assert.strictEqual(readCall("exec sp_executesql N'EXEC dbo.GetOrder @id',N'@id int',@id=3").name, 'dbo.GetOrder');
	});

	test('a prepared query is found again by its handle', () => {
		const handles = new Map();
		const first = readCall("declare @p1 int\nset @p1=7\nexec sp_prepexec @p1 output,N'@P0 int',N'SELECT @P0 AS z',1\nselect @p1", handles);
		assert.strictEqual(first.text, 'DECLARE @P0 int = 1;\n\nSELECT @P0 AS z');
		const next = readCall('exec sp_execute 7,2', handles);
		assert.deepStrictEqual([next.text, next.key], ['DECLARE @P0 int = 2;\n\nSELECT @P0 AS z', first.key]);
		assert.strictEqual(readCall("declare @p1 int\nset @p1=8\nexec sp_prepare @handle=@p1 output,@params=N'@i int',@stmt=N'SELECT @i'\nselect @p1", handles).chatter, true);
		assert.strictEqual(readCall('exec sp_execute @handle=8,@i=4', handles).text, 'DECLARE @i int = 4;\n\nSELECT @i');
		assert.strictEqual(readCall('exec sp_execute 99,2', handles).name, 'sp_execute', 'prepared before the recording');
	});

	test('what cannot be written with DECLARE stays as it was sent', () => {
		for (const sent of [
			"declare @p3 dbo.Ids\ninsert into @p3 values(1)\n\nexec sp_executesql N'SELECT * FROM @ids',N'@ids dbo.Ids READONLY',@ids=@p3",
			"exec sp_executesql N'SELECT @a',N'@a int',@a=default"
		]) assert.strictEqual(readCall(sent).text, sent);
		assert.strictEqual(withValues('SELECT @o', '@o int output', [{ name: '@o', value: '@p1', output: true }]), 'DECLARE @o int;\n\nSELECT @o');
	});

	test('the calls of a procedure share a key, however they are written', () => {
		const keys = ['exec [dbo].[Get Customer] @id=1', 'EXECUTE "dbo"."Get Customer" 2;', "declare @p2 int\nset @p2=5\nexec dbo.[Get Customer] @id=1,@n=@p2 output\nselect @p2", 'exec [Get Customer]'].map(t => readCall(t));
		assert.deepStrictEqual([...new Set(keys.map(k => k.key))], ['proc get customer']);
		assert.strictEqual(keys[0].name, 'dbo.Get Customer');
		assert.strictEqual(parseExec('EXEC dbo.A; EXEC dbo.B'), null, 'two calls are not one');
		assert.strictEqual(parseExec("EXEC ('SELECT 1')"), null);
		assert.strictEqual(readCall('EXEC Shop..GetIt 1').name, 'Shop.GetIt');
	});

	test('the queries that only differ by their values share a key; the talk of the drivers is told apart', () => {
		assert.strictEqual(fingerprint("select *  from t1 -- c\nwhere a in (1, 2,3) and b='it''s' and c=0x1F and [d 1]=-2.5e3"), 'select * from t1 where a in (?) and b=? and c=? and [d 1]=-?');
		assert.deepStrictEqual(['exec sp_reset_connection', 'set ansi_nulls on\nset textsize 2147483647', 'SELECT 1', 'SET NOCOUNT ON; SELECT 2', 'SET IDENTITY_INSERT dbo.T ON'].map(t => readCall(t).chatter), [true, true, true, false, false]);
	});

	test('a text that is long or badly closed is read quickly', () => {
		const started = Date.now();
		for (const text of [`SELECT '${"a'b".repeat(30000)}`, 'exec '.repeat(20000), `INSERT t VALUES ${'(1,2),'.repeat(30000)}`, `${'['.repeat(20000)}`, `exec p ${'@a='.repeat(20000)}`]) readCall(text);
		assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
	});
});

const field = (name, value, kind = 'data') => `<${kind} name="${name}" package="x"><type name="t" package="p"></type><value>${value}</value></${kind}>`;
const event = (sequence, type, fields, session = 51) => `<event name="${type}" package="sqlserver" timestamp="2026-01-01T00:00:0${Math.min(9, sequence)}.500Z">${Object.entries(fields).map(([k, v]) => field(k, v)).join('')}${field('session_id', session, 'action')}${field('event_sequence', sequence, 'action')}${field('database_name', '<![CDATA[Shop]]>', 'action')}</event>`;
const ring = (...events) => `<RingBufferTarget truncated="0">${events.join('')}</RingBufferTarget>`;

suite('recorderEvents', () => {
	test('the texts, the end of a CDATA in a text, an event that is cut', () => {
		const events = readRing(`${ring(event(2, 'rpc_completed', { statement: "<![CDATA[SELECT ']]]><![CDATA[]>', '<event name=\"x\" timestamp=\"y\">']]>", result: '0' }), event(1, 'error_reported', { message: 'a &lt; b &#233;' })).slice(0, -19)}<event name="rpc_completed" package="s" timestamp="2026-01-01T00:00:09Z"><data name="dur`);
		assert.deepStrictEqual(events.map(e => [e.sequence, e.statement || e.message]), [[1, 'a < b é'], [2, "SELECT ']]>', '<event name=\"x\" timestamp=\"y\">'"]]);
	});

	test('the buffer is read again and again: only what is new counts, and what is missing is lost', () => {
		const reader = new CallReader(Date.parse('2026-01-01T00:00:00Z'));
		const call = (n, id) => event(n, 'rpc_completed', { statement: `<![CDATA[exec dbo.Get @id=${id}]]>`, duration: 250000, cpu_time: 1000, logical_reads: 4, row_count: 1, result: 0 });
		const first = reader.add(readRing(ring(call(1, 1), call(2, 2))));
		assert.deepStrictEqual([first.fresh, first.groups.length, first.rows.map(r => r.group)], [2, 1, [1, 1]]);
		assert.deepStrictEqual([first.rows[0].at, first.rows[0].ms, first.rows[0].cpu, first.rows[0].reads, first.rows[0].database], [1250, 250, 1, 4, 'Shop'], 'it began before its event');
		const second = reader.add(readRing(ring(call(2, 2), call(5, 3))));
		assert.deepStrictEqual([second.fresh, second.groups.length, reader.lost()], [1, 0, 2]);
	});

	test('an error belongs to the call it happened in, even when the call ends as OK', () => {
		const reader = new CallReader(0);
		const failure = (n, session, caught) => event(n, 'error_reported', { error_number: 8134, severity: 16, message: 'Divide by zero', is_intercepted: caught }, session);
		const end = (n, session, result = 0) => event(n, 'sql_batch_completed', { batch_text: `SELECT ${n}`, result }, session);
		const { rows } = reader.add(readRing(ring(failure(1, 51, 'false'), end(2, 52), end(3, 51), failure(4, 51, 'true'), end(5, 51), end(6, 51, 2))));
		assert.deepStrictEqual(rows.map(r => [r.session, r.result, r.errors.length]), [[52, 'ok', 0], [51, 'error', 1], [51, 'ok', 1], [51, 'aborted', 0]]);
	});

	test('the statements have numbers of their own: theirs are lost, not the errors of the calls', () => {
		const reader = new CallReader(0);
		const statement = (n, text) => event(n, 'sql_statement_completed', { statement: text });
		const { rows } = reader.add(readRing(ring(statement(1, 'SELECT 5 AS a'), statement(900, 'SELECT StatMan([SC0]) FROM x'))), 1);
		const calls = reader.add(readRing(ring(event(1, 'error_reported', { error_number: 1, severity: 16, message: 'no' }), event(2, 'sql_batch_completed', { batch_text: 'SELECT 5', result: 0 })))).rows;
		assert.deepStrictEqual([reader.lost(0), reader.lost(1)], [0, 898]);
		assert.deepStrictEqual([calls[0].result, rows.map(r => [r.sequence, r.chatter])], ['error', [[1.5, false], [900.5, true]]]);
	});

	test('a statement knows its procedure and its line', () => {
		const { rows, groups } = new CallReader(0).add(readRing(ring(event(1, 'sp_statement_completed', { object_name: 'Get', line_number: 12, statement: 'SELECT * FROM t WHERE a = 1', duration: 10 }))));
		assert.deepStrictEqual([rows[0].type, groups[0].kind, groups[0].name, groups[0].line], ['statement', 'statement', 'Get', 12]);
	});
});

suite('Recorder: the session', () => {
	test('always filtered, its values quoted, our own queries left out', () => {
		assert.throws(() => Recorder.predicate({ application: ' ' }), /whole server is never recorded/);
		assert.throws(() => Recorder.predicate({ session: '1 OR 1=1' }), /number/);
		assert.strictEqual(Recorder.predicate({ application: "O'App", login: 'web%', session: '57' }), "sqlserver.client_app_name = N'O''App' AND sqlserver.like_i_sql_unicode_string(sqlserver.server_principal_name, N'web%') AND sqlserver.session_id = (57)");
		const script = Recorder.script('SQL Wayfarer Recorder a]b', { database: 'Shop' }, { self: { process: 12, computer: "PC'1" } });
		assert.ok(script.startsWith('CREATE EVENT SESSION [SQL Wayfarer Recorder a]]b] ON SERVER'));
		assert.ok(script.includes("client_pid <> (12) OR sqlserver.client_hostname <> N'PC''1'"));
		assert.ok(!/showplan|event_file|statement_completed/.test(script) && script.includes('STARTUP_STATE = OFF'));
		const inside = Recorder.script('x', { database: 'Shop' }, { statements: true });
		assert.ok(inside.includes('sp_statement_completed') && !/error_reported|rpc_completed/.test(inside), 'the statements have a session of their own');
	});

	test('only a session of the recorder can be removed', async () => {
		await assert.rejects(new Recorder({}).remove('system_health'), /not a session of the recorder/);
	});

	test('a session that does not start is dropped', async () => {
		const ran = [];
		const recorder = new Recorder({ executeQuery: async sql => { ran.push(sql); if (sql.includes('STATE = START')) throw new Error('no'); return { recordset: [{ process: 1, computer: 'x' }] }; } });
		await assert.rejects(recorder.start({ login: 'a' }), /no/);
		assert.ok(ran.pop().includes('DROP EVENT SESSION') && !recorder.recording);
	});
});

suite('RecorderHandlers', () => {
	const setup = ({ reads = [], confirm = async () => true, production = false } = {}) => {
		const posted = [], calls = [];
		const recorder = {
			start: async () => { calls.push('start'); },
			read: async () => { calls.push('read'); const next = reads.shift(); if (next instanceof Error) throw next; return next === undefined ? { fresh: 0, groups: [], rows: [], lost: 0 } : next; },
			stop: async ({ last }) => { calls.push(`stop ${last}`); return last ? { fresh: 1, groups: [], rows: [{ sequence: 9 }], lost: 1 } : null; }
		};
		return { posted, calls, handlers: new RecorderHandlers(m => posted.push(m), { recorder, confirm, getServerName: () => 'S', isProduction: () => production }) };
	};
	const events = rows => ({ fresh: rows, groups: [], rows: Array.from({ length: rows }, (_, i) => ({ sequence: i })), lost: 0 });

	test('records until it is stopped, and reads the end', async () => {
		const { handlers, posted, calls } = setup({ reads: [events(2)] });
		const over = handlers.handleStart({ login: 'a' });
		setTimeout(() => handlers.handleStop(), 30);
		await over;
		assert.deepStrictEqual(posted.map(m => m.command), ['recorderStarted', 'recorderEvents', 'recorderEvents', 'recorderStopped']);
		assert.deepStrictEqual([posted[3].reason, posted[3].lost, calls.pop()], ['user', 1, 'stop true']);
	});

	test('stops by itself: too many calls, a session somebody dropped, a lost connection', async () => {
		for (const [read, reason] of [[events(50000), 'full'], [null, 'gone'], [new Error('lost'), 'error']]) {
			const { handlers, posted, calls } = setup({ reads: [read] });
			await handlers.handleStart({ login: 'a' });
			assert.strictEqual(posted.pop().reason, reason);
			assert.strictEqual(calls.pop(), 'stop false', 'the session is dropped');
		}
	});

	test('asked in production; the panel that closes drops the session', async () => {
		const refused = setup({ production: true, confirm: async () => false });
		await refused.handlers.handleStart({ login: 'a' });
		assert.deepStrictEqual([refused.calls, refused.posted[0].cancelled], [[], true]);
		const { handlers, calls } = setup();
		handlers.handleStart({ login: 'a' });
		await new Promise(resolve => setTimeout(resolve, 20));
		await handlers.dispose();
		assert.strictEqual(calls.pop(), 'stop false');
	});
});
