/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The live suites of database/management =================================
// One suite per subject, each on a database, logins and files of its own, so that they run at
// the same time. Opt-in through SQLWAYFARER_TEST_SQL (see AGENTS.md).
const ConnectionManager = require('../../database/ConnectionManager');
const DatabaseService = require('../../database/DatabaseService');
const ScriptGeneratorService = require('../../database/ScriptGeneratorService');
const ManagementHandlers = require('../../panels/handlers/ManagementHandlers');
const { MANAGEMENT_GROUPS } = require('../../webview/managementCatalog');
const { LiveTab, liveStorage } = require('./liveTabs');

const PASSWORD = 'Wayfarer-2026-xY!';
// The placeholders of the scripts, filled in the way the user would.
const withPassword = text => text.replace(/<[a-z ]*password[a-z ]*>/g, PASSWORD);

// `elsewhere`: the actions of the module another suite drives (a slow one, run at the same time).
// `define(live)` declares the tests; live.tab, live.db and the helpers are there once they run.
function liveSuite(title, module, { db, batches = [], cleanup = [], elsewhere = [] }, define) {
	suite(`live SQL Server: ${title}`, function () {
		this.timeout(120000);
		const live = { db, withPassword };
		let manager;

		live.one = async (text, database) => {
			const rows = await live.tab.query(`USE [${database || 'master'}]; ${text}`);
			await live.tab.query('USE [master]');
			return rows[0] ? Object.values(rows[0])[0] : undefined;
		};
		live.drop = name => live.tab.query(`USE [master]; IF DB_ID('${name}') IS NOT NULL BEGIN
			IF DATABASEPROPERTYEX('${name}', 'Status') = 'ONLINE' ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
			DROP DATABASE [${name}]; END; EXEC msdb.dbo.sp_delete_database_backuphistory '${name}'`);
		live.deleteFile = file => live.tab.query(`EXEC master.sys.xp_delete_files N'${file}'`).catch(() => { }); // from SQL Server 2019
		const clean = async () => {
			for (const statement of cleanup) await live.tab.query(statement);
			await live.drop(db);
		};

		suiteSetup(async function () {
			if (!process.env.SQLWAYFARER_TEST_SQL) return this.skip();
			const config = JSON.parse(process.env.SQLWAYFARER_TEST_SQL);
			manager = new ConnectionManager(liveStorage(config));
			await manager.connectWithSaved('live');
			// The connection goes back to master after each query, as if it were a new one: the
			// next parameters have the collation of the server, not the one of the database.
			const inDatabase = manager.executeQueryInDatabase.bind(manager);
			manager.executeQueryInDatabase = (name, text, params) => inDatabase(name, `${text}\nUSE master;`, params);
			const databaseService = new DatabaseService(manager);
			live.tab = new LiveTab({
				prefix: 'management', catalog: MANAGEMENT_GROUPS, live: config,
				createHandlers: post => new ManagementHandlers(post, { connectionManager: manager, databaseService, scriptGeneratorService: new ScriptGeneratorService(manager, databaseService) })
			});
			await live.tab.open();
			await clean();
			// Not the collation of the server: a query that mixes the two fails here first.
			await live.tab.query(`CREATE DATABASE [${db}] COLLATE French_CI_AS; ALTER DATABASE [${db}] SET RECOVERY FULL`);
			for (const batch of batches) await live.tab.execute(batch, db);
			live.tab.posts.length = 0;
			await live.tab.handlers.handleOptions(null, [{ key: 'k', kind: 'paths' }], 1);
			live.paths = live.tab.posts[0].results.k.paths;
			live.path = (kind, name) => live.paths[kind].replace(/[\\/]?$/, live.paths[kind].startsWith('/') ? '/' : '\\') + name;
		});
		suiteTeardown(async () => {
			if (live.tab) { try { await clean(); } finally { await live.tab.close(); } }
			if (manager) await manager.dispose();
		});

		define(live);
		test('every action of the subject was driven', () => live.tab.assertModule(module, elsewhere));
	});
}

module.exports = { liveSuite, PASSWORD };
