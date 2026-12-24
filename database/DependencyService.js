'use strict';

const BabelfishSqlParser = require('./BabelfishSqlParser');
const parseObjectName = require('./parseObjectName');
const { synonymsOrNone } = require('./synonyms');
const { readBroker } = require('./serviceBroker');
const { readDdlTriggers } = require('./ddlTriggers');

// The object types that have a SQL definition to parse: only those can be
// told apart from each other by what they do to a table.
const CODE_TYPES = ['P', 'V', 'FN', 'IF', 'TF', 'TR'];

// The order the operations are shown in, whatever order the parser found them.
const OPERATION_ORDER = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'];

class DependencyService {
    // How many parses are kept (see _operationsCache).
    static OPERATIONS_CACHE_LIMIT = 20000;

    constructor() {
        this._indexService = null;
        this._connectionManager = null;
        this._databaseService = null;
        this._sqlParser = new BabelfishSqlParser();
        // (server, database, object id) -> { stamp, ops }: what the parse of a
        // definition said, kept while the object is the same one. Selecting a
        // table lists every object that references it, and the operations of
        // each come from the parse of its definition: without this, every
        // click on a central table parsed hundreds of definitions again.
        this._operationsCache = new Map();
    }

    setIndexService(indexService) {
        this._indexService = indexService;
    }

    setConnectionManager(connectionManager) {
        this._connectionManager = connectionManager;
        // Turns the SQL parsing on as soon as a connection is available
        this._sqlParser.setEnabled(!!connectionManager);
    }

    // Needed to resolve the type of objects living in ANOTHER database: the
    // index only knows the objects of the database being browsed.
    setDatabaseService(databaseService) {
        this._databaseService = databaseService;
    }

    // Splits a dependency name the way the index stores it.
    //   'dbo.Orders'          -> { database: null, schema: 'dbo', object: 'Orders' }
    //   'OtherDb.dbo.Orders'  -> { database: 'OtherDb', schema: 'dbo', object: 'Orders' }
    //   'OtherDb..Orders'     -> { database: 'OtherDb', schema: '', object: 'Orders' }
    // A database prefix is only read on a 3-part name: the DMV prefixes the
    // database for cross-database references only, and a local object name may
    // itself contain dots ('dbo.my.table' stays schema + object).
    static parseDependencyName(name) {
        const clean = (name || '').replace(/[\[\]]/g, '');
        const parts = clean.split('.');
        if (parts.length === 1) return { database: null, schema: 'dbo', object: parts[0] };
        if (parts.length === 2) return { database: null, schema: parts[0] || 'dbo', object: parts[1] };
        return { database: parts[0], schema: parts[1] || '', object: parts.slice(2).join('.') };
    }

    // The database a dependency points at, when it is another database than
    // the one being browsed. null for a local dependency.
    static externalTarget(name, currentDatabase) {
        const parsed = DependencyService.parseDependencyName(name);
        if (!parsed.database) return null;
        if (parsed.database.toLowerCase() === (currentDatabase || '').toLowerCase()) return null;
        return { database: parsed.database, schema: parsed.schema || 'dbo', object: parsed.object };
    }

    setSqlParsingEnabled(enabled) {
        this._sqlParser.setEnabled(enabled);
    }

