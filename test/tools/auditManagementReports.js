'use strict';

// Live read-only audit of the Management tab: runs every report through the
// real ManagementHandlers on a real connection, and generates every script
// without executing it. Reports are SELECT / DMV queries only; no management
// action is run and no database is modified.

const fs = require('fs');
const path = require('path');
const ConnectionManager = require('../../database/ConnectionManager');
const DatabaseService = require('../../database/DatabaseService');
const ScriptGeneratorService = require('../../database/ScriptGeneratorService');
const ManagementHandlers = require('../../panels/handlers/ManagementHandlers');
const { MANAGEMENT_GROUPS } = require('../../webview/managementManager');

function connectionConfig() {
	const raw = process.env.SQLWAYFARER_TEST_SQL;
	if (raw) {
		const cfg = JSON.parse(raw);
		const windows = cfg.authType === 'windows';
		return {
			server: cfg.server || 'localhost',
			authType: cfg.authType || (windows || cfg.user || cfg.username ? undefined : 'windows'),
			username: cfg.user || cfg.username,
			password: cfg.password,
			database: cfg.database || 'master',
			encrypt: cfg.options && cfg.options.encrypt !== undefined ? cfg.options.encrypt : !!cfg.encrypt,
			trustServerCertificate: cfg.options && cfg.options.trustServerCertificate !== undefined ? cfg.options.trustServerCertificate : cfg.trustServerCertificate !== false
		};
	}
	return {
		server: process.env.SQLWAYFARER_SERVER || 'localhost',
		authType: 'windows',
		encrypt: false,
		trustServerCertificate: true
	};
}

function findBackupFile() {
	const candidates = [];
	if (process.env.SQLWAYFARER_AUDIT_BACKUP) candidates.push(process.env.SQLWAYFARER_AUDIT_BACKUP);
	candidates.push('C:\\Program Files\\Microsoft SQL Server\\MSSQL16.MSSQLSERVER\\MSSQL\\Backup');
	for (const candidate of candidates) {
		try {
			if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
			if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
				const file = fs.readdirSync(candidate).find(name => /\.(bak|trn)$/i.test(name));
				if (file) return path.join(candidate, file);
			}
		} catch { /* not readable */ }
	}
	return null;
}

