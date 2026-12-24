'use strict';

const debug = require('../../database/debugLog');
const DatabaseService = require('../../database/DatabaseService');

class DatabaseHandlers {
    constructor(postMessage, databaseService, dependencyService, indexService, getCurrentDatabase) {
        this._post = postMessage;
        this._databaseService = databaseService;
        this._dependencyService = dependencyService;
        this._indexService = indexService;
        this._getCurrentDatabase = getCurrentDatabase;
    }

    async handleGetDatabases() {
        try {
            const databases = await this._databaseService.getDatabases();
            this._post({
                command: 'databasesLoaded',
                databases,
                // The system databases of the instance, so the page can list
                // them apart from the databases of the user.
                systemDatabases: databases.filter(db => DatabaseService.isSystemDatabase(db))
            });

            // Do NOT clear the index of the current database here: getDatabases
            // is called on every (re)connection, and _currentSelectedDatabase
            // stays filled in after a disconnection. Clearing it relaunched a
            // full reindexing of a large database that was already cached.
            // A changed schema is reported by getIndexStatus ("stale") and the
            // user decides whether to update; the persistent cache never needs
            // to be dropped just because the databases are listed.
            this._post({ command: 'requestCurrentDatabase' });
        } catch (error) {
            this._post({ command: 'error', message: `Failed to get databases: ${error.message}` });
        }
    }

    // The names alone, for the selector of a page that has its databases already.
    async handleRefreshDatabases() {
        try {
            const databases = await this._databaseService.getDatabases();
            this._post({ command: 'databasesRefreshed', databases, systemDatabases: databases.filter(db => DatabaseService.isSystemDatabase(db)) });
        } catch (error) {
            console.warn('Could not refresh the list of the databases:', error.message);
        }
    }

    async handleGetObjects(database) {
        try {
            debug(`Getting objects for database: ${database}`);
            const objects = await this._databaseService.getObjects(database);
            this._post({ command: 'objectsLoaded', database, objects });
            debug(`Loaded ${objects.length} objects for database: ${database}`);

            try {
                this._post({ command: 'objectsVisibility', database, complete: await this._databaseService.seesDefinitions(database) });
            } catch (error) {
                console.warn('Could not read what this account sees:', error.message);
            }

            // Best-effort follow-up: sys.dm_db_partition_stats needs VIEW
            // DATABASE STATE - without it the list simply shows no badges.
            try {
                const stats = await this._databaseService.getAllTableStats(database);
                this._post({ command: 'tableStatsLoaded', database, stats });
            } catch (statsError) {
                console.warn('Failed to get table stats:', statsError.message);
            }
        } catch (error) {
            console.error('Error getting objects:', error);
            this._post({ command: 'error', message: `Failed to get objects: ${error.message}`, failed: { what: 'objects', database } });
        }
    }

    // Full-text search in object definitions for the Explorer "in code" scope
    async handleSearchDefinitions(database, searchText) {
        try {
            const objects = await this._databaseService.searchInDefinitions(database, searchText);
            this._post({ command: 'definitionSearchResult', searchText, objects });
        } catch (error) {
            console.error('Definition search failed:', error);
            this._post({ command: 'definitionSearchResult', searchText, objects: [] });
        }
    }

    // Column list for the query tool autocompletion. Best-effort: on failure we
    // return an empty list instead of surfacing an error popup mid-typing.
    async handleGetObjectColumns(database, objectName) {
        try {
            const columns = await this._databaseService.getObjectColumns(database, objectName);
            this._post({ command: 'objectColumnsLoaded', database, objectName, columns });
        } catch (error) {
            console.warn('Failed to get columns for autocomplete:', error.message);
            this._post({ command: 'objectColumnsLoaded', database, objectName, columns: [] });
        }
    }

    // Parameters of a procedure for "EXEC proc @..." completion. Same
    // fail-quiet rule as the column list.
    async handleGetObjectParameters(database, objectName) {
        try {
            const parameters = await this._databaseService.getObjectParameters(database, objectName);
            this._post({ command: 'objectParametersLoaded', database, objectName, parameters });
        } catch (error) {
            console.warn('Failed to get parameters for autocomplete:', error.message);
            this._post({ command: 'objectParametersLoaded', database, objectName, parameters: [] });
        }
    }

    // Object list of a database other than the one currently selected, for a
    // "Database.Schema.Object" reference typed in the query editor. Same
    // lightweight sys.objects query as handleGetObjects, minus the Explorer
    // side effects (table stats follow-up, appState.allObjects) - those only
    // make sense for the database the user actually has open.
    async handleGetAutocompleteObjects(database) {
        try {
            const objects = await this._databaseService.getObjects(database);
            this._post({ command: 'autocompleteObjectsLoaded', database, objects });
        } catch (error) {
            console.warn('Failed to get objects for cross-database autocomplete:', error.message);
            this._post({ command: 'autocompleteObjectsLoaded', database, objects: [] });
        }
    }

    // Whole-database FK list for join-condition autocompletion. Best-effort,
    // same spirit as handleGetObjectColumns: fail quiet, no popup mid-typing.
    async handleGetForeignKeys(database) {
        try {
            const foreignKeys = await this._databaseService.getForeignKeys(database);
            this._post({ command: 'foreignKeysLoaded', database, foreignKeys });
        } catch (error) {
            console.warn('Failed to get foreign keys for autocomplete:', error.message);
            this._post({ command: 'foreignKeysLoaded', database, foreignKeys: [] });
        }
    }

