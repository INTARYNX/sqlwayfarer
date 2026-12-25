const assert = require('assert');
const { nextRuns, describeFrequency, scheduleFromForm, scheduleText } = require('../webview/agentSchedule');
const { schedulePreviewHtml } = require('../webview/agentManager');

// What the Agent itself answers is compared in test/liveAgentSchedule.test.js.
const row = extra => ({
	freq_type: 4, freq_interval: 1, freq_subday_type: 1, freq_subday_interval: 0, freq_relative_interval: 0, freq_recurrence_factor: 0,
	active_start_date: 20260105, active_start_time: 30000, active_end_date: 99991231, active_end_time: 235959, ...extra
});
// A Wednesday.
const NOW = Date.UTC(2026, 11, 23, 14, 0, 0);
const runs = (extra, count, until, planned) => nextRuns(row(extra), NOW, count || 3, until, planned).map(scheduleText);

suite('the next runs of an Agent schedule', () => {
	test('every day, at one time or in a window', () => {
		assert.deepStrictEqual(runs({}), ['2026-12-24 03:00:00', '2026-12-25 03:00:00', '2026-12-26 03:00:00']);
		assert.deepStrictEqual(runs({ freq_subday_type: 8, freq_subday_interval: 5, active_start_time: 10000, active_end_time: 220000 }), ['2026-12-23 16:00:00', '2026-12-23 21:00:00', '2026-12-24 01:00:00']);
	});

	test('a window that ends before it starts goes past midnight', () => {
		const night = { freq_subday_type: 8, freq_subday_interval: 2, active_start_time: 220000, active_end_time: 30000 };
		assert.deepStrictEqual(runs(night, 4), ['2026-12-23 22:00:00', '2026-12-24 00:00:00', '2026-12-24 02:00:00', '2026-12-24 22:00:00']);
	});

	test('past midnight, the window of the day before goes on for a daily schedule, not for the weeks and the months', () => {
		const night = { freq_subday_type: 8, freq_subday_interval: 2, active_start_time: 200000, active_end_time: 60000 };
		// A Friday, one hour after the end of Thursday the 24th.
		const friday = Date.UTC(2026, 11, 25, 1);
		const next = (extra, planned) => scheduleText(nextRuns(row({ ...night, ...extra }), friday, 1, undefined, planned)[0]);
		assert.strictEqual(next({}), '2026-12-25 02:00:00');
		assert.strictEqual(next({ freq_type: 8, freq_interval: 16, freq_recurrence_factor: 1 }), '2026-12-31 20:00:00');
		assert.strictEqual(next({ freq_type: 8, freq_interval: 16 + 32, freq_recurrence_factor: 1 }), '2026-12-25 20:00:00');
		assert.strictEqual(next({ freq_type: 16, freq_interval: 24, freq_recurrence_factor: 1 }), '2027-01-24 20:00:00');
		assert.strictEqual(next({ freq_type: 32, freq_interval: 5, freq_relative_interval: 8, freq_recurrence_factor: 1 }), '2027-01-28 20:00:00');
		// What the Agent has written down is believed.
		assert.strictEqual(next({ freq_type: 8, freq_interval: 16, freq_recurrence_factor: 1 }, Date.UTC(2026, 11, 25, 2)), '2026-12-25 02:00:00');
	});

	test('on days of the week', () => {
		assert.deepStrictEqual(runs({ freq_type: 8, freq_interval: 2 + 32, freq_recurrence_factor: 1 }), ['2026-12-25 03:00:00', '2026-12-28 03:00:00', '2027-01-01 03:00:00']);
	});

	test('weeks are skipped from the run the Agent has planned, or from the next one', () => {
		const everyOther = { freq_type: 8, freq_interval: 32, freq_recurrence_factor: 2 };
		assert.deepStrictEqual(runs(everyOther, 2), ['2026-12-25 03:00:00', '2027-01-08 03:00:00']);
		assert.deepStrictEqual(runs(everyOther, 2, undefined, Date.UTC(2027, 0, 1, 3)), ['2027-01-01 03:00:00', '2027-01-15 03:00:00']);
	});

	test('a run that falls on the end of the window is not one: the Agent leaves it out', () => {
		const window = (from, to) => runs({ freq_subday_type: 4, freq_subday_interval: 45, active_start_time: from, active_end_time: to });
		assert.deepStrictEqual(window(80000, 93000), ['2026-12-24 08:00:00', '2026-12-24 08:45:00', '2026-12-25 08:00:00']);
		assert.deepStrictEqual(window(80000, 93001), ['2026-12-24 08:00:00', '2026-12-24 08:45:00', '2026-12-24 09:30:00']);
		assert.deepStrictEqual(window(233000, 10000), ['2026-12-23 23:30:00', '2026-12-24 00:15:00', '2026-12-24 23:30:00']);
	});

	test('on a day of the month, months without it are skipped', () => {
		assert.deepStrictEqual(runs({ freq_type: 16, freq_interval: 31, freq_recurrence_factor: 1 }), ['2026-12-31 03:00:00', '2027-01-31 03:00:00', '2027-03-31 03:00:00']);
	});

	test('on the last Friday, the first weekday, the last weekend day', () => {
		const relative = (day, which) => runs({ freq_type: 32, freq_interval: day, freq_relative_interval: which, freq_recurrence_factor: 1 }, 2);
		assert.deepStrictEqual(relative(6, 16), ['2026-12-25 03:00:00', '2027-01-29 03:00:00']);
		assert.deepStrictEqual(relative(9, 1), ['2027-01-01 03:00:00', '2027-02-01 03:00:00']);
		assert.deepStrictEqual(relative(10, 16), ['2026-12-27 03:00:00', '2027-01-31 03:00:00']);
	});

	test('it stops at its end, at the limit asked, and never invents a date', () => {
		assert.deepStrictEqual(runs({ active_end_date: 20261224 }), ['2026-12-24 03:00:00']);
		assert.deepStrictEqual(runs({}, 10, Date.UTC(2026, 11, 25, 12)), ['2026-12-24 03:00:00', '2026-12-25 03:00:00']);
		assert.deepStrictEqual(runs({ freq_type: 1, active_start_date: 20260101 }), []);
		assert.deepStrictEqual(runs({ freq_type: 1, active_start_date: 20270101 }), ['2027-01-01 03:00:00']);
		assert.deepStrictEqual(runs({ freq_type: 64 }), []);
		assert.deepStrictEqual(runs({ freq_type: 8, freq_interval: 0 }), []);
		assert.deepStrictEqual(runs({ active_start_date: 0 }), []);
	});

	test('a schedule every second is read at once', () => {
		const start = Date.now();
		assert.strictEqual(runs({ freq_subday_type: 2, freq_subday_interval: 1, active_start_time: 0 }, 5)[4], '2026-12-23 14:00:05');
		assert.ok(Date.now() - start < 200);
	});
});

