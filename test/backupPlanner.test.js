const assert = require('assert');
const { setFromHeader, planRestores, buildRestoreScript, logChain } = require('../database/backupPlanner');

// A RESTORE HEADERONLY row, the way the driver answers it (LSNs as numbers, dates as Date).
function header(type, firstLsn, lastLsn, finish, extra) {
	return Object.assign({
		DatabaseName: 'Demo',
		BackupType: type,
		Position: 1,
		FirstLSN: firstLsn,
		LastLSN: lastLsn,
		CheckpointLSN: type === 2 ? lastLsn - 50 : firstLsn,
		DifferentialBaseLSN: null,
		BackupStartDate: new Date(finish),
		BackupFinishDate: new Date(finish),
		BackupSize: 1048576,
		IsCopyOnly: false,
		IsDamaged: false
	}, extra || {});
}

function sets(...entries) {
	return entries.map(([file, row]) => setFromHeader(file, row));
}

// full1 (100-200), log (150-300), diff based on full1 (300-400), log (300-500), log (500-600),
// full2 (700-800), log (780-900).
function folder() {
	return sets(
		['D:/bk/full1.bak', header(1, 100, 200, '2026-12-10T01:00:00Z')],
		['D:/bk/a/log1.trn', header(2, 150, 300, '2026-12-10T02:00:00Z')],
		['D:/bk/a/diff1.dif', header(5, 300, 400, '2026-12-10T03:00:00Z', { DifferentialBaseLSN: 100, CheckpointLSN: 300 })],
		['D:/bk/a/log2.trn', header(2, 300, 500, '2026-12-10T04:00:00Z')],
		['D:/bk/b/log3.trn', header(2, 500, 600, '2026-12-10T05:00:00Z')],
		['D:/bk/full2.bak', header(1, 700, 800, '2026-12-11T01:00:00Z')],
		['D:/bk/log4.trn', header(2, 780, 900, '2026-12-11T02:00:00Z')]
	);
}

