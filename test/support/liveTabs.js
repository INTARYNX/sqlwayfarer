/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === Driving the Management and Agent tabs on a real server =================
// What the two live suites share: the form of an action is filled in the way the
// page does it (defaults, visible fields, lists read from the server, validation),
// the script comes from the real handler, and it is really run.
const assert = require('assert');
const sql = require('mssql');
const { splitBatches } = require('../../database/sqlBatches');
const { ENGINE_SQL, describeEngine } = require('../../database/serverVersion');
const { resolveParam, validateParams, optionsFor, unavailableOn } = require('../../webview/managementManager');

// The text of the server error, with the ones that come before the last.
function errorText(error) {
	return [...(error.precedingErrors || []), error].map(e => e.message).join(' | ');
}

class LiveTab {
	// `prefix` is the prefix of the answers ('management' or 'agent').
	constructor({ prefix, catalog, live, validate, createHandlers }) {
		this.prefix = prefix;
		this.actions = new Map(catalog.flatMap(group => group.actions).map(action => [action.id, action]));
		this.live = live;
		this.validate = validate || validateParams;
		this.posts = [];
		this.handlers = createHandlers(message => this.posts.push(message));
		this.used = new Set();
	}

	async open() {
		// One connection, like a query tab: USE stays from one batch to the next.
		this.pool = await new sql.ConnectionPool({
			server: this.live.server, port: this.live.port || undefined, user: this.live.user, password: this.live.password, database: 'master',
			requestTimeout: 120000, options: this.live.options, pool: { min: 1, max: 1 }
		}).connect();
		this.engine = describeEngine((await this.query(ENGINE_SQL))[0]);
	}

	// Why this server has not the action, or null.
	missing(id) {
		return unavailableOn(this.actions.get(id), this.engine);
	}

	async close() {
		if (this.pool) await this.pool.close();
	}

	async query(text) {
		try {
			return (await this.pool.request().batch(text)).recordset || [];
		} catch (error) {
			throw new Error(errorText(error) + '\n--- in:\n' + text);
		}
	}

	// Runs a script the way the query tab does: one batch after the other.
	async execute(script, database) {
		await this.query(`USE [${(database || 'master').replace(/]/g, ']]')}]`);
		const rows = [];
		for (const batch of splitBatches(script)) {
			if (batch.sql.trim()) rows.push(await this.query(batch.sql));
		}
		await this.query('USE [master]');
		return rows;
	}

	// The settings the form of an action starts from, for what `given` names.
	async current(id, given, database) {
		const action = this.actions.get(id);
		const named = Object.fromEntries((action.current || []).map(key => key.replace('?', '')).map(name => {
			const param = (action.params || []).find(item => item.name === name);
			return [name, given && given[name] !== undefined ? given[name] : (param && param.value) || ''];
		}));
		this.posts.length = 0;
		await this.handlers.handleOptions(database || null, [{ key: 'k', kind: 'current:' + id, tableName: JSON.stringify(named) }], 1);
		const result = this.posts[0].results.k;
		assert.ok(!result.error, `the current settings of ${id}: ${result.error}`);
		for (const name of Object.keys(result.values)) assert.ok((action.params || []).some(item => item.name === name), `${id} has a field ${name}`);
		return result.values;
	}

	// Writing back what the server holds is a script it accepts. Answers what was read.
	async writeBack(id, given, database, edit) {
		const values = await this.current(id, given, database);
		assert.ok(Object.keys(values).length > 0, `${id} ${JSON.stringify(given || {})}: something was read`);
		// Like the page: only the fields on screen are filled in.
		const all = Object.fromEntries((this.actions.get(id).params || []).map(param => [param.name, param.value == null ? '' : String(param.value)]));
		Object.assign(all, given, values);
		const shown = Object.fromEntries((this.actions.get(id).params || []).filter(param => param.name in values && resolveParam(param, all).visible).map(param => [param.name, values[param.name]]));
		await this.run(id, { ...given, ...shown }, database, edit);
		return values;
	}

	async options(kind, database, context) {
		this.posts.length = 0;
		await this.handlers.handleOptions(database || null, [{ key: 'k', kind, tableName: context || null }], 1);
		const result = this.posts[0].results.k;
		assert.ok(!result.error, `the list ${kind}: ${result.error}`);
		return result.options;
	}

	// The parameters the page would send: the defaults of the visible fields, then `given`. A field
	// fed by the server only takes a value the server offers; `given` may name it by its label.
	async fill(id, given, database) {
		const action = this.actions.get(id);
		assert.ok(action, `${id} is in the catalogue`);
		const wanted = given || {};
		const values = {};
		for (const param of action.params || []) values[param.name] = wanted[param.name] === undefined ? (param.value == null ? '' : String(param.value)) : String(wanted[param.name]);
		for (const name of Object.keys(wanted)) assert.ok(name in values, `${id} has a parameter ${name}`);
		const sent = {};
		for (const param of action.params || []) {
			const { def, visible } = resolveParam(param, values);
			if (!visible) {
				assert.ok(wanted[param.name] === undefined, `${id}.${param.name} is not on screen with these values`);
				values[param.name] = '';
				sent[param.name] = '';
				continue;
			}
			let value = wanted[param.name] === undefined ? (def.value == null ? '' : String(def.value)) : String(wanted[param.name]);
			if (def.type === 'select' && def.source) {
				const context = def.dependsOn ? values[def.dependsOn] : null;
				const options = def.dependsOn && !context ? [] : await this.options(def.source, database, context);
				const match = value === '' ? null : options.find(o => o.value === value) || options.find(o => o.label === value || o.label.endsWith(' — ' + value));
				// `free`: what is only parsed may name an object this server has not.
				if (wanted[param.name] !== undefined && value !== '' && !this.free) assert.ok(match, `${id}.${param.name}: the list ${def.source} offers ${value}`);
				value = match ? match.value : (this.free ? value : '');
			} else if (def.type === 'select') {
				const options = optionsFor(def.options, this.engine).map(o => (o && typeof o === 'object' ? String(o.value) : String(o)));
				if (wanted[param.name] !== undefined) assert.ok(options.includes(value), `${id}.${param.name}: ${value} is one of ${options.join(', ')}`);
				else if (!options.includes(value)) value = options[0] || '';
			}
			values[param.name] = value;
			sent[param.name] = value;
		}
		const problem = this.validate(action, sent);
		assert.strictEqual(problem, null, `${id}: the form accepts the values (${problem && problem.message})`);
		return sent;
	}

