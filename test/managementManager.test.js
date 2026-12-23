const assert = require('assert');
const {
	MANAGEMENT_GROUPS, MANAGEMENT_CATEGORIES, validateParams, resolveParam, buildDefaultPath,
	applyMask, maskedValue, validateMasked, isWideParam, groupActions, compareCells, sortRows, filterRows, nextSort,
	proposePath, unavailableOn, optionsFor, engineLabel
} = require('../webview/managementManager');

const management = require('../database/management');
const { MANAGEMENT_ACTIONS, MANAGEMENT_CURRENT, MANAGEMENT_SERVER_LISTS } = require('../webview/managementActions');

const actions = MANAGEMENT_GROUPS.flatMap(group => group.actions.map(action => ({ ...action, group: group.id })));
const actionById = new Map(actions.map(action => [action.id, action]));

suite('Management catalogue', () => {
	const added = [...Object.keys(management.scripts), ...Object.keys(management.reports)];
	const original = actions.filter(action => !added.includes(action.id));

	test('the actions of database/management and the ones the page adds are the same', () => {
		const listed = Object.values(MANAGEMENT_ACTIONS).flat();
		assert.deepStrictEqual(listed.map(action => action.id).sort(), [...added].sort());
		for (const action of listed) {
			const known = management[action.kind === 'report' ? 'reports' : 'scripts'][action.id];
			assert.ok(known, action.id + ' is a ' + action.kind);
			assert.ok(['server', 'named', 'database'].includes(known.scope), action.id);
			if (known.instance) assert.ok(action.notOnAzureSql, action.id + ' reads the instance');
		}
	});

	test('a list read from the server is one the extension knows, and says whether it depends on the database', () => {
		const sources = new Set(Object.values(MANAGEMENT_ACTIONS).flat().flatMap(action => action.params || [])
			.flatMap(param => [param, ...Object.values((param.variants || { cases: {} }).cases)]).map(def => def.source).filter(Boolean));
		for (const [kind, list] of Object.entries(management.lists)) {
			assert.strictEqual(MANAGEMENT_SERVER_LISTS.includes(kind), list.scope === 'server', kind);
			assert.ok(sources.has(kind), kind + ' is used');
		}
		assert.deepStrictEqual(MANAGEMENT_SERVER_LISTS.filter(kind => !management.lists[kind]), []);
	});

	test('a form that starts from the current settings has a reader, and names fields it has', () => {
		const { AGENT_GROUPS, AGENT_CURRENT } = require('../webview/agentCatalog');
		for (const [map, readers, list] of [
			[MANAGEMENT_CURRENT, require('../database/management/current').readers, actions],
			[AGENT_CURRENT, require('../database/agentCurrent').readers, AGENT_GROUPS.flatMap(group => group.actions)]
		]) {
			assert.deepStrictEqual(Object.keys(map).sort(), Object.keys(readers).sort());
			for (const [id, keys] of Object.entries(map)) {
				const action = list.find(item => item.id === id);
				assert.ok(action && action.current === keys, id);
				for (const key of keys) assert.ok(action.params.some(param => param.name === key.replace('?', '')), id + '.' + key);
			}
		}
	});

	test('holds every P1 and P2 function of the inventory, and the P3 ones', () => {
		const byPriority = original.reduce((counts, action) => {
			counts[action.priority] = (counts[action.priority] || 0) + 1;
			return counts;
		}, {});
		assert.deepStrictEqual(byPriority, { P1: 37, P2: 59, P3: 30 });
		assert.strictEqual(original.length, 126);
		assert.deepStrictEqual(MANAGEMENT_GROUPS.map(group => group.id), ['server', 'availability', 'database', 'table', 'view', 'module', 'index', 'security', 'maintenance']);
	});

	test('the inventory is complete, deadlocks, health, Query Store and index advice included', () => {
		const ids = new Set(actions.map(action => action.id));
		for (const id of ['S1', 'S10', 'S11', 'S12', 'S17', 'B1', 'B20', 'B21', 'B22', 'B24', 'B25', 'T1', 'T10', 'V1', 'V7', 'P1', 'P12', 'I1', 'I7', 'I10', 'SEC1', 'SEC13', 'SEC14', 'SEC18', 'M1', 'M10', 'M11']) {
			assert.ok(ids.has(id), id);
		}
	});

	test('every action has a unique id, a kind, a label and a description', () => {
		const ids = new Set();
		for (const action of actions) {
			assert.ok(!ids.has(action.id), 'duplicate ' + action.id);
			ids.add(action.id);
			assert.ok(['report', 'live', 'script'].includes(action.kind), action.id);
			assert.ok(typeof action.label === 'string' && action.label.length > 0, action.id);
			assert.ok(typeof action.description === 'string' && action.description.length > 0, action.id);
		}
	});

	test('every parameter has the control that matches its nature', () => {
		for (const action of actions) {
			for (const param of action.params || []) {
				const label = action.id + '.' + param.name;
				assert.ok(param.name && param.label, action.id + ' parameter');
				assert.ok(!/[\s'"]/.test(param.name), label);
				const def = resolveParam(param, {}).def;
				const kinds = [
					def.file ? 'file' : null,
					def.source ? 'source' : null,
					def.type === 'select' && !def.source ? 'select' : null,
					def.type === 'number' ? 'number' : null,
					def.mask === 'datetime' ? 'datetime' : null,
					!def.file && !def.source && def.type !== 'select' && def.type !== 'number' && def.mask !== 'datetime' ? 'text' : null
				].filter(Boolean);
				assert.strictEqual(kinds.length, 1, label + ' must have exactly one control (' + kinds.join(',') + ')');
				if (def.type === 'select' && !def.source) {
					assert.ok(Array.isArray(def.options) && def.options.length > 0, label);
					if (def.value !== undefined) assert.ok(def.options.some(option => (option.value || option) === def.value), label);
				}
				if (def.source) {
					assert.ok(typeof def.source === 'string' && def.source.length > 0, label);
					if (def.dependsOn) {
						assert.ok((action.params || []).some(item => item.name === def.dependsOn), label + ' depends on an existing parameter');
					}
				}
				if (def.file) {
					assert.ok(['open', 'save', 'folder'].includes(def.file.mode), label);
					if (def.file.mode !== 'folder') assert.ok(def.file.filters && typeof def.file.filters === 'object', label);
				}
				if (def.type === 'number') {
					assert.ok(typeof def.min === 'number' && typeof def.max === 'number' && def.min <= def.max, label);
					assert.strictEqual(def.step, 1, label);
				}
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

	test('validation catches missing required fields, numbers and paired MOVE paths', () => {
		const b4 = actionById.get('B4');
		assert.strictEqual(validateParams(b4, { path: '' }).message, 'Backup file is required.');
		assert.strictEqual(validateParams(b4, { path: 'C:\\b.bak' }), null);
		const s4 = actionById.get('S4');
		assert.ok(validateParams(s4, { top: 'abc', sort: 'CPU' }).message.includes('whole number'));
		assert.ok(validateParams(s4, { top: '999', sort: 'CPU' }).message.includes('between 1 and 100'));
		assert.strictEqual(validateParams(s4, { top: '20', sort: 'CPU' }), null);
		const b10 = actionById.get('B10');
		const base = { target: 'copy', path: 'C:\\b.bak', stopAt: '2026-01-01T10:00:00', recovery: 'RECOVERY' };
		assert.strictEqual(validateParams(b10, base), null);
		assert.ok(validateParams(b10, { ...base, recovery: 'STANDBY' }).message.includes('Standby file is required'));
		const b8 = actionById.get('B8');
		const move = { target: 'copy', path: 'C:\\b.bak', logicalData: 'D', dataPath: 'C:\\D.mdf', recovery: 'RECOVERY' };
		assert.strictEqual(validateParams(b8, move), null);
		assert.ok(validateParams(b8, { ...move, logicalLog: 'L' }).message.includes('go together'));
		const sec9 = actionById.get('SEC9');
		assert.strictEqual(validateParams(sec9, { mode: 'CREATE_ROLE', roleName: 'r' }), null);
		assert.ok(validateParams(sec9, { mode: 'ADD_MEMBER', roleName: 'r', memberName: '' }).message.includes('Member is required'));
	});

	test('dependent controls switch with their mode or option', () => {
		const sec9 = actionById.get('SEC9');
		const role = sec9.params.find(param => param.name === 'roleName');
		assert.strictEqual(resolveParam(role, { mode: 'CREATE_ROLE' }).def.type, undefined);
		assert.strictEqual(resolveParam(role, { mode: 'ADD_MEMBER' }).def.source, 'databaseRoles');
		const sec13 = actionById.get('SEC13');
		const principal = sec13.params.find(param => param.name === 'principalName');
		assert.strictEqual(resolveParam(principal, { kind: 'USER' }).def.source, 'databaseUsers');
		assert.strictEqual(resolveParam(principal, { kind: 'ROLE' }).def.source, 'userDefinedRoles');
		const b2 = actionById.get('B2');
		const value = b2.params.find(param => param.name === 'value');
		const levels = version => optionsFor(resolveParam(value, { option: 'COMPATIBILITY_LEVEL' }).def.options, { engineEdition: 3, version }).map(option => option.value || option);
		assert.deepStrictEqual(levels(14), ['140', '130', '120', '110', '100']);
		assert.strictEqual(levels(15)[0], '150', 'the first level is the one of the server');
		assert.strictEqual(levels(17)[0], '170');
		assert.strictEqual(levels(null).length, 8, 'a server that has not answered has every level');
		const b10 = actionById.get('B10');
		const standby = b10.params.find(param => param.name === 'standbyFile');
		assert.strictEqual(resolveParam(standby, { recovery: 'RECOVERY' }).visible, false);
		assert.strictEqual(resolveParam(standby, { recovery: 'STANDBY' }).visible, true);
	});

	test('the actions Azure SQL Database cannot run are flagged, and the risky options are opt-in', () => {
		const flagged = original.filter(action => action.notOnAzureSql).map(action => action.id);
		assert.deepStrictEqual(flagged, ['S2', 'S3', 'S6', 'S21', 'S18', 'S19', 'S20', 'S10', 'S12', 'S15', 'S17', 'S22', 'S23', 'HA1', 'HA2', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11', 'B21', 'B14', 'B15', 'B25', 'SEC18']);
		for (const id of ['B7', 'B8']) {
			const replace = actionById.get(id).params.find(param => param.name === 'replace');
			assert.deepStrictEqual(replace.options, ['NO', 'YES'], id);
			assert.strictEqual(replace.value, 'NO', id);
		}
		const verify = actionById.get('B9').params.find(param => param.name === 'verify');
		assert.strictEqual(verify.value, 'NO');
		const mode = actionById.get('I3').params.find(param => param.name === 'mode');
		assert.strictEqual(mode.value, 'LIMITED');
	});

	test('file picker defaults use the instance directories and the current database', () => {
		const paths = { backup: 'C:\\B\\', data: 'C:\\D', log: 'C:\\L\\' };
		const b4 = actionById.get('B4').params[0].file;
		assert.strictEqual(buildDefaultPath(b4, {}, paths, 'Demo'), 'C:\\B\\Demo_full.bak');
		const b8 = actionById.get('B8').params.find(param => param.name === 'dataPath').file;
		assert.strictEqual(buildDefaultPath(b8, { target: 'Copy' }, paths, 'Demo'), 'C:\\D\\Copy.mdf');
		const b9 = actionById.get('B9').params[0].file;
		assert.strictEqual(buildDefaultPath(b9, {}, paths, 'Demo'), 'C:\\B\\');
	});
});

suite('Management input masks', () => {
	test('an integer keeps its digits, and a leading minus only when the range goes below zero', () => {
		assert.strictEqual(applyMask('integer', '12ab3'), '123');
		assert.strictEqual(applyMask('integer', '-12'), '12');
		assert.strictEqual(applyMask('integer', '-12', { negative: true }), '-12');
		assert.strictEqual(applyMask('integer', ' - 4x', { negative: true }), '-4');
		assert.strictEqual(applyMask('integer', ''), '');
	});

	test('a date and time gets its separators as the digits are typed, and takes a pasted ISO value', () => {
		assert.strictEqual(applyMask('datetime', '2026'), '2026');
		assert.strictEqual(applyMask('datetime', '20261'), '2026-1');
		assert.strictEqual(applyMask('datetime', '2026121709'), '2026-12-17 09');
		assert.strictEqual(applyMask('datetime', '20261217093045'), '2026-12-17 09:30:45');
		assert.strictEqual(applyMask('datetime', '2026121709304599'), '2026-12-17 09:30:45');
		assert.strictEqual(applyMask('datetime', '2026-12-17T09:30:45'), '2026-12-17 09:30:45');
		assert.strictEqual(maskedValue('datetime', '2026-12-17 09:30:45'), '2026-12-17T09:30:45');
		assert.strictEqual(maskedValue('datetime', '2026-12-17 09'), '2026-12-17 09');
		assert.strictEqual(maskedValue('integer', ' 42 '), '42');
	});

	test('a date and time is checked as a whole: complete, real, and not before 1753', () => {
		assert.strictEqual(validateMasked('datetime', 'Stop at', ''), null);
		assert.strictEqual(validateMasked('datetime', 'Stop at', '2026-12-17 09:30:45'), null);
		assert.strictEqual(validateMasked('datetime', 'Stop at', '2026-12-17T09:30:45'), null);
		assert.strictEqual(validateMasked('datetime', 'Stop at', '2024-02-29 00:00:00'), null);
		assert.ok(validateMasked('datetime', 'Stop at', '2026-12-17 09').includes('yyyy-mm-dd hh:mm:ss'));
		for (const wrong of ['2026-13-01 00:00:00', '2026-02-30 00:00:00', '2025-02-29 00:00:00', '2026-12-17 24:00:00', '2026-12-17 09:60:00', '1700-01-01 00:00:00']) {
			assert.ok(validateMasked('datetime', 'Stop at', wrong).includes('not a valid date and time'), wrong);
		}
	});

	test('an identifier loses its control characters and stops at 128 characters', () => {
		assert.strictEqual(applyMask('identifier', 'My' + String.fromCharCode(9) + 'Db' + String.fromCharCode(10)), 'MyDb');
		assert.strictEqual(applyMask('identifier', 'a'.repeat(200)).length, 128);
		assert.strictEqual(applyMask('identifier', 'Sales [2026]'), 'Sales [2026]');
	});

	test('a path must be a full path, and cannot hold what a file name cannot', () => {
		for (const good of ['D:\\Backups\\a.bak', 'D:/Backups/a.bak', '\\\\server\\share\\a.bak', '/var/opt/mssql/a.bak']) {
			assert.strictEqual(validateMasked('path', 'Backup file', good), null, good);
		}
		for (const relative of ['a.bak', 'Backups\\a.bak', '.\\a.bak']) {
			assert.ok(validateMasked('path', 'Backup file', relative).includes('must be a full path'), relative);
		}
		assert.ok(validateMasked('path', 'Backup file', 'D:\\Back*ups\\a.bak').includes('cannot hold'));
		assert.strictEqual(validateMasked('path', 'Backup file', ''), null);
	});

	test('the validation of an action applies the masks of its parameters', () => {
		const b10 = actionById.get('B10');
		const base = { target: 'copy', path: 'C:\\b.trn', stopAt: '2026-01-01T10:00:00', recovery: 'RECOVERY' };
		assert.strictEqual(validateParams(b10, base), null);
		assert.ok(validateParams(b10, { ...base, stopAt: '2026-01-01 10' }).message.includes('must be a date and time'));
		assert.ok(validateParams(b10, { ...base, stopAt: '2026-14-01T10:00:00' }).message.includes('not a valid date and time'));
		assert.deepStrictEqual(validateParams(b10, { ...base, path: 'b.trn' }).names, ['path']);
		const s6 = actionById.get('S6');
		assert.strictEqual(validateParams(s6, { option: 'max degree of parallelism', value: '-1' }), null);
		assert.ok(validateParams(s6, { option: 'max degree of parallelism', value: '-' }).message.includes('whole number'));
	});

	test('the masks of the catalogue: numbers, the date, the names and the paths', () => {
		const defOf = (id, name) => resolveParam(actionById.get(id).params.find(param => param.name === name), {}).def;
		assert.strictEqual(defOf('B10', 'stopAt').mask, 'datetime');
		for (const [id, name] of [['B7', 'target'], ['B8', 'logicalData'], ['B15', 'databaseName'], ['B17', 'newName'], ['T8', 'newName'], ['SEC2', 'loginName'], ['SEC9', 'roleName']]) {
			assert.strictEqual(defOf(id, name).mask, 'identifier', id + '.' + name);
		}
		assert.strictEqual(defOf('S4', 'top').type, 'number');
	});

	test('short controls pair up two to a row; names, objects and paths take the row', () => {
		const wide = (id, name, values) => isWideParam(resolveParam(actionById.get(id).params.find(param => param.name === name), values || {}).def);
		assert.strictEqual(wide('B2', 'option'), false);
		assert.strictEqual(wide('B2', 'value'), false);
		assert.strictEqual(wide('S4', 'top'), false);
		assert.strictEqual(wide('B10', 'stopAt'), false);
		assert.strictEqual(wide('B7', 'recovery'), false);
		assert.strictEqual(wide('B7', 'replace'), false);
		assert.strictEqual(wide('B4', 'path'), true);
		assert.strictEqual(wide('T1', 'objectName'), true);
		assert.strictEqual(wide('B7', 'target'), true);
		assert.strictEqual(wide('SEC9', 'roleName', { mode: 'ADD_MEMBER' }), true);
	});
});

suite('Management views', () => {
	const allIds = actions.map(action => action.id).sort();

	test('every action has a category, and every category is used', () => {
		const known = new Set(MANAGEMENT_CATEGORIES.map(category => category.id));
		for (const action of actions) assert.ok(known.has(action.category), action.id + ' has no category');
		for (const category of MANAGEMENT_CATEGORIES) {
			assert.ok(actions.some(action => action.category === category.id), category.id + ' is empty');
		}
		assert.deepStrictEqual(MANAGEMENT_CATEGORIES.map(category => category.label),
			['Configuration', 'Monitoring & performance', 'Backup & restore', 'Maintenance', 'Security', 'Schema & objects']);
	});

	test('by object, by category and by type, every action is filed exactly once', () => {
		for (const mode of ['object', 'category', 'type']) {
			const groups = groupActions(mode, MANAGEMENT_GROUPS, MANAGEMENT_CATEGORIES);
			assert.deepStrictEqual(groups.flatMap(group => group.actions).sort(), allIds, mode);
			assert.ok(groups.every(group => group.actions.length > 0), mode + ' has an empty group');
		}
		assert.deepStrictEqual(groupActions('object', MANAGEMENT_GROUPS, MANAGEMENT_CATEGORIES).map(group => group.id),
			['server', 'availability', 'database', 'table', 'view', 'module', 'index', 'security', 'maintenance']);
		assert.deepStrictEqual(groupActions('anything else', MANAGEMENT_GROUPS, MANAGEMENT_CATEGORIES).map(group => group.id),
			['server', 'availability', 'database', 'table', 'view', 'module', 'index', 'security', 'maintenance']);
	});

	test('by type the reports and the scripts are apart; by category what an action is for decides', () => {
		const byType = new Map(groupActions('type', MANAGEMENT_GROUPS, MANAGEMENT_CATEGORIES).map(group => [group.label, group.actions]));
		assert.deepStrictEqual([...byType.keys()], ['Reports', 'Live', 'Scripts']);
		assert.deepStrictEqual(byType.get('Live'), ['S21']);
		assert.ok(byType.get('Reports').every(id => actionById.get(id).kind === 'report'));
		assert.ok(byType.get('Scripts').every(id => actionById.get(id).kind === 'script'));
		const category = id => actionById.get(id).category;
		assert.strictEqual(category('S6'), 'config');
		assert.strictEqual(category('B2'), 'config');
		assert.strictEqual(category('S4'), 'monitoring');
		assert.strictEqual(category('I3'), 'monitoring');
		assert.strictEqual(category('B4'), 'backup');
		assert.strictEqual(category('B9'), 'backup');
		assert.strictEqual(category('M1'), 'maintenance');
		assert.strictEqual(category('SEC4'), 'security');
		assert.strictEqual(category('T1'), 'schema');
		assert.strictEqual(category('B19'), 'schema');
	});
});

suite('Management report grid', () => {
	const rows = [
		{ name: 'beta', size: '10', at: '2026-12-02' },
		{ name: 'Alpha', size: '9', at: null },
		{ name: 'gamma', size: '100', at: '2026-12-01' },
		{ name: 'delta', size: null, at: '2026-12-03' }
	];
	const names = list => list.map(row => row.name);

	test('numbers sort as numbers, text without regard to case, with numbers inside read as numbers', () => {
		assert.deepStrictEqual(names(sortRows(rows, { column: 'size', direction: 'asc' })), ['Alpha', 'beta', 'gamma', 'delta']);
		assert.deepStrictEqual(names(sortRows(rows, { column: 'size', direction: 'desc' })), ['gamma', 'beta', 'Alpha', 'delta']);
		assert.deepStrictEqual(names(sortRows(rows, { column: 'name', direction: 'asc' })), ['Alpha', 'beta', 'delta', 'gamma']);
		assert.ok(compareCells('IX_2', 'IX_10') < 0);
		assert.ok(compareCells('1858', '34') > 0);
	});

	test('an empty cell is last in both directions, and equal cells keep the order of the report', () => {
		assert.strictEqual(sortRows(rows, { column: 'at', direction: 'asc' })[3].name, 'Alpha');
		assert.strictEqual(sortRows(rows, { column: 'at', direction: 'desc' })[3].name, 'Alpha');
		const same = [{ k: 1, v: 'x' }, { k: 2, v: 'x' }, { k: 3, v: 'x' }];
		assert.deepStrictEqual(sortRows(same, { column: 'v', direction: 'desc' }).map(row => row.k), [1, 2, 3]);
	});

	test('sorting leaves the report alone, and no sort is the order of the report', () => {
		const copy = rows.slice();
		sortRows(rows, { column: 'name', direction: 'asc' });
		assert.deepStrictEqual(rows, copy);
		assert.deepStrictEqual(names(sortRows(rows, null)), names(rows));
	});

	test('the filter keeps the rows with a cell that contains the text, in any case', () => {
		assert.deepStrictEqual(names(filterRows(rows, ['name', 'size', 'at'], 'ALP')), ['Alpha']);
		assert.deepStrictEqual(names(filterRows(rows, ['name', 'size', 'at'], '2026-12-0')), ['beta', 'gamma', 'delta']);
		assert.deepStrictEqual(names(filterRows(rows, ['name'], '2026')), []);
		assert.strictEqual(filterRows(rows, ['name'], '  ').length, 4);
	});

	test('a header cycles ascending, descending, then back to the order of the report', () => {
		let sort = nextSort(null, 'name');
		assert.deepStrictEqual(sort, { column: 'name', direction: 'asc' });
		sort = nextSort(sort, 'name');
		assert.deepStrictEqual(sort, { column: 'name', direction: 'desc' });
		assert.strictEqual(nextSort(sort, 'name'), null);
		assert.deepStrictEqual(nextSort(sort, 'size'), { column: 'size', direction: 'asc' });
	});
});

suite('Management: the version of the server', () => {
	test('what an older version, another edition or Azure SQL has not is said', () => {
		const on = (version, engineEdition = 3, edition = 'Developer Edition (64-bit)') => ({ version, engineEdition, edition });
		assert.strictEqual(unavailableOn({ minVersion: 15 }, on(14)), 'Needs SQL Server 2019 or later.');
		assert.strictEqual(unavailableOn({ minVersion: 15 }, on(15)), null);
		assert.strictEqual(unavailableOn({ maxVersion: 15 }, on(16)), 'Not available after SQL Server 2019.');
		assert.strictEqual(unavailableOn({ minVersion: 17 }, on(null, 5)), null, 'Azure SQL has every feature');
		assert.strictEqual(unavailableOn({ minVersion: 17 }, null), null, 'nor is anything refused before the server has answered');
		assert.strictEqual(unavailableOn({ notOnAzureSql: true }, on(null, 5)), 'Not available on Azure SQL Database.');
		assert.strictEqual(unavailableOn({ editions: [3, 5, 8] }, on(16, 2, 'Standard Edition (64-bit)')), 'Not available in the Standard edition.');
		assert.strictEqual(unavailableOn({ editions: [3, 5, 8] }, on(16)), null);
	});

	test('the label of the server', () => {
		assert.strictEqual(engineLabel({ engineEdition: 3, version: 16, edition: 'Developer Edition (64-bit)' }), 'SQL Server 2022 · Developer');
		assert.strictEqual(engineLabel({ engineEdition: 3, version: 99, edition: null }), 'SQL Server 99');
		assert.strictEqual(engineLabel({ engineEdition: 5 }), 'Azure SQL Database');
		assert.strictEqual(engineLabel(null), '');
	});

	test('every version named by the catalogue is one a list can be made for', () => {
		const actions = MANAGEMENT_GROUPS.flatMap(group => group.actions);
		for (const version of [14, 15, 16, 17]) {
			for (const engineEdition of [2, 3, 4]) {
				for (const action of actions) {
					for (const param of action.params || []) {
						const lists = [param, ...Object.values((param.variants || { cases: {} }).cases)].filter(def => def.options);
						for (const def of lists) {
							const left = optionsFor(def.options, { version, engineEdition }).map(option => String(option.value || option));
							assert.ok(left.length > 0, `${action.id}.${param.name} has a value on ${version}`);
							if (def.value != null) assert.ok(left.includes(String(def.value)), `${action.id}.${param.name}: ${def.value} is there on ${version}`);
						}
					}
				}
			}
		}
	});
});

suite('Management: the paths proposed', () => {
	const paths = { backup: 'D:\\Backup', data: 'D:\\Data\\', log: '/var/log' };
	const defOf = (id, name) => MANAGEMENT_GROUPS.flatMap(group => group.actions).find(action => action.id === id).params.find(param => param.name === name);

	test('a file to write is proposed whole, a file to read by its folder', () => {
		assert.strictEqual(proposePath(defOf('B4', 'path'), {}, paths, 'Shop'), 'D:\\Backup\\Shop_full.bak');
		assert.strictEqual(proposePath(defOf('B7', 'path'), {}, paths, 'Shop'), 'D:\\Backup\\');
		assert.strictEqual(proposePath(defOf('B21', 'folder'), {}, paths, null), 'D:\\Backup');
	});

	test('nothing is proposed before what the name is made of is known', () => {
		assert.strictEqual(proposePath(defOf('B4', 'path'), {}, paths, null), '');
		assert.strictEqual(proposePath(defOf('B8', 'dataPath'), {}, paths, 'Shop'), '');
		assert.strictEqual(proposePath(defOf('B8', 'dataPath'), { target: 'a/b' }, paths, 'Shop'), 'D:\\Data\\a_b.mdf');
		assert.strictEqual(proposePath(defOf('B8', 'logPath'), { target: 'x' }, paths, 'Shop'), '', 'the log path goes with the log name');
		assert.strictEqual(proposePath(defOf('B8', 'logPath'), { target: 'x', logicalLog: 'l' }, paths, 'Shop'), '/var/log/x_log.ldf');
		assert.strictEqual(proposePath(defOf('B4', 'path'), {}, null, 'Shop'), '');
	});

	test('a folder alone is refused where a file is needed', () => {
		const b7 = MANAGEMENT_GROUPS.flatMap(group => group.actions).find(action => action.id === 'B7');
		assert.deepStrictEqual(validateParams(b7, { target: 'x', path: 'D:\\Backup\\' }).names, ['path']);
		assert.strictEqual(validateParams(b7, { target: 'x', path: 'D:\\Backup\\a.bak' }), null);
	});

	test('the growth and the size of a new file stay under its max size', () => {
		const b26 = MANAGEMENT_GROUPS.flatMap(group => group.actions).find(action => action.id === 'B26');
		const base = { kind: 'DATA', logicalName: 'f', path: 'D:\\f.ndf' };
		assert.deepStrictEqual(validateParams(b26, { ...base, sizeMb: '8', maxSizeMb: '4' }).names, ['maxSizeMb']);
		assert.deepStrictEqual(validateParams(b26, { ...base, sizeMb: '8', maxSizeMb: '16', growthMb: '32' }).names, ['growthMb']);
		assert.strictEqual(validateParams(b26, { ...base, sizeMb: '8', maxSizeMb: '64', growthMb: '8' }), null);
	});
});