    async getDependencies(database, objectName) {
        try {
            if (!this._indexService) return { dependsOn: [], referencedBy: [] };

            const index = await this._indexService.peekIndex(database);
            if (!index || !index.objects) return { dependsOn: [], referencedBy: [], notIndexed: true };

            const cleanName = objectName.replace(/[\[\]]/g, '');
            let objectData = index.objects[cleanName];

            if (!objectData) {
                for (const [key, obj] of Object.entries(index.objects)) {
                    if (key.toLowerCase() === cleanName.toLowerCase() ||
                        obj.name === cleanName || obj.qualifiedName === cleanName) {
                        objectData = obj;
                        break;
                    }
                }
            }

            if (!objectData) return { dependsOn: [], referencedBy: await this._sequenceUsers(database, index, cleanName) };

            const synonyms = await this._synonyms(database);

            // Optional SQL analysis: when enabled, the code of the object is
            // parsed to know the real operations it performs
            let opsMap = null;
            if (this._sqlParser.isEnabled() && this._connectionManager) {
                opsMap = await this._getOperationsFromSql(database, cleanName, objectData.type);
            }

            // sys.dm_sql_referenced_entities reports a dependency's name using the
            // casing from the SOURCE TEXT that referenced it (e.g. "DBO.orders"),
            // not the catalog's actual casing ("dbo.Orders") that index.objects is
            // keyed by - so a case-sensitive lookup here would silently resolve to
            // "Object" instead of the real type. Build a case-insensitive lookup
            // once instead of per-dependency.
            const lowerIndex = new Map(Object.entries(index.objects).map(([k, v]) => [k.toLowerCase(), v]));

            const dependsOn = (objectData.dependencies || []).map(written => {
                // Through a synonym, the dependency is the object behind it.
                const depClean = written.replace(/[\[\]]/g, '').toLowerCase();
                const behind = this._behindSynonym(written, synonyms, database);
                const dep = behind || written;
                const depLower = dep.replace(/[\[\]]/g, '').toLowerCase();
                // The SQL parser qualifies its keys (schema.table, or even
                // db.schema.table) when the source SQL gives the schema - so
                // the full name is matched first, to avoid confusing e.g.
                // dbo.Orders and sales.Orders. When the source SQL references
                // the table without a schema (implicit resolution), the parser
                // only knows the bare name: the last segment is matched then,
                // with the cross-schema collision risk that implies.
                const operations = opsMap?.[depClean] || opsMap?.[depClean.split('.').pop()] || DependencyService._operationsFromServer(objectData, [written]);

                // A dependency can point at ANOTHER database: a view of this one
                // selecting from OtherDb.dbo.Orders. The DMV prefixes such a
                // reference with the database name, so the raw name carries
                // enough to spot it. The local index knows nothing about that
                // other database, so the type is resolved there (below).
                const parsed = DependencyService.parseDependencyName(dep);
                const external = DependencyService.externalTarget(dep, database);
                // Local lookup: the raw name first (a local object may itself
                // contain dots, 'dbo.my.table'), then the schema-qualified form
                // for a self-qualified name ('MyDb.dbo.Orders' in MyDb).
                const localName = parsed.database ? `${parsed.schema || 'dbo'}.${parsed.object}` : dep;
                const localHit = index.objects[dep] || lowerIndex.get(depLower);
                const depObj = localHit
                    || index.objects[localName] || lowerIndex.get(localName.toLowerCase());
                // The index only holds the objects of the database being
                // browsed: a name that matches it as-is is a local object,
                // even when it has enough parts to look database-qualified.
                const isExternal = !!external && !localHit;

                return {
                    referenced_object: dep,
                    ...(behind ? { via_synonym: written } : {}),
                    referenced_object_type: this._getTypeFromCode(depObj?.type),
                    dependency_type: 'REFERENCE',
                    operations: operations,
                    is_selected: operations.includes('SELECT') || operations.includes('MERGE') ? 1 : 0,
                    is_updated: operations.includes('UPDATE') || operations.includes('MERGE') ? 1 : 0,
                    is_insert_all: operations.includes('INSERT') || operations.includes('MERGE') ? 1 : 0,
                    is_delete: operations.includes('DELETE') || operations.includes('MERGE') ? 1 : 0,
                    // Cross-database marker: the UI turns those into links that
                    // open the object in its own database.
                    is_external: isExternal,
                    external_database: isExternal ? external.database : null,
                    schema_name: parsed.schema || 'dbo',
                    object_name: parsed.object
                };
            });

            // The type of a cross-database dependency is unknown until it is
            // asked for in the database that owns it.
            await this._resolveExternalTypes(dependsOn);

            // If the caller passed an unqualified name (e.g. 'Orders' instead of
            // 'dbo.Orders'), every dependency string below is fully qualified and
            // would never equal it - fall back to matching on the last segment,
            // same tradeoff getColumnUsage/DependencyService's ops lookup already make.
            const bareTarget = cleanName.includes('.') ? null : cleanName.toLowerCase();

            const referencedBy = [];
            // The referencing objects, with the dependencies that matched the
            // selected one: the operations are read from the parse of their
            // own definition, under the name they use for the selected object.
            const referers = [];
            for (const [key, obj] of Object.entries(index.objects)) {
                if (!obj.dependencies?.length) continue;
                const matched = obj.dependencies.filter(dep =>
                    this._isDependencyOf(dep, cleanName, objectName, bareTarget, database)
                    || this._isDependencyOf(this._behindSynonym(dep, synonyms, database) || dep, cleanName, objectName, bareTarget, database));
                if (matched.length === 0) continue;
                const entry = {
                    referencing_object: obj.name || key,
                    referencing_object_type: this._getTypeFromCode(obj.type),
                    dependency_type: 'REFERENCE'
                };
                const through = matched.find(dep => this._behindSynonym(dep, synonyms, database));
                if (through) entry.via_synonym = through;
                if (obj.unreadable) entry.operations = DependencyService._operationsFromServer(obj, matched);
                referencedBy.push(entry);
                referers.push({ entry, object: obj, matched });
            }

            // What each referencing object does to the selected one: the
            // mirror image of the "depends on" side, which reads the same
            // operations from the definition of the selected object.
            await this._attachReferencingOperations(database, referers);

            await this._addMessages(database, index, objectData, dependsOn, referencedBy);
            await this._addSequences(database, dependsOn);
            await this._addDdlTriggers(database, objectData, referencedBy);

            const incompleteList = this._listIncomplete(index);
            const unresolved = this._listUnresolved(index);
            // The references THIS object could not bind: its own, and only
            // its own. What the other objects of the database are concerned
            // about is a matter of the database, and belongs to the Index
            // window - in the details of every object it would be repeated
            // on every one of them, for nothing.
            const ownReferences = (objectData.unresolvedRefs || []).map(ref => ({
                name: ref.name,
                database: ref.database || null,
                local: !!ref.local
            }));
            return {
                dependsOn, referencedBy,
                // Its code cannot be read (encrypted): what is known comes from the server.
                unreadable: !!objectData.unreadable,
                // What the server could not bind for this object, and whether
                // its references are known at all.
                unresolvedReferences: ownReferences,
                dependenciesIncomplete: !!(objectData.dependenciesIncomplete || objectData.dependenciesApproximate),
                dependenciesApproximate: !!objectData.dependenciesApproximate,
                // The database as a whole: the Index window reports it.
                incompleteObjects: incompleteList.length, incompleteList,
                unresolvedObjects: unresolved.local.length, unresolvedList: unresolved.local,
                externalUnresolvedObjects: unresolved.external.length, externalUnresolvedList: unresolved.external
            };
        } catch (error) {
            console.error('Error getting dependencies:', error);
            return { dependsOn: [], referencedBy: [] };
        }
    }

