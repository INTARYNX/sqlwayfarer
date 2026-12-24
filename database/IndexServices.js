'use strict';

const fs = require('fs').promises;
const debug = require('./debugLog');
const { synonymsOrNone } = require('./synonyms');
const { readDdlTriggers } = require('./ddlTriggers');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const ParserWorkerPool = require('./ParserWorkerPool');
const { IndexBuildStats, addRun } = require('./IndexStats');
const { stripCommentsAndStrings } = require('./QueryRiskAnalyzer');

// Bumped when the index entry shape changes (2 = columnRefs for column lineage,
// 3 = possibleRefs from the dynamic-SQL name scan, 4 = tableWrites for the
// table-level writes, 5 = parseErrors for the incomplete analyses, 6 = no false
// ambiguous dependencies, 7 = checksums from the ISO date, not the text a Date
// has in the local time zone, 8 = tableWriteOps: the kind of each table write, 9 = a user-defined type is not a
// dependency, 10 = TRUNCATE TABLE among the table writes, 11 = the statements written as a
// literal in EXEC are analyzed, 12 = tableWriteConditional: the tables written only in a CATCH
// or in a branch picked by UPDATE() / inserted / deleted, and the statements held by a variable
// that is given a literal once, 13 = unresolvedRefs: the references the server could not
// bind, told apart from the dependencies, 14 = `unreadable` for the encrypted modules, `conditionalCalls`, `dynamicUnread`, a CTE that
// ends with its statement, and the columns written by a method: .modify(), .WRITE(),
// 15 = a procedure called without its schema is a dependency, EXEC @proc is `dynamicUnread`, an alias
// followed by a hint and a write through a function with its arguments are read).
// Bumping it invalidates every cached index on every user's machine, so it
// is only for a change the next versions CANNOT read: a field that is
// simply absent is read as empty, and does not need a new format.
const INDEX_FORMAT_VERSION = 15;

// The formats this version can READ. A format is added here when the entries
// it writes stay readable by the next ones - a field that is simply absent
// is read as empty. Throwing a cached index away forces every user to
// rebuild it, on every database, for nothing: a format that only adds a
// field does not need that.
const SUPPORTED_INDEX_VERSIONS = [15, 14, 13, 12];

// Before this one, the code of some modules was not read well enough: the index is still used, and
// the next update analyzes its modules again.
const LAST_ANALYSIS_VERSION = 15;

// Counts the temporary files written in this process, so that two writes
// that run at the same time - two builds of the same database, or a build
// and the statistics it records - never write the same temporary file and
// rename it over each other.
let temporaryCounter = 0;

// The name of the temporary file of an atomic write. The pid and the counter
// are part of it: two extensions running at the same time, or two writes of
// the same file in one extension, must not fight over the same name.
function temporaryPath(file) {
    temporaryCounter += 1;
    return `${file}.tmp-${process.pid}-${temporaryCounter}`;
}

// Renames a temporary file over its target. On Windows, a rename onto a file
// that another rename is replacing at that very moment fails with EPERM (or
// EBUSY / EACCES) for a few milliseconds: it is tried again, and the error
// of the last attempt is the one that is thrown.
const RENAME_BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_ATTEMPTS = 6;

async function renameOver(from, to) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fs.rename(from, to);
        } catch (error) {
            if (attempt >= RENAME_ATTEMPTS || !RENAME_BUSY_CODES.has(error.code)) throw error;
            await new Promise(resolve => setTimeout(resolve, 15 * attempt));
        }
    }
}

class IndexService {
    // How many objects' dependency queries run concurrently during a build.
    // mssql's default pool allows up to 10 simultaneous requests; this leaves
    // some headroom for a query the user runs in the Query tab at the same time.
    static CONCURRENT_BATCH_SIZE = 8;

    constructor(connectionManager, databaseService, options = {}) {
        this._connectionManager = connectionManager;
        this._databaseService = databaseService;
        this._parserPool = new ParserWorkerPool();
        // The extension passes its globalStorageUri folder: VS Code removes it
        // when the extension is uninstalled. The home-directory fallback keeps
        // the standalone tools and the tests working outside VS Code.
        this._indexDir = options.indexDir || path.join(os.homedir(), '.vscode', 'sqlwayfarer', 'indexes');
        // sqlwayfarer.index.persist: when off, the index lives in memory for
        // the current session only - nothing is read from or written to disk.
        this._isPersistEnabled = options.isPersistEnabled || (() => true);
        this._memoryIndexes = new Map();
        // (server, database) -> { promise, forced, cancelRequested, subscribers: Set<fn>, lastReportedPct, server }
        // One entry per database currently building/loading, instead of single
        // shared fields - two databases can be indexed concurrently (switching
        // database mid-build must not corrupt progress/cancel for the other one),
        // and a second caller for the SAME database joins the existing entry
        // instead of racing a duplicate build. The server is part of the key,
        // like in the path of the cache file: two servers can hold a database
        // of the same name, and the build of one must never be joined, read or
        // cancelled as the build of the other.
        this._builds = new Map();
        // index file -> { mtime, index }: the parsed index peekIndex last read.
        this._peeked = new Map();
        // connection pool -> database -> whose index this account reads (see _accountScope).
        this._scopes = new WeakMap();
    }

    _persistEnabled() {
        try { return this._isPersistEnabled() !== false; } catch { return true; }
    }

    // The key of a build in the registry: the server AND the database.
    _buildKey(server, database) {
        return String(server || '').toLowerCase() + '\u0000' + String(database || '');
    }

    // The build of a database on a server, or null when there is none. The
    // registry is keyed by (server, database), so the build of another server
    // is never returned: the Explorer of one server must not show the objects
    // of another one, and a cancel must not stop the build of another server.
    _getBuild(database, server) {
        const owner = String(server || this._getCurrentServerName() || '').toLowerCase();
        const keyed = this._builds.get(this._buildKey(owner, database));
        if (keyed) return keyed;
        // An entry put in the map under the plain name of the database (the
        // way a test registers a build it drives itself) belongs to the server
        // it carries.
        const plain = this._builds.get(database);
        if (!plain) return null;
        const plainServer = plain.server ? String(plain.server).toLowerCase() : owner;
        return plainServer === owner ? plain : null;
    }

    // Ask the running indexing loop for this database to stop at the next
    // per-object checkpoint. Targeted - cancelling one database's build must
    // not affect another database indexing concurrently.
    requestCancel(database) {
        const build = this._getBuild(database);
        if (build) build.cancelRequested = true;
    }

    // Cancel every in-flight build, used when the panel itself is closing.
    requestCancelAll() {
        for (const build of this._builds.values()) build.cancelRequested = true;
    }

    isBuildInProgress(database) {
        return !!this._getBuild(database);
    }

    // Throttled: only posts when the integer percentage actually changes.
    // Fans out to every subscriber for this database - a getIndex call that
    // joins an in-flight forceReindex (or vice versa) has its own callback
    // alongside the original caller's, both need to see progress.
    _reportProgress(database, current, total, message, server) {
        const build = this._getBuild(database, server);
        if (!build || build.subscribers.size === 0) return;
        const progress = total === 0 ? 100 : Math.round((current / total) * 100);
        if (progress === build.lastReportedPct && current !== total) return;
        build.lastReportedPct = progress;
        for (const callback of build.subscribers) {
            try {
                callback({ progress, current, total, message });
            } catch (error) {
                console.warn('Progress callback failed:', error.message);
            }
        }
    }

    // The index as it is cached on this computer, WITHOUT ever building or
    // updating it (null when there is none): the dependency tree, column usage,
    // dictionary, write footprint... all read the index through here. Building
    // reads every definition of the database - it only happens when the user
    // asks for it (getIndex / forceReindex), never as a side effect of looking
    // at something. A build the user started is awaited, not duplicated.
    // The index may be out of date; getIndexStatus says so.
    async peekIndex(database) {
        const building = this._getBuild(database);
        if (building) {
            try { return await building.promise; } catch { return null; }
        }
        if (!this._persistEnabled()) {
            const server = this._getCurrentServerName();
            return this._memoryIndexes.get(this._memoryKey(server, database, await this._accountScope(database))) || null;
        }
        const indexFile = await this._indexFileToRead(database);
        let mtime;
        try { mtime = (await fs.stat(indexFile)).mtimeMs; } catch { return null; }
        const cached = this._peeked.get(indexFile);
        if (cached && cached.mtime === mtime) return cached.index;
        const index = await this._loadIndex(indexFile, { database, server: this._getCurrentServerName() });
        if (index) this._peeked.set(indexFile, { mtime, index });
        else this._peeked.delete(indexFile);
        return index;
    }

    // peekIndex for the features that cannot work without an index (write
    // footprint, query graph): a clear error instead of a silent build.
    async requireIndex(database) {
        const index = await this.peekIndex(database);
        if (!index) {
            const error = new Error('This needs the dependency index of the database, which has not been built. Open the Explorer and choose "Build index" first.');
            error.code = 'INDEX_NOT_BUILT';
            throw error;
        }
        return index;
    }

    // Where the index of a database stands, for the Explorer notice:
    //   building - a build is running
    //   none     - nothing cached (or in an older format)
    //   stale    - cached, but the schema changed since (modify_date checksum)
    //   ready    - cached and current
    // Only reads: one lightweight sys.objects query, no definition is analyzed.
    async getIndexStatus(database) {
        if (this._getBuild(database)) return { state: 'building' };
        const index = await this.peekIndex(database);
        if (!index) return { state: 'none' };
        let stale = false;
        let changes = null;
        try {
            const live = await this._getLiveObjects(database);
            const outdated = IndexService._analyzedBefore(index);
            const anyOutdated = Object.values(index.objects || {}).some(outdated);
            stale = anyOutdated || index.schemaChecksum !== this._checksumFromObjects(live);
            if (stale) {
                // The date is the first control (free). It moves for reasons that leave the
                // text alone, so a module whose date moved is confirmed by its text.
                const confirmed = await this._confirmUnchanged(database, index.objects || {}, live);
                stale = anyOutdated || this._hasChanges(index.objects || {}, live, confirmed);
                if (stale) changes = this.diffAgainstSchema(index.objects || {}, live, confirmed, outdated);
            }
        } catch (error) {
            console.warn('Could not compare the index with the schema:', error.message);
        }
        const status = {
            state: stale ? 'stale' : 'ready',
            builtAt: index.lastIncrementalUpdate || index.lastFullIndex || null,
            totalObjects: index.totalObjects || 0
        };
        if (changes) status.changes = changes;
        return status;
    }