    async handleGetTableDetails(database, tableName) {
        try {
            // Independent reads run in parallel: the mssql pool serves each
            // request on its own connection with its own USE prefix. Stats are
            // best-effort (allocation metadata may need missing permissions).
            const [tableDetails, dependencies, stats] = await Promise.all([
                this._databaseService.getTableDetails(database, tableName),
                this._dependencyService.getDependencies(database, tableName),
                this._databaseService.getTableStats(database, tableName).catch(statsError => {
                    console.warn(`Failed to get table stats for ${tableName}:`, statsError.message);
                    return null;
                })
            ]);

            this._post({
                command: 'tableDetailsLoaded',
                database,
                tableName,
                columns: tableDetails.columns,
                indexes: tableDetails.indexes,
                foreignKeys: tableDetails.foreignKeys,
                dependencies,
                stats
            });
        } catch (error) {
            this._post({ command: 'error', message: `Failed to get table details: ${error.message}`, failed: { what: 'details', database, name: tableName } });
        }
    }

    async handleGetObjectDetails(database, objectName, objectType) {
        try {
            // Independent reads run in parallel, like handleGetTableDetails:
            // the panel shows the object as soon as the last of the three is
            // back, instead of waiting for them one after the other.
            const [objectInfo, dependencies, definition] = await Promise.all([
                this._databaseService.getObjectInfo(database, objectName),
                this._dependencyService.getDependencies(database, objectName),
                // A table has no definition to read.
                objectType === 'Table' ? Promise.resolve(null) : this._databaseService.getObjectDefinition(database, objectName)
            ]);
            this._post({ command: 'objectDetailsLoaded', database, objectName, objectType, objectInfo, dependencies, definition });
        } catch (error) {
            this._post({ command: 'error', message: `Failed to get object details: ${error.message}`, failed: { what: 'details', database, name: objectName } });
        }
    }

    // Same as getTableDetails/getObjectDetails, but the caller doesn't know
    // the object's type yet - e.g. a 3-part "database.schema.object" reference
    // in the query editor, pointing at a database whose object list was never
    // loaded into the Explorer tree. Resolves the type first, then delegates.
    async handleGetObjectDetailsAuto(database, objectName) {
        try {
            const objectInfo = await this._databaseService.getObjectInfo(database, objectName);
            if (!objectInfo) {
                this._post({ command: 'error', message: `Object not found: ${database}.${objectName}`, failed: { what: 'details', database, name: objectName } });
                return;
            }
            if (objectInfo.object_type === 'Table') {
                await this.handleGetTableDetails(database, objectName);
            } else {
                await this.handleGetObjectDetails(database, objectName, objectInfo.object_type);
            }
        } catch (error) {
            this._post({ command: 'error', message: `Failed to get object details: ${error.message}`, failed: { what: 'details', database, name: objectName } });
        }
    }

    // === The handlers the page does not ask for (any more) ===
    //
    // The page rewrote its Explorer and dropped these three calls, so nothing
    // asks for them and nothing reads their answers. They are kept because
    // the services behind them are wanted (the row count in particular is
    // exact, COUNT_BIG, where the badge of the Explorer is an estimate read
    // from the allocation metadata) - but they are RESERVED: a page that asks
    // for one has to handle its answer.
    //
    // test/webviewProtocol.test.js watches that: the day the page sends
    // 'searchObjects', 'getTableRowCount' or 'getTableSampleData', the test
    // fails until the matching '...Result' case is added to the page.
    async handleSearchObjects(database, searchPattern, objectTypes) {
        try {
            const objects = await this._databaseService.searchObjects(database, searchPattern, objectTypes);
            this._post({ command: 'searchObjectsResult', objects });
        } catch (error) {
            this._post({ command: 'error', message: `Failed to search objects: ${error.message}` });
        }
    }

    async handleGetTableRowCount(database, tableName) {
        try {
            const rowCount = await this._databaseService.getTableRowCount(database, tableName);
            this._post({ command: 'tableRowCountResult', tableName, rowCount });
        } catch (error) {
            this._post({ command: 'error', message: `Failed to get table row count: ${error.message}` });
        }
    }

    async handleGetTableSampleData(database, tableName, limit = 100) {
        try {
            const sampleData = await this._databaseService.getTableSampleData(database, tableName, limit);
            this._post({ command: 'tableSampleDataResult', tableName, sampleData });
        } catch (error) {
            this._post({ command: 'error', message: `Failed to get table sample data: ${error.message}` });
        }
    }

    // Column lineage from the in-memory index. If indexing is in flight the
    // lookup awaits it (getIndex dedups concurrent calls). usage: null means
    // "unavailable" so the UI can distinguish it from "no references".
    async handleGetColumnUsage(database, tableName) {
        try {
            const usage = await this._indexService.getColumnUsage(database, tableName);
            const partial = usage ? await this._indexService.getPartialReaders(database, tableName) : [];
            this._post({ command: 'columnUsageResult', tableName, usage, partial });
        } catch (error) {
            console.warn('Column usage lookup failed:', error.message);
            this._post({ command: 'columnUsageResult', tableName, usage: null });
        }
    }

    async handleGetDependencyTree(database, objectName, maxDepth = 3) {
        try {
            const dependencyTree = await this._dependencyService.getDependencyTree(database, objectName, maxDepth);
            this._post({ command: 'dependencyTreeResult', database, objectName, dependencyTree });
        } catch (error) {
            this._post({ command: 'error', message: `Failed to get dependency tree: ${error.message}` });
        }
    }

    // Reserved too, like the three handlers above: the page does not ask for
    // it any more, and test/webviewProtocol.test.js says so.
    async handleGetImpactAnalysis(database, objectName) {
        try {
            const impactAnalysis = await this._dependencyService.getImpactAnalysis(database, objectName);
            this._post({ command: 'impactAnalysisResult', objectName, impactAnalysis });
        } catch (error) {
            this._post({ command: 'error', message: `Failed to get impact analysis: ${error.message}` });
        }
    }
}

module.exports = DatabaseHandlers;