    async _synonyms(database) {
        return this._connectionManager ? synonymsOrNone(this._connectionManager, database) : new Map();
    }

    // The index holds no sequence: the ones an object uses take their type here.
    async _addSequences(database, dependsOn) {
        const unknown = dependsOn.filter(item => item.referenced_object_type === 'Object' && !item.is_external);
        if (unknown.length === 0 || !this._connectionManager) return;
        try {
            const rows = (await this._connectionManager.executeQueryInDatabase(database, "SELECT LOWER(SCHEMA_NAME(schema_id) + '.' + name) AS sequence_name FROM sys.sequences")).recordset || [];
            const sequences = new Set(rows.map(row => row.sequence_name));
            for (const item of unknown) if (sequences.has(`${item.schema_name}.${item.object_name}`.toLowerCase())) Object.assign(item, { referenced_object_type: 'Sequence', operations: ['NEXT VALUE'] });
        } catch { /* it stays an "Object" */ }
    }

    // Who takes the numbers of a sequence: the modules of the index, and the defaults of the tables.
    async _sequenceUsers(database, index, name) {
        if (!this._connectionManager) return [];
        const lower = text => String(text || '').replace(/[\[\]]/g, '').toLowerCase();
        const wanted = lower(name).includes('.') ? lower(name) : `dbo.${lower(name)}`;
        try {
            const rows = (await this._connectionManager.executeQueryInDatabase(database, `
                SELECT s.object_id, d.table_name, d.default_name
                FROM sys.sequences s
                LEFT JOIN (SELECT e.referenced_id, SCHEMA_NAME(t.schema_id) + '.' + t.name AS table_name, dc.name AS default_name
                           FROM sys.sql_expression_dependencies e JOIN sys.default_constraints dc ON dc.object_id = e.referencing_id
                           JOIN sys.tables t ON t.object_id = dc.parent_object_id) d ON d.referenced_id = s.object_id
                WHERE LOWER(SCHEMA_NAME(s.schema_id) + '.' + s.name) = @wanted`, { wanted })).recordset || [];
            if (!rows.some(row => row.object_id)) return [];
            const users = Object.values(index.objects).filter(object => (object.dependencies || []).some(dep => lower(dep) === wanted))
                .map(object => ({ referencing_object: object.qualifiedName, referencing_object_type: this._getTypeFromCode(object.type), dependency_type: 'REFERENCE', operations: ['NEXT VALUE'] }));
            return [...users, ...rows.filter(row => row.table_name).map(row => ({ referencing_object: row.table_name, referencing_object_type: 'Table', dependency_type: 'REFERENCE', operations: ['DEFAULT'], via_default: row.default_name }))];
        } catch {
            return [];
        }
    }

    // The triggers of the database (ON DATABASE) that read or write the table.
    async _addDdlTriggers(database, objectData, referencedBy) {
        const self = String(objectData.qualifiedName || '').replace(/[\[\]]/g, '').toLowerCase();
        for (const { name, entry } of await readDdlTriggers(this._connectionManager, database)) {
            const ops = [self, self.startsWith('dbo.') ? self.slice(4) : null].flatMap(key => (key && entry.ops[key]) || []);
            if (ops.length === 0 && !entry.dependencies.some(dep => dep.toLowerCase() === self)) continue;
            referencedBy.push({ referencing_object: name, referencing_object_type: 'DDL trigger', dependency_type: 'REFERENCE', ddl: true, ...(ops.length ? { operations: [...new Set(ops)] } : {}) });
        }
    }

