'use strict';

const IndexResolver = require('./IndexResolver');
const DependencyService = require('./DependencyService');
const { readSynonyms } = require('./synonyms');
const { readBroker } = require('./serviceBroker');
const { readTableEffects, cascadeOps } = require('./tableEffects');
const { readDdlTriggers, readChangers, firedBy } = require('./ddlTriggers');

// Computes the *effective write footprint* of a programmable object (stored
// procedure, function, view, trigger): every table it reads or writes, followed
// transitively through called procedures/functions/views AND through the DML
// triggers that fire when a table is written. The trigger cascade is the whole
// point — a proc that writes one table can silently touch a dozen more through
// triggers, and nobody sees it by reading the proc.
//
// Static analysis limits (surfaced to the caller, never hidden):
//   - Dynamic SQL (EXEC / sp_executesql) is invisible to both
//     sys.dm_sql_referenced_entities and the parser, so anything built as a
//     string is NOT followed. The result is a *static* footprint.
//   - A write the parser missed is recorded as a read, so its triggers are not
//     followed. Confidence, not completeness.
//
// The writes come from the parser's table-level analysis (the target of an
// UPDATE / INSERT / DELETE / MERGE), completed by the column-level lineage:
// a DELETE writes a table without writing any named column.
//
// The heavy lifting (analyzeFootprint) is a pure function over the cached index
// plus a trigger→parent map, so it is fully unit-testable without a database.
class WriteFootprintService {
    constructor(connectionManager, indexService, databaseService) {
        this._connectionManager = connectionManager;
        this._indexService = indexService;
        this._databaseService = databaseService;
    }

    // Live entry point: pulls the cached index and a fresh trigger→parent map,
    // then delegates to the pure analyzer.
    //
    // The databases this one references are read too, when their index is
    // already built: a reference to another database is resolved in the index
    // of that database, and the objects it reads are followed there. The index
    // of another database is never built here - an index is built when the
    // user asks for it - so a database whose index is missing is simply not
    // resolved, and the reference stays reported as unresolved.
    async analyze(database, objectName) {
        const index = await this._indexService.requireIndex(database);
        const triggers = await this._getTriggerParents(database);
        const synonyms = await this._getSynonyms(database);
        const broker = await readBroker(this._connectionManager, database);
        const effects = await readTableEffects(this._connectionManager, database);
        const ddlTriggers = await readDdlTriggers(this._connectionManager, database);
        const changers = ddlTriggers.length > 0 ? await readChangers(this._connectionManager, database).catch(() => ({})) : {};
        const { indexes: externals, missing, notFollowed } = await this._collectExternalIndexes(database, index, synonyms);

        // The triggers of the other databases, named the way the footprint
        // shows their tables: 'OtherDb.dbo.Orders'. A database that cannot be
        // read (the permission was taken away, it is OFFLINE or RESTORING) is
        // left out: the local part of the footprint is still worth having.
        const externalTriggers = [];
        for (const externalDatabase of externals.keys()) {
            let external = null;
            try {
                external = await this._getTriggerParents(externalDatabase);
            } catch (error) {
                console.warn(`[WriteFootprintService] Could not read the triggers of ${externalDatabase}: ${error.message}`);
                WriteFootprintService._markUnreadable(missing, externalDatabase);
                continue;
            }
            for (const t of external) {
                externalTriggers.push({
                    ...t,
                    trigger: `${externalDatabase}.${t.trigger}`,
                    parentTable: `${externalDatabase}.${t.parentTable}`
                });
            }
        }

        const footprint = WriteFootprintService.analyzeFootprint({
            index,
            triggers: [...triggers, ...externalTriggers],
            synonyms,
            broker,
            effects,
            ddl: { triggers: ddlTriggers, changers },
            target: objectName,
            currentDatabase: database,
            externalIndexes: Object.fromEntries(externals)
        });
        footprint.unresolved = await this._withoutSequences(database, footprint.unresolved);
        if (footprint.found && footprint.tables.length > 0) {
            const allFks = await this._databaseService.getForeignKeys(database);
            // The foreign keys of the other databases, named the same way.
            for (const [externalDatabase] of externals) {
                let external = null;
                try {
                    external = await this._databaseService.getForeignKeys(externalDatabase);
                } catch (error) {
                    // The footprint is already computed: an unreadable other
                    // database only costs its relationships.
                    console.warn(`[WriteFootprintService] Could not read the foreign keys of ${externalDatabase}: ${error.message}`);
                    WriteFootprintService._markUnreadable(missing, externalDatabase);
                    continue;
                }
                for (const fk of external) {
                    allFks.push({
                        ...fk,
                        fkName: `${externalDatabase}.${fk.fkName}`,
                        fromTable: `${externalDatabase}.${fk.fromTable}`,
                        toTable: `${externalDatabase}.${fk.toTable}`
                    });
                }
            }
            footprint.relationships = WriteFootprintService.foreignKeysAmong(allFks, footprint.tables);
        } else {
            footprint.relationships = [];
        }
        // The databases this one references whose index is not built: their
        // objects are not resolved, and the UI says so.
        footprint.missingIndexes = missing;
        // The databases the bound left out: what they hold stays unresolved,
        // and the footprint says so.
        if (notFollowed.length > 0) footprint.truncatedDatabases = notFollowed;
        return footprint;
    }