    // Which objects an update would re-analyze, by comparing the cached entries
    // with the live objects (the same rule _updateIndexIncrementally applies):
    // { modified: [qualifiedName], added: [...], removed: [...] }, sorted.
    // An entry whose last analysis was incomplete counts as modified.
    diffAgainstSchema(cachedObjects, liveObjects, confirmed = new Set(), outdated = () => false) {
        const modified = [];
        const added = [];
        const seen = new Set();
        // The objects that exist now: a reference the server could not bind
        // may have become bindable since the last build.
        const exists = this._liveNameLookup(liveObjects);
        for (const obj of liveObjects) {
            const key = this._removeBrackets(obj.qualified_name);
            seen.add(key);
            const cached = cachedObjects[key];
            if (!cached) added.push(key);
            else if ((cached.checksum !== this._entryChecksum(obj) && !confirmed.has(key))
                || cached.dependenciesIncomplete || outdated(cached)
                || this._hasResolvableRef(cached, exists)) modified.push(key);
        }
        const removed = Object.keys(cachedObjects).filter(key => !seen.has(key));
        const sort = list => list.sort((a, b) => a.localeCompare(b));
        return { modified: sort(modified), added: sort(added), removed: sort(removed) };
    }

    // Whether something other than a confirmed date differs between the cache and the schema.
    _hasChanges(cachedObjects, liveObjects, confirmed) {
        const seen = new Set();
        for (const obj of liveObjects) {
            const key = this._removeBrackets(obj.qualified_name);
            seen.add(key);
            const cached = cachedObjects[key];
            if (!cached || (cached.checksum !== this._entryChecksum(obj) && !confirmed.has(key))) return true;
        }
        return Object.keys(cachedObjects).some(key => !seen.has(key));
    }

    // The keys of the modules whose modify_date moved while their text is the one
    // that was analyzed: the second control, run only for those (the text of a few
    // modules is read, not the whole schema). A module the cache holds no hash of
    // (an older index), an encrypted one, or a failed read is not confirmed: it
    // counts as modified, as it did before the hash existed.
    async _confirmUnchanged(database, cachedObjects, liveObjects) {
        const confirmed = new Set();
        const candidates = [];
        for (const obj of liveObjects) {
            const key = this._removeBrackets(obj.qualified_name);
            const cached = cachedObjects[key];
            if (!cached || obj.type === 'U' || !cached.definitionHash || cached.dependenciesIncomplete) continue;
            if (cached.checksum !== this._entryChecksum(obj) && Number.isInteger(obj.object_id)) candidates.push({ key, obj, hash: cached.definitionHash });
        }
        const BATCH = 200;
        try {
            for (let i = 0; i < candidates.length; i += BATCH) {
                const batch = candidates.slice(i, i + BATCH);
                const result = await this._connectionManager.executeQueryInDatabase(database,
                    `SELECT object_id, definition FROM sys.sql_modules WHERE object_id IN (${batch.map(c => c.obj.object_id).join(',')})`);
                const live = new Map();
                for (const row of result.recordset || []) if (row.definition) live.set(row.object_id, IndexService._hash(row.definition));
                for (const c of batch) if (live.get(c.obj.object_id) === c.hash) confirmed.add(c.key);
            }
        } catch (error) {
            console.warn('Could not confirm the modified modules by their text:', error.message);
            return new Set();
        }
        return confirmed;
    }

    static _hash(text) {
        return crypto.createHash('md5').update(text).digest('hex');
    }

    // Whether a database named in a reference is the database being analyzed:
    // a reference to another one (a temporary table, a database that is not on
    // this server) says nothing about the objects of THIS database.
    static _isSameDatabase(referenceDatabase, currentDatabase) {
        if (!referenceDatabase) return true;
        return String(referenceDatabase).toLowerCase() === String(currentDatabase || '').toLowerCase();
    }

    // The name of a reference the server could not resolve, when it could not
    // be built: the schema of a table written without one is unknown to the
    // server too, so the name of the table is all it says.
    static _unresolvedName(row) {
        const entity = row.dependency_entity || '';
        if (!entity) return null;
        return row.dependency_schema ? `${row.dependency_schema}.${entity}` : entity;
    }

    // The name of an object of THIS database: the prefix of the database
    // being browsed is dropped - 'MyDb.dbo.Orders' is the local 'dbo.Orders'.
    // A prefix that names another database is kept: that object is not in
    // this index.
    static _localName(name, currentDatabase) {
        const parts = String(name || '').split('.');
        if (parts.length < 3) return name;
        if (String(parts[0]).toLowerCase() !== String(currentDatabase || '').toLowerCase()) return name;
        return parts.slice(1).join('.');
    }

    // Whether a reference the server could not bind is the pseudo-table of a
    // trigger: 'inserted' and 'deleted' are reported as unresolved objects
    // - sometimes without a schema, sometimes with one - and they are not
    // objects at all. The last segment of the name is what tells them apart.
    static _isPseudoTable(row) {
        const entity = String(row.dependency_entity || '').toLowerCase();
        return entity === 'inserted' || entity === 'deleted';
    }

    // The object of THIS database a QUALIFIED name points at, when the
    // catalog knows it: the canonical name, or null when no object carries
    // that name.
    // A name written without its schema ('EXEC Archive', which the server
    // never binds) is looked for where the server looks when it runs: in the
    // schema of the module, then in dbo. An object of another schema that
    // carries that name is not it ('audit.Widgets' is not the 'Widgets' of a
    // module that wrote 'FROM Widgets'): such a reference stays a hole.
    static _catalogName(catalog, name, schema = null) {
        if (!catalog || !name) return null;
        for (const candidate of IndexService._possibleNames(name, schema)) {
            const known = catalog.byQualifiedName.get(candidate);
            if (known) return known;
        }
        return null;
    }

    // The qualified names a reference to this database can mean, in the order of the server.
    static _possibleNames(name, schema) {
        const clean = String(name).replace(/[\[\]]/g, '').toLowerCase();
        if (!clean) return [];
        // 'MyDb..Orders' leaves the schema out too, and comes as '.Orders'.
        const bare = clean.startsWith('.') ? clean.slice(1) : clean;
        if (bare.includes('.')) return [bare];
        return [...new Set([String(schema || 'dbo').toLowerCase(), 'dbo'])].map(where => `${where}.${bare}`);
    }

    _entryChecksum(obj) {
        return this._calculateChecksum(`${obj.qualified_name}_${obj.type}_${IndexService._version(obj)}`);
    }

    // BUILDS (or updates) the index: only for an explicit user action - the
    // Explorer's "Build index" / "Update index" buttons and Force reindex.
    // Concurrent calls for the same database share one in-flight
    // promise/build entry: without this, a second call would reset progress/
    // cancel state mid-build and could run a duplicate full rebuild.
    async getIndex(database, progressCallback = null) {
        const server = this._getCurrentServerName();
        const key = this._buildKey(server, database);
        const existing = this._getBuild(database, server);
        if (existing) {
            if (progressCallback) existing.subscribers.add(progressCallback);
            return existing.promise;
        }

        const build = {
            forced: false, cancelRequested: false,
            subscribers: new Set(progressCallback ? [progressCallback] : []),
            lastReportedPct: -1, server
        };
        // Only delete the map entry if it's still THIS build - two concurrent
        // callers that both missed the dedup check above (plain getIndex racing
        // forceReindex, or two forceReindex calls - see below) can each end up
        // creating their own build and overwriting the other's map entry; without
        // this guard, the first one to finish would delete the SECOND (still
        // running) build's entry, making isBuildInProgress() lie and letting a
        // third caller start yet another redundant build.
        build.promise = this._runGetIndex(database, build).finally(() => {
            if (this._builds.get(key) === build) this._builds.delete(key);
        });
        this._builds.set(key, build);
        return build.promise;
    }

    async _runGetIndex(database, build) {
        const persisted = this._persistEnabled();
        const scope = await this._accountScope(database);
        const indexFile = this._getIndexFilePath(database, build.server, scope);
        const cachedFile = persisted ? await this._indexFileToRead(database, build.server, scope) : indexFile;
        if (persisted) await this._ensureIndexDir(path.dirname(indexFile));

        const t0 = IndexBuildStats.now();
        const liveObjects = await this._getLiveObjects(database);
        const listMs = IndexBuildStats.now() - t0;
        const liveChecksum = this._checksumFromObjects(liveObjects);
        let index = persisted
            ? await this._loadIndex(cachedFile, { database, server: build.server })
            : (this._memoryIndexes.get(this._memoryKey(build.server, database, scope)) || null);

        if (!index || index.schemaChecksum !== liveChecksum || index.formatVersion < LAST_ANALYSIS_VERSION) {
            // With a cached index, only re-analyze objects whose modify_date changed
            // (plus additions/removals) instead of rebuilding everything.
            const stats = new IndexBuildStats(index ? 'incremental' : 'full', IndexService.CONCURRENT_BATCH_SIZE);
            stats.phase('listObjectsMs', listMs);
            const before = index;
            index = index
                ? await this._updateIndexIncrementally(database, index, liveObjects, liveChecksum, build.server, stats)
                : await this._buildCompleteIndex(database, liveChecksum, liveObjects, build.server, stats);
            const saveStart = IndexBuildStats.now();
            await this._saveIndex(indexFile, index, scope);
            stats.phase('saveMs', IndexBuildStats.now() - saveStart);
            await this._recordStats(indexFile, stats, index, before);
        }
        return index;
    }

