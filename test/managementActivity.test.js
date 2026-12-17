const assert = require('assert');
const { ActivitySampler, ratePerSecond } = require('../database/managementActivity');
const { pushSample, sparklinePoints, formatMetric, activitySections, processQueries, MONITOR_HISTORY, MONITOR_METRICS } = require('../webview/managementMonitor');
const ManagementHandlers = require('../panels/handlers/ManagementHandlers');

// A stand-in for ManagementReports: the queries it is asked are answered in turn by `script`, one entry per read.
function fakeReports(reads) {
	let index = 0;
	return {
		requireInstance: async () => {},
		rows: async () => {
			const answer = reads[index++];
			if (answer instanceof Error) throw answer;
			return answer || [];
		}
	};
}

function read(ticks, batches, cpuMs, files, processes, waiting) {
	return [
		[{ ms_ticks: ticks, batch_requests: batches, user_connections: 7, cpu_ms: cpuMs, schedulers: 4 }],
		files || [],
		waiting || [],
		processes || []
	];
}

function file(reads, writes, readBytes, writeBytes, readStall, writeStall, name) {
	return {
		database_id: 5, file_id: 1, database_name: 'Sales', logical_name: name || 'Sales', type_desc: 'ROWS',
		num_of_reads: reads, num_of_writes: writes, num_of_bytes_read: readBytes, num_of_bytes_written: writeBytes,
		io_stall_read_ms: readStall, io_stall_write_ms: writeStall
	};
}

suite('Activity monitor: the sampler', () => {
	test('the first sample has no rate, the next ones are the difference over the time between them', async () => {
		const MB = 1048576;
		const reports = fakeReports([
			...read(10000, 1000, 5000, [file(100, 50, 10 * MB, 5 * MB, 200, 100)]),
			...read(15000, 1500, 7000, [file(200, 150, 60 * MB, 15 * MB, 600, 300)])
		]);
		const sampler = new ActivitySampler(reports);
		const first = await sampler.sample();
		assert.strictEqual(first.cpu, null);
		assert.strictEqual(first.batchesPerSecond, null);
		assert.strictEqual(first.diskMbPerSecond, null);
		assert.strictEqual(first.connections, 7);
		const second = await sampler.sample();
		assert.strictEqual(second.seconds, 5);
		assert.strictEqual(second.batchesPerSecond, 100);
		// 2000 ms of CPU over 5 s on 4 schedulers: 10 %.
		assert.strictEqual(second.cpu, 10);
		// (50 + 10) MB over 5 s.
		assert.strictEqual(second.diskMbPerSecond, 12);
		assert.deepStrictEqual(second.files, [{
			database_name: 'Sales', logical_name: 'Sales', type_desc: 'ROWS', read_mb_s: 10, write_mb_s: 2,
			reads: 100, writes: 100, avg_read_ms: 4, avg_write_ms: 2
		}]);
	});

	test('a counter that went back (the server restarted, a file was dropped) gives no rate, not a negative one', async () => {
		const reports = fakeReports([
			...read(10000, 1000, 5000, [file(100, 50, 100, 100, 1, 1)]),
			...read(15000, 10, 100, [file(5, 5, 10, 10, 0, 0)])
		]);
		const sampler = new ActivitySampler(reports);
		await sampler.sample();
		const second = await sampler.sample();
		assert.strictEqual(second.batchesPerSecond, null);
		assert.strictEqual(second.cpu, null);
		assert.deepStrictEqual(second.files, []);
	});

	test('reset forgets the previous counters', async () => {
		const reports = fakeReports([...read(1000, 10, 10), ...read(6000, 60, 100)]);
		const sampler = new ActivitySampler(reports);
		await sampler.sample();
		sampler.reset();
		assert.strictEqual((await sampler.sample()).batchesPerSecond, null);
	});

	test('the processes and what is waited for come as they are read, the files busiest first', async () => {
		const MB = 1048576;
		const reports = fakeReports([
			...read(1000, 0, 0, [file(0, 0, 0, 0, 0, 0, 'a'), Object.assign(file(0, 0, 0, 0, 0, 0, 'b'), { file_id: 2 })]),
			...read(2000, 0, 0,
				[file(1, 1, MB, 0, 0, 0, 'a'), Object.assign(file(10, 1, 9 * MB, 0, 0, 0, 'b'), { file_id: 2 })],
				[{ session_id: 55, login_name: 'app', query_text: 'SELECT 1', blocked_by: 60 }],
				[{ wait_type: 'LCK_M_X', tasks: 2, longest_ms: 900 }])
		]);
		const sampler = new ActivitySampler(reports);
		await sampler.sample();
		const sample = await sampler.sample();
		assert.deepStrictEqual(sample.files.map(row => row.logical_name), ['b', 'a']);
		assert.strictEqual(sample.waitingTasks, 2);
		assert.deepStrictEqual(sample.waitTypes, [{ wait_type: 'LCK_M_X', tasks: 2, longest_ms: 900 }]);
		assert.strictEqual(sample.processes[0].session_id, 55);
	});

	test('a failing read is the error of the sample', async () => {
		const sampler = new ActivitySampler(fakeReports([new Error('VIEW SERVER STATE permission was denied')]));
		await assert.rejects(() => sampler.sample(), /VIEW SERVER STATE/);
		assert.strictEqual(ratePerSecond(10, 5, 5), 1);
		assert.strictEqual(ratePerSecond(null, 5, 5), null);
		assert.strictEqual(ratePerSecond(10, 5, 0), null);
	});

	test('the sampler asks for read-only queries only', async () => {
		const queries = [];
		const reports = { requireInstance: async () => {}, rows: async (db, sql) => { queries.push(String(sql)); return []; } };
		await new ActivitySampler(reports).sample();
		assert.strictEqual(queries.length, 4);
		for (const sql of queries) assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|KILL|EXEC|EXECUTE)\b/i.test(sql), sql.slice(0, 60));
	});
});

