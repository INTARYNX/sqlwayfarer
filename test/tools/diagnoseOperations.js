// Says, for one object of a real database, where the chain that gives the Explorer its Operations column
// (SELECT / INSERT / UPDATE ...) breaks when the column says REFERENCE. Read-only: the index is read from the
// cache of the extension, nothing is written, and the server is only asked for definitions.
//
//   SQLWAYFARER_TEST_SQL='{"server":"MYSERVER","authType":"windows","trustServerCertificate":true,"encrypt":false}' \
//     node test/tools/diagnoseOperations.js <database> <schema.object>
//
// The connection is the one of the extension (ConnectionManager); "authType" is "windows" or left out with
// "user" + "password". "server" must be written like the saved connection of the extension: it names the folder of
// the cached index (~/.vscode/sqlwayfarer/indexes/<server>/<database>.json).
//
// For a table it follows the objects that reference it ("Referenced by"); for a procedure, view or function it also
// follows what the object depends on ("Depends on"). Each row ends on the link that failed:
//   OK              the operations are found (the column shows them)
//   STALE-ID        the index holds an object id the server does not know for that name (re-index)
//   NO-DEFINITION   the server gives no text: encrypted, or no VIEW DEFINITION permission
//   PARSE-FAILED    the parser threw on the text
//   NO-DML          the text parsed, and no table is read or written in it (dynamic SQL, a call to another procedure)
//   NAME-MISMATCH   tables were found, but under other names than the dependency's: both are printed
const path = require('path');
const ConnectionManager = require('../../database/ConnectionManager');
const DatabaseService = require('../../database/DatabaseService');
const IndexService = require('../../database/IndexServices');
const DependencyService = require('../../database/DependencyService');
const BabelfishSqlParser = require('../../database/BabelfishSqlParser');

const CONFIG = JSON.parse(process.env.SQLWAYFARER_TEST_SQL || 'null');
const [DB, OBJECT] = process.argv.slice(2);
if (!CONFIG || !DB || !OBJECT) {
	console.error('Usage: SQLWAYFARER_TEST_SQL=\'{"server":"...","authType":"windows"}\' node test/tools/diagnoseOperations.js <database> <schema.object>');
	process.exit(1);
}
const CODE_TYPES = ['P', 'V', 'FN', 'IF', 'TF', 'TR'];
const bracket = name => `[${String(name).replace(/]/g, ']]')}]`;
const clean = name => String(name).replace(/[[\]]/g, '');

(async () => {
	const options = CONFIG.options || {};
	const manager = new ConnectionManager({}, null, path.join(__dirname, '..', '..', 'helper', 'SqlWayfarerSspi.exe'));
	await manager.connect({
		server: CONFIG.server, port: CONFIG.port, authType: CONFIG.authType, database: 'master',
		username: CONFIG.username || CONFIG.user, password: CONFIG.password,
		encrypt: CONFIG.encrypt !== undefined ? CONFIG.encrypt : options.encrypt,
		trustServerCertificate: CONFIG.trustServerCertificate !== undefined ? CONFIG.trustServerCertificate : options.trustServerCertificate
	});
	const index = new IndexService(manager, new DatabaseService(manager));
	const deps = new DependencyService();
	deps.setIndexService(index);
	deps.setConnectionManager(manager);
	const parser = new BabelfishSqlParser();
	parser.setEnabled(true);

	const cached = await index.peekIndex(DB);
	console.log(`index file : ${index._getIndexFilePath(DB)}`);
	if (!cached) { console.log('NO CACHED INDEX for this server string: build it in the extension, or fix "server".'); return finish(); }
	console.log(`index      : format ${cached.formatVersion}, ${cached.totalObjects} objects, built ${cached.lastIncrementalUpdate || cached.lastFullIndex}`);

	const name = clean(OBJECT);
	const target = cached.objects[name] || Object.values(cached.objects).find(o => o.qualifiedName.toLowerCase() === name.toLowerCase());
	if (!target) { console.log(`${name} is not in the index.`); return finish(); }
	console.log(`object     : ${target.qualifiedName} (type ${JSON.stringify(target.type)}, objectId ${target.objectId})\n`);

	// The text of an object: by the id the index holds (what "Referenced by" does), then by name (what "Depends on"
	// does), so that an id the server does not know is told from a text it does not give.
	async function definitionOf(entry) {
		const byId = await manager.executeQueryInDatabase(DB, 'SELECT definition FROM sys.sql_modules WHERE object_id = @id', { id: entry.objectId });
		const text = byId.recordset[0] && byId.recordset[0].definition;
		if (text) return { text };
		const byName = await manager.executeQueryInDatabase(DB, 'SELECT OBJECT_ID(@n) AS id, OBJECT_DEFINITION(OBJECT_ID(@n)) AS definition', { n: `${bracket(entry.schema)}.${bracket(entry.name)}` });
		const row = byName.recordset[0] || {};
		if (row.id && row.id !== entry.objectId) return { verdict: `STALE-ID  index says ${entry.objectId}, server says ${row.id}` };
		if (!row.definition) return { verdict: 'NO-DEFINITION  encrypted, or no VIEW DEFINITION permission' };
		return { text: row.definition, note: ' (found by name only)' };
	}

	// What the operations lookup does with the names a dependency is stored under.
	async function verdictFor(entry, dependencyNames) {
		const def = await definitionOf(entry);
		if (def.verdict) return def.verdict;
		const ops = parser.analyzeOperations(def.text);
		if (!ops) return 'PARSE-FAILED';
		const keys = Object.keys(ops);
		if (keys.length === 0) return `NO-DML  ${def.text.length} chars, ${parser.analyzeDefinition(def.text).errors.length} syntax error(s)`;
		const found = DependencyService._operationsOn(ops, dependencyNames);
		if (found.length) return `OK  ${found.join(', ')}${def.note || ''}`;
		return `NAME-MISMATCH  dependency [${dependencyNames.join(', ')}] vs parsed [${keys.join(', ')}]`;
	}

	const tally = {};
	const report = (side, who, verdict) => {
		const word = verdict.split(' ')[0];
		tally[word] = (tally[word] || 0) + 1;
		console.log(`${side.padEnd(11)} ${who.padEnd(46)} ${verdict}`);
	};

	// Referenced by: every object of the index that depends on this one.
	const bareTarget = name.includes('.') ? null : name.toLowerCase();
	for (const [key, obj] of Object.entries(cached.objects)) {
		const matched = (obj.dependencies || []).filter(dep => deps._isDependencyOf(dep, name, OBJECT, bareTarget, DB));
		if (matched.length === 0) continue;
		const type = (obj.type || '').trim();
		if (!CODE_TYPES.includes(type)) { report('referenced', `${key} (${type})`, 'NOT-CODE  a table has no text to read'); continue; }
		report('referenced', `${key} (${type})`, await verdictFor(obj, matched));
	}

	// Depends on: what the object itself uses, read from its own text.
	if (CODE_TYPES.includes((target.type || '').trim())) {
		for (const dep of target.dependencies || []) {
			report('depends on', clean(dep), await verdictFor(target, [dep]));
		}
	}

	console.log(`\nsummary: ${Object.entries(tally).map(([k, v]) => `${k}=${v}`).join('  ') || '(nothing references or is used by this object in the index)'}`);
	return finish();

	async function finish() {
		await index.dispose();
		await manager.dispose();
	}
})().catch(error => { console.error('FAILED', error); process.exit(1); });