    async forceReindex(database, progressCallback = null) {
        let server = this._getCurrentServerName();
        const existing = this._getBuild(database, server);
        if (existing) {
            if (existing.forced) {
                // Already force-rebuilding this database - join it instead of
                // redoing the work (e.g. a rapid double confirm, or a retry
                // landing while the first force reindex is still running).
                if (progressCallback) existing.subscribers.add(progressCallback);
                return existing.promise;
            }
            // Let the in-flight plain build finish before clearing the cache
            // out from under it; its own result/errors don't matter here.
            await existing.promise.catch(() => {});
        }

        debug(`Force reindexing database: ${database}`);
        server = this._getCurrentServerName();
        const key = this._buildKey(server, database);
        const build = {
            forced: true, cancelRequested: false,
            subscribers: new Set(progressCallback ? [progressCallback] : []),
            lastReportedPct: -1, server
        };
        build.promise = this._runForceReindex(database, build).finally(() => {
            if (this._builds.get(key) === build) this._builds.delete(key);
        });
        this._builds.set(key, build);
        return build.promise;
    }

    async _runForceReindex(database, build) {
        const scope = await this._accountScope(database);
        const indexFile = this._getIndexFilePath(database, build.server, scope);
        if (this._persistEnabled()) await this._ensureIndexDir(path.dirname(indexFile));
        // The index that exists stays until the new one replaces it: a build that
        // is cancelled or fails must not leave the user without any.

        const stats = new IndexBuildStats('force', IndexService.CONCURRENT_BATCH_SIZE);
        const t0 = IndexBuildStats.now();
        const liveObjects = await this._getLiveObjects(database);
        stats.phase('listObjectsMs', IndexBuildStats.now() - t0);
        const index = await this._buildCompleteIndex(database, this._checksumFromObjects(liveObjects), liveObjects, build.server, stats);
        const saveStart = IndexBuildStats.now();
        await this._saveIndex(indexFile, index, scope);
        this._peeked.delete(indexFile);
        stats.phase('saveMs', IndexBuildStats.now() - saveStart);
        await this._recordStats(indexFile, stats, index, null);
        debug(`Force reindex complete for ${database}`);
        return index;
    }

    // Cancels every in-flight build and tears down the parser worker pool -
    // called when the panel closes.
    async dispose() {
        this.requestCancelAll();
        await this._parserPool.dispose();
    }

    async clearIndex(database) {
        const scope = await this._accountScope(database);
        const indexFile = this._getIndexFilePath(database, this._getCurrentServerName(), scope);
        // The legacy file too: it would be migrated back on the next index
        // build, and the user asked for the index to be gone.
        const legacyFile = this._legacyIndexFilePath(database);
        this._peeked.delete(indexFile);
        this._memoryIndexes.delete(this._memoryKey(this._getCurrentServerName(), database, scope));
        for (const file of scope ? [indexFile] : [indexFile, legacyFile]) {
            try {
                await fs.unlink(file);
                debug(`Cleared index for ${database}`);
            } catch (error) {
                if (error.code !== 'ENOENT') console.warn(`Failed to clear index for ${database}:`, error.message);
            }
        }
    }

    async getIndexStats(database) {
        const indexFile = await this._indexFileToRead(database);
        try {
            const stats = await fs.stat(indexFile);
            const index = await this._loadIndex(indexFile, { database, server: this._getCurrentServerName() });
            if (index) {
                const objectsWithDeps = Object.values(index.objects).filter(o => o.dependencies?.length > 0).length;
                return {
                    exists: true,
                    lastModified: stats.mtime,
                    totalObjects: index.totalObjects || 0,
                    objectsByType: index.objectsByType || {},
                    objectsWithDependencies: objectsWithDeps,
                    lastFullIndex: index.lastFullIndex
                };
            }
        } catch { /* file may not exist yet */ }

        return { exists: false, totalObjects: 0, objectsByType: {}, objectsWithDependencies: 0, lastFullIndex: null };
    }

    async getObjectDependencies(database, objectName) {
        const index = await this.peekIndex(database);
        if (!index) return [];
        const obj = index.objects[this._removeBrackets(objectName)];
        return obj?.dependencies || [];
    }

    async findDependents(database, targetObject) {
        const index = await this.peekIndex(database);
        if (!index) return [];
        const normalizedTarget = this._removeBrackets(targetObject);
        const dependents = [];
        for (const [, obj] of Object.entries(index.objects)) {
            if (obj.dependencies?.some(dep => this._removeBrackets(dep) === normalizedTarget)) {
                dependents.push({ name: obj.qualifiedName, type: obj.type, schema: obj.schema });
            }
        }
        return dependents;
    }

    // The DML operations (SELECT / INSERT / UPDATE / DELETE / MERGE) the given
    // definitions perform on each table: one map per definition, in the order
    // of the definitions. Parsed in the worker pool, so the extension host
    // stays free while the referencing objects of a table are analyzed.
    async analyzeOperations(definitions) {
        return this._parserPool.analyzeOperations(definitions);
    }

    // The tables and the joins of a query, read in the worker pool too.
    async analyzeJoins(sql) {
        return this._parserPool.analyzeJoins(sql);
    }