async function discover(connectionManager, database) {
	const query = async (sql, params) => {
		const result = await connectionManager.executeQueryInDatabase(database, sql, params || null);
		return result.recordset || [];
	};
	const one = async (sql, params, fallback) => {
		try {
			const rows = await query(sql, params);
			return rows[0] ? Object.values(rows[0])[0] : fallback;
		} catch {
			return fallback;
		}
	};
	const table = await one(`
		SELECT TOP (1) SCHEMA_NAME(t.schema_id) + '.' + t.name AS name
		FROM sys.tables t
		WHERE t.is_ms_shipped = 0
		  AND EXISTS (SELECT 1 FROM sys.stats s WHERE s.object_id = t.object_id)
		ORDER BY t.name`) || await one(`
		SELECT TOP (1) SCHEMA_NAME(t.schema_id) + '.' + t.name AS name
		FROM sys.tables t WHERE t.is_ms_shipped = 0 ORDER BY t.name`);
	const triggerTable = await one(`
		SELECT TOP (1) SCHEMA_NAME(t.schema_id) + '.' + t.name AS name
		FROM sys.triggers tr
		JOIN sys.tables t ON t.object_id = tr.parent_id
		WHERE tr.is_ms_shipped = 0 ORDER BY t.name`, null, table);
	const statistic = await one(`
		SELECT TOP (1) s.name FROM sys.stats s
		WHERE s.object_id = OBJECT_ID(@table) ORDER BY s.stats_id`, { table }, null);
	const index = await one(`
		SELECT TOP (1) i.name
		FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id
		WHERE t.is_ms_shipped = 0 AND i.type > 0 AND i.name IS NOT NULL
		  AND t.name = PARSENAME(@table, 1) AND SCHEMA_NAME(t.schema_id) = PARSENAME(@table, 2)
		ORDER BY i.is_primary_key, i.name`, { table }, null) || await one(`
		SELECT TOP (1) i.name
		FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id
		WHERE t.is_ms_shipped = 0 AND i.type > 0 AND i.name IS NOT NULL
		ORDER BY i.name`, null, null);
	const indexTable = await one(`
		SELECT TOP (1) SCHEMA_NAME(t.schema_id) + '.' + t.name
		FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id
		WHERE t.is_ms_shipped = 0 AND i.type > 0 AND i.name = @index AND i.name IS NOT NULL
		ORDER BY t.name`, { index }, table);
	const objects = {
		table,
		triggerTable,
		view: await one("SELECT TOP (1) SCHEMA_NAME(schema_id) + '.' + name FROM sys.views WHERE is_ms_shipped = 0 ORDER BY name"),
		procedure: await one("SELECT TOP (1) SCHEMA_NAME(schema_id) + '.' + name FROM sys.procedures WHERE is_ms_shipped = 0 ORDER BY name"),
		function: await one("SELECT TOP (1) SCHEMA_NAME(schema_id) + '.' + name FROM sys.objects WHERE type IN ('FN','IF','TF') AND is_ms_shipped = 0 ORDER BY name"),
		trigger: await one("SELECT TOP (1) SCHEMA_NAME(o.schema_id) + '.' + tr.name FROM sys.triggers tr JOIN sys.objects o ON o.object_id = tr.object_id WHERE tr.is_ms_shipped = 0 AND tr.parent_class_desc = 'OBJECT_OR_COLUMN' ORDER BY tr.name"),
		statistic,
		index,
		indexTable,
		tableWithStats: table,
		file: await one("SELECT TOP (1) name FROM sys.database_files ORDER BY file_id"),
		schema: await one("SELECT TOP (1) name FROM sys.schemas WHERE name = 'dbo'") || 'dbo',
		user: await one("SELECT TOP (1) name FROM sys.database_principals WHERE type IN ('S','U') AND name NOT IN ('dbo','guest','INFORMATION_SCHEMA','sys') ORDER BY name", null, 'app_user'),
		role: await one("SELECT TOP (1) name FROM sys.database_principals WHERE type = 'R' AND name NOT IN ('public') ORDER BY name", null, 'db_datareader'),
		serverLogin: await one("SELECT TOP (1) name FROM sys.server_principals WHERE type IN ('S','U','G') AND name NOT LIKE '##%' AND name NOT LIKE 'NT SERVICE%' ORDER BY name", null, 'sa'),
		serverRole: await one("SELECT TOP (1) name FROM sys.server_principals WHERE type = 'R' AND name <> 'public' AND name NOT LIKE '##%' ORDER BY is_fixed_role DESC, name", null, 'sysadmin'),
		serverOption: await one("SELECT TOP (1) name FROM sys.configurations ORDER BY name", null, 'max degree of parallelism'),
		serverOptionValue: await one("SELECT TOP (1) CAST(value_in_use AS nvarchar(64)) FROM sys.configurations WHERE name = @name", { name: null }, null)
	};
	if (objects.serverOption) {
		const rows = await query("SELECT TOP (1) CAST(value_in_use AS nvarchar(64)) AS value FROM sys.configurations WHERE name = @name", { name: objects.serverOption });
		objects.serverOptionValue = rows[0] ? String(rows[0].value) : '0';
	}
	return objects;
}

function reportParams(action, objects, backupFile) {
	switch (action) {
		case 'S4': return { top: '20', sort: 'CPU' };
		case 'B16': return { minutes: '60' };
		case 'B9': return backupFile ? { path: backupFile } : null;
		case 'T1':
		case 'T10': return objects.table ? { objectName: objects.table } : null;
		case 'V1': return objects.view ? { objectName: objects.view } : null;
		case 'P1': return objects.procedure || objects.function ? { objectName: objects.procedure || objects.function } : null;
		case 'P9': return { tableName: objects.triggerTable || objects.table || '' };
		case 'I1': return { tableName: objects.table || '' };
		case 'I3': return { tableName: objects.table || '', mode: 'SAMPLED' };
		case 'M10': return objects.table && objects.statistic ? { tableName: objects.table, statisticName: objects.statistic } : null;
		default: return {};
	}
}

