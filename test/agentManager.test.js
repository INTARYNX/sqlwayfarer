const assert = require('assert');
const { AGENT_GROUPS, AGENT_CATEGORIES, AGENT_PARAM_CONTROLS } = require('../webview/agentCatalog');
const { validateAgentParams, AgentManager } = require('../webview/agentManager');
const {
	validateParams, resolveParam, maskOf, isWideParam, groupActions
} = require('../webview/managementManager');

const actions = AGENT_GROUPS.flatMap(group => group.actions.map(action => ({ ...action, group: group.id })));
const actionById = new Map(actions.map(action => [action.id, action]));

const SAMPLE_SOURCES = new Set([
	'databases', 'logins', 'jobs', 'jobSteps', 'jobStepNames', 'operators', 'alerts', 'proxies', 'credentials',
	'schedules', 'subsystems', 'jobCategories', 'alertCategories', 'operatorCategories',
	'targetServers', 'targetGroups'
]);

function sampleValue(def) {
	if (def.type === 'select' && !def.source && Array.isArray(def.options) && def.options.length) {
		const first = def.options[0];
		return typeof first === 'object' ? String(first.value) : String(first);
	}
	if (def.type === 'number') return String(def.min === undefined ? 0 : Math.max(def.min, 1));
	if (def.mask === 'datetime') return '2026-01-01 00:00:00';
	if (def.source === 'databases') return 'master';
	if (def.source === 'subsystems') return 'TSQL';
	if (def.type === 'textarea') return 'SELECT 1;';
	return 'sample';
}

// A set of values that fills the required fields the form shows with its defaults.
function baseValues(id) {
	const action = actionById.get(id);
	const values = {};
	for (const param of action.params || []) values[param.name] = param.value !== undefined ? String(param.value) : '';
	for (let pass = 0; pass < 2; pass += 1) {
		for (const param of action.params || []) {
			const resolved = resolveParam(param, values);
			if (resolved.visible && resolved.def.required && String(values[param.name] || '').trim() === '') {
				values[param.name] = sampleValue(resolved.def);
			}
		}
	}
	return values;
}

function optionValues(def) {
	return (def.options || []).map(option => (option && typeof option === 'object' ? String(option.value) : String(option)));
}

