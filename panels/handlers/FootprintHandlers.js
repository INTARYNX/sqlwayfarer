'use strict';

// Bridges the webview "Write footprint" view to the WriteFootprintService: given
// a programmable object, returns every table it reads/writes including the
// tables reached only through trigger cascades, plus the FK edges between them.
class FootprintHandlers {
    constructor(postMessage, footprintService, dataDictionaryService, getCurrentDatabase, relatedTablesService, databaseService) {
        this._post = postMessage;
        this._service = footprintService;
        this._dataDictionaryService = dataDictionaryService;
        this._getCurrentDatabase = getCurrentDatabase;
        this._relatedTablesService = relatedTablesService;
        this._databaseService = databaseService;
    }

    async handleGetWriteFootprint(database, objectName) {
        const db = database || this._getCurrentDatabase();
        if (!db || !objectName) {
            this._post({ command: 'writeFootprintResult', success: false, message: 'No object selected.' });
            return;
        }
        try {
            const footprint = await this._service.analyze(db, objectName);
            this._post({ command: 'writeFootprintResult', success: true, objectName, footprint });
        } catch (error) {
            console.error('Write footprint failed:', error);
            this._post({ command: 'writeFootprintResult', success: false, objectName, message: error.message });
        }
    }

    // Lean per-table documentation for the footprint's tables (Schema/Tables tabs).
    async handleGetFootprintDoc(database, tableNames) {
        const db = database || this._getCurrentDatabase();
        if (!db) {
            this._post({ command: 'footprintDocResult', success: false, message: 'No database selected.' });
            return;
        }
        try {
            const doc = await this._dataDictionaryService.collectTablesDoc(db, tableNames || []);
            this._post({ command: 'footprintDocResult', success: true, doc });
        } catch (error) {
            console.error('Footprint doc failed:', error);
            this._post({ command: 'footprintDocResult', success: false, message: error.message });
        }
    }

    // The Schema tab's "Expand" action: tables linked to the given set by an
    // FK (chased up to `depth` hops - real adjacency), plus tables commonly
    // used alongside it by other procedures/views (mined from the cached
    // index, found once, never chased hop by hop) - never fetched until
    // asked for. Used both by the panel's own Expand (depth from the panel)
    // and by a single table's "Add adjacent tables" context-menu action
    // (depth 1).
    async handleGetRelatedTables(database, tableNames, depth) {
        const db = database || this._getCurrentDatabase();
        if (!db) {
            this._post({ command: 'relatedTablesResult', success: false, message: 'No database selected.' });
            return;
        }
        try {
            const related = await this._relatedTablesService.relatedTables(db, tableNames || [], depth);
            this._post({ command: 'relatedTablesResult', success: true, related });
        } catch (error) {
            console.error('Related tables failed:', error);
            this._post({ command: 'relatedTablesResult', success: false, message: error.message });
        }
    }

    // The tables of the database with their column names: the tables panel of
    // the Schema tab, which is searched by table name or by column name.
    async handleGetSchemaCatalog(database) {
        const db = database || this._getCurrentDatabase();
        if (!db) {
            this._post({ command: 'schemaCatalogResult', success: false, message: 'No database selected.' });
            return;
        }
        try {
            const tables = await this._databaseService.getTableColumnCatalog(db);
            this._post({ command: 'schemaCatalogResult', success: true, database: db, tables });
        } catch (error) {
            console.error('Schema catalog failed:', error);
            this._post({ command: 'schemaCatalogResult', success: false, message: error.message });
        }
    }

    // The tables the database's code uses most: the proposal of the tables
    // panel's second list. Nothing is added to the schema on its own - the
    // user picks the ones they want.
    async handleGetFrequentTables(database) {
        const db = database || this._getCurrentDatabase();
        if (!db) {
            this._post({ command: 'frequentTablesResult', success: false, message: 'No database selected.' });
            return;
        }
        try {
            const result = await this._relatedTablesService.frequentlyUsed(db);
            this._post({ command: 'frequentTablesResult', success: true, database: db, tables: result.tables, available: result.available });
        } catch (error) {
            console.error('Frequent tables failed:', error);
            this._post({ command: 'frequentTablesResult', success: false, message: error.message });
        }
    }

    // "Add table": once a table is added by hand, every FK among the whole
    // set now on screen (seed, FK/usage neighbors, previously added tables)
    // is recomputed fresh, so an FK to or from the new table is never missed.
    // requestId is echoed back as-is: onDidReceiveMessage does not serialize
    // overlapping calls (it never awaits one handler before starting the
    // next), so two of these in flight at once - Expand then Add table
    // before the first's round trip returns - can resolve out of order. The
    // webview matches each response back to the table set it actually asked
    // about by this id, not by assuming arrival order.
    async handleGetRelationshipsAmong(database, tableNames, requestId) {
        const db = database || this._getCurrentDatabase();
        if (!db) {
            this._post({ command: 'relationshipsAmongResult', success: false, message: 'No database selected.', requestId });
            return;
        }
        try {
            const relationships = await this._relatedTablesService.relationshipsAmong(db, tableNames || []);
            this._post({ command: 'relationshipsAmongResult', success: true, relationships, requestId });
        } catch (error) {
            console.error('Relationships among failed:', error);
            this._post({ command: 'relationshipsAmongResult', success: false, message: error.message, requestId });
        }
    }
}

module.exports = FootprintHandlers;