suite('Activity monitor: the message of the tab', () => {
	function setup() {
		const posts = [];
		const handlers = new ManagementHandlers(message => posts.push(message), { connectionManager: {}, databaseService: {}, scriptGeneratorService: {} });
		return { handlers, posts };
	}

	test('a sample is posted with the id of its request, an error too', async () => {
		const { handlers, posts } = setup();
		handlers._activity = { reset() { this.wasReset = true; }, sample: async () => ({ cpu: 12 }) };
		await handlers.handleActivitySample(true, 4);
		assert.deepStrictEqual(posts[0], { command: 'managementActivityResult', requestId: 4, sample: { cpu: 12 } });
		assert.ok(handlers._activity.wasReset);
		handlers._activity = { reset() {}, sample: async () => { throw new Error('denied'); } };
		await handlers.handleActivitySample(false, 5);
		assert.deepStrictEqual(posts[1], { command: 'managementActivityResult', requestId: 5, error: 'denied' });
	});
});

suite('Activity monitor: the curves', () => {
	test('the history keeps the newest samples only, and is not modified', () => {
		const history = [1, 2, 3];
		assert.deepStrictEqual(pushSample(history, 4, 3), [2, 3, 4]);
		assert.deepStrictEqual(history, [1, 2, 3]);
		assert.strictEqual(pushSample(new Array(MONITOR_HISTORY).fill(0), 1).length, MONITOR_HISTORY);
	});

	test('the newest value is on the right edge, the scale is fixed or follows the highest value', () => {
		assert.strictEqual(sparklinePoints([50, 100], 100, 40, 100, 3), '50,20 100,0');
		assert.strictEqual(sparklinePoints([0], 100, 40, 100, 3), '100,40');
		const auto = sparklinePoints([10, 5], 100, 40, null, 2).split(' ').map(point => point.split(',').map(Number));
		assert.strictEqual(auto[0][0], 0);
		assert.ok(auto[0][1] < auto[1][1], 'the higher value is higher on the curve');
		assert.ok(auto[0][1] > 0, 'there is room above the highest value');
	});

	test('a missing value leaves a gap, and a value above the scale stays in the picture', () => {
		assert.strictEqual(sparklinePoints([null, 100], 100, 40, 100, 2), '100,0');
		assert.strictEqual(sparklinePoints([300], 100, 40, 100, 2), '100,0');
		assert.strictEqual(sparklinePoints([], 100, 40, 100, 2), '');
	});

	test('a value is written with its unit and the digits of its metric, or an ellipsis when it is not known yet', () => {
		const [cpu, batches, disk, waiting] = MONITOR_METRICS;
		assert.strictEqual(formatMetric(47.66, cpu), '47.7 %');
		assert.strictEqual(formatMetric(0, batches), '0 /s');
		assert.strictEqual(formatMetric(12, disk), '12 MB/s');
		assert.strictEqual(formatMetric(3.4, waiting), '3');
		assert.strictEqual(formatMetric(null, cpu), '…');
	});

	test('the grid gets the processes, the waits and the files, and the text of each query by session', () => {
		const sample = { processes: [{ session_id: 55, query_text: 'SELECT 1' }, { session_id: 56, query_text: null }], waitTypes: [], files: [] };
		assert.deepStrictEqual(activitySections(sample).map(part => part.title), ['Processes', 'Waiting now', 'Disk by file, since the last sample']);
		assert.deepStrictEqual(processQueries(sample), { 55: 'SELECT 1' });
		assert.ok(activitySections(sample)[0].columns.includes('blocked_by'));
	});
});
