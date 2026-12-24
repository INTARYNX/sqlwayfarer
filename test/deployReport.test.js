const assert = require('assert');
const { parseDeployReport } = require('../database/deployReport');

suite('the report of SqlPackage', () => {
	test('a table that is rebuilt is not a warning about its data', () => {
		const report = parseDeployReport(`<?xml version="1.0"?><DeploymentReport xmlns="x"><Alerts>
			<Alert Name="DataMotion"><Issue Value="[dbo].[Big]" /></Alert>
			<Alert Name="DataIssue"><Issue Value="The column [dbo].[C].[Old] is being dropped, data loss could occur." Id="1" /></Alert></Alerts>
			<Operations><Operation Name="TableRebuild"><Item Value="[dbo].[Big]" Type="SqlTable" /></Operation>
			<Operation Name="Alter"><Item Value="[dbo].[C]" Type="SqlTable"><Issue Id="1" /></Item></Operation></Operations></DeploymentReport>`);
		assert.deepStrictEqual(report.alerts, ['The column [dbo].[C].[Old] is being dropped, data loss could occur.']);
		assert.deepStrictEqual(report.rebuilt, ['[dbo].[Big]']);
		assert.deepStrictEqual(report.operations[1].items[0].issues, report.alerts);
	});
});