    // What Service Broker links, and the server does not say: who sends a message to a queue, and
    // the procedure that queue starts.
    async _addMessages(database, index, objectData, dependsOn, referencedBy) {
        const broker = await readBroker(this._connectionManager, database);
        const lower = name => String(name || '').replace(/[\[\]]/g, '').toLowerCase();
        for (const item of dependsOn) if (item.referenced_object_type === 'Object' && broker.queues.has(lower(item.referenced_object))) item.referenced_object_type = 'Queue';
        const self = lower(objectData.qualifiedName);
        const byName = new Map(Object.entries(index.objects).map(([key, value]) => [key.toLowerCase(), value]));
        for (const route of broker.routes[self] || []) {
            const entry = (name, type, operation, more) => {
                const parsed = DependencyService.parseDependencyName(name);
                return {
                    referenced_object: name, referenced_object_type: type, dependency_type: 'REFERENCE', operations: [operation],
                    is_selected: 0, is_updated: 0, is_insert_all: 0, is_delete: 0, is_external: false, external_database: null,
                    schema_name: parsed.schema || 'dbo', object_name: parsed.object, ...more
                };
            };
            dependsOn.push(entry(route.queue, 'Queue', 'SEND'));
            if (!route.procedure) continue;
            const known = byName.get(lower(route.procedure));
            dependsOn.push(entry(known ? known.qualifiedName : route.procedure, this._getTypeFromCode(known && known.type), 'ACTIVATES', { via_queue: route.queue }));
        }
        for (const [module, routes] of Object.entries(broker.routes)) {
            const route = routes.find(item => lower(item.procedure) === self);
            const sender = route && byName.get(module);
            if (sender) referencedBy.push({ referencing_object: sender.name, referencing_object_type: this._getTypeFromCode(sender.type), dependency_type: 'REFERENCE', operations: ['SEND'], via_queue: route.queue });
        }
    }

    // The object a dependency stands for when it is a synonym, else null.
    _behindSynonym(dep, synonyms, database) {
        if (synonyms.size === 0) return null;
        const clean = String(dep || '').replace(/[\[\]]/g, '');
        return synonyms.get(DependencyService._withoutDatabasePrefix(clean, database).toLowerCase()) || null;
    }

    // What a module does to a table when its code cannot be read: the server only knows the writes.
    static _operationsFromServer(object, names) {
        const writes = new Set(object.unreadable ? object.tableWrites || [] : []);
        return [names.some(name => writes.has(name.replace(/[\[\]]/g, '').toLowerCase())) ? 'WRITE' : 'REFERENCE'];
    }

    // The objects of the database whose references the server could not
    // resolve AT ALL: the module is encrypted, or its database cannot be
    // read. Their dependencies are the parser's best effort (see
    // IndexService._analyzeOneObject), so they can be missing from the
    // lists - the UI says so rather than leaving a silent hole, and names
    // them: "9 objects" is not something the user can act on.
    // approximate: the tables came from the parser; otherwise nothing is known.
    _listIncomplete(index) {
        if (!index?.objects) return [];
        const list = [];
        for (const [key, obj] of Object.entries(index.objects)) {
            if (!obj.dependenciesIncomplete && !obj.dependenciesApproximate) continue;
            list.push({
                name: obj.qualifiedName || key,
                type: this._getTypeFromCode(obj.type),
                approximate: !!obj.dependenciesApproximate
            });
        }
        return list.sort((a, b) => a.name.localeCompare(b.name));
    }

    // The references the server could not resolve, told apart - they are not
    // the same problem:
    //   - a reference to an object of THIS database that the server cannot
    //     find: the table it names is really gone (it was dropped, or it was
    //     never created). That is a hole in THIS database.
    //   - a reference to another database: a temporary table that only exists
    //     while the module runs, or an object of a database that is not on
    //     this server. The object of this database is perfectly fine - its
    //     reference to the other database simply cannot be resolved here.
    // The two are counted apart, so a database whose procedures call into
    // tempdb is not reported as a database full of broken references.
    _listUnresolved(index) {
        const local = [];
        const external = [];
        if (!index?.objects) return { local, external };
        for (const [key, obj] of Object.entries(index.objects)) {
            const refs = obj.unresolvedRefs || [];
            if (refs.length === 0) continue;
            const base = { name: obj.qualifiedName || key, type: this._getTypeFromCode(obj.type) };
            const localRefs = refs.filter(ref => ref.local).map(ref => ref.name);
            const externalRefs = refs.filter(ref => !ref.local).map(ref => ref.name);
            // The databases these references point at: the index of one of
            // them is what resolves them.
            const externalDatabases = [...new Set(refs.filter(ref => !ref.local && ref.database).map(ref => ref.database))];
            if (localRefs.length > 0) local.push({ ...base, references: localRefs });
            if (externalRefs.length > 0) external.push({ ...base, references: externalRefs, databases: externalDatabases });
        }
        const sort = list => list.sort((a, b) => a.name.localeCompare(b.name));
        return { local: sort(local), external: sort(external) };
    }