function scriptParams(action, objects, database) {
	const target = database + '_copy';
	const backupPath = 'C:\\Backups\\' + database + '_full.bak';
	const logBackup = 'C:\\Backups\\' + database + '_log.trn';
	const dataDir = 'C:\\Data\\';
	switch (action) {
		case 'S6': return { option: objects.serverOption, value: objects.serverOptionValue || '0' };
		case 'S11': return { spid: '62' };
		case 'B2': return { option: 'RECOVERY', value: 'SIMPLE' };
		case 'B4': case 'B5': return { path: backupPath };
		case 'B6': return { path: logBackup };
		case 'B7': return { target, path: backupPath, recovery: 'RECOVERY' };
		case 'B8': return {
			target, path: backupPath,
			logicalData: database + '_Data', dataPath: dataDir + target + '.mdf',
			logicalLog: database + '_Log', logPath: dataDir + target + '_log.ldf',
			recovery: 'RECOVERY'
		};
		case 'B10': return { target, path: logBackup, stopAt: '2026-01-31T18:00:00', recovery: 'RECOVERY' };
		case 'B12': return { mode: 'SINGLE_USER' };
		case 'B13': return { mode: 'OFFLINE' };
		case 'B14': return { skipChecks: 'false' };
		case 'B15': return { databaseName: target, mdfPath: dataDir + target + '.mdf', ldfPath: dataDir + target + '_log.ldf', mode: 'ATTACH' };
		case 'B17': return { newName: target };
		case 'B18': return { login: objects.serverLogin };
		case 'B19': case 'B20': case 'M4': case 'M6': case 'M7': return {};
		case 'T2': case 'T3': case 'T4': case 'T5': case 'T6': case 'T7': return { objectName: objects.table };
		case 'T8': return { objectName: objects.table, newName: 'Orders_renamed' };
		case 'V2': case 'V3': case 'V4': case 'V5': case 'V6': return { objectName: objects.view };
		case 'V7': return { objectName: objects.view, newName: 'vRenamed' };
		case 'P2': case 'P4': case 'P5': case 'P6': case 'P7': return { objectName: objects.procedure };
		case 'P3': return { objectName: objects.function };
		case 'P8': return { objectName: objects.procedure, newName: 'uspRenamed' };
		case 'P10': return { objectName: objects.trigger, mode: 'DROP' };
		case 'P11': return { triggerName: objects.trigger ? objects.trigger.split('.').pop() : 'trg', tableName: objects.triggerTable, mode: 'DISABLE' };
		case 'I5': case 'I6': return { tableName: objects.indexTable, indexName: objects.index };
		case 'I7': return { tableName: objects.indexTable, indexName: objects.index, mode: 'DISABLE' };
		case 'SEC2': return { loginName: 'app_login', authType: 'SQL', defaultDatabase: 'master' };
		case 'SEC3': return { loginName: objects.serverLogin, mode: 'ENABLE' };
		case 'SEC4': return { loginName: objects.serverLogin };
		case 'SEC8': return { userName: 'app_user', loginName: objects.serverLogin, defaultSchema: objects.schema };
		case 'SEC9': return { mode: 'CREATE_ROLE', roleName: 'app_reader' };
		case 'SEC10': return { state: 'GRANT', permission: 'SELECT', target: objects.table, principal: objects.user };
		case 'SEC12': return { mode: 'ADD', roleName: objects.serverRole, loginName: objects.serverLogin };
		case 'SEC13': return { kind: 'USER', principalName: objects.user };
		case 'M1': return { tableName: objects.table, indexName: '' };
		case 'M2': return { tableName: objects.table, indexName: '' };
		case 'M3': return { tableName: objects.table, statisticName: '', mode: 'FULLSCAN', samplePercent: '50' };
		case 'M5': return { tableName: objects.table };
		case 'M8': return { targetPercent: '10' };
		case 'M9': return { logicalName: objects.file, targetSizeMb: '100' };
		default: return {};
	}
}

