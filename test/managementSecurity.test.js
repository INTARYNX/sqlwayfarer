const assert = require('assert');
const security = require('../database/managementSecurity');
const { buildManagementScript } = require('../database/managementScripts');

// A stand-in for ManagementReports: it answers from a list of [text to find, rows] and records the queries.
function fakeReports(answers) {
	const queries = [];
	return {
		queries,
		requireDatabase: name => { if (!name) throw new Error('Select a database in the toolbar first.'); return name; },
		requireInstance: async () => {},
		rows: async (db, sql, params) => {
			queries.push({ db, sql, params });
			for (const [needle, rows] of answers) {
				if (String(sql).includes(needle)) {
					if (rows instanceof Error) throw rows;
					return rows;
				}
			}
			return [];
		}
	};
}

suite('Security reports', () => {
	test('SEC14 looks for users whose SID matches no login, and leaves the contained users out', async () => {
		const reports = fakeReports([['FROM sys.database_principals dp', [{ user_name: 'old', type_desc: 'SQL_USER', login_with_same_name: 'old' }]]]);
		const report = await security.run(reports, 'SEC14', 'Sales', {});
		assert.strictEqual(reports.queries[0].db, 'Sales');
		assert.ok(reports.queries[0].sql.includes("authentication_type_desc = 'INSTANCE'"));
		assert.ok(reports.queries[0].sql.includes('NOT EXISTS (SELECT 1 FROM sys.server_principals sp WHERE sp.sid = dp.sid)'));
		assert.strictEqual(report.sections[0].rows.length, 1);
		assert.ok(report.note.startsWith('1 orphaned user:'));
		const none = await security.run(fakeReports([]), 'SEC14', 'Sales', {});
		assert.strictEqual(none.note, 'No orphaned user in this database.');
		await assert.rejects(() => security.run(fakeReports([]), 'SEC14', null, {}), /Select a database/);
	});

	test('SEC16 finds the users of a login in every database and says which database it could not read', async () => {
		const reports = fakeReports([
			['AS principal_id', [{ sid: '0x01' }]],
			['FROM sys.server_role_members', [{ server_role: 'sysadmin' }]],
			['FROM sys.databases WHERE state = 0', [{ name: 'A' }, { name: 'B' }, { name: 'Locked' }]]
		]);
		const original = reports.rows;
		reports.rows = async (db, sql, params) => {
			if (db === 'Locked') throw new Error('The database is not accessible.\nmore');
			if (db === 'A' || db === 'B') return [{ database_name: db, user_name: 'u_' + db, roles: 'db_owner' }];
			return original(db, sql, params);
		};
		const report = await security.run(reports, 'SEC16', null, { loginName: 'app' });
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Server roles', 'Users in the databases', 'Databases not readable']);
		assert.deepStrictEqual(report.sections[1].rows.map(row => row.user_name), ['u_A', 'u_B']);
		assert.deepStrictEqual(report.sections[2].rows, [{ database_name: 'Locked', reason: 'The database is not accessible.' }]);
		assert.ok(report.sql.includes("SUSER_SID(N'app')"));
	});

	test('SEC16 needs an existing login', async () => {
		await assert.rejects(() => security.run(fakeReports([]), 'SEC16', null, {}), /Login is required/);
		await assert.rejects(() => security.run(fakeReports([]), 'SEC16', null, { loginName: 'ghost' }), /does not exist on this server/);
	});

	test('SEC19 lists the classified columns and suggests the unclassified candidates with their script', async () => {
		const reports = fakeReports([
			['FROM sys.sensitivity_classifications sc', [{ schema_name: 'dbo', table_name: 'Customers', column_name: 'Email', label: 'Confidential', information_type: 'Email' }]],
			['FROM sys.columns c', [
				{ schema_name: 'dbo', table_name: 'Customers', column_name: 'Email', data_type: 'nvarchar' },
				{ schema_name: 'dbo', table_name: 'Customers', column_name: 'Phone', data_type: 'varchar' },
				{ schema_name: 'dbo', table_name: 'Orders', column_name: 'Total', data_type: 'decimal' }
			]]
		]);
		const report = await security.run(reports, 'SEC19', 'Sales', {});
		assert.strictEqual(reports.queries[0].db, 'Sales');
		assert.deepStrictEqual(report.sections.map(part => part.title), ['Classified columns', 'Candidate columns']);
		assert.strictEqual(report.sections[0].rows.length, 1);
		assert.deepStrictEqual(report.sections[1].rows.map(row => row.column_path), ['dbo.Customers.Phone']);
		assert.strictEqual(report.rowLink.kind, 'openScript');
		assert.strictEqual(report.rowLink.column, 'column_path');
		assert.ok(report.rowLink.scripts['dbo.Customers.Phone'].includes('ADD SENSITIVITY CLASSIFICATION TO [dbo].[Customers].[Phone]'));
		assert.ok(report.note.includes('1 classified column') && report.note.includes('1 unclassified candidate'));
		await assert.rejects(() => security.run(fakeReports([]), 'SEC19', null, {}), /Select a database/);
	});

	test('SEC19 still lists candidates on a server without sys.sensitivity_classifications', async () => {
		const reports = fakeReports([
			['FROM sys.sensitivity_classifications sc', new Error('Invalid object name \'sys.sensitivity_classifications\'.')],
			['FROM sys.columns c', [{ schema_name: 'dbo', table_name: 'T', column_name: 'Email', data_type: 'nvarchar' }]]
		]);
		const report = await security.run(reports, 'SEC19', 'Sales', {});
		assert.ok(report.note.startsWith('Data classification is not available on this server:'));
		assert.strictEqual(report.sections[1].rows.length, 1);
	});

	test('SEC20 scripts ADD and DROP SENSITIVITY CLASSIFICATION', () => {
		const add = buildManagementScript('SEC20', 'Sales', { mode: 'ADD', tableName: 'dbo.Customers', columnName: 'Email', label: 'Highly Confidential', informationType: 'Email', rank: 'HIGH' });
		assert.strictEqual(add, "ADD SENSITIVITY CLASSIFICATION TO [dbo].[Customers].[Email]\nWITH (LABEL = N'Highly Confidential', INFORMATION_TYPE = N'Email', RANK = N'HIGH');");
		const plain = buildManagementScript('SEC20', 'Sales', { mode: 'ADD', tableName: 'dbo.Customers', columnName: 'Phone', label: 'Confidential', informationType: 'Phone', rank: '(none)' });
		assert.ok(!plain.includes('RANK'));
		const drop = buildManagementScript('SEC20', 'Sales', { mode: 'DROP', tableName: 'dbo.Customers', columnName: 'Email' });
		assert.strictEqual(drop, 'DROP SENSITIVITY CLASSIFICATION FROM [dbo].[Customers].[Email];');
		assert.throws(() => buildManagementScript('SEC20', 'Sales', { mode: 'ADD', tableName: 'dbo.Customers', columnName: 'Email', label: 'Secret', informationType: 'Email', rank: '(none)' }), /Label must be one of/);
	});

	test('SEC18 says when the certificate of an encrypted database was never backed up', async () => {
		const reports = fakeReports([['dm_database_encryption_keys', [
			{ database_name: 'Sales', is_encrypted: true, certificate_name: 'TdeCert', private_key_last_backup: null },
			{ database_name: 'Hr', is_encrypted: false }
		]]]);
		const report = await security.run(reports, 'SEC18', null, {});
		assert.ok(report.note.startsWith('1 encrypted database.'));
		assert.ok(report.note.includes('Sales'));
	});
});