    // What the index knows about the references the server could not resolve,
    // and about the other databases this one points at. A report about the
    // DATABASE belongs in the Index window - in the details of every object
    // it would be repeated on every one of them, for nothing.
    //
    // The other databases are the point of the report: the references to them
    // cannot be resolved here, and the index of one of them is what resolves
    // them. The user is told which ones are missing it, and offered to build
    // it.
    async getIndexReport(database) {
        const empty = { incomplete: [], unresolved: [], unbound: [], externalDatabases: [] };
        if (!this._indexService) return empty;
        let index = null;
        try {
            index = await this._indexService.peekIndex(database);
        } catch (error) {
            console.warn(`[DependencyService] Could not read the index of ${database}: ${error.message}`);
            return empty;
        }
        if (!index || !index.objects) return empty;

        // The objects whose references the server could not resolve AT ALL:
        // the module is encrypted, or the database it reads cannot be read.
        // Their references are the parser's best effort - nothing more is
        // known of them.
        const incomplete = this._listIncomplete(index).map(entry => ({
            name: entry.name,
            type: entry.type,
            approximate: entry.approximate
        }));

        // The references the server could not bind, and that name nothing in
        // this database. They are named, because "3 objects" is not something
        // the user can act on. Two cases, told apart: a reference named with
        // its schema, that no object of the database carries, is a hole in
        // this database; a reference the server could not name a schema for
        // is only "could not bind" - the object may be in another schema.
        const missing = [];
        const unbound = [];
        for (const entry of this._listUnresolved(index).local) {
            const named = entry.references.filter(ref => ref.includes('.'));
            const unnamed = entry.references.filter(ref => !ref.includes('.'));
            if (named.length) missing.push({ name: entry.name, type: entry.type, references: named });
            if (unnamed.length) unbound.push({ name: entry.name, type: entry.type, references: unnamed });
        }

        // The other databases this one points at: their references are
        // resolved in their own index.
        const byDatabase = new Map();
        const pointAt = (other, objectName) => {
            const key = other.toLowerCase();
            if (!byDatabase.has(key)) byDatabase.set(key, { database: other, objects: new Set() });
            byDatabase.get(key).objects.add(objectName);
        };
        for (const [key, obj] of Object.entries(index.objects)) {
            const name = obj.qualifiedName || key;
            for (const dep of obj.dependencies || []) {
                const parsed = DependencyService.parseDependencyName(dep);
                if (!parsed.database) continue;
                if (parsed.database.toLowerCase() === String(database || '').toLowerCase()) continue;
                pointAt(parsed.database, name);
            }
            for (const ref of obj.unresolvedRefs || []) {
                if (!ref.database || ref.local) continue;
                pointAt(ref.database, name);
            }
        }

        // The databases of the server: the index of one of them can be built,
        // the index of a database that is not on the server cannot.
        let onServer = null;
        if (this._databaseService) {
            try {
                const names = await this._databaseService.getDatabases();
                onServer = new Set((names || []).map(name => String(name).toLowerCase()));
            } catch (error) {
                console.warn(`[DependencyService] Could not read the databases of the server: ${error.message}`);
            }
        }

        const externalDatabases = [];
        for (const entry of byDatabase.values()) {
            let indexBuilt = false;
            try {
                indexBuilt = !!(await this._indexService.peekIndex(entry.database));
            } catch {
                indexBuilt = false;
            }
            externalDatabases.push({
                database: entry.database,
                objects: [...entry.objects].sort((a, b) => a.localeCompare(b)),
                onServer: onServer ? onServer.has(entry.database.toLowerCase()) : null,
                indexBuilt
            });
        }
        externalDatabases.sort((a, b) => a.database.localeCompare(b.database));

        return {
            incomplete,
            unresolved: missing,
            unbound,
            externalDatabases
        };
    }

    // Whether a dependency of an object is the selected one. A dependency
    // qualified by ANOTHER database refers to that database's object, not to
    // this one - even when both carry the same name.
    _isDependencyOf(dep, cleanName, objectName, bareTarget, database) {
        const clean = dep.replace(/[\[\]]/g, '');
        const cleanLower = clean.toLowerCase();
        if (DependencyService.externalTarget(clean, database)) return false;
        if (clean === cleanName || cleanLower === cleanName.toLowerCase() ||
            dep === objectName || dep === cleanName ||
            (bareTarget !== null && cleanLower.split('.').pop() === bareTarget)) return true;
        // The source may name the database it belongs to ('MyDb.dbo.Orders'):
        // the object is the local one, the prefix is dropped. The "depends on"
        // side already reads it that way (see parseDependencyName), the
        // "referenced by" side did not - and the object was missing from the
        // list for as long as the source qualified the database.
        const local = DependencyService._withoutDatabasePrefix(clean, database);
        return local !== clean && local.toLowerCase() === cleanName.toLowerCase();
    }

