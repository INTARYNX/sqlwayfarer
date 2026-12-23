const assert = require('assert');
const { OVERVIEW_CHECKS, groupFindings, overviewTiles, overviewHtml, cpuPoints, agoText } = require('../webview/managementOverview');
const { HEALTH_FIXES } = require('../webview/managementLinks');
const overview = require('../database/managementOverview');

const finding = (severity, database_name, check) => ({ severity, database_name, finding: check + ' of ' + database_name, check });
const report = sections => ({ sections: Object.entries(sections).map(([title, rows]) => ({ title, columns: [], rows })) });
const tile = (data, id) => overviewTiles(data).find(item => item.id === id);

suite('Overview of the Management tab', () => {
	test('every check has a text of its own', () => {
		assert.deepStrictEqual(Object.keys(OVERVIEW_CHECKS).sort(), Object.keys(HEALTH_FIXES).sort());
	});

	test('the findings are grouped by check, the worst and the widest first', () => {
		const groups = groupFindings([finding('Medium', 'a', 'checkdb'), finding('High', 'a', 'logBackup'), finding('High', 'a', 'fullBackup'), finding('High', 'b', 'fullBackup')]);
		assert.deepStrictEqual(groups.map(group => [group.severity, group.rows.length]), [['High', 2], ['High', 1], ['Medium', 1]]);
	});

	test('the tiles say how bad it is', () => {
		const bad = report({
			Findings: [finding('High', 'a', 'fullBackup'), finding('Low', 'a', 'logParts')],
			Databases: [{ database_name: 'a' }, { database_name: 'b' }, { database_name: 'tempdb' }],
			Volumes: [{ volume: 'D:\\', volume_free_pct: 50, free_gb: 5 }, { volume: 'C:\\', volume_free_pct: 4, free_gb: 1 }],
			Processor: [{ minutes_ago: 9, cpu_pct: 0 }, ...[4, 3, 2, 1, 0].map(minutes_ago => ({ minutes_ago, cpu_pct: 80 }))],
			'Blocked sessions': [{ session_id: 60, blocking_session_id: 55, wait_s: 45 }],
			'Failed jobs': [{ job_name: 'j', failures: 2, last_outcome: 'Succeeded', last_failure: 'x' }]
		});
		assert.deepStrictEqual(overviewTiles(bad).map(item => [item.id, item.value, item.tone]), [
			['health', '2 findings', 'bad'], ['backups', '1 of 2 late', 'bad'], ['disks', '4 % free', 'bad'], ['cpu', '80 %', 'warn'],
			['blocking', '1 blocked', 'bad'], ['jobs', '1 failed', 'warn']
		]);
		assert.strictEqual(tile(bad, 'jobs').detail, 'Last 24 hours, 1 succeeded since');
		const good = report({ Findings: [], Databases: [{ database_name: 'a' }], Volumes: [{ volume: 'C:\\', volume_free_pct: 60, free_gb: 1 }], 'Blocked sessions': [], 'Failed jobs': [] });
		assert.ok(overviewTiles(good).every(item => item.tone === 'good'));
	});

	test('what the server did not answer has no tile: it is not said to be fine', () => {
		assert.deepStrictEqual(overviewTiles({ sections: [] }), []);
		assert.ok(!overviewHtml({ sections: [] }).includes('Nothing to report'));
	});

	test('the names of the server are escaped, and each finding leads to its fix', () => {
		const html = overviewHtml(report({
			Findings: [finding('High', '<b>x</b>', 'fullBackup')], Databases: [],
			'Failed jobs': [{ job_name: '<i>j</i>', failures: 1, last_outcome: 'Failed', last_failure: 'x', message: '<script>' }]
		}));
		assert.ok(!/<b>x|<i>j|<script>/.test(html));
		assert.ok(html.includes('&quot;action&quot;:&quot;B4&quot;'));
	});

	test('the processor goes from the oldest reading on the left to now on the right', () => {
		const points = cpuPoints([{ minutes_ago: 100, cpu_pct: 100 }, { minutes_ago: 0, cpu_pct: 0 }]);
		assert.deepStrictEqual(points.map(point => [point.x, point.y]), [[0, 0], [600, 120]]);
		assert.strictEqual(agoText(125), '2 h 05 ago');
	});

	test('a part the server refuses is named, the others stand', async () => {
		const reports = { rows: async (_database, sql) => { if (/sysjobs/.test(sql)) throw new Error('The SELECT permission was denied\nline 2'); return []; } };
		const answer = await overview.run(reports);
		assert.strictEqual(answer.note, 'Not available here: failed jobs (The SELECT permission was denied)');
		assert.deepStrictEqual(answer.sections.map(part => part.title), ['Findings', 'Databases', 'Volumes', 'Processor', 'Blocked sessions']);
	});
});