suite('Restore planner: the chains of a folder', () => {
	test('a header becomes a backup set with its LSNs, dates and type', () => {
		const [full] = sets(['D:/bk/full1.bak', header(1, 100, 200, '2026-12-10T01:00:00Z')]);
		assert.strictEqual(full.database, 'Demo');
		assert.strictEqual(full.typeLabel, 'Full');
		assert.strictEqual(full.firstLsn, 100n);
		assert.strictEqual(full.lastLsn, 200n);
		assert.strictEqual(full.finish, '2026-12-10 01:00:00');
		assert.strictEqual(full.sizeBytes, 1048576);
	});

	test('LSNs the driver rounds to doubles still compare', () => {
		const [log] = sets(['D:/bk/l.trn', header(2, 39000000029700000, 39000000033700000, '2026-12-10T01:00:00Z')]);
		assert.ok(log.firstLsn < log.lastLsn);
	});

	test('the newest full backup comes first, each with the full alone, the differential and the logs', () => {
		const [demo] = planRestores(folder());
		assert.deepStrictEqual(demo.plans.map(plan => plan.text), [
			'Full',
			'Full + 1 log',
			'Full',
			'Full + Differential',
			'Full + 3 logs',
			'Full + Differential + 2 logs'
		]);
		assert.deepStrictEqual(demo.plans[1].steps.map(set => set.file), ['D:/bk/full2.bak', 'D:/bk/log4.trn']);
		assert.deepStrictEqual(demo.plans[5].steps.map(set => set.file), ['D:/bk/full1.bak', 'D:/bk/a/diff1.dif', 'D:/bk/a/log2.trn', 'D:/bk/b/log3.trn']);
	});

	test('a chain says from when to when it can be restored', () => {
		const [demo] = planRestores(folder());
		const withLogs = demo.plans[5];
		assert.strictEqual(withLogs.from, '2026-12-10 03:00:00');
		assert.strictEqual(withLogs.to, '2026-12-10 05:00:00');
		const fullOnly = demo.plans[2];
		assert.strictEqual(fullOnly.from, '2026-12-10 01:00:00');
		assert.strictEqual(fullOnly.to, '2026-12-10 01:00:00');
	});

	test('a missing log backup stops the chain and is said', () => {
		const broken = folder().filter(set => !set.file.endsWith('log3.trn'));
		broken.push(...sets(['D:/bk/log5.trn', header(2, 650, 700, '2026-12-10T06:00:00Z')]));
		const [demo] = planRestores(broken);
		const plan = demo.plans.find(item => item.text === 'Full + Differential + 1 log');
		assert.ok(plan, 'the chain stops after log2');
		assert.ok(plan.warnings.some(text => /missing/.test(text)), plan.warnings.join('|'));
	});

	test('a full backup with no log backup that connects says the chain is broken', () => {
		const lonely = sets(
			['D:/bk/full.bak', header(1, 100, 200, '2026-12-10T01:00:00Z')],
			['D:/bk/late.trn', header(2, 500, 600, '2026-12-10T02:00:00Z')]
		);
		const [demo] = planRestores(lonely);
		const plan = demo.plans.find(item => item.text === 'Full');
		assert.ok(plan, 'the full backup alone is offered');
		assert.ok(plan.warnings.some(text => /does not connect/.test(text)), plan.warnings.join('|'));
	});

	test('a differential that is not based on this full backup is not offered with it', () => {
		const stranger = folder();
		stranger[2] = setFromHeader('D:/bk/a/diff1.dif', header(5, 300, 400, '2026-12-10T03:00:00Z', { DifferentialBaseLSN: 999, CheckpointLSN: 300 }));
		const [demo] = planRestores(stranger);
		assert.ok(demo.plans.every(plan => !plan.text.includes('Differential')));
	});

	test('the same backup copied in two folders is one backup, the copy is kept', () => {
		const copies = folder().concat(sets(['D:/copy/full1.bak', header(1, 100, 200, '2026-12-10T01:00:00Z')]));
		const [demo] = planRestores(copies);
		assert.strictEqual(demo.backups, 7);
		const full = demo.plans.find(plan => plan.steps[0].lastLsn === 200n).steps[0];
		assert.deepStrictEqual(full.copies, ['D:/copy/full1.bak']);
	});

	test('a backup written on several files is restored from all of them, and not offered without', () => {
		const part = (file, number, extra) => [file, header(1, 100, 200, '2026-12-10T01:00:00Z', { FamilyCount: 2, FamilySequenceNumber: number, BackupSetGUID: 'A', ...extra })];
		const [demo] = planRestores(sets(part('D:/bk/f_2.bak', 2), part('D:/bk/f_1.bak', 1), part('D:/copy/f_1.bak', 1)));
		assert.strictEqual(demo.backups, 1);
		assert.deepStrictEqual(demo.plans[0].steps[0].files, ['D:/bk/f_1.bak', 'D:/bk/f_2.bak']);
		assert.deepStrictEqual(demo.plans[0].steps[0].copies, ['D:/copy/f_1.bak']);
		assert.ok(buildRestoreScript(demo.plans[0]).includes("FROM DISK = N'D:/bk/f_1.bak',\n     DISK = N'D:/bk/f_2.bak'\nWITH FILE = 1"));
		const [half] = planRestores(sets(part('D:/bk/f_2.bak', 2)));
		assert.deepStrictEqual(half.plans, []);
		assert.ok(/written on 2 files, and only 1 of them was found \(D:\/bk\/f_2\.bak\)/.test(half.warnings[0]) && /No full backup/.test(half.warnings[1]), half.warnings.join('|'));
	});

	test('the log backups of a branch that a restore abandoned are not mixed with the others', () => {
		const fork = (first, last) => ({ FirstRecoveryForkID: first, RecoveryForkID: last });
		const [demo] = planRestores(sets(
			['full.bak', header(1, 100, 200, '2026-12-10T01:00:00Z', fork('F1', 'F1'))],
			['log1.trn', header(2, 150, 300, '2026-12-10T02:00:00Z', fork('F1', 'F1'))],
			['old.trn', header(2, 300, 400, '2026-12-10T03:00:00Z', fork('F1', 'F1'))],
			['full2.bak', header(1, 320, 330, '2026-12-10T04:00:00Z', fork('F2', 'F2'))],
			['new.trn', header(2, 325, 500, '2026-12-10T05:00:00Z', fork('F2', 'F2'))]
		));
		assert.deepStrictEqual(demo.plans.map(plan => plan.steps.map(set => set.file)), [['full2.bak'], ['full2.bak', 'new.trn'], ['full.bak'], ['full.bak', 'log1.trn', 'old.trn']]);
	});

	test('the log of the new branch follows its fork point, never the abandoned log nor a backup made after it', () => {
		const fork = (first, last, point) => ({ FirstRecoveryForkID: first, RecoveryForkID: last, ForkPointLSN: point });
		for (const end of [350, 900]) {
			const [demo] = planRestores(sets(
				['full.bak', header(1, 100, 200, '2026-12-10T01:00:00Z', fork('F1', 'F1'))],
				['log1.trn', header(2, 150, 300, '2026-12-10T02:00:00Z', fork('F1', 'F1'))],
				['abandoned.trn', header(2, 300, 400, '2026-12-10T03:00:00Z', fork('F1', 'F1'))],
				['late.bak', header(1, 410, 420, '2026-12-10T04:00:00Z', fork('F1', 'F1'))],
				['after.trn', header(2, 300, end, '2026-12-10T05:00:00Z', fork('F1', 'F2', 300))]
			));
			assert.deepStrictEqual(demo.plans.map(plan => plan.steps.map(set => set.file)), [['late.bak'], ['full.bak'], ['full.bak', 'log1.trn', 'after.trn']], String(end));
		}
	});

	test('databases are separate, and one can be asked for', () => {
		const other = sets(['D:/bk/other.bak', header(1, 10, 20, '2026-12-09T01:00:00Z', { DatabaseName: 'Other' })]);
		const all = planRestores(folder().concat(other));
		assert.deepStrictEqual(all.map(item => item.name), ['Demo', 'Other']);
		assert.deepStrictEqual(planRestores(folder().concat(other), { database: 'other' }).map(item => item.name), ['Other']);
	});

	test('logs without any full backup restore nothing, and it is said', () => {
		const [demo] = planRestores(sets(['D:/bk/log.trn', header(2, 10, 20, '2026-12-09T01:00:00Z')]));
		assert.deepStrictEqual(demo.plans, []);
		assert.ok(demo.warnings[0].includes('No full backup'));
	});

	test('only the newest full backups are the start of a chain', () => {
		const [demo] = planRestores(folder(), { maxFulls: 1 });
		assert.strictEqual(demo.plans.length, 2);
		assert.ok(demo.plans.every(plan => plan.steps[0].file === 'D:/bk/full2.bak'));
	});

	test('logChain follows the logs that connect and says which one does not', () => {
		const logs = folder().filter(set => set.type === 2);
		const { chain, gap } = logChain(logs.filter(set => !set.file.endsWith('log3.trn')), 200n);
		assert.deepStrictEqual(chain.map(set => set.file), ['D:/bk/a/log1.trn', 'D:/bk/a/log2.trn']);
		assert.strictEqual(gap.file, 'D:/bk/log4.trn');
	});
});