    // The name of a dependency without the prefix of the database being
    // browsed: 'MyDb.dbo.Orders' -> 'dbo.Orders'. The name is left alone when
    // it names another database, or when it carries no database prefix.
    static _withoutDatabasePrefix(name, currentDatabase) {
        const parsed = DependencyService.parseDependencyName(name);
        if (!parsed.database) return name;
        if (parsed.database.toLowerCase() !== (currentDatabase || '').toLowerCase()) return name;
        return `${parsed.schema || 'dbo'}.${parsed.object}`;
    }

    /**
     * Attaches to each referencing object the operations it performs on the
     * selected object (SELECT, INSERT, UPDATE, DELETE, MERGE).
     *
     * The "depends on" side reads those operations from the definition of the
     * selected object; the "referenced by" side has to read them from the
     * definition of each referencing object - without that, a procedure that
     * SELECTs the table and one that UPDATEs it look exactly the same, and
     * the table says nothing but "REFERENCE".
     *
     * Best-effort: an object whose definition cannot be read (encrypted) or
     * parsed keeps the plain "REFERENCE".
     */
    async _attachReferencingOperations(database, referers) {
        if (!referers || referers.length === 0) return;
        if (!this._sqlParser.isEnabled() || !this._connectionManager) return;

        // Only the objects that have a definition to parse: a table has none.
        const codeReferers = referers.filter(r => CODE_TYPES.includes(r.object.type) && r.object.objectId);
        if (codeReferers.length === 0) return;

        // The objects already parsed, and unchanged since, are not read nor
        // parsed again: the definitions are fetched for the others only.
        const analysisOf = new Map();
        const pending = [];
        for (const referer of codeReferers) {
            const cached = this._cachedOperations(database, referer.object);
            if (cached) analysisOf.set(referer, cached.ops);
            else pending.push(referer);
        }

        if (pending.length > 0) {
            let definitions;
            try {
                definitions = await this._fetchDefinitions(database, pending.map(r => r.object.objectId));
            } catch (error) {
                console.warn(`[DependencyService] Failed to fetch the definitions of the referencing objects: ${error.message}`);
                definitions = null;
            }

            const sources = definitions ? pending.filter(r => definitions.has(r.object.objectId)) : [];
            if (sources.length > 0) {
                const analyses = await this._analyzeOperations(sources.map(r => definitions.get(r.object.objectId)));
                sources.forEach((referer, index) => {
                    this._rememberOperations(database, referer.object, analyses[index]);
                    analysisOf.set(referer, analyses[index]);
                });
            }
        }

        for (const referer of codeReferers) {
            if (!analysisOf.has(referer)) continue;
            const operations = DependencyService._operationsOn(analysisOf.get(referer), referer.matched);
            if (operations.length === 0) continue;
            referer.entry.operations = operations;
            referer.entry.is_selected = operations.includes('SELECT') || operations.includes('MERGE') ? 1 : 0;
            referer.entry.is_updated = operations.includes('UPDATE') || operations.includes('MERGE') ? 1 : 0;
            referer.entry.is_insert_all = operations.includes('INSERT') || operations.includes('MERGE') ? 1 : 0;
            referer.entry.is_delete = operations.includes('DELETE') || operations.includes('MERGE') ? 1 : 0;
        }
    }

    // The key of an object in the cache of the parses: the server, the
    // database and the id of the object, so that two servers (or two
    // databases) never share an entry.
    _operationsKey(database, object) {
        const server = this._connectionManager && typeof this._connectionManager.getServerName === 'function'
            ? this._connectionManager.getServerName() : '';
        return `${String(server).toLowerCase()}\u0000${String(database).toLowerCase()}\u0000${object.objectId}`;
    }

    // What distinguishes the object that was parsed from another one that took
    // its id (dropped and created again) or from the same one, altered.
    static _operationsStamp(object) {
        return `${object.createDate || ''}|${object.modifyDate || ''}|${object.checksum || ''}`;
    }

    // The parse of an object, when it was kept and the object has not changed
    // since. An entry that carries no date is never served from the cache:
    // nothing says it is still the same object.
    _cachedOperations(database, object) {
        if (!object.modifyDate) return null;
        const hit = this._operationsCache.get(this._operationsKey(database, object));
        return hit && hit.stamp === DependencyService._operationsStamp(object) ? hit : null;
    }

    _rememberOperations(database, object, ops) {
        if (!object.modifyDate) return;
        // Bounded: a database of a hundred thousand modules must not keep
        // every parse for the whole session.
        if (this._operationsCache.size >= DependencyService.OPERATIONS_CACHE_LIMIT) this._operationsCache.clear();
        this._operationsCache.set(this._operationsKey(database, object), { stamp: DependencyService._operationsStamp(object), ops });
    }