async function main() {
	const helper = path.resolve(__dirname, '../../helper/SqlWayfarerSspi.exe');
	const config = connectionConfig();
	const storage = { getConnectionPassword: async () => null };
	const connectionManager = new ConnectionManager(storage, null, fs.existsSync(helper) ? helper : null);
	const databaseService = new DatabaseService(connectionManager);
	const scriptGeneratorService = new ScriptGeneratorService(connectionManager, databaseService);
	const posts = [];
	const handlers = new ManagementHandlers(message => posts.push(message), { connectionManager, databaseService, scriptGeneratorService });
	let database = process.env.SQLWAYFARER_AUDIT_DATABASE || null;

	await connectionManager.connect(config);
	try {
		if (!database) {
			const names = (await connectionManager.executeQuery("SELECT name FROM sys.databases WHERE database_id > 4 AND state_desc = 'ONLINE' ORDER BY database_id")).recordset.map(row => row.name);
			database = names.includes('AdventureWorks') ? 'AdventureWorks' : names[0];
		}
		if (!database) throw new Error('No online user database to audit');
		const objects = await discover(connectionManager, database);
		const backupFile = findBackupFile();
		console.log('Connected: server=' + (config.server || '?') + ' database=' + database + ' backupFile=' + (backupFile || '(none)'));
		console.log('Objects: ' + JSON.stringify(objects));

		const optionRequests = ['databases', 'serverOptions', 'paths', 'logins', 'serverRoles', 'objectPermissions', 'tables', 'views', 'procedures', 'functions', 'modules', 'triggers', 'schemas', 'databaseFiles', 'objects', 'databaseRoles', 'userDefinedRoles', 'databaseUsers', 'databasePrincipals']
			.map(kind => ({ key: kind + '|' + database + '|', kind, tableName: null }));
		if (objects.index) optionRequests.push({ key: 'indexes|' + database + '|' + objects.indexTable, kind: 'indexes', tableName: objects.indexTable });
		if (objects.statistic) optionRequests.push({ key: 'statistics|' + database + '|' + objects.table, kind: 'statistics', tableName: objects.table });
		if (objects.triggerTable) optionRequests.push({ key: 'tableTriggers|' + database + '|' + objects.triggerTable, kind: 'tableTriggers', tableName: objects.triggerTable });
		posts.length = 0;
		await handlers.handleOptions(database, optionRequests, 'audit-options');
		const optionAnswer = posts[0] || {};
		let optionErrors = 0;
		for (const request of optionRequests) {
			const result = optionAnswer.results && optionAnswer.results[request.key];
			if (!result || result.error) {
				optionErrors += 1;
				console.log('ERROR options ' + request.kind + ' - ' + (result ? result.error : 'no answer'));
			} else if (result.paths) {
				console.log('OK    options ' + request.kind + ' - ' + JSON.stringify(result.paths));
			} else {
				console.log('OK    options ' + request.kind + ' - ' + (result.options || []).length + ' entries');
			}
		}
		console.log('SUMMARY options: ' + (optionRequests.length - optionErrors) + ' ok / ' + optionRequests.length);

		const actions = MANAGEMENT_GROUPS.flatMap(group => group.actions.map(action => ({ ...action, group: group.label })));
		const results = [];
		for (const action of actions) {
			if (action.kind === 'report') {
				const params = reportParams(action.id, objects, backupFile);
				if (params === null) {
					results.push({ id: action.id, kind: 'report', status: 'skipped', detail: 'missing precondition (object or backup file)' });
					console.log('SKIP  report ' + action.id + ' - missing precondition');
					continue;
				}
				posts.length = 0;
				await handlers.handleReport(action.id, database, params, 'audit-' + action.id);
				const message = posts[0] || {};
				if (message.error) {
					results.push({ id: action.id, kind: 'report', status: 'error', detail: message.error, params });
					console.log('ERROR report ' + action.id + ' - ' + message.error);
				} else if (message.report) {
					const rows = (message.report.sections || []).reduce((total, section) => total + (section.rows || []).length, 0);
					const detail = (message.report.sections || []).map(section => section.title + ':' + (section.rows || []).length).join(', ');
					results.push({ id: action.id, kind: 'report', status: 'ok', detail, rows, params });
					console.log('OK    report ' + action.id + ' - ' + detail + ' (' + rows + ' rows)');
				} else {
					results.push({ id: action.id, kind: 'report', status: 'error', detail: 'no answer: ' + JSON.stringify(message), params });
					console.log('ERROR report ' + action.id + ' - no answer');
				}
			} else {
				const params = scriptParams(action.id, objects, database);
				posts.length = 0;
				await handlers.handleScript(action.id, database, params);
				const message = posts[0] || {};
				if (message.command === 'scriptGenerated' && typeof message.script === 'string') {
					results.push({ id: action.id, kind: 'script', status: 'ok', detail: message.script.length + ' chars', database: message.database || null, params });
					console.log('OK    script ' + action.id + ' - ' + message.script.length + ' chars' + (message.database ? ' (database ' + message.database + ')' : ''));
				} else if (message.command === 'managementError') {
					results.push({ id: action.id, kind: 'script', status: 'error', detail: message.message, params });
					console.log('ERROR script ' + action.id + ' - ' + message.message);
				} else {
					results.push({ id: action.id, kind: 'script', status: 'error', detail: 'no answer: ' + JSON.stringify(message), params });
					console.log('ERROR script ' + action.id + ' - unexpected ' + JSON.stringify(message));
				}
			}
		}
		const reports = results.filter(r => r.kind === 'report');
		const scripts = results.filter(r => r.kind === 'script');
		console.log('SUMMARY reports: ok=' + reports.filter(r => r.status === 'ok').length + ' error=' + reports.filter(r => r.status === 'error').length + ' skipped=' + reports.filter(r => r.status === 'skipped').length + ' / ' + reports.length);
		console.log('SUMMARY scripts: ok=' + scripts.filter(r => r.status === 'ok').length + ' error=' + scripts.filter(r => r.status === 'error').length + ' / ' + scripts.length);
		const out = process.env.SQLWAYFARER_AUDIT_JSON;
		if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));
		if (results.some(r => r.status === 'error')) process.exitCode = 2;
	} finally {
		await connectionManager.dispose();
	}
}

main().catch(error => {
	console.error('FATAL', error && error.stack ? error.stack : error);
	process.exitCode = 1;
});
