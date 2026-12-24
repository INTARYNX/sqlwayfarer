const assert = require('assert');
const sql = require('mssql');
const { nextRuns, scheduleText, describeFrequency } = require('../webview/agentSchedule');

// === Live: the next runs are those of the Agent =============================
// One job per kind of schedule on a real server (SQLWAYFARER_TEST_SQL, see AGENTS.md): the date
// the running Agent plans for it is the one webview/agentSchedule.js computes.

const LIVE_CONFIG = process.env.SQLWAYFARER_TEST_SQL;
const P = 'WayfarerSchedule';

const SCHEDULES = [];
const add = (type, interval, extra) => SCHEDULES.push({
	freq_type: type, freq_interval: interval, freq_subday_type: 1, freq_subday_interval: 0, freq_relative_interval: 0, freq_recurrence_factor: [8, 16, 32].includes(type) ? 1 : 0,
	active_start_date: 20260105, active_end_date: 99991231, active_start_time: 30000, active_end_time: 235959, ...extra
});
const every = (unit, interval, from, to) => ({ freq_subday_type: unit, freq_subday_interval: interval, active_start_time: from, active_end_time: to });
add(4, 1);
for (const days of [2, 5, 7, 30]) for (const active_start_date of [20260105, 20260611]) add(4, days, { active_start_date });
add(4, 1, every(8, 5, 10000, 220000));
add(4, 1, every(4, 45, 80000, 93000));
add(4, 1, every(2, 30, 120000, 150000));
add(4, 1, every(4, 10, 150000, 140000));
add(4, 2, every(8, 3, 220000, 40000));
add(8, 16, every(8, 2, 200000, 60000));
add(8, 62);
add(8, 1);
for (const freq_recurrence_factor of [2, 3]) for (const days of [2, 42, 65]) add(8, days, { freq_recurrence_factor });
for (const day of [1, 24, 29, 31]) add(16, day);
add(16, 30, { freq_recurrence_factor: 2 });
for (const freq_relative_interval of [1, 2, 4, 8, 16]) for (const day of [1, 3, 8, 9, 10]) add(32, day, { freq_relative_interval });

// Windows that are open now, whatever the time: what is left of one is a single run, on its
// very end or a second before it. `now` is the clock of the server.
function openWindows(now) {
	const clock = time => Number(scheduleText(time).slice(11).replace(/\D/g, ''));
	const minute = 60 * 1000;
	return [0, 1000].flatMap(margin => [[4, 45, 45 * minute], [8, 2, 120 * minute]].flatMap(([unit, interval, step]) => {
		const next = now + 30 * minute;
		const start = next - 2 * step;
		const window = { freq_subday_type: unit, freq_subday_interval: interval, active_start_time: clock(start), active_end_time: clock(next + margin) };
		const daily = { freq_type: 4, freq_interval: 1, freq_recurrence_factor: 0 };
		const everyOtherWeek = { freq_type: 8, freq_interval: 1 << new Date(start).getUTCDay(), freq_recurrence_factor: 2 };
		return [daily, everyOtherWeek].map(frequency => ({ ...frequency, ...window, freq_relative_interval: 0, active_start_date: 20260105, active_end_date: 99991231 }));
	}));
}

suite('live SQL Server: the next runs of a schedule', function () {
	this.timeout(120000);
	let pool;
	const query = async text => (await pool.request().batch(text)).recordset || [];
	const cleanup = () => query(`DECLARE @j uniqueidentifier;
		WHILE EXISTS (SELECT 1 FROM msdb.dbo.sysjobs WHERE name LIKE '${P}%') BEGIN SELECT TOP (1) @j = job_id FROM msdb.dbo.sysjobs WHERE name LIKE '${P}%'; EXEC msdb.dbo.sp_delete_job @job_id = @j; END;`);

	suiteSetup(async function () {
		if (!LIVE_CONFIG) return this.skip();
		const live = JSON.parse(LIVE_CONFIG);
		pool = await new sql.ConnectionPool({ server: live.server, port: live.port || undefined, user: live.user, password: live.password, database: 'master', requestTimeout: 60000, options: live.options }).connect();
		if (!(await query("SELECT session_id FROM sys.dm_exec_sessions WHERE program_name LIKE 'SQLAgent%'")).length) this.skip();
		await cleanup();
	});
	suiteTeardown(async () => {
		if (pool) { try { await cleanup(); } finally { await pool.close(); } }
	});

	test('every schedule runs when the Agent says', async () => {
		const [{ now }] = await query('SELECT CONVERT(varchar(19), GETDATE(), 126) AS now');
		const schedules = [...SCHEDULES, ...openWindows(Date.parse(now + 'Z'))];
		for (const [index, row] of schedules.entries()) {
			const args = Object.keys(row).map(name => `@${name} = ${row[name]}`).join(', ');
			await query(`EXEC msdb.dbo.sp_add_job @job_name = '${P}${index}';
				EXEC msdb.dbo.sp_add_jobstep @job_name = '${P}${index}', @step_name = 'one', @command = 'SELECT 1';
				EXEC msdb.dbo.sp_add_jobserver @job_name = '${P}${index}';
				EXEC msdb.dbo.sp_add_jobschedule @job_name = '${P}${index}', @name = '${P}${index}', @enabled = 1, ${args};`);
		}
		// The Agent reads the new jobs by itself, in a few seconds.
		let planned = [];
		for (let turn = 0; turn < 60 && planned.length < schedules.length; turn++) {
			await new Promise(resolve => setTimeout(resolve, 500));
			planned = await query(`SET NOCOUNT ON;
				DECLARE @x TABLE (job_id uniqueidentifier, a int, b int, next_date int, next_time int, c int, d int, e int, f sysname NULL, g int, h int, i int, j int);
				INSERT @x EXEC master.dbo.xp_sqlagent_enum_jobs 1, 'sa';
				SELECT j.name, x.next_date, x.next_time, CONVERT(varchar(19), GETDATE(), 126) AS now FROM @x x JOIN msdb.dbo.sysjobs j ON j.job_id = x.job_id WHERE j.name LIKE '${P}%' AND x.next_date > 0`);
		}
		assert.strictEqual(planned.length, schedules.length, 'the Agent planned every job');
		const different = [];
		for (const job of planned) {
			const row = schedules[Number(job.name.slice(P.length))];
			// The Agent planned it some seconds ago: a schedule every 30 seconds may be one run further here.
			const mine = nextRuns(row, Date.parse(job.now + 'Z') - 1000, row.freq_subday_type === 2 ? 3 : 1).map(time => scheduleText(time).replace(/\D/g, ''));
			const theirs = String(job.next_date) + String(job.next_time).padStart(6, '0');
			// A run that has just passed is not planned again at once.
			if (!mine.includes(theirs) && theirs > job.now.replace(/\D/g, '')) different.push(`${describeFrequency(row)}: ${mine[0]} here, ${theirs} for the Agent`);
		}
		assert.deepStrictEqual(different, []);
	});
});