    // A sequence is an object of the database that is neither read nor written like a table.
    async _withoutSequences(database, names) {
        if (!names || names.length === 0) return names;
        try {
            const rows = (await this._connectionManager.executeQueryInDatabase(database, "SELECT LOWER(SCHEMA_NAME(schema_id) + '.' + name) AS sequence_name FROM sys.sequences")).recordset || [];
            const sequences = new Set(rows.map(row => row.sequence_name));
            return names.filter(name => !sequences.has(name.includes('.') ? name : `dbo.${name}`));
        } catch {
            return names;
        }
    }

    // The other databases the objects of this one reference, with their index
    // when it is already built on this computer. The databases are followed
    // one level deeper (an object of another database may reference a third
    // one), up to a bound: the traversal stays bounded.
    async _collectExternalIndexes(database, index, synonyms = {}) {
        const found = new Map();
        const missing = [];
        // The databases the bound leaves out: they are not followed, and the
        // footprint says so instead of dropping them without a word.
        const notFollowed = [];
        const seen = new Set([String(database || '').toLowerCase()]);
        const queue = [index];
        while (queue.length > 0) {
            const current = queue.shift();
            for (const name of WriteFootprintService._externalDatabasesOf(current, database, current === index ? synonyms : {})) {
                const key = name.toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                if (found.size >= WriteFootprintService.MAX_EXTERNAL_DATABASES) {
                    // The bound is reached: this database is not followed.
                    if (!notFollowed.some(n => n.toLowerCase() === key)) notFollowed.push(name);
                    continue;
                }
                let external = null;
                try {
                    external = await this._indexService.peekIndex(name);
                } catch (error) {
                    console.warn(`[WriteFootprintService] Could not read the index of ${name}: ${error.message}`);
                }
                if (!external) {
                    // The index of that database is not built on this computer:
                    // its objects are not resolved, and the UI says so.
                    if (!missing.some(m => m.toLowerCase() === key)) missing.push(name);
                    continue;
                }
                found.set(name, external);
                queue.push(external);
            }
        }
        return { indexes: found, missing, notFollowed };
    }