    // The operations of a parse on the tables named by the dependencies. The
    // parser qualifies its keys (schema.table) when the source SQL gives the
    // schema, and knows only the bare name when the source leaves the schema
    // implicit - so the full name is matched first, and the last segment
    // after, the same tradeoff the "depends on" side makes.
    static _operationsOn(opsMap, dependencyNames) {
        if (!opsMap) return [];
        const found = new Set();
        for (const name of dependencyNames || []) {
            const key = (name || '').replace(/[\[\]]/g, '').toLowerCase();
            const ops = opsMap[key] || opsMap[key.split('.').pop()] || [];
            for (const op of ops) found.add(op);
        }
        const ordered = OPERATION_ORDER.filter(op => found.has(op));
        for (const op of found) if (!ordered.includes(op)) ordered.push(op);
        return ordered;
    }

    // The definitions of several objects of ONE database, in a single round
    // trip: the referencing objects of a table are parsed all at once.
    async _fetchDefinitions(database, objectIds) {
        const definitions = new Map();
        const ids = [...new Set(objectIds)].filter(id => Number.isInteger(id) && id > 0);
        if (ids.length === 0) return definitions;
        // The ids come from the index: they are integers of this database.
        const result = await this._connectionManager.executeQueryInDatabase(database,
            `SELECT object_id, definition FROM sys.sql_modules WHERE object_id IN (${ids.join(',')});`);
        for (const row of result.recordset || []) {
            if (row.definition) definitions.set(row.object_id, row.definition);
        }
        return definitions;
    }

    // The DML operations of each definition, parsed where it costs the least:
    // the worker pool of the index service when there is one (the extension
    // host stays free), in-process otherwise.
    async _analyzeOperations(definitions) {
        if (!definitions || definitions.length === 0) return [];
        const pool = this._indexService && typeof this._indexService.analyzeOperations === 'function'
            ? this._indexService
            : null;
        if (pool) {
            try {
                const results = await pool.analyzeOperations(definitions);
                if (Array.isArray(results) && results.length === definitions.length) return results;
            } catch (error) {
                console.warn(`[DependencyService] Operations analysis failed: ${error.message}`);
            }
        }
        return definitions.map(definition => this._sqlParser.analyzeOperations(definition));
    }

    /**
     * Resolves the real type of the dependencies that live in ANOTHER database.
     * The index of that database answers first - it knows its own objects and
     * costs nothing on the server - and the server is asked only for what the
     * index does not know. One query per target database, whatever the number
     * of objects: the Explorer index only covers the database being browsed,
     * so the type of a cross-database object is unknown until it is asked for
     * in its own home.
     *
     * Best-effort: an unreadable database (permissions, offline) leaves the
     * generic "Object" type - the dependency stays clickable. On the other
     * hand, if the database can be read and the object is not in it, the
     * prefix was a false positive (a local schema named like a database):
     * the dependency becomes local again.
     */
    async _resolveExternalTypes(entries) {
        const externals = (entries || []).filter(e => e.is_external && e.external_database);
        if (externals.length === 0) return;

        const byDatabase = new Map();
        for (const entry of externals) {
            const key = entry.external_database.toLowerCase();
            if (!byDatabase.has(key)) {
                byDatabase.set(key, { database: entry.external_database, names: new Set() });
            }
            byDatabase.get(key).names.add(`${entry.schema_name}.${entry.object_name}`.toLowerCase());
        }

        for (const { database, names } of byDatabase.values()) {
            const wanted = [...names];
            // The index of that database, when it is built on this computer: it
            // knows the type of its own objects, and reading it costs nothing
            // on the server - and it works even when the database itself
            // cannot be read anymore.
            const fromIndex = await this._typesFromIndex(database, wanted);
            const types = { ...(fromIndex || {}) };
            const known = new Set(Object.keys(types));
            const missing = wanted.filter(name => !known.has(name.toLowerCase()));
            // The objects the index does not know (an index older than the
            // object): asked to the server, as before.
            let liveAnswered = false;
            if (missing.length > 0 && this._databaseService) {
                try {
                    const live = await this._databaseService.getObjectTypes(database, missing);
                    liveAnswered = true;
                    for (const [key, type] of Object.entries(live || {})) types[key] = type;
                } catch (error) {
                    console.warn(`[DependencyService] Failed to resolve object types in ${database}:`, error.message);
                }
            }
            for (const entry of externals) {
                if (entry.external_database.toLowerCase() !== database.toLowerCase()) continue;
                const key = `${entry.schema_name}.${entry.object_name}`.toLowerCase();
                if (types[key]) {
                    entry.referenced_object_type = types[key];
                } else if (liveAnswered) {
                    // The database was read and the object is not in it: the
                    // database prefix was a false positive, the object is local.
                    entry.is_external = false;
                    entry.external_database = null;
                }
                // Otherwise the database could not be read: keep "Object", the
                // link stays valid.
            }
        }
    }

