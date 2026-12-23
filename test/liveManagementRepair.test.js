const database = require('../database/management/database');
const { liveSuite } = require('./support/liveManagement');

// === Live: what rewrites a whole database ===================================
// Slow, and so apart from the other actions of the same module.

const DRIVEN = ['B42', 'B53', 'B54', 'B55'];

liveSuite('repair, clone, collation, containment', database, {
	db: 'WayfarerRp',
	elsewhere: [...Object.keys(database.scripts), ...Object.keys(database.reports)].filter(id => !DRIVEN.includes(id)),
	batches: ['CREATE TABLE dbo.Orders (Id int PRIMARY KEY, Total money)'],
	cleanup: ["IF DB_ID('WayfarerRp_clone') IS NOT NULL DROP DATABASE WayfarerRp_clone"]
}, live => {
	test('emergency, repair, collation, clone and containment', async () => {
		const { tab, db } = live;
		for (const mode of ['EMERGENCY', 'REPAIR_ALLOW_DATA_LOSS', 'REPAIR_REBUILD', 'ONLINE']) await tab.run('B42', { mode }, db);
		await tab.run('B55', { collation: 'French_CI_AS' }, db);
		// The clone reads every database: it is refused while another suite restores one.
		for (let attempt = 1; ; attempt++) {
			try {
				await tab.run('B54', { cloneName: `${db}_clone` }, db);
				break;
			} catch (error) {
				if (attempt === 10 || !/in transition/.test(error.message)) throw error;
				await new Promise(resolve => setTimeout(resolve, 1000));
			}
		}
		// The option of the server is left as it is.
		await tab.check('B53', {}, db);
		await tab.run('B53', { mode: 'NONE' }, db);
		await tab.query(`USE [${db}]; CREATE USER reader WITHOUT LOGIN; USE [master]`);
		await tab.check('B53', { mode: 'MIGRATE_USER', userName: 'reader' }, db);
	});
});