    // A temporary table (#t) or a table variable (@t): it lives in the
    // session, not in the catalog - it is not an unresolved reference.
    static _isScratch(name) {
        return !!name && /^[#@]/.test(String(name));
    }

    // A database that cannot be read is reported like one whose index is not
    // built: what it holds stays unresolved.
    static _markUnreadable(missing, database) {
        const key = String(database || '').toLowerCase();
        if (!key) return;
        if (!missing.some(m => String(m).toLowerCase() === key)) missing.push(database);
    }

    // The databases the objects of an index reference, apart from the one the
    // index belongs to.
    static _externalDatabasesOf(index, currentDatabase, synonyms = {}) {
        const names = new Set();
        const objects = (index && index.objects) ? index.objects : {};
        for (const obj of Object.values(objects)) {
            for (const dep of obj.dependencies || []) {
                const parsed = DependencyService.parseDependencyName(synonyms[WriteFootprintService._clean(dep)] || dep);
                if (!parsed.database) continue;
                if (String(parsed.database).toLowerCase() === String(currentDatabase || '').toLowerCase()) continue;
                names.add(parsed.database);
            }
        }
        return [...names];
    }

    // Keep only FK edges whose both endpoints are in the footprint (pure).
    static foreignKeysAmong(foreignKeys, tables) {
        const inSet = new Set(tables.map(t => WriteFootprintService._clean(t.qualifiedName)));
        const seen = new Set();
        const edges = [];
        for (const fk of foreignKeys || []) {
            const from = WriteFootprintService._clean(fk.fromTable);
            const to = WriteFootprintService._clean(fk.toTable);
            if (!inSet.has(from) || !inSet.has(to)) continue;
            // Collapse multi-column FKs to a single edge per constraint.
            const key = `${fk.fkName}|${from}|${to}`;
            if (seen.has(key)) continue;
            seen.add(key);
            edges.push({ fkName: fk.fkName, fromTable: fk.fromTable, toTable: fk.toTable });
        }
        return edges;
    }

    // One whole-database query: which table each DML trigger is attached to,
    // and whether it is currently enabled (disabled triggers never fire).
    async _getTriggerParents(database) {
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT SCHEMA_NAME(trObj.schema_id) + '.' + tr.name AS trigger_name,
                   SCHEMA_NAME(o.schema_id) + '.' + o.name AS parent_table,
                   tr.is_disabled,
                   tr.is_instead_of_trigger,
                   -- The writes it fires on: 1 INSERT, 2 UPDATE, 3 DELETE.
                   STUFF((SELECT ',' + CAST(te.type AS varchar(3)) FROM sys.trigger_events te
                          WHERE te.object_id = tr.object_id FOR XML PATH('')), 1, 1, '') AS events
            FROM sys.triggers tr
            JOIN sys.objects o ON o.object_id = tr.parent_id
            -- The trigger's own schema can differ from its parent table's (a
            -- trigger is created as schema.trigger_name, independently of the
            -- table it's attached to) - sys.triggers itself has no schema_id,
            -- so resolve it through the trigger's own sys.objects row instead.
            JOIN sys.objects trObj ON trObj.object_id = tr.object_id
            WHERE tr.parent_class = 1 AND tr.is_ms_shipped = 0
        `);
        return result.recordset.map(r => ({
            trigger: r.trigger_name,
            parentTable: r.parent_table,
            disabled: !!r.is_disabled,
            insteadOf: !!r.is_instead_of_trigger,
            events: WriteFootprintService._eventsOf(r.events)
        }));
    }

    // The synonyms of the database and what each one stands for: { 'dbo.syn': 'dbo.Target' }.
    async _getSynonyms(database) {
        const synonyms = await readSynonyms(this._connectionManager, database);
        return Object.fromEntries([...synonyms].map(([name, base]) => [name, WriteFootprintService._clean(base)]));
    }

    // What a name stands for when it is a synonym: a name without a schema is
    // looked up in the schema of the module that uses it, then in dbo. The
    // object of another database is resolved in the index of that database,
    // when it is built; one of another server is left alone.
    static _synonymTarget(key, schema, synonyms) {
        const name = WriteFootprintService._clean(key);
        const candidates = name.includes('.') ? [name] : [`${WriteFootprintService._clean(schema)}.${name}`, `dbo.${name}`];
        for (const candidate of candidates) {
            const base = synonyms[candidate];
            if (base && base.split('.').length <= 3) return base;
        }
        return null;
    }

    // === Pure analysis ===

    static _clean(name) {
        return (name || '').replace(/\[|\]/g, '').toLowerCase();
    }

    // '1,2' (the type codes of sys.trigger_events) -> ['insert', 'update'].
    static _eventsOf(codes) {
        const names = { 1: 'insert', 2: 'update', 3: 'delete' };
        return String(codes || '').split(',').map(code => names[code.trim()]).filter(Boolean);
    }

    // Whether a trigger fires on a write that does these kinds of things. What is not
    // known (a trigger with no events read, a write of unknown kind) counts as firing.
    static _firesOn(events, ops) {
        if (!events || events.length === 0 || !ops || ops.length === 0) return true;
        return ops.some(op => events.includes(op));
    }

    // What a name written in a module points at: { table }, { function },
    // { view }, or null - with the database it was found in. A synonym is
    // followed once to the object it stands for.
    static _locate(key, schema, scope, synonyms, scopes = null, viaSynonym = false) {
        const found = WriteFootprintService._locateIn(key, schema, scope, scopes);
        if (found) return found;
        if (viaSynonym) return null;
        const base = WriteFootprintService._synonymTarget(key, schema, synonyms);
        return base ? WriteFootprintService._locate(base, schema, scope, synonyms, scopes, true) : null;
    }

    // The object a name points at, and the scope it lives in. The name is
    // resolved in the database of the module that writes it - the way SQL
    // Server resolves it inside a module - and a name qualified with another
    // database is resolved in the scope of THAT database, when its index is
    // known.
    static _locateIn(key, schema, scope, scopes) {
        const table = scope.resolver.resolveTable(key, schema);
        if (table) {
            const asTable = WriteFootprintService._asTableLike(table, scope);
            if (asTable) return asTable;
        }
        const code = scope.resolver.resolveCode(key, schema);
        if (code && code.type === 'V') return { view: code, scope };
        if (!scopes) return null;
        // A name qualified with another database: it is resolved there.
        const parsed = DependencyService.parseDependencyName(key);
        if (!parsed.database) return null;
        const target = scopes.get(parsed.database.toLowerCase());
        if (!target) return null;
        const qualified = `${parsed.schema || 'dbo'}.${parsed.object}`;
        const externalTable = target.resolver.resolveTable(qualified, null);
        if (externalTable) {
            const asTable = WriteFootprintService._asTableLike(externalTable, target);
            if (asTable) return asTable;
        }
        const externalCode = target.resolver.resolveCode(qualified, null);
        if (externalCode && externalCode.type === 'V') return { view: externalCode, scope: target };
        return null;
    }

    // A table, or a table-valued function: both are read like a table, and
    // both are a node of the footprint in their own right.
    static _asTableLike(entry, scope) {
        if (entry.type === 'U') return { table: entry, scope };
        if (WriteFootprintService._isTableFunction(entry.type)) return { function: entry, scope };
        return null;
    }

    // The objects of one database, and the way a name is resolved in it.
    static _makeScope(database, objects, isCurrent) {
        return {
            database: database || null,
            isCurrent: !!isCurrent,
            objects: objects || {},
            // A table-valued function resolves as a table-like object: it is
            // read like one (FROM dbo.tvf()) and it is a node of the footprint.
            resolver: new IndexResolver(objects || {}, type => type === 'U' || WriteFootprintService._isTableFunction(type))
        };
    }

    // The object a reference names, and the database it lives in. A name
    // that matches an object of the scope as-is is that object - even when it
    // has enough parts to look database-qualified (an object whose own name
    // contains dots). Otherwise a three-part name may name an object of
    // ANOTHER database, which is resolved in the scope of that database.
    static _resolveAcross(scopes, scope, name) {
        const direct = scope.resolver.resolve(name);
        if (direct) return { scope, entry: direct };
        const parsed = DependencyService.parseDependencyName(name);
        if (!parsed.database) return null;
        const target = scopes.get(parsed.database.toLowerCase());
        if (!target) return null;
        const entry = target.resolver.resolve(`${parsed.schema || 'dbo'}.${parsed.object}`);
        return entry ? { scope: target, entry } : null;
    }

    // The entry of an object of another database, named the way the footprint
    // shows it: 'OtherDb.dbo.Orders', so it is never mistaken for an object
    // of the database being analyzed.
    static _qualified(scope, entry) {
        if (!scope || scope.isCurrent || !scope.database) return entry;
        return { ...entry, qualifiedName: `${scope.database}.${entry.qualifiedName}`, database: scope.database };
    }

    // What a name points at, named the way the footprint shows it: the
    // objects of another database keep their database in front of their name.
    // The scope it was found in comes back too: what the object reads is
    // read in ITS database.
    static _qualifiedWhere(where, scope) {
        if (!where) return where;
        const out = {};
        const s = where.scope || scope;
        if (where.table) out.table = WriteFootprintService._qualified(s, where.table);
        if (where.function) out.function = WriteFootprintService._qualified(s, where.function);
        if (where.view) out.view = WriteFootprintService._qualified(s, where.view);
        out.scope = s;
        return out;
    }

    // A table-valued function (an inline one or a multi-statement one): it
    // returns rows, so it is read like a table.
    static _isTableFunction(type) {
        return type === 'IF' || type === 'TF';
    }

    // The tables behind a view, or behind a table-valued function, through the
    // views it is made of. A view over several tables stands for all of them
    // unless the columns written say which. (A view with an INSTEAD OF
    // trigger is handled before: the trigger is the write.)
    static _baseTables(view, scope, scopes = {}) {
        const bases = new Map();
        const seen = new Set();
        const walk = (entry, depth) => {
            const key = WriteFootprintService._clean(entry.qualifiedName);
            if (seen.has(key) || depth > 20) return;
            seen.add(key);
            for (const dep of entry.dependencies || []) {
                // The reference is resolved in the database of the object that
                // writes it - a table of another database is read there.
                const found = WriteFootprintService._resolveAcross(scopes, scope, dep);
                if (!found) continue;
                const target = found.entry;
                if (target.type === 'U') bases.set(WriteFootprintService._clean(target.qualifiedName), WriteFootprintService._qualified(found.scope, target));
                else if (target.type === 'V') walk(WriteFootprintService._qualified(found.scope, target), depth + 1);
            }
        };
        walk(view, 0);
        return [...bases.values()];
    }

    // The tables behind a view that receive the written columns, when the view
    // says it: a view made of tables (not of other views) whose definition names
    // each written column of one of them. A column that is not named as such (an
    // alias, an INSERT without a column list, a DELETE) leaves the whole set.
    static _baseTablesWithColumns(view, columns, scope) {
        const resolver = scope.resolver;
        if (columns.length === 0) return null;
        const holders = [];
        for (const [key, refs] of Object.entries(view.columnRefs || {})) {
            const target = resolver.resolve(key) || resolver.resolveTable(key, view.schema);
            if (!target) continue;
            if (target.type !== 'U') return null;
            holders.push({ table: WriteFootprintService._qualified(scope, target), columns: new Set(Object.keys(refs).map(c => c.toLowerCase())) });
        }
        const chosen = new Map();
        for (const column of columns) {
            const owners = holders.filter(h => h.columns.has(column.toLowerCase()));
            if (owners.length === 0) return null;
            for (const h of owners) chosen.set(WriteFootprintService._clean(h.table.qualifiedName), h.table);
        }
        return [...chosen.values()];
    }

    static _isCodeType(type) {
        return ['P', 'FN', 'IF', 'TF', 'V', 'TR'].includes(type);
    }

    /**
     * @param {object}   index           the cached index (index.objects map)
     * @param {Array}    triggers        [{ trigger, parentTable, disabled }]
     * @param {object}   broker          the queues, and who runs when a message is sent (serviceBroker.js)
     * @param {object}   effects         what the server does by itself on a write (tableEffects.js)
     * @param {object}   ddl             the triggers of the database, and the modules that change a structure (ddlTriggers.js)
     * @param {string}   target          qualified name of the object to analyze
     * @param {number}   maxDepth        safety bound on the traversal depth
     * @param {object}   externalIndexes { database: index } of the other databases
     * @param {string}   currentDatabase the database being analyzed
     * @returns {{ found, target, tables, triggersFired, unresolved, truncated }}
     */
    static analyzeFootprint({ index, triggers = [], synonyms = {}, broker = null, effects = {}, ddl = {}, target, maxDepth = 50, externalIndexes = {}, currentDatabase = null }) {
        const objects = (index && index.objects) ? index.objects : {};

        // Name resolution: a qualified name is authoritative, an unqualified
        // one is resolved the way SQL Server resolves it inside a module (the
        // schema of the module first). An ambiguous name stays unresolved
        // instead of picking one of the candidates - a wrong table means the
        // wrong triggers fire.
        // A table-valued function resolves as a table-like object: it is read
        // like one (FROM dbo.tvf()) and it is a node of the footprint.
        //
        // One scope per database: a reference is resolved in the database of
        // the object that writes it, so what another database reads is read
        // in THAT database - and a reference to another database is resolved
        // in the scope of that database, when its index is known.
        const scopes = new Map();
        const addScope = (database, objectsOf, isCurrent) => {
            const key = String(database || '').toLowerCase();
            if (scopes.has(key)) return scopes.get(key);
            const scope = WriteFootprintService._makeScope(database, objectsOf, isCurrent);
            scopes.set(key, scope);
            return scope;
        };
        const currentScope = addScope(currentDatabase, objects, true);
        for (const [database, external] of Object.entries(externalIndexes || {})) {
            if (!external) continue;
            addScope(database, external.objects || {}, false);
        }

        // Trigger → parent table (only what we can resolve is kept).
        const trigByParent = {};
        for (const t of triggers) {
            const p = WriteFootprintService._clean(t.parentTable);
            (trigByParent[p] = trigByParent[p] || []).push({
                key: WriteFootprintService._clean(t.trigger),
                disabled: !!t.disabled,
                insteadOf: !!t.insteadOf,
                events: t.events || []
            });
        }

        const targetEntry = currentScope.resolver.resolve(target);
        if (!targetEntry) {
            return { found: false, target: null, tables: [], triggersFired: [], unresolved: [], parseIssues: [], unreadable: [], dynamic: [], truncated: false };
        }

        const tableAcc = new Map();     // qnLower -> { entry, write, direct, viaTrigger }
        const triggersFired = new Set();
        const unresolved = new Set();
        const unreadable = new Set();    // the modules whose code cannot be read
        const dynamic = new Set();       // the modules that run a text built at run time
        const parseIssues = new Map();   // qualifiedName -> syntax errors
        const messages = new Map();      // queue -> { queue, procedure, sure, from }
        // A queue is not a table: what is sent to it, and received from it, is followed below.
        const isQueue = (name, schema, scope) => {
            if (!broker || !scope.isCurrent) return false;
            const key = WriteFootprintService._clean(name);
            return broker.queues.has(key.includes('.') ? key : `${WriteFootprintService._clean(schema)}.${key}`) || (!key.includes('.') && broker.queues.has(`dbo.${key}`));
        };
        const visited = new Set();      // `${objectKey}|${viaTrigger?1:0}`
        let truncated = false;

        const ensureRec = (entry) => {
            const qn = WriteFootprintService._clean(entry.qualifiedName);
            let rec = tableAcc.get(qn);
            if (!rec) { rec = { entry, write: false, sure: false, confident: false, possible: false, direct: false, viaTrigger: false, viaCause: null }; tableAcc.set(qn, rec); }
            return rec;
        };
        // cause is null for a direct reference, or { table, trigger } naming the
        // write + trigger that led here - first attribution wins when a table is
        // reachable through more than one trigger path.
        // maybe: the write happens on some executions only (see ColumnLineageVisitor).
        // While a call that is only guessed is followed, everything it reaches is only possible.
        let guessing = false;
        const recordTable = (entry, isWrite, cause, maybe = false) => {
            if (guessing) { recordPossible(entry, cause); return; }
            const rec = ensureRec(entry);
            rec.confident = true;
            if (isWrite) { rec.write = true; if (!maybe) rec.sure = true; }
            if (cause) { rec.viaTrigger = true; if (!rec.viaCause) rec.viaCause = cause; } else rec.direct = true;
        };
        // Low-confidence table mentioned only via the dynamic-SQL name scan.
        // A mention is not a reference: it never makes the table "direct", or a
        // name in a comment would hide that a trigger is what writes it.
        const recordPossible = (entry, cause) => {
            const rec = ensureRec(entry);
            rec.possible = true;
            if (cause) { rec.viaTrigger = true; if (!rec.viaCause) rec.viaCause = cause; }
        };

        // BFS over code objects. An object may be reached both directly and via a
        // trigger; we expand it at most once per context so the two taints are
        // both recorded, while still terminating on cycles (trigger loops).
        const queue = [{ entry: targetEntry, scope: currentScope, cause: null, depth: 0, maybe: false }];
        while (queue.length) {
            const { entry, scope, cause, depth, maybe, guess = false } = queue.shift();
            guessing = guess;
            const vkey = `${WriteFootprintService._clean(entry.qualifiedName)}|${cause ? 1 : 0}|${maybe ? 1 : 0}|${guess ? 1 : 0}`;
            if (visited.has(vkey)) continue;
            visited.add(vkey);
            if (depth > maxDepth) { truncated = true; continue; }

            // An object whose definition did not parse cleanly: its analysis
            // is partial, and the footprint built on it is partial too.
            const parseErrors = entry.parseErrors || [];
            if (parseErrors.length > 0) {
                parseIssues.set(entry.qualifiedName, parseErrors);
            }

            // An encrypted module: its writes come from the server, which names
            // neither its dynamic SQL nor its TRUNCATE.
            if (entry.unreadable) unreadable.add(entry.qualifiedName);
            if (entry.dynamicUnread && !guess) dynamic.add(entry.qualifiedName);
            // A call in a branch: what it reaches is not reached on every run.
            const conditionalCalls = new Set(entry.conditionalCalls || []);
            const maybeCall = dep => {
                const key = WriteFootprintService._clean(dep);
                return maybe || conditionalCalls.has(key) || conditionalCalls.has(key.split('.').pop());
            };
            const unsure = new Set(entry.unreadable ? (entry.possibleRefs || []).map(WriteFootprintService._clean) : []);

            // Tables classified by the parser: a table is written when the
            // definition writes it (table level: the target of an UPDATE /
            // INSERT / DELETE / MERGE) or when one of its columns receives a
            // new value (column level). The table level is what catches the
            // writes that name no column - a DELETE, an INSERT without a
            // column list - which would otherwise never fire a trigger.
            const writtenTables = [];
            const writeOps = entry.tableWriteOps || {};
            const columnRefs = entry.columnRefs || {};
            const writeKeys = new Set(entry.tableWrites || []);
            const conditionalKeys = new Set(entry.tableWriteConditional || []);
            for (const tableKey of new Set([...Object.keys(columnRefs), ...writeKeys])) {
                const cols = columnRefs[tableKey] || {};
                const isWrite = writeKeys.has(tableKey) || Object.values(cols).some(c => c && c.write);
                const ops = writeOps[tableKey] || [];
                const maybeWrite = maybe || conditionalKeys.has(tableKey);
                // A name can be a table, a view, or a synonym of either.
                const where = WriteFootprintService._qualifiedWhere(
                    WriteFootprintService._locate(tableKey, entry.schema, scope, synonyms, scopes), scope);
                if (where && where.table) {
                    const table = where.table;
                    const tableKeyClean = WriteFootprintService._clean(table.qualifiedName);
                    // An INSTEAD OF trigger takes over the kinds of write it is
                    // declared for: the statement does not write the table, the
                    // trigger does what it says. The writes of a table's own
                    // trigger go straight through, though.
                    const insideOwnTrigger = !!cause && WriteFootprintService._clean(cause.table) === tableKeyClean;
                    const instead = (isWrite && ops.length > 0 && !insideOwnTrigger)
                        ? (trigByParent[tableKeyClean] || []).filter(tg => tg.insteadOf && !tg.disabled && tg.events.some(event => ops.includes(event)))
                        : [];
                    if (instead.length > 0) {
                        const intercepted = ops.filter(op => instead.some(tg => tg.events.includes(op)));
                        for (const tg of instead) {
                            const found = WriteFootprintService._resolveAcross(scopes, scope, tg.key);
                            if (!found) { unresolved.add(tg.key); continue; }
                            const tgEntry = WriteFootprintService._qualified(found.scope, found.entry);
                            triggersFired.add(tgEntry.qualifiedName);
                            queue.push({ entry: tgEntry, scope: found.scope, cause: { table: table.qualifiedName, trigger: tgEntry.qualifiedName }, depth: depth + 1, maybe: maybeWrite });
                        }
                        const remaining = ops.filter(op => !intercepted.includes(op));
                        recordTable(table, remaining.length > 0, cause, maybeWrite);
                        if (remaining.length > 0) writtenTables.push({ table, ops: remaining, maybe: maybeWrite });
                        continue;
                    }
                    recordTable(table, isWrite, cause, maybeWrite);
                    if (isWrite) writtenTables.push({ table, ops, maybe: maybeWrite, columns: Object.keys(cols).filter(column => cols[column] && cols[column].write) });
                    continue;
                }
                if (where && where.function) {
                    // A table-valued function: it is read like a table
                    // (FROM dbo.tvf()), so it is a node of the footprint, and
                    // the tables it reads are part of it - the way a view is
                    // followed.
                    // A write through an inline one is a write of the table behind it.
                    recordTable(where.function, false, cause, maybeWrite);
                    const functionScope = where.scope || scope;
                    const written = isWrite && where.function.type === 'IF';
                    const named = written && !ops.includes('delete') ? Object.keys(cols).filter(c => cols[c] && cols[c].write) : [];
                    const narrowed = named.length > 0 ? WriteFootprintService._baseTablesWithColumns(where.function, named, functionScope) : null;
                    for (const base of WriteFootprintService._baseTables(where.function, functionScope, scopes)) {
                        const isTarget = written && (!narrowed || narrowed.some(table => table.qualifiedName === base.qualifiedName));
                        recordTable(base, isTarget, cause, maybeWrite);
                        if (isTarget) writtenTables.push({ table: base, ops, maybe: maybeWrite });
                    }
                    continue;
                }
                if (where && where.view) {
                    const view = where.view;
                    // A write through a view that has an INSTEAD OF trigger is
                    // what that trigger does, not a write of the tables behind:
                    // the trigger takes the write over.
                    const instead = isWrite
                        ? (trigByParent[WriteFootprintService._clean(view.qualifiedName)] || [])
                            .filter(tg => tg.insteadOf && !tg.disabled && WriteFootprintService._firesOn(tg.events, ops))
                        : [];
                    if (instead.length > 0) {
                        for (const tg of instead) {
                            const found = WriteFootprintService._resolveAcross(scopes, scope, tg.key);
                            if (!found) { unresolved.add(tg.key); continue; }
                            const tgEntry = WriteFootprintService._qualified(found.scope, found.entry);
                            triggersFired.add(tgEntry.qualifiedName);
                            queue.push({ entry: tgEntry, scope: found.scope, cause: { table: view.qualifiedName, trigger: tgEntry.qualifiedName }, depth: depth + 1, maybe: maybeWrite });
                        }
                        continue;
                    }
                    // Otherwise what is written (or read) through a view is the
                    // table behind it - and the triggers that fire are that table's.
                    // A write names columns: only the tables that have them are written.
                    const named = isWrite && !ops.includes('delete')
                        ? Object.keys(cols).filter(c => cols[c] && cols[c].write) : [];
                    const viewScope = where.scope || scope;
                    const narrowed = named.length > 0 ? WriteFootprintService._baseTablesWithColumns(view, named, viewScope) : null;
                    for (const base of narrowed || WriteFootprintService._baseTables(view, viewScope, scopes)) {
                        recordTable(base, isWrite, cause, maybeWrite);
                        if (isWrite) writtenTables.push({ table: base, ops, maybe: maybeWrite });
                    }
                    continue;
                }
                // A temporary table or a table variable lives in the session,
                // not in the catalog: it is not an unresolved reference.
                if (!WriteFootprintService._isScratch(tableKey) && !isQueue(tableKey, entry.schema, scope)) {
                    unresolved.add(WriteFootprintService._clean(tableKey));
                }
            }

            // Referenced entities: recurse into code, add unclassified tables as reads.
            for (const dep of entry.dependencies || []) {
                // The reference is resolved in the database of the object that
                // writes it - and a reference to another database is resolved
                // in the scope of that database, when its index is known.
                let found = WriteFootprintService._resolveAcross(scopes, scope, dep);
                if (!found) {
                    // A synonym: the object it stands for is the dependency.
                    const base = WriteFootprintService._synonymTarget(dep, entry.schema, synonyms);
                    if (base) found = WriteFootprintService._resolveAcross(scopes, scope, base);
                }
                // A temporary table or a table variable is not a reference:
                // it lives in the session, not in the catalog.
                if (!found) {
                    if (!WriteFootprintService._isScratch(dep) && !isQueue(dep, entry.schema, scope)) unresolved.add(WriteFootprintService._clean(dep));
                    continue;
                }
                const de = WriteFootprintService._qualified(found.scope, found.entry);
                if (de.type === 'U') {
                    if (unsure.has(WriteFootprintService._clean(dep))) { recordPossible(de, cause); continue; }
                    if (!tableAcc.has(WriteFootprintService._clean(de.qualifiedName))) recordTable(de, false, cause);
                } else if (WriteFootprintService._isTableFunction(de.type)) {
                    // A table-valued function: it is read like a table, so it
                    // is a node of the footprint; and it is followed like a
                    // view, so the tables it reads are part of the footprint.
                    recordTable(de, false, cause, maybe);
                    queue.push({ entry: de, scope: found.scope, cause, depth: depth + 1, maybe });
                } else if (WriteFootprintService._isCodeType(de.type)) {
                    queue.push({ entry: de, scope: found.scope, cause, depth: depth + 1, maybe: maybeCall(dep) });
                }
            }

            // Possible (dynamic-SQL) refs: add tables mentioned only by name. Not
            // recursed (too speculative) and never fire triggers (access unknown).
            for (const pref of entry.possibleRefs || []) {
                const found = WriteFootprintService._resolveAcross(scopes, scope, pref);
                if (found && found.entry.type === 'U') {
                    recordPossible(WriteFootprintService._qualified(found.scope, found.entry), cause);
                } else if (found && found.entry.type === 'P' && !entry.unreadable) {
                    // The name of a procedure in a text (EXEC @name): it may be called.
                    queue.push({ entry: WriteFootprintService._qualified(found.scope, found.entry), scope: found.scope, cause, depth: depth + 1, maybe, guess: true });
                }
            }

            // A message sent through Service Broker: the queue it reaches starts a procedure, later and
            // in a session of its own. What that procedure writes is there because of the message.
            if (broker && scope.isCurrent) {
                const module = WriteFootprintService._clean(entry.qualifiedName);
                for (const service of broker.lost[module] || []) unresolved.add(`service ${service}`);
                for (const route of broker.routes[module] || []) {
                    const known = messages.get(route.queue);
                    if (!known) messages.set(route.queue, { queue: route.queue, procedure: route.procedure, sure: route.sure, from: cause ? cause.table : null });
                    else if (route.sure) known.sure = true;
                    const found = route.procedure && WriteFootprintService._resolveAcross(scopes, scope, route.procedure);
                    if (!found) { if (route.procedure) unresolved.add(WriteFootprintService._clean(route.procedure)); continue; }
                    const reader = WriteFootprintService._qualified(found.scope, found.entry);
                    queue.push({ entry: reader, scope: found.scope, cause: { table: route.queue, trigger: reader.qualifiedName, queue: true }, depth: depth + 1, maybe: maybe || !route.sure });
                }
            }

            // What follows is what the server does of a write that is sure to be reached.
            if (guess) continue;

            // A module that changes a structure fires the triggers of the database.
            const changes = scope.isCurrent && (ddl.changers || {})[WriteFootprintService._clean(entry.qualifiedName)];
            for (const trigger of changes ? firedBy(ddl.triggers || [], changes) : []) {
                triggersFired.add(trigger.name);
                queue.push({ entry: trigger.entry, scope, cause: { table: null, trigger: trigger.name, ddl: true }, depth: depth + 1, maybe });
            }

            // What the server does by itself: the rows a foreign key deletes or changes, the history
            // of a table, and what the functions of a constraint or of a security policy read. The
            // list grows while it is read: a cascade goes on in the children of the children.
            const reached = new Set();
            for (const { table: te, ops, maybe: maybeWrite, columns } of writtenTables) {
                const key = WriteFootprintService._clean(te.qualifiedName);
                if (te.database || !scope.isCurrent) continue;
                for (const cascade of (effects.cascades || {})[key] || []) {
                    const child = scope.resolver.resolve(cascade.child_table);
                    if (!child) continue;
                    for (const { op, maybe: unsure } of cascadeOps(cascade, ops, columns)) {
                        const once = `${cascade.cascade_name}|${op}`;
                        if (reached.has(once)) continue;
                        reached.add(once);
                        recordTable(child, true, { table: te.qualifiedName, trigger: cascade.cascade_name, cascade: true }, maybeWrite || unsure);
                        writtenTables.push({ table: child, ops: [op], maybe: maybeWrite || unsure });
                    }
                }
                const kept = ops.length === 0 || ops.includes('update') || ops.includes('delete');
                for (const { history_table: name } of kept ? (effects.history || {})[key] || [] : []) {
                    const history = scope.resolver.resolve(name);
                    if (history) recordTable(history, true, { table: te.qualifiedName, trigger: 'SYSTEM_VERSIONING', history: true }, maybeWrite);
                }
                for (const { function_name: name, holder } of ops.some(op => op !== 'delete' && op !== 'truncate') || ops.length === 0 ? (effects.functions || {})[key] || [] : []) {
                    const found = scope.resolver.resolve(name);
                    if (found) queue.push({ entry: found, scope, cause: { table: te.qualifiedName, trigger: holder, check: true }, depth: depth + 1, maybe: maybeWrite });
                }
            }
            // The filter of a security policy runs on every access to its table.
            for (const [key, holders] of Object.entries(effects.functions || {})) {
                const rec = holders.some(item => item.on_read) && scope.isCurrent && tableAcc.get(key);
                if (!rec) continue;
                for (const { function_name: name, holder } of holders.filter(item => item.on_read)) {
                    const found = scope.resolver.resolve(name);
                    if (found && WriteFootprintService._clean(entry.qualifiedName) !== WriteFootprintService._clean(found.qualifiedName)) queue.push({ entry: found, scope, cause: { table: rec.entry.qualifiedName, trigger: holder, check: true }, depth: depth + 1, maybe });
                }
            }

            // Trigger cascade: writing a table fires its enabled triggers, whose
            // own footprint is tainted "via trigger" - attributed to this table
            // and this trigger specifically, even if we're already inside another
            // trigger's cascade (nested cascades blame the innermost cause).
            for (const { table: te, ops, maybe: maybeWrite } of writtenTables) {
                const trigs = trigByParent[WriteFootprintService._clean(te.qualifiedName)] || [];
                for (const tg of trigs) {
                    if (tg.disabled) continue;
                    // An INSTEAD OF trigger does not fire from its own table's trigger.
                    if (tg.insteadOf && cause && WriteFootprintService._clean(cause.table) === WriteFootprintService._clean(te.qualifiedName)) continue;
                    // An AFTER INSERT trigger does not fire on a DELETE.
                    if (!WriteFootprintService._firesOn(tg.events, ops)) continue;
                    const found = WriteFootprintService._resolveAcross(scopes, scope, tg.key);
                    if (!found) { unresolved.add(tg.key); continue; }
                    const tgEntry = WriteFootprintService._qualified(found.scope, found.entry);
                    triggersFired.add(tgEntry.qualifiedName);
                    queue.push({ entry: tgEntry, scope: found.scope, cause: { table: te.qualifiedName, trigger: tgEntry.qualifiedName }, depth: depth + 1, maybe: maybeWrite });
                }
            }
        }

        const tables = [...tableAcc.values()].map(r => {
            const viaTriggerOnly = r.confident && r.viaTrigger && !r.direct;
            return {
                qualifiedName: r.entry.qualifiedName,
                schema: r.entry.schema,
                name: r.entry.name,
                // The database the object lives in: null for the database being
                // analyzed, the name of the other one for an object of another
                // database (whose own index was used to resolve it).
                database: r.entry.database || null,
                // A table-valued function is a node of the footprint too: it
                // is read like a table, and the tables it reads come with it.
                kind: WriteFootprintService._isTableFunction(r.entry.type) ? 'function' : 'table',
                // Confident write/read wins over a mere name mention.
                access: r.write ? 'write' : (r.confident ? 'read' : 'possible'),
                viaTriggerOnly,
                // Written, but only on some executions: in a CATCH, in a branch
                // picked by UPDATE(column), or through code called from there.
                conditional: r.write && !r.sure,
                // Which table's write fired which trigger to reach this one -
                // only meaningful (and only ever set) when viaTriggerOnly is true.
                viaTriggerFrom: viaTriggerOnly ? r.viaCause : null,
                // Touched by the code itself, and by a trigger too: the second way is easy to miss.
                ...(r.confident && r.direct && r.viaCause ? { alsoVia: r.viaCause } : {})
            };
        }).sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName));

        return {
            found: true,
            target: { qualifiedName: targetEntry.qualifiedName, type: targetEntry.type },
            tables,
            triggersFired: [...triggersFired].sort(),
            // The queues of Service Broker a message is sent to, and the procedure each one starts.
            messages: [...messages.values()].sort((a, b) => a.queue.localeCompare(b.queue)),
            unresolved: [...unresolved].sort(),
            // The objects whose definition did not parse cleanly: their
            // analysis is partial, so the footprint is partial too.
            parseIssues: [...parseIssues.entries()].map(([object, errors]) => ({ object, errors })),
            unreadable: [...unreadable].sort(),
            // Those that run a text the code does not give: what it touches is not known.
            dynamic: [...dynamic].sort(),
            truncated
        };
    }
}

// How many other databases the footprint may follow: the references to
// them are resolved in their own index, and the traversal stays bounded.
WriteFootprintService.MAX_EXTERNAL_DATABASES = 8;

module.exports = WriteFootprintService;
