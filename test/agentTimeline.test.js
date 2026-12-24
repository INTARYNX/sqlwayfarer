const assert = require('assert');
const { compactDuration } = require('../database/agentReports');
const { buildTimeline } = require('../database/agentTimeline');
const { timelineHtml, timelineTicks, timelineDuration, mergeRuns } = require('../webview/agentTimeline');

const NOW = Date.UTC(2026, 11, 23, 14, 0, 0);
const daily = { freq_type: 4, freq_interval: 1, freq_subday_type: 1, freq_subday_interval: 0, freq_relative_interval: 0, freq_recurrence_factor: 0, active_start_date: 20260101, active_end_date: 99991231, active_start_time: 180000, active_end_time: 235959, next_run_date: 20261223, next_run_time: 180000 };
const build = extra => buildTimeline({ now: NOW, hours: 24, runs: [], running: [], planned: [], ...extra });
const run = (job_name, run_date, run_time, run_duration, run_status, message) => ({ job_name, run_date, run_time, run_duration, run_status, message });

suite('the timeline of the Agent jobs', () => {
	test('a duration keeps all its hours', () => {
		assert.deepStrictEqual([5, 13005, 1000000, 1234559, null].map(compactDuration), ['00:00:05', '01:30:05', '100:00:00', '123:45:59', null]);
	});

	test('keeps what ran in the period, with the run that started before it', () => {
		const { timeline, rows } = build({ runs: [
			run('Backup', 20261223, 20000, 13005, 1, 'ok'),
			run('Backup', 20261222, 130000, 20000, 1, 'ok'),
			run('Backup', 20261221, 20000, 100, 1, 'too old')
		] });
		assert.deepStrictEqual(rows.map(row => [row.started, row.finished, row.duration]), [
			['2026-12-23 02:00:00', '2026-12-23 03:30:05', '01:30:05'],
			['2026-12-22 13:00:00', '2026-12-22 15:00:00', '02:00:00']
		]);
		assert.strictEqual(timeline.lanes.length, 1);
	});

	test('a job that runs has no end, a planned one has its dates', () => {
		const { timeline, rows } = build({ running: [{ job_name: 'Import', started: '2026-12-23T13:30:00' }], planned: [{ ...daily, job_name: 'Report', schedule_name: 'Evening' }] });
		assert.deepStrictEqual([rows[0].status, rows[0].finished, rows[0].duration], ['In progress', null, '00:30:00']);
		assert.deepStrictEqual(timeline.lanes.map(lane => lane.job), ['Import', 'Report']);
		assert.deepStrictEqual(timeline.lanes[1].planned, [{ time: Date.UTC(2026, 11, 23, 18), schedule: 'Evening' }]);
	});

	test('what failed comes first, what is only planned last', () => {
		const { timeline } = build({
			runs: [run('A good', 20261223, 20000, 1, 1), run('Z failed', 20261223, 20000, 1, 0)],
			running: [{ job_name: 'M runs', started: '2026-12-23T13:30:00' }], planned: [{ ...daily, job_name: 'B planned', schedule_name: 's' }]
		});
		assert.deepStrictEqual(timeline.lanes.map(lane => lane.job), ['Z failed', 'M runs', 'A good', 'B planned']);
	});

	test('too many runs are cut, and it is said', () => {
		const runs = Array.from({ length: 5001 }, () => run('Busy', 20261223, 20000, 1, 1));
		const built = build({ runs });
		assert.strictEqual(built.rows.length, 5000);
		assert.strictEqual(built.truncated, true);
	});

	test('runs that would touch are one bar, a failure among them is not lost', () => {
		const minute = (at, status) => ({ start: at * 60000, end: at * 60000 + 1000, status });
		const bars = mergeRuns([minute(0, 'Succeeded'), minute(1, 'Succeeded'), minute(2, 'Failed'), minute(3, 'Succeeded')], 120000);
		assert.deepStrictEqual(bars.map(bar => [bar.status, bar.count]), [['Succeeded', 2], ['Failed', 1], ['Succeeded', 1]]);
	});

	test('the axis has round hours, whatever the period', () => {
		for (const hours of [8, 16, 32, 96, 224]) {
			const ticks = timelineTicks(NOW, NOW + hours * 3600000);
			assert.ok(ticks.length >= 3 && ticks.length <= 11, `${hours} h: ${ticks.length} ticks`);
			assert.ok(ticks.every(tick => tick.time % 3600000 === 0));
		}
		assert.strictEqual(timelineTicks(Date.UTC(2026, 11, 23, 20), Date.UTC(2026, 11, 24, 4)).find(tick => tick.midnight).label, '12-24');
	});

	test('the page names every job, keeps the figures in the frame and escapes what the server wrote', () => {
		const { timeline } = build({ runs: [run('<b>job</b>', 20261222, 130000, 20000, 0, '"quoted" <i>')], planned: [{ ...daily, job_name: 'Report', schedule_name: 'Evening' }] });
		const html = timelineHtml({ timeline });
		assert.ok(!html.includes('<b>job') && !html.includes('<i>"'));
		assert.match(html, /data-job="&lt;b&gt;job/);
		assert.match(html, /Planned at 2026-12-23 18:00:00/);
		assert.match(html, /timeline-key timeline-bad/);
		for (const [, left, width] of html.matchAll(/left:([\d.]+)%;width:([\d.]+)%/g)) assert.ok(Number(left) >= 0 && Number(left) + Number(width) <= 100.001);
		assert.match(timelineHtml({ timeline: { ...timeline, lanes: [] } }), /No job ran/);
	});

	test('a duration is short to read', () => {
		assert.deepStrictEqual([5000, 65000, 3720000].map(timelineDuration), ['5 s', '1 min 05 s', '1 h 02 min']);
	});
});