suite('an Agent schedule in words', () => {
	test('says when it runs', () => {
		const say = extra => describeFrequency(row(extra));
		assert.strictEqual(say({}), 'Every day at 03:00:00');
		assert.strictEqual(say({ freq_interval: 3, freq_subday_type: 4, freq_subday_interval: 1 }), 'Every 3 days, every minute from 03:00:00 to 23:59:59');
		assert.strictEqual(say({ freq_type: 8, freq_interval: 65, freq_recurrence_factor: 2 }), 'Weekly on Sunday, Saturday every 2 weeks at 03:00:00');
		assert.strictEqual(say({ freq_type: 32, freq_interval: 9, freq_relative_interval: 16, freq_recurrence_factor: 1 }), 'Monthly on the last weekday every month at 03:00:00');
		assert.strictEqual(say({ freq_type: 64 }), 'When SQL Server Agent starts');
	});

	test('the form is read as the row it will write', () => {
		const form = { enabled: '1', freqType: '8', freqInterval: '62', freqRecurrenceFactor: '1', freqSubdayType: '1', activeStart: '2026-12-23 02:00:00', activeEnd: '' };
		assert.deepStrictEqual(nextRuns(scheduleFromForm(form), NOW, 1).map(scheduleText), ['2026-12-24 02:00:00']);
		assert.strictEqual(scheduleFromForm({ ...form, activeStart: '2026-12' }), null);
	});

	test('the preview gives the next dates, and says when there are none', () => {
		const form = { enabled: '1', freqType: '4', freqInterval: '1', freqSubdayType: '1', activeStart: '2026-12-23 02:00:00', activeEnd: '' };
		const html = schedulePreviewHtml(form, NOW);
		assert.match(html, /Every day at 02:00:00/);
		assert.strictEqual((html.match(/<li>/g) || []).length, 5);
		assert.match(html, /Thu 2026-12-24 02:00:00/);
		assert.match(schedulePreviewHtml({ ...form, enabled: '0' }, NOW), /Disabled/);
		assert.match(schedulePreviewHtml({ ...form, activeEnd: '2026-12-23 03:00:00' }, NOW), /never runs/);
		assert.match(schedulePreviewHtml({ ...form, activeStart: '' }, NOW), /Fill in/);
	});
});