	async script(id, given, database) {
		const params = await this.fill(id, given, database);
		this.posts.length = 0;
		this.used.add(id);
		await this.handlers.handleScript(id, database || null, params);
		const answer = this.posts[0];
		assert.strictEqual(answer.command, 'scriptGenerated', `${id}: ${answer.message}`);
		assert.ok(!/undefined|\[object|NaN/.test(answer.script), `${id}: nothing is missing in the script:\n${answer.script}`);
		return { text: answer.script, database: answer.database };
	}

	// Generates the script and runs it; `edit` replaces a placeholder the way the user would.
	async run(id, given, database, edit) {
		const script = await this.script(id, given, database);
		try {
			return await this.execute(edit ? edit(script.text) : script.text, script.database);
		} catch (error) {
			throw new Error(`${id} ${JSON.stringify(given || {})}: ${error.message}`);
		}
	}

	// For a script that must not run on a shared server: every batch is parsed, and the parameters of
	// each procedure called exist on this server.
	async check(id, given, database) {
		const script = await this.script(id, given, database);
		for (const batch of splitBatches(script.text)) {
			if (!batch.sql.trim()) continue;
			try {
				await this.query('SET PARSEONLY ON');
				await this.query(batch.sql);
			} catch (error) {
				throw new Error(`${id}: ${error.message}`);
			} finally {
				await this.query('SET PARSEONLY OFF');
			}
		}
		await this.checkCalls(id, script.text);
		return script.text;
	}

	// The same, with values the lists of this server do not hold (no availability group here).
	async checkFree(id, given, database) {
		this.free = true;
		try { return await this.check(id, given, database); } finally { this.free = false; }
	}

	// The procedures a script calls exist, and have the parameters it names.
	async checkCalls(id, text) {
		const calls = /^EXEC ((?:msdb\.dbo|master\.dbo|msdb\.sys|sys|master\.sys)?\.?[a-z]\w+)([^;]*);/gm;
		let call;
		while ((call = calls.exec(text))) {
			const catalog = call[1].startsWith('msdb.') ? 'msdb' : 'master';
			const known = (await this.query(`SELECT p.name FROM ${catalog}.sys.all_parameters p WHERE p.object_id = OBJECT_ID(N'${call[1]}')`)).map(row => row.name.toLowerCase());
			const exists = (await this.query(`SELECT OBJECT_ID(N'${call[1]}') AS id`))[0].id;
			assert.ok(exists !== null, `${id}: ${call[1]} exists`);
			for (const [, name] of call[2].replace(/N?'(?:[^']|'')*'/g, "''").matchAll(/(@\w+) =/g)) {
				// The extended procedures say nothing of their parameters.
				if (known.length) assert.ok(known.includes(name.toLowerCase()), `${id}: ${call[1]} has a parameter ${name}`);
			}
		}
	}

	async report(id, given, database) {
		const params = await this.fill(id, given, database);
		this.posts.length = 0;
		this.used.add(id);
		await this.handlers.handleReport(id, database || null, params, 7);
		const answer = this.posts[0];
		assert.ok(!answer.error, `${id}: ${answer.error}`);
		assert.strictEqual(answer.requestId, 7);
		for (const part of answer.report.sections) {
			assert.ok(part.title && part.columns.length, `${id}: every section has a title and columns`);
			for (const row of part.rows.slice(0, 5)) {
				for (const column of part.columns) assert.ok(column in row, `${id}, ${part.title}: the column ${column} is in the rows`);
			}
		}
		return answer.report;
	}

	// Every action of a module of database/management was driven by the suite.
	assertModule(module, elsewhere) {
		const ids = [...Object.keys(module.scripts || {}), ...Object.keys(module.reports || {})];
		assert.deepStrictEqual(ids.filter(id => !(elsewhere || []).includes(id) && !this.used.has(id) && !this.missing(id)), [], 'every action was driven on the server');
	}

	// Every action of a kind was driven by the suite.
	assertCovered(kinds, except) {
		const missing = [...this.actions.values()].filter(a => kinds.includes(a.kind) && !this.used.has(a.id) && !(except || []).includes(a.id) && !this.missing(a.id)).map(a => a.id);
		assert.deepStrictEqual(missing, [], 'every action was driven on the server');
	}
}

function liveStorage(live) {
	return {
		getConnection: () => ({ name: 'live', server: live.server, port: live.port, authType: 'sql', username: live.user, database: 'master', encrypt: false, trustServerCertificate: true }),
		getConnectionPassword: async () => live.password
	};
}

const rowsOf = (report, title) => (report.sections.find(part => part.title === title) || { rows: [] }).rows;

module.exports = { LiveTab, liveStorage, rowsOf };