    // The types of the objects of another database, read from its index when
    // it is built: { 'schema.name': 'Table' }. null when there is no index
    // for it, or when it knows none of the objects asked for.
    async _typesFromIndex(database, names) {
        if (!this._indexService || typeof this._indexService.peekIndex !== 'function') return null;
        let index = null;
        try {
            index = await this._indexService.peekIndex(database);
        } catch (error) {
            console.warn(`[DependencyService] Could not read the index of ${database}:`, error.message);
            return null;
        }
        if (!index || !index.objects) return null;
        const wanted = new Set((names || []).map(name => String(name).toLowerCase()));
        const types = {};
        for (const entry of Object.values(index.objects)) {
            const key = `${entry.schema}.${entry.name}`.toLowerCase();
            if (!wanted.has(key)) continue;
            types[key] = this._getTypeFromCode(entry.type);
        }
        return Object.keys(types).length > 0 ? types : null;
    }

    /**
     * Fetches the SQL definition of the object and extracts the operations
     * per table.
     */
    async _getOperationsFromSql(database, objectName, objectType) {
        try {
            // Tables have no useful "definition" for the parsing - SELECT,
            // INSERT, UPDATE and DELETE are all possible.
            if (objectType === 'U') return null;

            // The schema and the name must be quoted separately, otherwise
            // QUOTENAME() on the full name produces a single identifier with a
            // literal dot (e.g. [schema.object]) that OBJECT_ID can never
            // resolve.
            const { schema, objectName: namePart } = parseObjectName(objectName);
            const result = await this._connectionManager.executeQueryInDatabase(database, `
                SELECT OBJECT_DEFINITION(OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@objectName))) AS definition;
            `, { schema, objectName: namePart });

            const definition = result.recordset?.[0]?.definition;
            if (!definition) return null;

            return this._sqlParser.analyzeOperations(definition);
        } catch (err) {
            console.warn(`[DependencyService] Failed to fetch SQL definition for ${objectName}: ${err.message}`);
            return null;
        }
    }

    async getDependencyTree(database, objectName, maxDepth = 3) {
        try {
            if (!this._indexService) return { name: objectName, dependencies: [] };

            const index = await this._indexService.peekIndex(database);
            if (!index || !index.objects) return { name: objectName, dependencies: [] };

            const visited = new Set();
            const synonyms = await this._synonyms(database);
            const broker = await readBroker(this._connectionManager, database);

            // The index is keyed by the canonical name ('dbo.Orders'), but the
            // names the server reports are the ones the source wrote
            // ('DBO.orders'), and they may carry the database in front
            // ('MyDb.dbo.Orders'): the object of a node is looked up without
            // the case and without the prefix of the database being browsed,
            // so that a node is not a leaf only because of the way it is
            // spelled.
            const canonicalByLower = new Map(Object.keys(index.objects).map(key => [key.toLowerCase(), key]));
            const resolve = (name) => {
                const clean = (name || '').replace(/[\[\]]/g, '');
                if (!clean) return null;
                const local = DependencyService._withoutDatabasePrefix(clean, database);
                for (const candidate of [local, clean]) {
                    if (index.objects[candidate]) return candidate;
                    const hit = canonicalByLower.get(candidate.toLowerCase());
                    if (hit) return hit;
                }
                return null;
            };

            const buildTree = (objName, level) => {
                // A node living in another database is flagged so the UI can
                // turn it into a link (the tree carries no type information) -
                // also when the index holds nothing about it, which is the rule
                // for an object of another database.
                const target = DependencyService.externalTarget(objName, database);
                const external = target ? { database: target.database, schema: target.schema, object: target.object } : null;
                if (level >= maxDepth || visited.has(objName)) return { name: objName, dependencies: [], external };
                visited.add(objName);

                const key = resolve(objName);
                const data = key ? index.objects[key] : null;
                // The name the server reports is not always the name the index
                // uses ('DBO.orders' vs 'dbo.Orders'): the node then takes the
                // name of the index, so that its label and the object it opens
                // are names the index really knows.
                const name = key && key.toLowerCase() === objName.replace(/[\[\]]/g, '').toLowerCase() ? key : objName;
                if (!data?.dependencies) { visited.delete(objName); return { name, dependencies: [], external }; }

                const children = data.dependencies.map(dep => buildTree(this._behindSynonym(dep, synonyms, database) || dep, level + 1));
                // The procedure that a message starts, through its queue.
                for (const route of broker.routes[String(key).toLowerCase()] || []) if (route.procedure) children.push(buildTree(route.procedure, level + 1));
                visited.delete(objName);
                return { name, dependencies: children, external };
            };

            return buildTree(objectName, 0);
        } catch (error) {
            console.error('Tree error:', error);
            return { name: objectName, dependencies: [] };
        }
    }

    async getImpactAnalysis(database, objectName) {
        const deps = await this.getDependencies(database, objectName);
        return deps.referencedBy || [];
    }

    _getTypeFromCode(typeCode) {
        const types = { 'U': 'Table', 'V': 'View', 'P': 'Procedure', 'FN': 'Function', 'IF': 'Function', 'TF': 'Function', 'TR': 'Trigger' };
        return types[(typeCode || '').trim()] || 'Object';
    }

    dispose() {}
}

module.exports = DependencyService;