suite('Management scripts: orphaned users and effective permissions', () => {
	test('SEC15 maps the user to a login, quoted', () => {
		assert.strictEqual(
			buildManagementScript('SEC15', 'Sales', { mode: 'MAP', userName: 'o]ld', loginName: 'new login' }),
			'-- Links the orphaned user to an existing login; its permissions are kept.\nALTER USER [o]]ld] WITH LOGIN = [new login];'
		);
		assert.throws(() => buildManagementScript('SEC15', 'Sales', { mode: 'MAP', userName: 'u' }), /Login is required/);
	});

	test('SEC15 creates a SQL login with the SID of the user, a Windows login from the account', () => {
		const sql = buildManagementScript('SEC15', 'Sales', { mode: 'CREATE_LOGIN', userName: 'app' }, { sidHex: '0xABCD01', userType: 'S' });
		assert.ok(sql.includes('-- Warning:') && sql.includes('SID = 0xABCD01') && sql.includes('CHECK_POLICY = ON'));
		const windows = buildManagementScript('SEC15', 'Sales', { mode: 'CREATE_LOGIN', userName: 'CORP\\app' }, { sidHex: '0xABCD01', userType: 'U' });
		assert.ok(windows.includes('CREATE LOGIN [CORP\\app] FROM WINDOWS;'));
		assert.throws(() => buildManagementScript('SEC15', 'Sales', { mode: 'CREATE_LOGIN', userName: 'app' }, { sidHex: "0x1'; DROP", userType: 'S' }), /SID of the user is not known/);
		assert.throws(() => buildManagementScript('SEC15', 'Sales', { mode: 'CREATE_LOGIN', userName: 'app' }, {}), /SID of the user is not known/);
	});

	test('SEC17 impersonates the user and always reverts, on the database and on one object', () => {
		const sql = buildManagementScript('SEC17', 'Sales', { userName: "o'brien", objectName: 'dbo.Orders' });
		const lines = sql.split('\n');
		assert.ok(lines[1] === "EXECUTE AS USER = N'o''brien';");
		assert.ok(sql.includes("fn_my_permissions(NULL, N'DATABASE')"));
		assert.ok(sql.includes("fn_my_permissions(N'[dbo].[Orders]', N'OBJECT')"));
		assert.strictEqual(lines[lines.length - 1], 'REVERT;');
		assert.ok(!buildManagementScript('SEC17', 'Sales', { userName: 'u' }).includes("N'OBJECT'"));
	});
});