suite('Agent catalogue', () => {
	test('holds every P1, P2 and P3 action of the inventory: 70 actions in 10 groups', () => {
		assert.strictEqual(actions.length, 70);
		const byPriority = actions.reduce((counts, action) => {
			counts[action.priority] = (counts[action.priority] || 0) + 1;
			return counts;
		}, {});
		assert.deepStrictEqual(byPriority, { P1: 11, P2: 35, P3: 24 });
		assert.deepStrictEqual(AGENT_GROUPS.map(group => group.id),
			['service', 'jobs', 'activity', 'operators', 'alerts', 'proxies', 'errorlog', 'categories', 'schedules', 'multiserver']);
		assert.deepStrictEqual(AGENT_GROUPS.map(group => group.actions.length), [4, 21, 2, 6, 8, 10, 3, 2, 5, 9]);
		const kinds = actions.reduce((counts, action) => {
			counts[action.kind] = (counts[action.kind] || 0) + 1;
			return counts;
		}, {});
		assert.deepStrictEqual(kinds, { report: 20, script: 50 });
	});

	test('the inventory ids are all present, from SVC1 to MSX9', () => {
		const ids = new Set(actions.map(action => action.id));
		const expected = [];
		for (let n = 1; n <= 4; n += 1) expected.push('SVC' + n);
		for (let n = 1; n <= 21; n += 1) expected.push('JOB' + n);
		for (let n = 1; n <= 2; n += 1) expected.push('JAM' + n);
		for (let n = 1; n <= 6; n += 1) expected.push('OP' + n);
		for (let n = 1; n <= 8; n += 1) expected.push('AL' + n);
		for (let n = 1; n <= 7; n += 1) expected.push('PRX' + n);
		for (let n = 1; n <= 3; n += 1) expected.push('CRD' + n);
		for (let n = 1; n <= 3; n += 1) expected.push('LOG' + n);
		for (let n = 1; n <= 2; n += 1) expected.push('CAT' + n);
		for (let n = 1; n <= 5; n += 1) expected.push('SCH' + n);
		for (let n = 1; n <= 9; n += 1) expected.push('MSX' + n);
		for (const id of expected) assert.ok(ids.has(id), id);
		assert.strictEqual(expected.length, 70);
	});

	test('every action has a unique id, a kind, a priority, a label, a description and a known category', () => {
		const ids = new Set();
		const knownCategories = new Set(AGENT_CATEGORIES.map(category => category.id));
		for (const action of actions) {
			assert.ok(!ids.has(action.id), 'duplicate ' + action.id);
			ids.add(action.id);
			assert.ok(['report', 'script'].includes(action.kind), action.id);
			assert.ok(['P1', 'P2', 'P3'].includes(action.priority), action.id);
			assert.ok(typeof action.label === 'string' && action.label.length > 0, action.id);
			assert.ok(typeof action.description === 'string' && action.description.length > 0, action.id);
			assert.ok(knownCategories.has(action.category), action.id + ' category ' + action.category);
		}
		for (const category of AGENT_CATEGORIES) {
			assert.ok(actions.some(action => action.category === category.id), category.id + ' is empty');
		}
		const byCategory = actions.reduce((counts, action) => {
			counts[action.category] = (counts[action.category] || 0) + 1;
			return counts;
		}, {});
		assert.deepStrictEqual(byCategory, { service: 4, jobs: 26, monitoring: 7, alerting: 14, security: 10, multiserver: 9 });
	});

	test('every parameter has the control that matches its nature', () => {
		assert.strictEqual(Object.keys(AGENT_PARAM_CONTROLS).length, 223);
		for (const action of actions) {
			for (const param of action.params || []) {
				const label = action.id + '.' + param.name;
				assert.ok(param.name && param.label, action.id + ' parameter');
				assert.ok(!/[\s'"]/.test(param.name), label);
				const resolved = resolveParam(param, {});
				const def = resolved.def;
				const kinds = [
					def.source ? 'source' : null,
					def.type === 'select' && !def.source ? 'select' : null,
					def.type === 'number' ? 'number' : null,
					def.type === 'textarea' ? 'textarea' : null,
					def.file ? 'file' : null,
					def.mask === 'datetime' ? 'datetime' : null,
					def.mask === 'identifier' ? 'identifier' : null,
					!def.source && def.type !== 'select' && def.type !== 'number' && def.type !== 'textarea' && !def.file && def.mask !== 'datetime' && def.mask !== 'identifier' ? 'text' : null
				].filter(Boolean);
				assert.strictEqual(kinds.length, 1, label + ' must have exactly one control (' + kinds.join(',') + ')');
				if (def.source) {
					assert.ok(SAMPLE_SOURCES.has(def.source), label + ' unknown source ' + def.source);
					if (def.dependsOn) {
						assert.ok((action.params || []).some(item => item.name === def.dependsOn), label + ' depends on an existing parameter');
					}
				}
				if (def.type === 'select' && !def.source) {
					assert.ok(Array.isArray(def.options) && def.options.length > 0, label);
					if (def.value !== undefined) assert.ok(optionValues(def).includes(String(def.value)), label);
				}
				if (def.type === 'number') {
					assert.ok(typeof def.min === 'number' && typeof def.max === 'number' && def.min <= def.max, label);
					assert.strictEqual(def.step, 1, label);
					if (def.value !== undefined) {
						const number = Number(def.value);
						assert.ok(Number.isInteger(number) && number >= def.min && number <= def.max, label);
					}
				}
				if (def.type === 'textarea') {
					assert.ok(Number.isInteger(def.rows) && def.rows >= 2, label + ' rows');
				}
				if (def.file) assert.fail(label + ' should not need a local file picker');
				if (param.when) {
					assert.ok((action.params || []).some(item => item.name === param.when.param), label + ' condition');
				}
				if (param.variants) {
					assert.ok((action.params || []).some(item => item.name === param.variants.by), label + ' variants');
					for (const override of Object.values(param.variants.cases || {})) {
						if (override.type === 'select' && !override.source) {
							assert.ok(Array.isArray(override.options) && override.options.length > 0, label);
						}
					}
				}
			}
		}
	});

	test('the names, dates and multi-line fields use the right mask or control', () => {
		const defOf = (id, name) => resolveParam(actionById.get(id).params.find(param => param.name === name), {}).def;
		for (const [id, name] of [
			['SVC4', 'serviceName'], ['JOB6', 'newJobName'], ['JOB7', 'newJobName'], ['JOB7', 'stepName'],
			['JOB8', 'newName'], ['JOB13', 'stepName'], ['JOB14', 'stepName'], ['JOB21', 'serverName'],
			['OP3', 'operatorName'], ['OP4', 'newName'], ['AL3', 'alertName'], ['AL5', 'newName'],
			['PRX3', 'proxyName'], ['PRX4', 'newName'], ['CRD1', 'credentialName'], ['CAT2', 'newName'],
			['SCH2', 'scheduleName'], ['SCH4', 'newName'], ['MSX2', 'msxServerName'], ['MSX5', 'groupName'], ['MSX5', 'newName']
		]) {
			assert.strictEqual(maskOf(defOf(id, name)), 'identifier', id + '.' + name);
		}
		for (const [id, name] of [['JOB20', 'oldestDate'], ['OP3', 'pagerStart'], ['OP3', 'pagerEnd'], ['SCH2', 'activeStart'], ['SCH4', 'activeEnd']]) {
			assert.strictEqual(maskOf(defOf(id, name)), 'datetime', id + '.' + name);
		}
		for (const [id, name] of [['JOB7', 'command'], ['OP6', 'body'], ['AL3', 'wmiQuery'], ['AL3', 'performanceCondition'], ['AL5', 'notificationMessage']]) {
			assert.strictEqual(defOf(id, name).type, 'textarea', id + '.' + name);
			assert.strictEqual(isWideParam(defOf(id, name)), true, id + '.' + name + ' takes the row');
		}
		assert.strictEqual(isWideParam(defOf('JOB1', 'top')), false);
		assert.strictEqual(isWideParam(defOf('SVC4', 'action')), false);
		assert.strictEqual(isWideParam(defOf('JOB2', 'jobName')), true);
		assert.strictEqual(defOf('JOB2', 'jobName').source, 'jobs');
		assert.strictEqual(defOf('JOB10', 'stepName').source, 'jobStepNames');
		assert.strictEqual(defOf('JOB10', 'stepName').dependsOn, 'jobName');
	});

	test('the actions Azure SQL cannot run are known: all of them on Azure SQL Database, MSX on Managed Instance', () => {
		const fake = Object.create(AgentManager.prototype);
		fake.engine = { engineEdition: 5 };
		for (const action of actions) {
			assert.strictEqual(fake.blockedReason(action), 'SQL Server Agent is not available on Azure SQL Database.', action.id);
		}
		fake.engine = { engineEdition: 8 };
		for (const action of actions) {
			const blocked = fake.blockedReason(action);
			if (action.notOnAzureSqlMi) assert.strictEqual(blocked, 'Multi-server administration (MSX) is not supported on Azure SQL Managed Instance.', action.id);
			else assert.strictEqual(blocked, null, action.id);
		}
		assert.deepStrictEqual(actions.filter(action => action.notOnAzureSqlMi).map(action => action.id),
			['MSX1', 'MSX2', 'MSX3', 'MSX4', 'MSX5', 'MSX6', 'MSX7', 'MSX8', 'MSX9']);
		fake.engine = { engineEdition: 4, version: 16, edition: 'Express Edition (64-bit)' };
		assert.strictEqual(fake.blockedReason(actions[0]), 'The Express edition has no SQL Server Agent.');
		fake.engine = { engineEdition: 3, version: 14 };
		for (const action of actions) assert.strictEqual(fake.blockedReason(action), null, action.id);
		fake.engine = null;
		for (const action of actions) assert.strictEqual(fake.blockedReason(action), null, action.id);
	});

	test('by object, by category and by type, every action is filed exactly once; no Live group', () => {
		const allIds = actions.map(action => action.id).sort();
		assert.deepStrictEqual(groupActions('object', AGENT_GROUPS, AGENT_CATEGORIES).map(group => group.id), AGENT_GROUPS.map(group => group.id));
		assert.deepStrictEqual(groupActions('category', AGENT_GROUPS, AGENT_CATEGORIES).map(group => group.id),
			['service', 'jobs', 'monitoring', 'alerting', 'security', 'multiserver']);
		const byType = groupActions('type', AGENT_GROUPS, AGENT_CATEGORIES);
		assert.deepStrictEqual(byType.map(group => group.id), ['report', 'script']);
		assert.deepStrictEqual(byType.map(group => group.label), ['Reports', 'Scripts']);
		assert.strictEqual(byType[0].actions.length, 20);
		assert.strictEqual(byType[1].actions.length, 50);
		for (const mode of ['object', 'category', 'type']) {
			const groups = groupActions(mode, AGENT_GROUPS, AGENT_CATEGORIES);
			assert.deepStrictEqual(groups.flatMap(group => group.actions).sort(), allIds, mode);
			assert.ok(groups.every(group => group.actions.length > 0), mode + ' has an empty group');
		}
	});

	test('the validation of the base tab still applies to the Agent actions', () => {
		assert.strictEqual(validateAgentParams(actionById.get('JOB2'), { jobName: '' }).message, 'Job is required.');
		assert.strictEqual(validateAgentParams(actionById.get('JOB2'), { jobName: 'Job' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('SVC4'), { action: 'START', serviceName: '' }).message, 'Service name is required.');
		assert.strictEqual(validateAgentParams(actionById.get('JOB14'), { ...baseValues('JOB14'), stepId: '' }).message, 'Step is required.');
		assert.ok(validateAgentParams(actionById.get('JOB20'), { jobName: 'Job', oldestDate: '2026-01-01 10' }).message.includes('must be a date and time'));
		assert.ok(validateAgentParams(actionById.get('JOB1'), { top: '0' }).message.includes('between 1 and 500'));
		assert.ok(validateAgentParams(actionById.get('PRX6'), { proxyName: 'p', action: 'GRANT', principalType: 'LOGIN', loginName: '' }).message.includes('Login is required'));
		assert.strictEqual(validateAgentParams(actionById.get('PRX6'), { proxyName: 'p', action: 'GRANT', principalType: 'LOGIN', loginName: 'sa' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('PRX6'), { proxyName: 'p', action: 'REVOKE', principalType: 'FIXED_SERVER_ROLE', fixedServerRole: 'sysadmin' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('PRX6'), { proxyName: 'p', action: 'GRANT', principalType: 'MSDB_ROLE', msdbRole: 'SQLAgentReaderRole' }), null);
	});
});

suite('Agent validation rules', () => {
	test('an update asks for at least one changed property', () => {
		assert.strictEqual(validateAgentParams(actionById.get('SVC2'), {}).message, 'Fill in at least one Agent property to change.');
		assert.strictEqual(validateAgentParams(actionById.get('SVC2'), { autoStart: '1' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('SVC2'), { errorlogFile: 'SQLAGENT.OUT' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('JOB8'), { jobName: 'Job' }).message, 'Fill in at least one property to change.');
		assert.strictEqual(validateAgentParams(actionById.get('JOB8'), { jobName: 'Job', description: 'New' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('PRX4'), { proxyName: 'p' }).message, 'Fill in at least one property to change.');
		assert.strictEqual(validateAgentParams(actionById.get('PRX4'), { proxyName: 'p', enabled: '0' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('OP4'), { operatorName: 'o' }).message, 'Fill in at least one property to change.');
		assert.strictEqual(validateAgentParams(actionById.get('OP4'), { operatorName: 'o', emailAddress: 'a@b.c' }), null);
	});

	test('a job step that goes to another step needs its number', () => {
		for (const id of ['JOB7', 'JOB13', 'JOB14']) {
			const values = baseValues(id);
			values.onSuccessAction = '4';
			const success = validateAgentParams(actionById.get(id), values);
			assert.strictEqual(success.message, 'On success step is required.', id);
			assert.deepStrictEqual(success.names, ['onSuccessStepId'], id);
			values.onSuccessStepId = '2';
			assert.strictEqual(validateAgentParams(actionById.get(id), values), null, id + ' success step set');
			values.onFailAction = '4';
			const failure = validateAgentParams(actionById.get(id), values);
			assert.strictEqual(failure.message, 'On failure step is required.', id);
			assert.deepStrictEqual(failure.names, ['onFailStepId'], id);
			values.onFailStepId = '1';
			assert.strictEqual(validateAgentParams(actionById.get(id), values), null, id + ' failure step set');
		}
	});

	test('a notification level other than Never requires its operator', () => {
		const base = { jobName: 'Job', notifyLevelEventlog: '0', notifyLevelEmail: '0', notifyLevelPage: '0', notifyLevelNetsend: '0', deleteLevel: '0' };
		let problem = validateAgentParams(actionById.get('JOB16'), { ...base, notifyLevelEmail: '2' });
		assert.strictEqual(problem.message, 'The e-mail operator is required when the e-mail level is not Never.');
		assert.deepStrictEqual(problem.names, ['notifyEmailOperatorName']);
		assert.strictEqual(validateAgentParams(actionById.get('JOB16'), { ...base, notifyLevelEmail: '2', notifyEmailOperatorName: 'DBA' }), null);
		problem = validateAgentParams(actionById.get('JOB16'), { ...base, notifyLevelPage: '1' });
		assert.deepStrictEqual(problem.names, ['notifyPageOperatorName']);
		problem = validateAgentParams(actionById.get('JOB16'), { ...base, notifyLevelNetsend: '3' });
		assert.deepStrictEqual(problem.names, ['notifyNetsendOperatorName']);
		assert.strictEqual(validateAgentParams(actionById.get('JOB16'), { ...base, notifyLevelNetsend: '3', notifyNetsendOperatorName: 'DBA' }), null);
	});

	test('the pager window has two ends, for an operator and for its changes', () => {
		for (const id of ['OP3', 'OP4']) {
			const base = baseValues(id);
			if (id === 'OP4') {
				base.emailAddress = 'a@b.c';
				base.pagerStart = '2026-01-01 08:00:00';
				let problem = validateAgentParams(actionById.get(id), base);
				assert.strictEqual(problem.message, 'The pager start and end times go together.', id);
				assert.deepStrictEqual(problem.names, ['pagerEnd'], id);
				base.pagerEnd = '2026-01-01 18:00:00';
				assert.strictEqual(validateAgentParams(actionById.get(id), base), null, id);
			} else {
				base.pagerEnd = '2026-01-01 18:00:00';
				const problem = validateAgentParams(actionById.get(id), base);
				assert.strictEqual(problem.message, 'The pager start and end times go together.', id);
				assert.deepStrictEqual(problem.names, ['pagerStart'], id);
				base.pagerStart = '2026-01-01 08:00:00';
				assert.strictEqual(validateAgentParams(actionById.get(id), base), null, id);
			}
		}
	});

	test('a target-based job operation needs a group or a server list', () => {
		const base = { jobName: 'Job', operation: 'APPLY', serverName: '', targetGroup: '', targetServers: '' };
		let problem = validateAgentParams(actionById.get('JOB21'), base);
		assert.strictEqual(problem.message, 'Choose a target group or list at least one target server.');
		assert.deepStrictEqual(problem.names, ['targetGroup', 'targetServers']);
		assert.strictEqual(validateAgentParams(actionById.get('JOB21'), { ...base, targetGroup: 'Group' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('JOB21'), { ...base, targetServers: 'SRV1, SRV2' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('JOB21'), { ...base, operation: 'ADD' }), null);
		const msx = { jobName: 'Job', operation: 'APPLY', targetGroup: '', targetServers: '' };
		problem = validateAgentParams(actionById.get('MSX7'), msx);
		assert.strictEqual(problem.message, 'Choose a target group or list at least one target server.');
		assert.strictEqual(validateAgentParams(actionById.get('MSX7'), { ...msx, targetGroup: 'Group' }), null);
	});

	test('an alert needs exactly one SQL condition, or a performance condition, or a WMI namespace and query', () => {
		const sql = { alertName: 'A', alertType: 'SQL', enabled: '1' };
		let problem = validateAgentParams(actionById.get('AL3'), sql);
		assert.strictEqual(problem.message, 'A SQL Server alert needs a severity (1-25) or a message id.');
		problem = validateAgentParams(actionById.get('AL3'), { ...sql, severity: '16', messageId: '50001' });
		assert.strictEqual(problem.message, 'Specify a severity or a message id, not both.');
		assert.deepStrictEqual(problem.names, ['severity', 'messageId']);
		assert.strictEqual(validateAgentParams(actionById.get('AL3'), { ...sql, severity: '16' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('AL3'), { ...sql, messageId: '50001' }), null);
		assert.ok(validateAgentParams(actionById.get('AL3'), { ...sql, messageId: '0' }).message.includes('needs a severity'));

		const perf = { alertName: 'A', alertType: 'PERFORMANCE', enabled: '1', severity: '', messageId: '' };
		problem = validateAgentParams(actionById.get('AL3'), perf);
		assert.strictEqual(problem.message, 'Performance condition is required.');
		assert.deepStrictEqual(problem.names, ['performanceCondition']);
		assert.strictEqual(validateAgentParams(actionById.get('AL3'), { ...perf, performanceCondition: 'SQLServer:SQL Statistics\Batch Requests/sec > 10' }), null);

		const wmi = { alertName: 'A', alertType: 'WMI', enabled: '1', severity: '', messageId: '' };
		problem = validateAgentParams(actionById.get('AL3'), wmi);
		assert.strictEqual(problem.message, 'WMI namespace is required.');
		problem = validateAgentParams(actionById.get('AL3'), { ...wmi, wmiNamespace: '\\SERVER\root\SqlServer' });
		assert.strictEqual(problem.message, 'WMI query is required.');
		assert.strictEqual(validateAgentParams(actionById.get('AL3'), { ...wmi, wmiNamespace: '\\SERVER\root\SqlServer', wmiQuery: 'SELECT * FROM DDL_EVENT_SP_DATABASE' }), null);
	});

	test('changing an alert asks for a change, and keeps its WMI pair and its SQL condition consistent', () => {
		const base = { alertName: 'A', alertType: 'SQL' };
		assert.strictEqual(validateAgentParams(actionById.get('AL5'), base).message, 'Fill in at least one property to change.');
		assert.strictEqual(validateAgentParams(actionById.get('AL5'), { ...base, newName: 'B' }), null);
		assert.ok(validateAgentParams(actionById.get('AL5'), { ...base, severity: '16', messageId: '50001' }).message.includes('not both'));
		const wmi = { alertName: 'A', alertType: 'WMI', wmiNamespace: '\\SERVER\root', wmiQuery: '' };
		let problem = validateAgentParams(actionById.get('AL5'), wmi);
		assert.strictEqual(problem.message, 'WMI namespace and WMI query go together.');
		assert.deepStrictEqual(problem.names, ['wmiQuery']);
		problem = validateAgentParams(actionById.get('AL5'), { ...wmi, wmiNamespace: '', wmiQuery: 'SELECT 1' });
		assert.deepStrictEqual(problem.names, ['wmiNamespace']);
		assert.strictEqual(validateAgentParams(actionById.get('AL5'), { ...wmi, wmiQuery: 'SELECT 1' }), null);
	});

	test('a category type follows its class: LOCAL or MULTI-SERVER for jobs, NONE otherwise', () => {
		const base = { action: 'ADD', categoryClass: 'JOB', categoryType: 'LOCAL', categoryName: '', newName: 'New category' };
		assert.strictEqual(validateAgentParams(actionById.get('CAT2'), base), null);
		assert.strictEqual(validateAgentParams(actionById.get('CAT2'), { ...base, categoryType: 'MULTI-SERVER' }), null);
		let problem = validateAgentParams(actionById.get('CAT2'), { ...base, categoryType: 'NONE' });
		assert.strictEqual(problem.message, 'Category type must be one of: LOCAL, MULTI-SERVER.');
		assert.deepStrictEqual(problem.names, ['categoryType']);
		assert.strictEqual(validateAgentParams(actionById.get('CAT2'), { ...base, categoryClass: 'ALERT', categoryType: 'NONE' }), null);
		problem = validateAgentParams(actionById.get('CAT2'), { ...base, categoryClass: 'ALERT', categoryType: 'LOCAL' });
		assert.strictEqual(problem.message, 'The type of an alert or operator category must be NONE.');
		assert.strictEqual(validateAgentParams(actionById.get('CAT2'), { action: 'RENAME', categoryClass: 'JOB', categoryName: 'Old', newName: 'New' }), null);
	});

	test('a schedule window is checked against its frequency type', () => {
		const params = (extra) => ({
			scheduleName: 'S', enabled: '1', freqType: '4', freqInterval: '1', freqSubdayType: '1', freqSubdayInterval: '0',
			freqRelativeInterval: '', freqRecurrenceFactor: '', activeStart: '2026-01-01 02:00:00', activeEnd: '', ownerLoginName: '',
			...extra
		});
		const check = (id, extra) => validateAgentParams(actionById.get(id), params(extra));
		for (const id of ['SCH2', 'SCH4']) {
			assert.strictEqual(check(id, {}), null, id);
			assert.strictEqual(check(id, { freqInterval: '0' }).message, 'Interval (days) must be between 1 and 365.', id);
			assert.strictEqual(check(id, { freqInterval: '366' }).message.includes('between 0 and 365') || check(id, { freqInterval: '366' }).message.includes('between 1 and 365'), true, id);
			assert.strictEqual(check(id, { freqType: '8', freqInterval: '127', freqRecurrenceFactor: '1' }), null, id);
			assert.strictEqual(check(id, { freqType: '8', freqInterval: '128', freqRecurrenceFactor: '1' }).message, 'Interval (weekly bitmask) must be between 1 and 127.', id);
			assert.strictEqual(check(id, { freqType: '8', freqInterval: '1', freqRecurrenceFactor: '0' }).message, 'Recurrence (weeks / months) must be between 1 and 999.', id);
			assert.strictEqual(check(id, { freqType: '16', freqInterval: '31', freqRecurrenceFactor: '2' }), null, id);
			assert.strictEqual(check(id, { freqType: '16', freqInterval: '32', freqRecurrenceFactor: '2' }).message, 'Interval (day of month) must be between 1 and 31.', id);
			assert.strictEqual(check(id, { freqType: '32', freqInterval: '10', freqRelativeInterval: '8', freqRecurrenceFactor: '1' }), null, id);
			assert.strictEqual(check(id, { freqType: '32', freqInterval: '11', freqRelativeInterval: '1', freqRecurrenceFactor: '1' }).message, 'Interval (relative day) must be between 1 and 10.', id);
			assert.strictEqual(check(id, { freqType: '32', freqInterval: '1', freqRelativeInterval: '3', freqRecurrenceFactor: '1' }).message.includes('Relative interval must be one of'), true, id);
			assert.strictEqual(check(id, { freqSubdayType: '2', freqSubdayInterval: '0' }).message, 'Sub-day interval must be between 1 and 999.', id);
			assert.strictEqual(check(id, { freqSubdayType: '2', freqSubdayInterval: '15' }), null, id);
			assert.strictEqual(check(id, { freqSubdayType: '8', freqSubdayInterval: '999' }), null, id);
			assert.strictEqual(check(id, { activeStart: '' }).message, 'Active start is required.', id);
		}
		assert.strictEqual(validateAgentParams(actionById.get('SCH3'), { scheduleName: 'S', enabled: '1' }), null);
		assert.strictEqual(validateAgentParams(actionById.get('SCH5'), { scheduleName: 'S', forceDelete: '1' }), null);
	});

	test('the default values of every action whose form starts valid pass the validation', () => {
		for (const action of actions) {
			if (['SVC2', 'JOB8', 'JOB16', 'OP4', 'AL3', 'AL5', 'PRX4', 'JOB12', 'CAT2', 'MSX7'].includes(action.id)) continue;
			const values = baseValues(action.id);
			const problem = validateAgentParams(action, values);
			assert.strictEqual(problem, null, action.id + ': ' + (problem && problem.message));
			// And the plain base validation agrees on what is required and masked.
			if (!['JOB21', 'MSX7', 'SCH2', 'SCH4'].includes(action.id)) {
				assert.strictEqual(validateParams(action, values), null, action.id);
			}
		}
	});
});

suite('Agent job links and badges', () => {
	const { agentBadge, agentJobActions } = require('../webview/agentManager');

	test('the outcome of a job is a badge with its word; a plain value stays plain', () => {
		assert.deepStrictEqual(agentBadge('last_outcome', 'Failed'), { tone: 'bad', label: 'Failed' });
		assert.deepStrictEqual(agentBadge('last_outcome', 'Succeeded'), { tone: 'good', label: 'Succeeded' });
		assert.deepStrictEqual(agentBadge('last_outcome', 'Retry'), { tone: 'warn', label: 'Retry' });
		assert.deepStrictEqual(agentBadge('status', 'In progress'), { tone: 'active', label: 'In progress' });
		assert.deepStrictEqual(agentBadge('last_outcome', 'Never run'), { tone: 'muted', label: 'Never run' });
		assert.deepStrictEqual(agentBadge('state', 'Running'), { tone: 'active', label: 'Running' });
		assert.deepStrictEqual(agentBadge('state', 'No stop recorded'), { tone: 'warn', label: 'No stop recorded' });
		assert.strictEqual(agentBadge('state', 'Idle'), null);
		assert.strictEqual(agentBadge('state', 'Finished'), null);
		assert.strictEqual(agentBadge('last_outcome', null), null);
		assert.strictEqual(agentBadge('message', 'Failed'), null, 'only the outcome columns are badges');
		assert.strictEqual(agentBadge('step_name', 'Succeeded'), null);
	});

	test('only a disabled job, a failure count above zero and a service state stand out', () => {
		assert.deepStrictEqual(agentBadge('enabled', 'No'), { tone: 'warn', label: 'No' });
		assert.strictEqual(agentBadge('enabled', 'Yes'), null);
		assert.deepStrictEqual(agentBadge('alert_enabled', 'No'), { tone: 'warn', label: 'No' });
		assert.deepStrictEqual(agentBadge('failures_24h', 3), { tone: 'bad', label: '3' });
		assert.strictEqual(agentBadge('failures_24h', 0), null);
		assert.deepStrictEqual(agentBadge('status_desc', 'Running'), { tone: 'good', label: 'Running' });
		assert.deepStrictEqual(agentBadge('status_desc', 'Stopped'), { tone: 'bad', label: 'Stopped' });
		assert.strictEqual(agentBadge('status_desc', 'Paused'), null);
	});

	test('the actions of a job row are existing actions: reports first, scripts last', () => {
		for (const row of [{}, { enabled: 'Yes' }, { enabled: 'No', state: 'Running' }, { status: 'In progress' }]) {
			for (const action of agentJobActions(row)) {
				assert.ok(actionById.has(action.id), action.id);
				assert.ok(typeof action.label === 'string' && typeof action.title === 'string', action.id);
				const params = (actionById.get(action.id).params || []).map(param => param.name);
				assert.ok(params.includes('jobName'), action.id + ' takes a job');
				for (const name of Object.keys(action.values || {})) assert.ok(params.includes(name), action.id + '.' + name);
			}
		}
		const open = agentJobActions({ enabled: 'Yes', state: 'Idle' });
		assert.deepStrictEqual(open.map(action => action.id), ['JOB4', 'JOB3', 'JOB5', 'JOB2', 'JOB10', 'JOB9']);
		assert.strictEqual(open[0].label, 'History');
		assert.deepStrictEqual(open[5], { id: 'JOB9', label: 'Disable…', title: open[5].title, values: { enabled: '0' } });
		const disabled = agentJobActions({ enabled: 'No', state: 'Idle' });
		assert.deepStrictEqual(disabled[disabled.length - 1].values, { enabled: '1' });
		assert.strictEqual(disabled[disabled.length - 1].label, 'Enable…');
		assert.ok(agentJobActions({ enabled: 'Yes', state: 'Running' }).some(action => action.id === 'JOB11'));
		assert.ok(!open.some(action => action.id === 'JOB11'), 'Stop only for a running job');
		assert.deepStrictEqual(agentJobActions({}).map(action => action.id), ['JOB4', 'JOB3', 'JOB5', 'JOB2', 'JOB10'], 'no Enable or Disable when the state is unknown');
		const scripts = new Set(['JOB9', 'JOB10', 'JOB11']);
		for (const action of agentJobActions({ enabled: 'Yes', state: 'Running' })) {
			assert.strictEqual(actionById.get(action.id).kind, scripts.has(action.id) ? 'script' : 'report', action.id);
		}
	});

	test('a job cell holds the name as a link to its history, the other actions under it, escaped', () => {
		const fake = Object.create(AgentManager.prototype);
		fake.report = { rowLink: { kind: 'job', column: 'job_name' } };
		const html = fake.cellHtml('job_name', 'Load <"A"> & co', { enabled: 'Yes', state: 'Idle' });
		assert.ok(html.startsWith('<td class="agent-job-cell">'));
		assert.ok(html.includes('data-job-action="JOB4" data-job="Load &lt;&quot;A&quot;&gt; &amp; co"'));
		assert.ok(html.includes('>Load &lt;&quot;A&quot;&gt; &amp; co</button>'));
		assert.ok(!html.includes('<"A">'), 'no raw markup from a job name');
		assert.ok(html.includes('data-job-action="JOB9"') && html.includes('data-values="{&quot;enabled&quot;:&quot;0&quot;}"'));
		assert.strictEqual((html.match(/data-job-action=/g) || []).length, 6);
		assert.ok(fake.cellHtml('job_name', '', {}).startsWith('<td>'), 'an empty name is a plain cell');
		assert.ok(fake.cellHtml('category_name', 'Maintenance', {}).includes('Maintenance'));
		fake.report = { rowLink: { kind: 'selectDatabase', column: 'job_name' } };
		assert.ok(!fake.cellHtml('job_name', 'Job', {}).includes('data-job-action'), 'another kind of link is not a job link');
	});

	test('a state cell is a badge with its word, escaped', () => {
		const fake = Object.create(AgentManager.prototype);
		fake.report = null;
		assert.strictEqual(fake.cellHtml('last_outcome', 'Failed', {}), '<td><span class="agent-badge agent-badge-bad">Failed</span></td>');
		assert.strictEqual(fake.cellHtml('last_outcome', 'Something else', {}), '<td>Something else</td>');
		assert.strictEqual(fake.cellHtml('enabled', 'Yes', {}), '<td>Yes</td>');
	});

	// A page-less manager: the rows of the catalogue, the selects and the run are small fakes.
	function fakeForm(actionId, options) {
		const select = {
			tagName: 'SELECT', value: '', dataset: {},
			options: (options || []).map(value => ({ value })),
			appendChild(option) { this.options.push(option); }
		};
		const row = {
			querySelector: selector => (selector === '[data-param="jobName"]' ? select : null),
			scrollIntoView() {}
		};
		const fake = Object.create(AgentManager.prototype);
		fake.rows = new Map([[actionId, row]]);
		fake.groups = [];
		fake.filter = '';
		fake.kindFilter = 'all';
		fake.calls = [];
		fake.reveal = id => fake.calls.push(['reveal', id]);
		fake.clearActionError = id => fake.calls.push(['clear', id]);
		fake.applyConditions = id => fake.calls.push(['conditions', id]);
		fake.refreshDependentOptions = (id, name) => fake.calls.push(['dependents', id, name]);
		fake.run = id => fake.calls.push(['run', id, select.value]);
		return { fake, select };
	}

	test('a row link fills the form of the action, even before the list of jobs has been read, and runs it', () => {
		global.document = { createElement: () => ({}) };
		try {
			const { fake, select } = fakeForm('JOB4', ['Other job']);
			fake.openAction('JOB4', { jobName: 'Nightly load' });
			assert.strictEqual(select.value, 'Nightly load');
			assert.strictEqual(select.dataset.desired, 'Nightly load', 'the list keeps it when it is filled');
			assert.ok(select.options.some(option => option.value === 'Nightly load'));
			assert.deepStrictEqual(fake.calls[fake.calls.length - 1], ['run', 'JOB4', 'Nightly load']);
			assert.ok(fake.calls.some(call => call[0] === 'dependents' && call[2] === 'jobName'));
			assert.ok(fake.calls.some(call => call[0] === 'reveal' && call[1] === 'JOB4'), 'the action is unfolded');
			const again = fakeForm('JOB4', ['Nightly load']);
			again.fake.openAction('JOB4', { jobName: 'Nightly load' });
			assert.strictEqual(again.select.options.length, 1, 'a job already in the list is not added twice');
		} finally {
			delete global.document;
		}
	});

	test('a click on a job link opens its action with the job and the values of the link', () => {
		const fake = Object.create(AgentManager.prototype);
		const opened = [];
		fake.openAction = (id, values) => opened.push([id, values]);
		const link = dataset => ({ closest: selector => (selector === '[data-job-action]' ? { dataset } : null) });
		fake.onBodyClick({ target: link({ jobAction: 'JOB4', job: 'A' }) });
		fake.onBodyClick({ target: link({ jobAction: 'JOB9', job: 'B', values: '{"enabled":"0"}' }) });
		fake.onBodyClick({ target: { closest: () => null } });
		assert.deepStrictEqual(opened, [['JOB4', { jobName: 'A' }], ['JOB9', { jobName: 'B', enabled: '0' }]]);
	});

	test('the way back to the overview is shown on any other report only', () => {
		const fake = Object.create(AgentManager.prototype);
		fake.el = { back: { hidden: true } };
		for (const [shown, hidden] of [[null, true], ['JOB1', true], ['JOB4', false], ['JAM1', false]]) {
			fake.overview = 'JOB1';
			fake.shownAction = shown;
			fake.updateBack();
			assert.strictEqual(fake.el.back.hidden, hidden, String(shown));
		}
	});
});
