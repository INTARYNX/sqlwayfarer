const assert = require('assert');
const modules = require('../database/management/module');
const { liveSuite } = require('./support/liveManagement');

// === Live: the views, the procedures, the triggers and the assemblies =======

liveSuite('the views and the modules', modules, {
	db: 'WayfarerMd',
	batches: [
		'CREATE TABLE dbo.Orders (Id int PRIMARY KEY, Day date NOT NULL, Total money NOT NULL)',
		'CREATE VIEW dbo.vDays WITH SCHEMABINDING AS SELECT Day, SUM(Total) AS Total, COUNT_BIG(*) AS Orders FROM dbo.Orders GROUP BY Day',
		'CREATE VIEW dbo.vAll AS SELECT * FROM dbo.Orders',
		'/* CREATE */ CREATE PROCEDURE dbo.usp_Read @id int = 1 AS SELECT * FROM dbo.Orders WHERE Id = @id',
		'CREATE FUNCTION dbo.fn_One() RETURNS int AS BEGIN RETURN 1 END',
		'CREATE TRIGGER dbo.trOrders ON dbo.Orders AFTER INSERT AS SELECT 1 AS n',
		'CREATE TRIGGER trDdl ON DATABASE FOR DROP_TABLE AS PRINT 1',
		'EXEC dbo.usp_Read',
		'SELECT dbo.fn_One()'
	],
	cleanup: ["IF SUSER_ID('WayfarerSigning_login') IS NOT NULL DROP LOGIN WayfarerSigning_login", "IF CERT_ID('WayfarerSigning') IS NOT NULL DROP CERTIFICATE WayfarerSigning"]
}, live => {
	test('the views are refreshed, indexed and scripted', async () => {
		const { tab, db } = live;
		assert.strictEqual((await tab.report('V9', {}, db)).sections[1].rows.length, 1);
		await tab.run('V8', {}, db);
		await tab.run('V10', { objectName: 'dbo.vDays', columns: 'Day DESC', compress: 'YES' }, db);
		assert.strictEqual((await tab.report('V9', {}, db)).sections[0].rows[0].index_name, 'IXC_vDays');
		await tab.run('V11', { objectName: 'dbo.vAll' }, db);
	});

	test('the modules are scripted, refreshed, recompiled and measured', async () => {
		const { tab, db } = live;
		for (const objectName of ['dbo.usp_Read', 'dbo.fn_One', 'dbo.trOrders']) await tab.run('P24', { objectName }, db);
		await tab.run('P16', {}, db);
		await tab.query(`USE [${db}]; EXEC dbo.usp_Read; USE [master]`);
		assert.ok((await tab.report('P15', {}, db)).sections[0].rows.some(row => row.module_name === 'dbo.usp_Read'));
		await tab.run('P14', { objectName: 'dbo.usp_Read', mode: 'CLEAR_PLAN' }, db);
		assert.ok(!(await tab.report('P15', {}, db)).sections[0].rows.some(row => row.module_name === 'dbo.usp_Read'));
		await tab.run('P14', { objectName: 'dbo.Orders' }, db);
	});

	test('the triggers', async () => {
		const { tab, db } = live;
		for (const mode of ['SCRIPT', 'DISABLE', 'ENABLE']) await tab.run('P13', { ddlTrigger: 'trDdl', mode }, db);
		for (const given of [{}, { mode: 'ENABLE' }, { tableName: 'dbo.Orders' }, { mode: 'ENABLE', tableName: 'dbo.Orders' }]) await tab.run('P17', given, db);
		for (const order of ['First', 'Last', 'None']) await tab.run('P20', { tableName: 'dbo.Orders', triggerName: 'trOrders', order }, db);
		await tab.run('P13', { ddlTrigger: 'trDdl', mode: 'DROP' }, db);
	});

	test('the plan guides', async () => {
		const { tab, db } = live;
		const guide = 'Wayfarer guide';
		await tab.run('P19', { guideName: guide, statement: 'SELECT Total FROM dbo.Orders WHERE Id = @id', parameters: '@id int', hints: 'MAXDOP 1' }, db);
		await tab.run('P19', { guideName: 'Template', kind: 'TEMPLATE', statement: 'SELECT Day FROM dbo.Orders WHERE Id = @0', parameters: '@0 int' }, db);
		await tab.run('P19', { guideName: 'Module', kind: 'OBJECT', statement: 'SELECT * FROM dbo.Orders WHERE Id = @id', moduleName: 'dbo.usp_Read', hints: 'OPTION (RECOMPILE)' }, db);
		const rows = (await tab.report('P18', {}, db)).sections[0].rows;
		assert.strictEqual(rows.length, 3);
		assert.ok(rows.every(row => !row.problem));
		for (const mode of ['DISABLE', 'ENABLE', 'DROP']) await tab.run('P19', { mode, planGuide: guide }, db);
		for (const mode of ['DISABLE_ALL', 'ENABLE_ALL', 'DROP_ALL']) await tab.run('P19', { mode }, db);
	});

	test('a module is signed, and gets the permission its callers do not have', async () => {
		const { tab, db } = live;
		const given = { objectName: 'dbo.usp_Read', certificate: 'WayfarerSigning' };
		await tab.run('P21', given, db, live.withPassword);
		assert.strictEqual(await live.one("SELECT COUNT(*) FROM sys.server_permissions WHERE grantee_principal_id = SUSER_ID('WayfarerSigning_login') AND permission_name = 'VIEW SERVER STATE'"), 1);
		await tab.run('P21', { ...given, mode: 'REMOVE' }, db);
		await tab.run('P21', { ...given, mode: 'SIGN_AGAIN' }, db, live.withPassword);
		await tab.run('P21', { objectName: 'dbo.fn_One', certificate: 'WayfarerDatabase', permission: 'VIEW DEFINITION', level: 'DATABASE' }, db, live.withPassword);
	});

	test('the assemblies', async () => {
		const { tab, db } = live;
		await tab.report('P22', {}, db);
		// No assembly file on the server: parsed only.
		const path = 'C:\\Assemblies\\Tools.dll';
		await tab.check('P23', { assemblyName: 'Tools', path }, db);
		await tab.check('P23', { mode: 'TRUST', path }, db);
		await tab.checkFree('P23', { mode: 'REPLACE', assembly: 'Tools', path }, db);
		await tab.checkFree('P23', { mode: 'PERMISSION_SET', assembly: 'Tools', permissionSet: 'EXTERNAL_ACCESS' }, db);
		await tab.checkFree('P23', { mode: 'DROP', assembly: 'Tools' }, db);
	});
});