suite('Restore planner: the script of a chain', () => {
	const plan = () => planRestores(folder())[0].plans[5];

	test('every step but the last is NORECOVERY, the last one recovers, from master', () => {
		const script = buildRestoreScript(plan());
		assert.ok(script.startsWith('USE [master];\nGO\n'));
		const steps = script.split('\n').filter(line => line.startsWith('WITH '));
		assert.deepStrictEqual(steps, [
			'WITH FILE = 1, NORECOVERY, STATS = 10;',
			'WITH FILE = 1, NORECOVERY, STATS = 10;',
			'WITH FILE = 1, NORECOVERY, STATS = 10;',
			'WITH FILE = 1, RECOVERY, STATS = 10;'
		]);
		assert.strictEqual(script.split('\n').filter(line => line.startsWith('RESTORE LOG')).length, 2);
		assert.ok(script.includes("FROM DISK = N'D:/bk/a/diff1.dif'"));
	});

	test('the recovery can be left to the user and REPLACE is only there when asked', () => {
		assert.ok(!buildRestoreScript(plan()).includes('REPLACE'));
		const script = buildRestoreScript(plan(), { replace: true, recovery: 'NORECOVERY' });
		assert.ok(script.includes('-- Warning: REPLACE overwrites'));
		assert.ok(script.includes('WITH FILE = 1, REPLACE, NORECOVERY, STATS = 10;'));
		assert.ok(!script.includes(' RECOVERY,'));
	});

	test('stop at keeps the logs up to the one that holds the instant', () => {
		const script = buildRestoreScript(plan(), { stopAt: '2026-12-10 04:30:00' });
		assert.strictEqual(script.split('\n').filter(line => line.startsWith('RESTORE LOG')).length, 2);
		assert.ok(script.includes("STOPAT = N'2026-12-10T04:30:00'"));
		const early = buildRestoreScript(plan(), { stopAt: '2026-12-10 03:30:00' });
		assert.strictEqual(early.split('\n').filter(line => line.startsWith('RESTORE LOG')).length, 1);
		assert.ok(early.includes("log2.trn'"));
		assert.ok(!early.includes('log3.trn'));
	});

	test('an instant before the end of the data backup is refused, one after the last log is said', () => {
		assert.throws(() => buildRestoreScript(plan(), { stopAt: '2026-12-10 01:00:00' }), /before the end of the data backup/);
		assert.ok(buildRestoreScript(plan(), { stopAt: '2026-12-31 00:00:00' }).includes('before 2026-12-31 00:00:00'));
	});

	test('another name moves the files next to the instance defaults, never onto the source files', () => {
		const files = [
			{ logicalName: 'Demo', physicalName: 'C:\\Data\\Demo.mdf', type: 'D' },
			{ logicalName: 'Demo_log', physicalName: 'C:\\Data\\Demo_log.ldf', type: 'L' }
		];
		const script = buildRestoreScript(plan(), { target: 'Demo2', files, paths: { data: 'D:\\Data\\', log: 'E:\\Logs' } });
		assert.ok(script.includes('RESTORE DATABASE [Demo2]'));
		assert.ok(script.includes("MOVE N'Demo' TO N'D:\\Data\\Demo2_Demo.mdf'"));
		assert.ok(script.includes("MOVE N'Demo_log' TO N'E:\\Logs\\Demo2_Demo_log.ldf'"));
		assert.strictEqual(script.split('MOVE ').length - 1, 2, 'the moves are in the first step only');
	});

	test('another name without the file list says that the moves are missing', () => {
		assert.ok(buildRestoreScript(plan(), { target: 'Demo2' }).includes('add WITH MOVE'));
	});

	test('names and paths are quoted', () => {
		const odd = planRestores(sets(['D:/it\'s/Demo.bak', header(1, 1, 2, '2026-12-10T01:00:00Z', { DatabaseName: 'My]Db' })]))[0].plans[0];
		const script = buildRestoreScript(odd);
		assert.ok(script.includes('[My]]Db]'));
		assert.ok(script.includes("N'D:/it''s/Demo.bak'"));
	});
});