    // Current object list of the database, shared by full and incremental indexing.
    async _getLiveObjects(database) {
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                o.object_id, o.name,
                s.name AS schema_name,
                s.name + '.' + o.name AS qualified_name,
                RTRIM(o.type) AS type, o.type_desc, o.create_date, o.modify_date,
                CASE WHEN o.type = 'U' THEN ISNULL(t.signature, 0) END AS table_signature,
                DB_NAME() as database_name
            FROM sys.objects o
            INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
            -- What the analysis of a table can see: the expressions of its computed
            -- columns, CHECK constraints and defaults. The modify_date of a table
            -- moves for much more (an index created or rebuilt, a foreign key added).
            LEFT JOIN (
                SELECT parent_object_id, SUM(CAST(CHECKSUM(name, definition) AS bigint)) AS signature
                FROM (
                    SELECT parent_object_id, name, definition FROM sys.check_constraints
                    UNION ALL SELECT parent_object_id, name, definition FROM sys.default_constraints
                    UNION ALL SELECT object_id, name, definition FROM sys.computed_columns
                ) expressions
                GROUP BY parent_object_id
            ) t ON t.parent_object_id = o.object_id
            WHERE o.is_ms_shipped = 0 AND o.type IN ('U', 'P', 'FN', 'IF', 'TF', 'TR', 'V')
            ORDER BY o.type, s.name, o.name;
        `);

        return result.recordset.map(row => ({
            object_id: row.object_id, name: row.name, schema_name: row.schema_name,
            qualified_name: row.qualified_name, type: (row.type || '').trim(),
            type_desc: row.type_desc, create_date: row.create_date,
            modify_date: row.modify_date, table_signature: row.table_signature,
            database_name: row.database_name
        }));
    }

    // What tells that an object changed: its modify_date, except for a table that
    // comes with a signature (see _getLiveObjects).
    static _version(obj) {
        if (obj.type === 'U' && obj.table_signature !== undefined && obj.table_signature !== null) return `sig${obj.table_signature}`;
        return IndexService._stamp(obj.modify_date);
    }

    // The date of a modification as text. A Date is written in UTC, to the
    // millisecond: its own toString depends on the time zone of the machine
    // (and drops the milliseconds), so a change of zone made every index stale.
    static _stamp(modifyDate) {
        return modifyDate instanceof Date ? modifyDate.toISOString() : String(modifyDate);
    }

    _checksumFromObjects(objects) {
        const raw = [...objects]
            .sort((a, b) => a.object_id - b.object_id)
            .map(o => `${o.object_id}:${IndexService._version(o)}`)
            .join('|');
        return crypto.createHash('md5').update(raw).digest('hex');
    }

    _makeIndexEntry(obj) {
        return {
            name: obj.name,
            schema: obj.schema_name,
            qualifiedName: this._removeBrackets(obj.qualified_name),
            type: obj.type,
            objectId: obj.object_id,
            createDate: obj.create_date,
            modifyDate: obj.modify_date,
            checksum: this._entryChecksum(obj),
            dependencies: [],
            // { tableKey: { columnName: { write, confident } } } from the parser
            columnRefs: {},
            // Tables the definition writes, whatever the columns involved:
            // the target of an UPDATE / INSERT / DELETE / MERGE. A write that
            // names no column (a DELETE, an INSERT without a column list) is
            // only visible at this level.
            tableWrites: [],
            // Syntax errors met while parsing the definition: ANTLR recovers
            // from them and the analysis goes on, so the analysis of such an
            // object is partial and must be reported as such.
            parseErrors: [],
            // Qualified names of known objects mentioned in the module text but not
            // resolved confidently — best-effort dynamic-SQL usage (low confidence).
            possibleRefs: [],
            // The references the server could not BIND, and that name
            // nothing in this database: { name, database, local }. They are
            // NOT dependencies (the object they name is not there), but they
            // say what is missing from the object's own references. A
            // reference the server could not bind but that DOES name an
            // object of this database is a dependency, not one of these.
            unresolvedRefs: []
        };
    }

    async _buildCompleteIndex(database, schemaChecksum, objects, server = this._getCurrentServerName(), stats = null) {
        debug(`Building full index for database: ${database} (${objects.length} objects)`);

        const index = {
            database, server,
            formatVersion: INDEX_FORMAT_VERSION,
            lastFullIndex: new Date().toISOString(),
            schemaChecksum,
            totalObjects: 0, objectsByType: {}, objects: {}
        };

        objects.forEach(obj => {
            index.objects[this._removeBrackets(obj.qualified_name)] = this._makeIndexEntry(obj);
            index.objectsByType[obj.type] = (index.objectsByType[obj.type] || 0) + 1;
        });

        const columnRefs = {};
        const tableWrites = {};
        const possibleRefs = {};
        const parseErrors = {};
        const nameMap = this._buildNameMap(objects);
        const analysisStart = IndexBuildStats.now();
        const { dependencies, failedKeys, approximateKeys, unresolvedRefs, unreadableKeys, definitionHashes } = await this._analyzeDependencies(database, objects, columnRefs, nameMap, possibleRefs, tableWrites, parseErrors, stats, this._buildCatalog(objects), server);
        if (stats) stats.phase('analysisMs', IndexBuildStats.now() - analysisStart);
        this._attachDependencies(index.objects, dependencies);
        this._attachColumnRefs(index.objects, columnRefs);
        this._attachTableWrites(index.objects, tableWrites);
        this._attachParseErrors(index.objects, parseErrors);
        this._attachPossibleRefs(index.objects, possibleRefs);
        this._attachUnresolvedRefs(index.objects, unresolvedRefs);
        this._attachDefinitionHashes(index.objects, definitionHashes);
        for (const key of unreadableKeys) if (index.objects[key]) index.objects[key].unreadable = true;
        this._markIncompleteDependencies(index.objects, failedKeys);
        this._markApproximateDependencies(index.objects, approximateKeys);

        index.totalObjects = Object.keys(index.objects).length;
        debug(`Index complete: ${index.totalObjects} objects`);
        return index;
    }

    // Reuse cached entries whose per-object checksum (name + type + modify_date)
    // is unchanged; only additions and modified objects get re-analyzed, and
    // entries for dropped objects are discarded.
    async _updateIndexIncrementally(database, cachedIndex, liveObjects, liveChecksum, server = this._getCurrentServerName(), stats = null) {
        const objects = {};
        const objectsByType = {};
        const changed = [];
        const confirmed = await this._confirmUnchanged(database, cachedIndex.objects, liveObjects);
        // The objects that exist now: a reference the server could not bind
        // may have become bindable since the last build.
        const exists = this._liveNameLookup(liveObjects);
        const cachedNames = new Set(Object.keys(cachedIndex.objects).map(key => key.toLowerCase()));
        const outdated = IndexService._analyzedBefore(cachedIndex);

        for (const obj of liveObjects) {
            const key = this._removeBrackets(obj.qualified_name);
            const cached = cachedIndex.objects[key];
            const checksum = this._entryChecksum(obj);
            // A previous run's dm_sql_referenced_entities call can fail because
            // it referenced an object that didn't exist YET (e.g. a stored
            // procedure created before a table it SELECTs from). Creating that
            // table later never changes the procedure's own modify_date, so
            // without this flag the empty, cached "no dependencies" result would
            // be reused forever - re-analyze flagged entries on every incremental
            // update until a run actually succeeds.
            //
            // The same goes for a reference the server could not bind to an
            // object of THIS database: the missing table may have been
            // created since, and the module itself did not change at all.
            //
            // And for a dependency that was dropped or renamed since: the module
            // is broken now, and only a new analysis says so.
            if (cached && cached.checksum === checksum && !cached.dependenciesIncomplete && !outdated(cached)
                && !this._hasResolvableRef(cached, exists) && !this._hasLostRef(cached, cachedNames, exists)) {
                objects[key] = cached;
            } else if (confirmed.has(key) && !outdated(cached)) {
                // The date moved, the text did not: nothing to analyze again.
                objects[key] = { ...cached, checksum, modifyDate: obj.modify_date, createDate: obj.create_date };
            } else {
                objects[key] = this._makeIndexEntry(obj);
                changed.push(obj);
            }
            objectsByType[obj.type] = (objectsByType[obj.type] || 0) + 1;
        }

        const removed = Object.keys(cachedIndex.objects).filter(key => !objects[key]).length;
        debug(`Incremental index update for ${database}: ${changed.length} changed/new, ${removed} removed, ${liveObjects.length - changed.length} reused`);

        const columnRefs = {};
        const tableWrites = {};
        const possibleRefs = {};
        const parseErrors = {};
        // Name map spans ALL live objects so mentions of unchanged tables are caught.
        const nameMap = this._buildNameMap(liveObjects);
        const analysisStart = IndexBuildStats.now();
        const { dependencies, failedKeys, approximateKeys, unresolvedRefs, unreadableKeys, definitionHashes } = await this._analyzeDependencies(database, changed, columnRefs, nameMap, possibleRefs, tableWrites, parseErrors, stats, this._buildCatalog(liveObjects), server);
        if (stats) stats.phase('analysisMs', IndexBuildStats.now() - analysisStart);
        this._attachDependencies(objects, dependencies);
        this._attachColumnRefs(objects, columnRefs);
        this._attachTableWrites(objects, tableWrites);
        this._attachParseErrors(objects, parseErrors);
        this._attachPossibleRefs(objects, possibleRefs);
        this._attachUnresolvedRefs(objects, unresolvedRefs);
        this._attachDefinitionHashes(objects, definitionHashes);
        for (const key of unreadableKeys) if (objects[key]) objects[key].unreadable = true;
        this._markIncompleteDependencies(objects, failedKeys);
        this._markApproximateDependencies(objects, approximateKeys);

        return {
            database, server,
            formatVersion: INDEX_FORMAT_VERSION,
            lastFullIndex: cachedIndex.lastFullIndex,
            lastIncrementalUpdate: new Date().toISOString(),
            schemaChecksum: liveChecksum,
            totalObjects: Object.keys(objects).length,
            objectsByType,
            objects
        };
    }

    _attachDependencies(indexObjects, dependencies) {
        for (const dep of dependencies) {
            const key = this._removeBrackets(dep.object_name);
            if (indexObjects[key]) {
                indexObjects[key].dependencies.push(this._removeBrackets(dep.dependency));
            }
        }
    }

    _attachColumnRefs(indexObjects, columnRefsByKey) {
        for (const [key, refs] of Object.entries(columnRefsByKey)) {
            if (indexObjects[key]) indexObjects[key].columnRefs = refs;
        }
    }

    _attachTableWrites(indexObjects, tableWritesByKey) {
        for (const [key, writes] of Object.entries(tableWritesByKey)) {
            if (!indexObjects[key]) continue;
            indexObjects[key].tableWrites = writes.tables;
            // What is done to each table (insert, update, delete): a trigger fires on one kind.
            indexObjects[key].tableWriteOps = writes.ops;
            // The tables it writes only on some executions (CATCH, a loop, one branch of an IF).
            indexObjects[key].tableWriteConditional = writes.conditional;
            // The procedures it calls only on some executions, and whether it runs a text nobody can read here.
            if (writes.calls && writes.calls.length > 0) indexObjects[key].conditionalCalls = writes.calls;
            if (writes.dynamicUnread) indexObjects[key].dynamicUnread = true;
        }
    }

    _attachParseErrors(indexObjects, parseErrorsByKey) {
        for (const [key, errors] of Object.entries(parseErrorsByKey)) {
            if (indexObjects[key]) indexObjects[key].parseErrors = errors;
        }
    }

    // The references the server could not bind, and that name nothing in
    // this database: the object they name is really not there (a table that
    // was dropped, or one that was never created). They are not
    // dependencies - the object they name does not exist - but they are what
    // is missing from the object's references, and the UI says so instead of
    // leaving a silent hole.
    _attachUnresolvedRefs(indexObjects, unresolvedRefsByKey) {
        for (const [key, refs] of Object.entries(unresolvedRefsByKey || {})) {
            if (indexObjects[key]) indexObjects[key].unresolvedRefs = refs;
        }
    }

    // Whether an entry holds a reference the server could not bind to an
    // object of THIS database, and that object now exists: the server binds
    // it as soon as it is there, so the module is analyzed again. The other
    // references of the module are known and its text did not change - but
    // the table it was missing may have been created since.
    //
    // A name without a schema is looked for like in _catalogName.
    _hasResolvableRef(entry, exists) {
        for (const ref of entry?.unresolvedRefs || []) {
            if (!ref.local || !ref.name) continue;
            if (IndexService._possibleNames(ref.name, entry.schema).some(exists)) return true;
        }
        return false;
    }

    // Whether an entry depends on an object the index knew, and that is no longer in the database.
    _hasLostRef(entry, cachedNames, exists) {
        return (entry?.dependencies || []).some(name => {
            const key = String(name).replace(/[\[\]]/g, '').toLowerCase();
            return cachedNames.has(key) && !exists(key);
        });
    }

    // The lookup that says whether an object of the database exists under a
    // given (qualified) name: the live objects of the database, lowercased.
    _liveNameLookup(liveObjects) {
        const names = new Set();
        for (const obj of liveObjects || []) {
            const key = this._removeBrackets(obj.qualified_name || '').toLowerCase();
            if (key) names.add(key);
        }
        return name => names.has(String(name).replace(/[\[\]]/g, '').toLowerCase());
    }

    // What a module whose code cannot be read does to the tables, as far as the server says:
    // { writes: ['dbo.t'], columns: { 'dbo.t': { col: { write, confident } } }, unsure: ['dbo.T'] }.
    // `unsure`: named by the module, neither read nor written as far as the server knows (TRUNCATE).
    async _accessesFromServer(database, qualifiedName) {
        const seen = { writes: [], columns: {}, unsure: [] };
        try {
            const result = await this._connectionManager.executeQueryInDatabase(database, `
                SELECT ISNULL(r.referenced_database_name + '.', '') + ISNULL(r.referenced_schema_name, 'dbo') + '.' + r.referenced_entity_name AS access_table,
                       r.referenced_minor_name AS access_column, r.is_updated, r.is_selected, r.is_select_all, RTRIM(o.type) AS access_type
                FROM sys.dm_sql_referenced_entities(@objectName, N'OBJECT') r
                LEFT JOIN sys.objects o ON o.object_id = r.referenced_id AND r.referenced_database_name IS NULL
                WHERE r.referenced_class = 1`, { objectName: qualifiedName });
            for (const row of result.recordset || []) {
                if (!row.access_table) continue;
                const name = this._removeBrackets(row.access_table);
                const key = name.toLowerCase();
                if (row.access_column) {
                    (seen.columns[key] = seen.columns[key] || {})[String(row.access_column).toLowerCase()] = { write: !!row.is_updated, confident: true };
                } else if (row.is_updated) seen.writes.push(key);
                else if (row.access_type === 'U' && !row.is_selected && !row.is_select_all) seen.unsure.push(name);
            }
        } catch (error) {
            console.warn(`[IndexService] Could not read what ${qualifiedName} does to the tables:`, error.message);
        }
        return seen;
    }

    // Whether an entry comes from an older analysis of the code: a table has none.
    static _analyzedBefore(index) {
        if (!index || !(index.formatVersion < LAST_ANALYSIS_VERSION)) return () => false;
        return entry => !!entry && entry.type !== 'U';
    }

    // The hash of the text of a module, kept to tell a real change from a date
    // that moved on its own (see _confirmUnchanged).
    _attachDefinitionHashes(indexObjects, hashesByKey) {
        for (const [key, hash] of Object.entries(hashesByKey)) {
            if (indexObjects[key]) indexObjects[key].definitionHash = hash;
        }
    }

    _attachPossibleRefs(indexObjects, possibleRefsByKey) {
        for (const [key, refs] of Object.entries(possibleRefsByKey)) {
            if (indexObjects[key]) indexObjects[key].possibleRefs = refs;
        }
    }

    // Flags entries whose dependency analysis failed this run, so the next
    // incremental update retries them instead of trusting their (empty) cached
    // dependencies forever - see the comment in _updateIndexIncrementally.
    _markIncompleteDependencies(indexObjects, failedKeys) {
        for (const key of failedKeys) {
            if (indexObjects[key]) indexObjects[key].dependenciesIncomplete = true;
        }
    }

    // Flags entries whose dependencies the server could not resolve but whose
    // tables the parser recovered: the list is right for the tables, and
    // approximate for the rest (the calls between procedures are not
    // followed). The UI says so, instead of showing a list that looks
    // complete and is not.
    _markApproximateDependencies(indexObjects, approximateKeys) {
        for (const key of approximateKeys) {
            if (indexObjects[key]) indexObjects[key].dependenciesApproximate = true;
        }
    }

    // lower(qualified name) -> canonical qualified name, for the possible-ref scan.
    _buildNameMap(objects) {
        const map = new Map();
        for (const o of objects) {
            const canonical = this._removeBrackets(o.qualified_name);
            if (canonical) map.set(canonical.toLowerCase(), canonical);
        }
        return map;
    }

    // One dm_sql_referenced_entities call per object - round-trip latency, not
    // server CPU, dominates this, so CONCURRENT_BATCH_SIZE objects are in
    // flight at once (the mssql pool already supports it: each call gets its
    // own Request) instead of one at a time. Progress/cancellation checkpoints
    // move from per-object to per-batch - coarser, but still frequent.
    // The same batch also returns OBJECT_DEFINITION, parsed into per-column
    // lineage (columnRefsOut, keyed by clean qualified name), table-level
    // writes (tableWritesOut) and syntax errors (parseErrorsOut) for code objects.
    async _analyzeDependencies(database, objects, columnRefsOut = null, nameMap = null, possibleRefsOut = null, tableWritesOut = null, parseErrorsOut = null, stats = null, catalog = null, server = null) {
        const dependencies = [];
        const failedKeys = new Set();
        const approximateKeys = new Set();
        // The references the server could not resolve, per object.
        const unresolvedByKey = {};
        const definitionHashes = {};
        const unreadableKeys = new Set();
        const total = objects.length;
        this._reportProgress(database, 0, total, 'Analyzing dependencies...', server);

        for (let i = 0; i < total; i += IndexService.CONCURRENT_BATCH_SIZE) {
            if (this._getBuild(database, server)?.cancelRequested) {
                throw Object.assign(new Error('Indexing cancelled'), { code: 'INDEXING_CANCELLED' });
            }

            const batch = objects.slice(i, i + IndexService.CONCURRENT_BATCH_SIZE);
            const batchResults = await Promise.all(
                batch.map(obj => this._analyzeOneObject(database, obj, columnRefsOut, nameMap, possibleRefsOut, tableWritesOut, parseErrorsOut, stats, catalog))
            );
            batch.forEach((obj, idx) => {
                const { dependencies: objDependencies, depsFailed, depsApproximate, unresolvedRefs, unreadable, definitionHash } = batchResults[idx];
                if (unreadable) unreadableKeys.add(this._removeBrackets(obj.qualified_name));
                dependencies.push(...objDependencies);
                if (definitionHash) definitionHashes[this._removeBrackets(obj.qualified_name)] = definitionHash;
                const key = this._removeBrackets(obj.qualified_name);
                // The references the server could not resolve: kept out of the
                // dependencies, and said as such.
                if (unresolvedRefs && unresolvedRefs.length) unresolvedByKey[key] = unresolvedRefs;
                // Nothing is known of this object: a later run tries again.
                // The tables it uses are known, but only by the parser: the
                // object is not analyzed again for a server that will not
                // answer, and the UI says the list is an approximation.
                if (depsApproximate) approximateKeys.add(key);
                else if (depsFailed) failedKeys.add(key);
            });

            const last = batch[batch.length - 1];
            this._reportProgress(database, i + batch.length, total, `${last.schema_name}.${last.name}`, server);
        }

        return { dependencies, failedKeys, approximateKeys, unresolvedRefs: unresolvedByKey, unreadableKeys, definitionHashes };
    }

    // The name of a referenced object, the way the index stores it: 'schema.name',
    // with the database in front for a reference to another database.
    //
    // A reference written WITHOUT its schema ('FROM Orders') comes back from
    // the DMV with no schema at all - but with the id of the object it points
    // at: the schema is then read from the catalog, and the reference is kept.
    // Before, such a reference was dropped, and the objects that used it were
    // invisible in the "referenced by" list - a whole procedure could be
    // missing from it.
    //
    // Only a LOCAL reference can be resolved this way: the id of a reference
    // to another database is an id of THAT database, and would point at an
    // unrelated local object.
    _dependencyName(row, catalog) {
        if (row.dependency) return row.dependency;
        if (!row.dependency_id || row.dependency_database_name) return null;
        const local = catalog ? catalog.byId.get(row.dependency_id) : null;
        return local || null;
    }

    // What the index knows about the objects of the database, to resolve the
    // names the server and the parser report: by id (the DMV gives the id of
    // a reference that came back without a schema), by qualified name, and by
    // bare name (the parser only knows 'Orders' when the source left the
    // schema implicit).
    _buildCatalog(objects) {
        const byId = new Map();
        const byQualifiedName = new Map();
        const byBareName = new Map();
        for (const obj of objects || []) {
            const canonical = this._removeBrackets(obj.qualified_name);
            if (!canonical) continue;
            byId.set(obj.object_id, canonical);
            byQualifiedName.set(canonical.toLowerCase(), canonical);
            const bare = canonical.split('.').pop().toLowerCase();
            if (!byBareName.has(bare)) byBareName.set(bare, []);
            byBareName.get(bare).push(canonical);
        }
        return { byId, byQualifiedName, byBareName };
    }

    // The tables a definition reads or writes, as the index stores them.
    //
    // The parser sees the text of the module whatever the server makes of it:
    // the names are the ones the source wrote ('dbo.orders', or 'orders' when
    // the schema is left implicit), and they are resolved here against the
    // objects of the database. A name that matches nothing is a reference to
    // something that does not exist - it is left out.
    //
    // Only tables are recovered this way: the parser does not follow the
    // calls between procedures.
    _parserDependencies(analysis, catalog, selfName = null) {
        if (!analysis || !catalog) return [];
        const names = new Set();
        // The tables the definition touches (the operations tell them all,
        // even the ones read without a named column), the ones the column
        // lineage knows, and the ones it writes.
        for (const key of Object.keys(analysis.ops || {})) names.add(key);
        for (const key of Object.keys(analysis.columns || {})) names.add(key);
        for (const table of analysis.writes || []) names.add(table);

        const resolved = [];
        for (const name of names) {
            const canonical = this._resolveParserName(name, catalog);
            if (!canonical) continue;
            if (selfName && canonical.toLowerCase() === selfName.toLowerCase()) continue;
            resolved.push(canonical);
        }
        return resolved;
    }

    // The object a name the parser read points at: 'dbo.orders' when the
    // source qualified the schema, 'orders' when it did not. A bare name that
    // several objects answer to is left out rather than attributed to the
    // wrong one - 'dbo' wins when it is among them, the way the default
    // schema of a login usually does.
    _resolveParserName(name, catalog) {
        const clean = (name || '').replace(/[\[\]]/g, '').toLowerCase();
        if (!clean) return null;
        if (clean.includes('.')) {
            return catalog.byQualifiedName.get(clean) || null;
        }
        const candidates = catalog.byBareName.get(clean);
        if (!candidates || candidates.length === 0) return null;
        if (candidates.length === 1) return candidates[0];
        const inDbo = candidates.find(c => c.toLowerCase().startsWith('dbo.'));
        return inDbo || null;
    }

    // One object's worth of the old per-object loop body - independent of any
    // other object's processing, so callable concurrently. Writes into the
    // shared columnRefsOut/possibleRefsOut maps under this object's own
    // (unique) key, and returns its dependency rows for the caller to merge.
    async _analyzeOneObject(database, obj, columnRefsOut, nameMap, possibleRefsOut, tableWritesOut, parseErrorsOut, stats = null, catalog = null) {
        const dependencies = [];
        const qualifiedName = `[${obj.schema_name}].[${obj.name}]`;
        const cleanQN = this._removeBrackets(obj.qualified_name);
        // Tables have no SQL module: skip the definition fetch entirely
        const wantsDefinition = !!columnRefsOut && obj.type !== 'U';
        let definition = null;
        // Set when dm_sql_referenced_entities itself fails (e.g. a reference to
        // an object that doesn't exist yet) - as opposed to the object simply
        // having no dependencies, which is a normal, cacheable result.
        let depsFailed = false;
        // Set when the server failed but the parser recovered the tables the
        // definition uses: the dependencies are known, but they are the
        // parser's view of the text, not the server's.
        let depsApproximate = false;
        // The rows the server answered with: kept aside, because the fallback
        // below needs the parse of the definition, and the parse comes after.
        let dmvRows = null;
        // The references the server could not resolve: { name, database, local }.
        // The object they name is not there (a table that was dropped, a
        // temporary table that only exists while the module runs, an object of
        // a database that is not on this server) - they are not dependencies,
        // but they are what is missing from the object's own references.
        let unresolvedRefs = [];
        // Names this object references confidently (resolver + parser); excluded
        // from the possible-ref scan so we only flag the *extra* text mentions.
        const confidentSet = new Set();
        const measured = { name: cleanQN, type: obj.type, queryMs: 0, parseMs: 0, queueMs: 0, scanMs: 0, definitionChars: 0, parseErrors: 0, depsFailed: false };
        let queryStart = IndexBuildStats.now();
        try {
            // The server resolves the references of a module as a whole, and
            // fails entirely (error 2020) when ONE of them cannot be
            // resolved - a table that was dropped, a temporary table that only
            // exists while the module runs, an object of a database that is
            // not on this server. The rows it had already produced were lost
            // with the query, so the references that ARE known disappeared
            // too, and the object was counted among the ones the server
            // "could not resolve". The TRY/CATCH keeps those rows: what is
            // known stays known, and the marker says what was not.
            const result = await this._connectionManager.executeQueryInDatabase(database, `
                DECLARE @marker nvarchar(20);
                BEGIN TRY
                    SELECT DISTINCT
                        ISNULL(referenced_database_name + '.', '') + referenced_schema_name + '.' + referenced_entity_name AS dependency,
                        ISNULL(referenced_database_name, DB_NAME()) AS dependency_database,
                        referenced_database_name AS dependency_database_name,
                        referenced_id AS dependency_id,
                        -- The two halves of the name, for a reference the server
                        -- could not resolve: it may not know the schema (a table
                        -- written without one), and the name is then all it has.
                        referenced_schema_name AS dependency_schema,
                        referenced_entity_name AS dependency_entity,
                        -- The server could not BIND this reference: the module
                        -- keeps a reference it could not resolve (it was
                        -- compiled before the object existed, or the object is
                        -- really gone). It says nothing by itself about the
                        -- object being missing - see _analyzeOneObject.
                        CASE WHEN referenced_id IS NULL THEN 1 ELSE 0 END AS is_unresolved,
                        is_caller_dependent
                    FROM sys.dm_sql_referenced_entities(@objectName, N'OBJECT')
                    WHERE referenced_entity_name IS NOT NULL
                      AND referenced_entity_name != '' AND referenced_minor_id = 0
                      -- Objects only: a user-defined type (6) or an XML schema collection (10)
                      -- that a parameter or a column uses is not code or a table to follow.
                      AND referenced_class = 1
                      -- An ambiguous reference the server could not resolve is a method call
                      -- (xml.value(), hierarchyid.GetAncestor()...), not an object.
                      AND NOT (is_ambiguous = 1 AND referenced_id IS NULL);
                    SET @marker = N'OK';
                END TRY
                BEGIN CATCH
                    SET @marker = N'ERR';
                END CATCH;
                SELECT @marker AS marker;
                ${wantsDefinition ? "SELECT OBJECT_DEFINITION(OBJECT_ID(@objectName)) AS definition;" : ''}
            `, { objectName: qualifiedName });

            const sets = result.recordsets || [];
            const rows = sets[0] || result.recordset || [];
            const marker = sets[1] && sets[1][0] ? sets[1][0].marker : null;
            const definitionRow = sets[2] && sets[2][0] ? sets[2][0] : null;
            // The server could not resolve every reference AND produced no row
            // at all (an encrypted module, for one): nothing is known of this
            // object, and the parser takes over.
            if (marker === 'ERR' && rows.length === 0) {
                dmvRows = null;
                depsFailed = true;
                measured.depsFailed = true;
            } else {
                dmvRows = rows;
            }
            definition = definitionRow ? definitionRow.definition || null : null;
            measured.queryMs = IndexBuildStats.now() - queryStart;
        } catch {
            measured.queryMs = IndexBuildStats.now() - queryStart;
            // The server resolves the references of a module as a whole, and
            // fails entirely when the module references an object that does not
            // exist (a table dropped but still called by the code, a database
            // that is not on this server). The definition is still worth
            // reading: the parser does not mind a broken reference.
            depsFailed = true;
            measured.depsFailed = true;
            if (wantsDefinition) {
                queryStart = IndexBuildStats.now();
                try {
                    const fallback = await this._connectionManager.executeQueryInDatabase(database, `
                        SELECT OBJECT_DEFINITION(OBJECT_ID(@objectName)) AS definition;
                    `, { objectName: qualifiedName });
                    definition = fallback.recordset?.[0]?.definition || null;
                } catch { /* encrypted or gone - no lineage */ }
                measured.queryMs += IndexBuildStats.now() - queryStart;
            }
        }

        // The code cannot be read: encrypted, or this account may not. The server still says which
        // tables the module writes, and an entry that says nothing would read as "it writes nothing".
        const unreadable = wantsDefinition && !definition;
        if (unreadable && dmvRows) {
            const seen = await this._accessesFromServer(database, qualifiedName);
            if (Object.keys(seen.columns).length > 0) columnRefsOut[cleanQN] = seen.columns;
            if (seen.writes.length > 0 && tableWritesOut) tableWritesOut[cleanQN] = { tables: seen.writes, ops: {}, conditional: [] };
            if (seen.unsure.length > 0 && possibleRefsOut) possibleRefsOut[cleanQN] = seen.unsure;
        }

        let analysis = null;
        if (wantsDefinition && definition) {
            measured.definitionChars = definition.length;
            const parseStart = IndexBuildStats.now();
            try {
                analysis = await this._parserPool.analyzeDefinition(definition);
            } catch (error) {
                console.warn(`[IndexService] Column parse failed for ${cleanQN}:`, error.message);
            }
            // The wait includes the time in the worker queue: the parse itself
            // is what the worker measured (not available in-process).
            const waited = IndexBuildStats.now() - parseStart;
            const parsed = analysis && typeof analysis.parseTimeMs === 'number' ? Math.min(analysis.parseTimeMs, waited) : waited;
            measured.parseMs = parsed;
            measured.queueMs = waited - parsed;
            if (analysis) {
                const refs = analysis.columns;
                const writes = analysis.writes || [];
                const errors = analysis.errors || [];
                if (refs && Object.keys(refs).length > 0) {
                    columnRefsOut[cleanQN] = refs;
                    for (const k of Object.keys(refs)) confidentSet.add(this._removeBrackets(k).toLowerCase());
                }
                // The table-level writes travel with the column lineage: a
                // DELETE or an INSERT without a column list writes a table
                // without writing any named column.
                const calls = analysis.conditionalCalls || [];
                if ((writes.length > 0 || calls.length > 0 || analysis.dynamicUnread) && tableWritesOut) {
                    tableWritesOut[cleanQN] = { tables: writes, ops: analysis.writeOps || {}, conditional: analysis.conditionalWrites || [], calls, dynamicUnread: analysis.dynamicUnread };
                }
                // The syntax errors make the analysis partial: the tree was
                // still walked, but not everything in it could be understood.
                if (errors.length > 0 && parseErrorsOut) parseErrorsOut[cleanQN] = errors;
                measured.parseErrors = errors.length;
            }
            // Best-effort dynamic-SQL scan: qualified names of known objects in
            // the text that weren't resolved confidently above.
            if (nameMap && possibleRefsOut) {
                const scanStart = IndexBuildStats.now();
                const possible = this._scanPossibleRefs(definition, nameMap, cleanQN.toLowerCase(), confidentSet);
                if (possible.length) possibleRefsOut[cleanQN] = possible;
                measured.scanMs = IndexBuildStats.now() - scanStart;
            }
        }

        // The dependencies of this object.
        if (dmvRows) {
            for (const row of dmvRows) {
                if (row.is_unresolved) {
                    // The server could not BIND this reference. That is NOT
                    // the same as the object being missing:
                    //  - a module compiled before the object existed keeps
                    //    an unbound reference to it (deferred name
                    //    resolution): the object is there, the module was
                    //    simply compiled too early - and it is by far the
                    //    most common case;
                    //  - the 'inserted' / 'deleted' pseudo-tables of a
                    //    trigger are reported the same way, and they are
                    //    not objects at all;
                    //  - a reference to another database cannot be bound
                    //    here, and it says nothing about this one.
                    // So an unbound reference is a hole in THIS database
                    // only when it names a schema and no object carries
                    // that name - never merely because the server could not
                    // bind it.
                    if (IndexService._isPseudoTable(row)) continue;
                    // UPDATE c SET ... FROM #Work c: the server reports the alias as an object.
                    // A procedure called without its schema depends on the caller, an alias does not.
                    if (!row.dependency_schema && !row.is_caller_dependent && row.dependency_entity
                        && (analysis?.aliases || []).includes(row.dependency_entity.toLowerCase())) continue;
                    const local = IndexService._isSameDatabase(row.dependency_database, database);
                    const written = this._dependencyName(row, catalog) || IndexService._unresolvedName(row);
                    if (!written) continue;
                    const name = local ? IndexService._localName(written, database).replace(/^\./, '') : written;
                    if (local) {
                        // The object exists: the reference is real, the
                        // server just could not bind it. It is a dependency.
                        const known = IndexService._catalogName(catalog, name, obj.schema_name);
                        if (known) {
                            dependencies.push({
                                object_name: qualifiedName,
                                dependency: known,
                                type: obj.type,
                                dependency_database: row.dependency_database
                            });
                            confidentSet.add(this._removeBrackets(known).toLowerCase());
                            continue;
                        }
                    }
                    // A reference the server could not name a schema for is
                    // kept as it is: its absence cannot be proven - the
                    // object may be in another schema - but the reference is
                    // still worth naming.
                    unresolvedRefs.push({
                        name,
                        database: row.dependency_database || null,
                        local
                    });
                    continue;
                }
                const dependency = this._dependencyName(row, catalog);
                if (!dependency) continue;
                dependencies.push({
                    object_name: qualifiedName, dependency,
                    type: obj.type, dependency_database: row.dependency_database
                });
                confidentSet.add(this._removeBrackets(dependency).toLowerCase());
            }
        } else if (depsFailed) {
            // The server could not resolve the references of this module, and
            // without them the object was left out of every "referenced by"
            // list - which is how a procedure can be missing from the list of
            // the table it uses, on a database where its code is perfectly
            // readable. The parse of the definition is the fallback: the
            // tables it reads or writes are known all the same.
            const recovered = this._parserDependencies(analysis, catalog, cleanQN);
            for (const dependency of recovered) {
                dependencies.push({
                    object_name: qualifiedName, dependency,
                    type: obj.type, dependency_database: database
                });
                confidentSet.add(this._removeBrackets(dependency).toLowerCase());
            }
            // The tables are known: the object is not left out of the lists,
            // and the index does not have to analyze it again and again for
            // a server that will not answer.
            depsApproximate = recovered.length > 0;
        }

        if (stats) stats.recordObject(measured);
        return { dependencies, depsFailed, depsApproximate, unresolvedRefs, unreadable, definitionHash: wantsDefinition && definition ? IndexService._hash(definition) : null };
    }

    /**
     * Column-level impact: which indexed objects reference the columns of a
     * table? Pure in-memory scan of the parser lineage stored in the index.
     * Returns { columnName: [{ object, type, write, confident }] } (lowercase keys).
     */
    async getColumnUsage(database, tableName) {
        const index = await this.peekIndex(database);
        if (!index) return null; // not built: unavailable, which is not "no references"
        const target = IndexService._localName(this._removeBrackets(tableName).toLowerCase(), database);
        const synonyms = await synonymsOrNone(this._connectionManager, database);
        const usage = {};
        // The triggers of the database (ON DATABASE) are not objects of a schema, nor of the index.
        const ddlTriggers = (await readDdlTriggers(this._connectionManager, database)).map(trigger => ({ ...trigger.entry, ddl: true }));
        const objects = [...Object.values(index.objects || {}), ...ddlTriggers];
        // The columns an object uses of a table, a view or a function.
        const columnsOf = (obj, wanted) => {
            const found = [];
            for (const [refTable, cols] of Object.entries(obj.columnRefs || {})) {
                // Qualified refs must match exactly; bare refs (implicit schema
                // in the source SQL) match on the last segment, same tradeoff
                // as the operations lookup in DependencyService. A ref that
                // names its database ('MyDb.dbo.Orders') is the local table.
                const written = IndexService._localName(String(refTable).toLowerCase(), database);
                const ref = (synonyms.get(written) || written).toLowerCase();
                if (ref === wanted || (!ref.includes('.') && ref === wanted.split('.').pop())) found.push(...Object.entries(cols));
            }
            return found;
        };
        // The table, then the views and the inline functions that show it: who names their column uses the one behind.
        const sources = [{ name: target, via: null, takes: () => ({ confident: true }) }];
        const seen = new Set([target]);
        for (const { name, via, takes } of sources) {
            for (const obj of objects) {
                const used = columnsOf(obj, name);
                const self = String(obj.qualifiedName).toLowerCase();
                for (const [column, info] of used) {
                    const taken = takes(column);
                    if (!taken) continue;
                    if (!usage[column]) usage[column] = [];
                    const known = via && usage[column].find(use => use.object === obj.qualifiedName);
                    if (known) { known.write = known.write || !!info.write; continue; }
                    usage[column].push({
                        object: obj.qualifiedName,
                        type: obj.type,
                        write: !!info.write,
                        confident: !!info.confident && taken.confident,
                        ...(via ? { via } : {}),
                        ...(obj.ddl ? { ddl: true } : {})
                    });
                }
                if (!['V', 'IF'].includes(obj.type) || seen.has(self)) continue;
                if (used.length === 0 && !(obj.dependencies || []).some(dep => IndexService._localName(String(dep).toLowerCase(), database) === name)) continue;
                seen.add(self);
                const own = new Set(used.map(([column]) => column));
                const others = new Set(Object.values(obj.columnRefs || {}).flatMap(cols => Object.keys(cols)));
                // It reads this one only: what it shows comes from there.
                const alone = new Set((obj.dependencies || []).map(dep => String(dep).toLowerCase())).size === 1;
                // A column its code names for another table is that one's. One it does not name can
                // come from a SELECT *: possible, not sure.
                sources.push({
                    name: self, via: obj.qualifiedName,
                    takes: column => {
                        if (!takes(column)) return null;
                        if (own.has(column)) return { confident: takes(column).confident };
                        return others.has(column) ? null : { confident: alone && takes(column).confident };
                    }
                });
            }
        }
        return usage;
    }

    // The objects that use a table and whose code the index could not read to the end: a column
    // nobody names may still be used there.
    async getPartialReaders(database, tableName) {
        const index = await this.peekIndex(database);
        if (!index) return [];
        const target = IndexService._localName(this._removeBrackets(tableName).toLowerCase(), database);
        const uses = name => IndexService._localName(String(name).toLowerCase(), database) === target;
        return Object.values(index.objects || {})
            .filter(obj => obj.type !== 'U' && (obj.unreadable || obj.dynamicUnread || (obj.parseErrors || []).length > 0))
            .filter(obj => [...(obj.dependencies || []), ...(obj.possibleRefs || [])].some(uses))
            .map(obj => obj.qualifiedName).sort();
    }

    // Scan raw module text for qualified (schema.name) mentions of known objects
    // that were not resolved confidently — catches names that only appear inside
    // dynamic-SQL strings. Bracket-insensitive; qualified-only to limit false
    // positives (a bare word collides with columns/aliases/variables).
    // The comments are taken out first: a name there is not code, while a name
    // in a string may be dynamic SQL, which is what this scan is for.
    _scanPossibleRefs(definition, nameMap, selfKey, confidentSet) {
        const text = stripCommentsAndStrings(definition, true).replace(/[[\]]/g, '');
        const re = /[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*/g;
        const found = new Set();
        let m;
        while ((m = re.exec(text)) !== null) {
            const key = m[0].toLowerCase();
            if (key === selfKey || confidentSet.has(key)) continue;
            const canonical = nameMap.get(key);
            if (canonical) found.add(canonical);
        }
        return [...found];
    }

    _removeBrackets(name) {
        if (!name) return name;
        return name.replace(/\[|\]/g, '');
    }

    _calculateChecksum(content) {
        if (!content) return null;
        return crypto.createHash('md5').update(content).digest('hex');
    }

    _getCurrentServerName() { return this._connectionManager.getServerName(); }

    // Server and database are separate path segments (not concatenated into
    // one filename) so e.g. server "SERVER\INSTANCE" + db "MyDb" can never
    // collide with server "SERVER" + db "INSTANCE_MyDb" - slug() alone can't
    // tell those apart once joined into a single string.
    //
    // A segment that is made of dots only (".." or ".") is turned into "_":
    // it would otherwise walk out of the cache folder.
    // The '~' of an account of its own is never in a safe name: no database can take that place.
    _getIndexFilePath(database, server = this._getCurrentServerName(), scope = '') {
        return path.join(this._indexDir, IndexService._pathSegment(server), `${IndexService._pathSegment(database)}${scope ? `~${scope}` : ''}.json`);
    }

    // The server only shows an account the objects it has a right on. An index built by an account
    // that does not see the whole database would take the place of the complete one, and the next
    // account would have everything to analyze again: such an account has an index of its own.
    // '' for the accounts that see everything: they share one.
    async _accountScope(database) {
        let pool = null;
        try { pool = this._connectionManager.getPool(); } catch { /* not connected */ }
        if (!pool || typeof pool !== 'object') return '';
        if (!this._scopes.has(pool)) this._scopes.set(pool, new Map());
        const known = this._scopes.get(pool);
        if (!known.has(database)) {
            known.set(database, (async () => {
                try {
                    const result = await this._connectionManager.executeQueryInDatabase(database, `SELECT HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION') AS sees_all, SUSER_SNAME() AS account`);
                    const row = result && result.recordset && result.recordset[0];
                    if (!row || row.sees_all !== 0) return '';
                    return crypto.createHash('md5').update(String(row.account || '').toLowerCase(), 'utf8').digest('hex').slice(0, 12);
                } catch {
                    known.delete(database);
                    return '';
                }
            })());
        }
        return known.get(database);
    }

    _memoryKey(server, database, scope) {
        return this._buildKey(server, database) + (scope ? `\u0000${scope}` : '');
    }

    // Where the index is read: an account that has none of its own yet starts from the shared one,
    // which its first update brings to what it sees, in its own file.
    async _indexFileToRead(database, server = this._getCurrentServerName(), scope = null) {
        const own = scope === null ? await this._accountScope(database) : scope;
        if (own) {
            const file = this._getIndexFilePath(database, server, own);
            try {
                await fs.access(file);
                return file;
            } catch { /* none yet */ }
        }
        return this._migrateLegacyIndexFile(database, server);
    }

    // Where the index files were written before the server became its own
    // path segment: one file per server+database, named "<server>_<db>.json".
    _legacyIndexFilePath(database, server = this._getCurrentServerName()) {
        const slug = name => (name || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
        return path.join(this._indexDir, `${slug(server)}_${slug(database)}.json`);
    }

    // A name that is safe as one segment of a path. Two different names must
    // never give the same file: the readable part alone gives the same file
    // to 'Sales Data' and to 'Sales_Data', and the second build then
    // overwrites the cache of the first. The safe names keep their name (the
    // cache already on this computer stays where it is), the others get a
    // hash of their exact name appended.
    static _pathSegment(name) {
        const raw = String(name || '');
        if (!raw) return '_';
        if (/^[A-Za-z0-9_.-]+$/.test(raw) && !/^\.+$/.test(raw)) return raw;
        // A name made of dots only would walk out of the cache folder.
        if (/^\.+$/.test(raw)) return '_';
        const slug = raw.replace(/[^A-Za-z0-9_.-]/g, '_');
        return `${slug}-${crypto.createHash('md5').update(raw, 'utf8').digest('hex').slice(0, 12)}`;
    }

    // Whether a cached index is the one that was asked for: the database and
    // the server it was built for. The name of a file is not always
    // injective - two databases can land on the same file - and the index of
    // one must never be shown as the index of the other. A field the file
    // does not carry says nothing: the file is not refused for it.
    static _belongsTo(data, expected) {
        if (!data || !expected) return true;
        const matches = (value, wanted) => {
            if (!value || !wanted) return true;
            return String(value).toLowerCase() === String(wanted).toLowerCase();
        };
        return matches(data.database, expected.database) && matches(data.server, expected.server);
    }

    // Moves an index cached under the old file name to its new place, the
    // first time it is used. Without it every index written before the path
    // change became invisible at the update, and the extension silently
    // rebuilt all of them - which on a big database means minutes of
    // indexing the user never asked for.
    async _migrateLegacyIndexFile(database, server = this._getCurrentServerName()) {
        const indexFile = this._getIndexFilePath(database, server);
        const legacyFile = this._legacyIndexFilePath(database, server);
        if (indexFile === legacyFile) return indexFile;

        try {
            await fs.access(indexFile);
            return indexFile; // already at the new place
        } catch { /* not there yet */ }

        try {
            await fs.access(legacyFile);
        } catch {
            return indexFile; // nothing to migrate
        }

        // The old name was "<server>_<database>.json", which is not
        // injective: the server "A_B" with the database "C" and the server
        // "A" with the database "B_C" both land on "A_B_C.json". The file
        // says which database and which server it holds, so it is only moved
        // to the place of the database it belongs to: the index of another
        // database is never installed here.
        if (!await this._legacyIndexBelongsTo(legacyFile, database, server)) {
            debug(`Legacy index cache ${legacyFile} belongs to another database, not moved to ${indexFile}`);
            return indexFile;
        }

        try {
            await this._ensureIndexDir(path.dirname(indexFile));
            await fs.rename(legacyFile, indexFile);
            debug(`Migrated index cache ${legacyFile} -> ${indexFile}`);
        } catch (error) {
            // Not fatal: the index is simply rebuilt from scratch.
            console.warn(`Could not migrate the index cache ${legacyFile}: ${error.message}`);
        }
        return indexFile;
    }

    // Whether the index cached under the old file name is the one of this
    // database on this server. The old name is not injective, so the content
    // of the file is what says which database it holds. A file that says
    // nothing is left where it is: the reader refuses it anyway.
    async _legacyIndexBelongsTo(legacyFile, database, server) {
        let data;
        try {
            data = JSON.parse(await fs.readFile(legacyFile, 'utf8'));
        } catch {
            return true; // unreadable: nothing can be said about it
        }
        return IndexService._belongsTo(data, { database, server });
    }

    async _ensureIndexDir(dir = this._indexDir) {
        try { await fs.mkdir(dir, { recursive: true }); } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    }

    async _loadIndex(indexFile, expected = null) {
        try {
            const data = JSON.parse(await fs.readFile(indexFile, 'utf8'));
            // Older formats lack per-object columnRefs: treat as no index so
            // every read path (getIndex, getIndexStats) triggers/report rebuild
            if (!SUPPORTED_INDEX_VERSIONS.includes(data.formatVersion)) {
                debug(`Index format ${data.formatVersion || 1} is not read by this version for ${data.database}, ignoring cached file`);
                return null;
            }
            // The file holds the index of another database, or of another
            // server: it is not read, so the Explorer never shows the objects
            // of one database in the place of another one.
            if (!IndexService._belongsTo(data, expected)) {
                debug(`Index cache ${indexFile} belongs to ${data.database} on ${data.server}, not to ${expected.database} on ${expected.server}`);
                return null;
            }
            let dirty = false;
            for (const obj of Object.values(data.objects || {})) {
                if (obj.type && obj.type !== obj.type.trim()) {
                    obj.type = obj.type.trim();
                    dirty = true;
                }
            }
            // The references the server could not bind: an index built
            // before they were told apart is repaired here, from the objects
            // the index itself holds. No rebuild, no query on the server.
            if (this._repairUnresolvedRefs(data)) dirty = true;
            // The repaired index is written back, but a write that fails does
            // not throw the index away: the file on disk is readable, and the
            // index is worth more than the repair - the user would be asked
            // to rebuild a database that is already indexed.
            if (dirty) {
                try {
                    await this._saveIndex(indexFile, data);
                } catch (error) {
                    console.warn('Could not write the repaired index:', error.message);
                }
            }
            debug(`Loaded existing index for ${data.database}: ${Object.keys(data.objects || {}).length} objects`);
            return data;
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('Failed to load index:', error.message);
            return null;
        }
    }

    // Repairs the references an older index could not tell apart:
    //  - a reference the server could not bind, but that names an object of
    //    the database, is a dependency - the module was simply compiled
    //    before the object existed. It is not a hole in the database;
    //  - the 'inserted' / 'deleted' pseudo-tables of a trigger are not
    //    objects at all.
    // The index holds the objects of the database, so the check costs
    // nothing: an index that says otherwise is corrected in place, and the
    // user is never asked to rebuild it.
    _repairUnresolvedRefs(index) {
        const objects = index.objects || {};
        const entries = Object.entries(objects);
        // The qualified name of every object, as the index knows it.
        const known = new Map(entries.map(([key]) => [key.toLowerCase(), key]));
        let repaired = false;
        for (const [, obj] of entries) {
            const refs = obj.unresolvedRefs;
            if (!Array.isArray(refs) || refs.length === 0) continue;
            const kept = [];
            for (const ref of refs) {
                const name = (ref && ref.name) || '';
                const clean = name.replace(/[\[\]]/g, '').toLowerCase();
                // The pseudo-tables of a trigger: they are not objects, and
                // the server reports them as unresolved references.
                const last = clean.split('.').pop();
                if (last === 'inserted' || last === 'deleted') {
                    repaired = true;
                    continue;
                }
                // The target exists in this database: the reference is real.
                const target = ref.local ? IndexService._possibleNames(clean, obj.schema).find(candidate => known.has(candidate)) : null;
                if (target) {
                    repaired = true;
                    const canonical = known.get(target);
                    // It is a dependency of the object, after all.
                    const deps = Array.isArray(obj.dependencies) ? obj.dependencies : [];
                    if (!deps.some(dep => String(dep).replace(/[\[\]]/g, '').toLowerCase() === target)) {
                        deps.push(canonical);
                        obj.dependencies = deps;
                    }
                    continue;
                }
                kept.push(ref);
            }
            if (kept.length !== refs.length) {
                obj.unresolvedRefs = kept;
                repaired = true;
            }
        }
        return repaired;
    }

    _statsFilePath(indexFile) {
        // Its own folder: no database name can collide with it.
        return path.join(path.dirname(indexFile), '_stats', path.basename(indexFile));
    }

    // Keeps the figures of this build next to the index. Never fails the build.
    async _recordStats(indexFile, stats, index, before) {
        if (!this._persistEnabled()) return;
        try {
            const total = Object.keys(index.objects || {}).length;
            const cachedBefore = before && before.objects ? before.objects : {};
            const removed = Object.keys(cachedBefore).filter(key => !(index.objects || {})[key]).length;
            const run = stats.finish({ totalObjects: total, reusedObjects: Math.max(0, total - stats._objects.length), removedObjects: removed });
            run.parserThreads = this._parserPool.threadCount ? this._parserPool.threadCount() : 0;
            const file = this._statsFilePath(indexFile);
            await fs.mkdir(path.dirname(file), { recursive: true });
            let history = null;
            try { history = JSON.parse(await fs.readFile(file, 'utf8')); } catch { /* first run */ }
            // Atomic too: the history of the builds must not be truncated by
            // an interrupted write.
            const temporary = temporaryPath(file);
            try {
                await fs.writeFile(temporary, JSON.stringify(addRun(history, run), null, 2), 'utf8');
                await renameOver(temporary, file);
            } catch (error) {
                // The temporary file must not be left behind.
                await fs.unlink(temporary).catch(() => {});
                throw error;
            }
        } catch (error) {
            console.warn('Could not record the index statistics:', error.message);
        }
    }

    // The recorded builds of a database, latest first: { runs: [...] }.
    // Reads only.
    async getBuildStats(database) {
        const file = this._statsFilePath(this._getIndexFilePath(database, this._getCurrentServerName(), await this._accountScope(database)));
        try {
            return JSON.parse(await fs.readFile(file, 'utf8'));
        } catch {
            return { runs: [] };
        }
    }

    async _saveIndex(indexFile, index, scope = '') {
        if (!this._persistEnabled()) {
            this._memoryIndexes.set(this._memoryKey(index.server || this._getCurrentServerName(), index.database, scope), index);
            return;
        }
        try {
            // Written to a temporary file and renamed: a rename is atomic on
            // the same file system, so an interrupted write never leaves a
            // half-written index behind (which would only be read back as a
            // cache to rebuild - minutes of indexing the user never asked
            // for).
            const temporary = temporaryPath(indexFile);
            try {
                await fs.writeFile(temporary, JSON.stringify(index, null, 2), 'utf8');
                await renameOver(temporary, indexFile);
                debug(`Saved index for ${index.database}: ${Object.keys(index.objects || {}).length} objects`);
            } catch (error) {
                // The temporary file must not be left behind.
                await fs.unlink(temporary).catch(() => {});
                throw error;
            }
        } catch (error) {
            console.error('Failed to save index:', error.message);
            throw error;
        }
    }


}

module.exports = IndexService;
