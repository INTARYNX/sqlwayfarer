'use strict';

const assert = require('assert');
const { explainPermission, leftOut } = require('../database/permissionErrors');
const overview = require('../database/managementOverview');

const refused = (message, ...before) => Object.assign(new Error(message), { number: 297, precedingErrors: before.map(text => ({ message: text })) });
const VAGUE = 'The user does not have permission to perform this action.';

suite('permissionErrors', () => {
	test('the permission the server named is said, and the number of the error stays', () => {
		const server = explainPermission(refused(VAGUE, "VIEW SERVER PERFORMANCE STATE permission was denied on object 'server', database 'master'."));
		assert.strictEqual(server.message, 'This account does not have the VIEW SERVER PERFORMANCE STATE permission on the server. An administrator can grant it.');
		assert.strictEqual(server.number, 297);
		assert.match(explainPermission(refused(VAGUE, "VIEW DATABASE STATE permission denied in database 'Shop's'.")).message, /VIEW DATABASE STATE permission on the database Shop's\./);
		assert.match(explainPermission(refused(VAGUE)).message, /does not say which one/);
		assert.match(explainPermission(refused('Caller does not have permissions to execute the stored procedure.')).message, /securityadmin/);
	});

	test('a refusal of msdb says which role to ask for', () => {
		assert.match(explainPermission(new Error("The SELECT permission was denied on the object 'sysjobs', database 'msdb', schema 'dbo'.")).message, /'sysjobs'.*SQLAgentReaderRole/);
		const other = "The SELECT permission was denied on the object 'T', database 'Shop', schema 'dbo'.";
		assert.strictEqual(explainPermission(new Error(other)).message, other);
	});

	test('any other error is left as it is', () => {
		assert.strictEqual(explainPermission(refused('Invalid object name.', 'x permission denied')).message, 'Invalid object name.');
		assert.strictEqual(explainPermission(null), null);
	});

	test('what the server leaves out without an error is said, only where it matters', () => {
		const none = { definitions: 0, any_definition: 0, sessions: 0, database_name: 'Shop' };
		assert.match(leftOut('SELECT * FROM sys.dm_exec_sessions', none), /does not have VIEW SERVER STATE:/);
		assert.match(leftOut('SELECT * FROM sys.master_files', none), /VIEW ANY DEFINITION/);
		assert.match(leftOut('SELECT * FROM sys.tables', none), /VIEW DEFINITION on Shop/);
		assert.strictEqual(leftOut('SELECT 1', none), '');
		assert.strictEqual(leftOut('SELECT * FROM sys.tables', { definitions: 1, any_definition: 1, sessions: 1 }), '');
	});

	test('the overview does not say that nothing is blocked when it cannot see the sessions', async () => {
		const reports = sessions => ({ rows: async (database, sql) => (sql.includes('HAS_PERMS_BY_NAME') ? [{ sessions }] : []) });
		const titles = async sessions => (await overview.run(reports(sessions)));
		const blind = await titles(0);
		assert.ok(!blind.sections.some(item => item.title === 'Blocked sessions'));
		assert.match(blind.note, /blocked sessions \(.*VIEW SERVER STATE/);
		assert.ok((await titles(1)).sections.some(item => item.title === 'Blocked sessions'));
	});
});
