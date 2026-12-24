const assert = require('assert');
const { REPORT_LINKS, HEALTH_FIXES, OBJECT_LINKS, PART_LINKS, linksOfPart, linksOfRow, managementBadge } = require('../webview/managementLinks');
const { MANAGEMENT_GROUPS, resolveParam } = require('../webview/managementManager');
const { healthFindings } = require('../database/managementDiagnostics');

const actions = new Map(MANAGEMENT_GROUPS.flatMap(group => group.actions).map(action => [action.id, action]));

// The values fit the form: fields it has, on screen with these values, and values of its closed lists.
function fits(link, values, where) {
	const action = actions.get(link.action);
	assert.ok(action, `${where}: ${link.action} is in the catalogue`);
	const params = action.params || [];
	const all = Object.fromEntries(params.map(param => [param.name, param.value == null ? '' : String(param.value)]));
	Object.assign(all, values);
	for (const name of Object.keys(values)) {
		const param = params.find(item => item.name === name);
		assert.ok(param, `${where}: ${link.action} has a field ${name}`);
		const { def, visible } = resolveParam(param, all);
		assert.ok(visible, `${where}: ${link.action}.${name} is on screen`);
		if (def.type === 'select' && !def.source && !/^any/.test(values[name])) {
			const options = def.options.map(option => String(option && typeof option === 'object' ? option.value : option));
			assert.ok(options.includes(String(values[name])), `${where}: ${link.action}.${name} offers ${values[name]}`);
		}
	}
	assert.strictEqual(/…$/.test(link.label), action.kind === 'script' && !/^Script/.test(link.label), `${where}: ${link.label} says whether a form follows`);
}

const anyRow = new Proxy({}, { get: (_row, name) => (typeof name === 'string' ? 'any ' + name : undefined) });

suite('Management links', () => {
	test('every link of a report fits the form it opens', () => {
		for (const [id, sections] of Object.entries(REPORT_LINKS)) {
			assert.strictEqual(actions.get(id).kind, 'report', id);
			for (const [title, links] of Object.entries(sections)) {
				if (typeof links === 'function') continue;
				for (const link of links) fits(link, link.values(anyRow, anyRow), `${id} ${title}`);
			}
		}
	});

	test('every check of the health report has a fix, and it fits its form', () => {
		const bad = {
			database_name: 'd', state_desc: 'ONLINE', recovery_model_desc: 'FULL', last_full_backup: null, last_log_backup: null, last_good_checkdb: null,
			is_auto_close_on: 1, is_auto_shrink_on: 1, page_verify_option_desc: 'NONE', vlf_count: 100000
		};
		const configuration = [{ name: 'max server memory (MB)', value_in_use: 2147483647 }, { name: 'cost threshold for parallelism', value_in_use: 5 }];
		const down = ['OFFLINE', 'RESTORING', 'SUSPECT', 'EMERGENCY'].map(state_desc => ({ database_name: state_desc, state_desc }));
		const findings = healthFindings([bad, ...down], configuration, '2026-01-01 00:00:00');
		for (const finding of findings) assert.ok(linksOfRow('S12', 'Findings', finding, {}).length > 0, finding.finding);
		assert.deepStrictEqual([...new Set(findings.map(finding => finding.check))].sort(), Object.keys(HEALTH_FIXES).sort());
		for (const [check, links] of Object.entries(HEALTH_FIXES)) for (const link of links) fits(link, link.values({}, {}), check);
		const backup = linksOfRow('S12', 'Findings', findings.find(finding => finding.check === 'fullBackup'), {});
		assert.deepStrictEqual(backup, [{ action: 'B4', label: 'Back up…', values: {}, database: 'd' }]);
	});

	test('a missing index opens the new index form with its columns', () => {
		const row = { schema_name: 'dbo', table_name: 'Orders', equality_columns: '[A], [B]', inequality_columns: '[C]', included_columns: null };
		assert.deepStrictEqual(linksOfRow('I4', 'Missing indexes', row, {}), [
			{ action: 'I13', label: 'Create…', values: { tableName: 'dbo.Orders', columns: '[A], [B], [C]', include: '' }, database: null }
		]);
	});

	test('a row that has nothing to fix has no link', () => {
		assert.deepStrictEqual(linksOfRow('I3', 'Fragmentation', { table_name: 'dbo.T', index_name: 'IX', fragmentation_percent: 1 }, {}), []);
		assert.deepStrictEqual(linksOfRow('S8', 'Blocking', { blocking_session_id: 0 }, {}), []);
		assert.deepStrictEqual(linksOfRow('S1', 'Server', {}, {}), []);
	});

	test('the actions of an object fit their forms', () => {
		for (const [type, links] of Object.entries(OBJECT_LINKS)) {
			assert.ok(links.filter(link => link.short).length <= 3, `${type}: the menu stays short`);
			for (const link of links) fits(link, link.values('any.name'), type);
		}
	});

	test('the actions of what is under a table fit their forms', () => {
		const { buildParts } = require('../database/instanceParts');
		for (const part of buildParts('Table', [])) {
			assert.ok(PART_LINKS[part.id], `${part.label} has a menu`);
			for (const link of PART_LINKS[part.id].folder) fits(link, link.values('any.name'), part.label);
			for (const link of PART_LINKS[part.id].item) fits(link, link.values('any.name', { name: 'one', qualified: 'any.one' }), part.label);
		}
	});

	test('an item is offered what fits its state', () => {
		const labels = (part, item, type = 'Table') => linksOfPart(type, part, 'dbo.T', Object.assign({ name: 'x', qualified: 'dbo.x' }, item)).map(link => link.label);
		const index = labels('indexes', { kind: 'nonclustered' });
		assert.ok(index.includes('Disable…') && !index.includes('Enable…'));
		const disabled = labels('indexes', { kind: 'nonclustered', disabled: true });
		assert.ok(disabled.includes('Enable…') && disabled.includes('Rebuild…') && !disabled.includes('Disable…') && !disabled.includes('Reorganize…'));
		assert.deepStrictEqual(linksOfPart('Table', 'indexes', 'dbo.T', { name: 'x', kind: 'clustered columnstore' }).filter(link => link.label === 'Reorganize…').map(link => link.action), ['I16']);
		assert.ok(!labels('statistics', { ofIndex: true }).includes('Delete…'), 'the statistic of an index goes with it');
		assert.deepStrictEqual([labels('keys', {}), labels('keys', { unchecked: true }).length], [[], 1]);
		assert.deepStrictEqual(labels('triggers', {}, 'View'), ['Script Trigger as CREATE', 'Delete…']);
		assert.deepStrictEqual(linksOfPart('Procedure', 'parameters', 'dbo.P', { name: '@x' }), []);
		assert.deepStrictEqual(linksOfPart('Table', 'columns', 'dbo.T', { name: 'Full name' })[0].values, { tableName: 'dbo.T', columns: '[Full name]' });
	});

	test('a cell carries a colour when it is worth a look', () => {
		assert.deepStrictEqual(managementBadge('severity', 'High'), { tone: 'bad', label: 'High' });
		assert.strictEqual(managementBadge('volume_free_pct', 3).tone, 'bad');
		assert.strictEqual(managementBadge('volume_free_pct', 60), null);
		assert.strictEqual(managementBadge('fragmentation_percent', 99, { page_count: 8 }), null);
		assert.strictEqual(managementBadge('fragmentation_percent', 99, { page_count: 5000 }).tone, 'bad');
		assert.strictEqual(managementBadge('constructor', 'x'), null);
	});
});
