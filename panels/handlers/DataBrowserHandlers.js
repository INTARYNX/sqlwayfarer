'use strict';

const fs = require('fs').promises;
const {
    FIND_OBJECT_SQL, OBJECT_COLUMNS_SQL, OBJECT_KEYS_SQL,
    PAGE_SIZE, formatColumnType, columnEditable, readOnlyColumnReason,
    formatValue, buildCountQuery, buildPageQuery, resolvePageSize, buildChangeScript
} = require('../../database/dataBrowser');
const {
    decodeImportBuffer, analyzeImport, importPreview, buildImportScript
} = require('../../database/csvImport');
const {
    splitColumnType, unwrapDefault, buildCreateTableScript, buildAlterTableScript, readIndexDefinition,
    TABLE_DESIGN_COLUMNS_SQL, TABLE_DESIGN_INDEXES_SQL, TABLE_DESIGN_FOREIGN_KEYS_SQL,
    TABLE_DESIGN_CHECKS_SQL, TABLE_DESIGN_REFERENCES_SQL, TABLE_DESIGN_STATISTICS_SQL, TABLE_DESIGN_DESCRIPTION_SQL, TABLE_DESIGN_TEMPORAL_SQL, xmlCollection, plainName, COLLATIONS_SQL,
    TARGET_COLUMNS_SQL
} = require('../../database/tableDesigner');
const { TABLE_DESIGN_BOUND_SQL, TABLE_DESIGN_POLICIES_SQL, readBoundModules } = require('../../database/boundModules');
const { readDdlTriggers, readServerTriggers, scriptNotes } = require('../../database/ddlTriggers');

// === Data Browser handler ===================================================
// Reads the columns and key of one table or view, pages of its rows (with the
// search box), and turns the edits staged in the page into the SQL script they
// generate. Preview and Open in query only build text: this handler never
// executes a modification script. Tables and views are listed by the shared
// side panel's instance tree, so there is no separate list query here.
//
// The loaded rows stay here, keyed by row id, so the page only echoes ids and
// cell text: a primary key value that is not edited keeps its exact text and
// the time zone of a datetimeoffset survives the round trip. Row ids are
// derived from the key values, so they are the same when a page is read again
// (going to another page and back keeps the pending edits on the right rows).
// What a constraint has beyond its text: written again when it has to be dropped for a while.
function constraintState(row) {
    return {
        ...(row.is_disabled ? { disabled: true } : {}),
        ...(row.is_not_trusted ? { notTrusted: true } : {}),
        ...(row.is_not_for_replication ? { notForReplication: true } : {}),
        ...(row.properties_json ? { properties: JSON.parse(row.properties_json) } : {})
    };
}

// The description of a column, and its other extended properties.
function describedBy(json) {
    const all = json ? JSON.parse(json) : [];
    const description = all.find(property => property.name === 'MS_Description');
    const properties = all.filter(property => property !== description);
    return { ...(description ? { description: String(description.value) } : {}), ...(properties.length ? { properties } : {}) };
}

// Rows of one item each on several lines: one entry per key, in the order of the rows.
function grouped(rows, keyOf, start, add) {
    const entries = new Map();
    for (const row of rows || []) {
        const key = keyOf(row);
        if (!entries.has(key)) entries.set(key, start(row));
        add(entries.get(key), row);
    }
    return [...entries.values()];
}

class DataBrowserHandlers {
    constructor(post, { connectionManager, now = () => new Date(), importFileUi = null, readFile = filePath => fs.readFile(filePath) }) {
        this._post = post;
        this._connectionManager = connectionManager;
        this._now = now;
        this._importFileUi = importFileUi;
        this._readFile = readFile;
        this._table = null; // { meta, rows: Map(rowId -> { cells }), keyIds: Map(keyText -> rowId), nextRowId }
        this._designer = null; // { database, schema, name, original } of the table open in the table designer
        // The CSV/TXT file currently being imported: { database, schema, name, fileName, text, analysis, mapping }
        this._import = null;
        this._seq = 0;
    }

    reset() {
        this._seq++;
        this._table = null;
        this._designer = null;
        this._import = null;
    }

    _error(action, error, extra = {}) {
        this._post({
            command: 'dataBrowserError',
            action,
            message: error && error.message ? error.message : String(error),
            ...extra
        });
    }

    // === Metadata of one table or view ======================================

    async _readMetadata(database, schema, name) {
        if (!database) throw new Error('No database selected.');
        if (!schema || !name) throw new Error('Pick a table or a view.');
        const found = await this._connectionManager.executeQueryInDatabase(database, FIND_OBJECT_SQL, { schema, name });
        const objectRow = found.recordset && found.recordset[0];
        if (!objectRow) throw new Error(`The table or view ${schema}.${name} was not found in ${database}.`);
        const objectId = objectRow.object_id;
        const isTable = objectRow.object_type === 'U';
        const insteadOf = String(objectRow.instead_of || '').split('\n').filter(Boolean).map(line => ({ event: line.slice(0, line.indexOf(' ')), trigger: line.slice(line.indexOf(' ') + 1) }));

        const cols = await this._connectionManager.executeQueryInDatabase(database, OBJECT_COLUMNS_SQL, { objectId });
        const columns = (cols.recordset || []).map(row => {
            const dataType = String(row.data_type || '');
            const baseType = String(row.base_type || dataType).toLowerCase();
            const column = {
                name: row.name,
                type: formatColumnType(dataType, row.max_length, row.precision, row.scale),
                // The system type with its arguments: the declared type of an
                // alias type (dbo.Price) does not say them.
                storageType: formatColumnType(baseType, row.max_length, row.precision, row.scale),
                baseType,
                nullable: !!row.is_nullable,
                identity: !!row.is_identity,
                computed: !!row.is_computed,
                generated: !!row.generated_always
            };
            column.editable = columnEditable(column);
            column.readOnlyReason = column.editable ? null : readOnlyColumnReason(column);
            return column;
        });
        if (columns.length === 0) throw new Error(`${schema}.${name} has no readable columns.`);
        if (!isTable) {
            // A view has no editable cells whatever its columns look like.
            for (const column of columns) {
                column.editable = false;
                column.readOnlyReason = 'Views are read-only in the Data Browser.';
            }
        }

        // The primary key if there is one, else the first unique index whose
        // key columns are all NOT NULL (a nullable unique column can hold
        // several NULLs and cannot tell rows apart).
        let key = [];
        if (isTable) {
            const keys = await this._connectionManager.executeQueryInDatabase(database, OBJECT_KEYS_SQL, { objectId });
            const indexes = [];
            let current = null;
            for (const row of keys.recordset || []) {
                if (!current || current.indexId !== row.index_id) {
                    current = { indexId: row.index_id, columns: [], hasNullable: false };
                    indexes.push(current);
                }
                if (Number(row.key_ordinal) > 0) {
                    current.columns.push(row.column_name);
                    if (row.is_nullable) current.hasNullable = true;
                }
            }
            const chosen = indexes.find(index => index.columns.length > 0 && !index.hasNullable);
            key = chosen ? chosen.columns : [];
        }

        const editable = isTable && key.length > 0 && columns.some(column => column.editable);
        let readOnlyReason = null;
        if (!isTable) readOnlyReason = 'Views are read-only in the Data Browser.';
        else if (key.length === 0) readOnlyReason = 'No primary key or unique key of NOT NULL columns: rows cannot be addressed safely, so this table is read-only.';
        else if (!columns.some(column => column.editable)) readOnlyReason = 'Every column is computed, identity or of a type that cannot be edited.';

        return { database, schema, name, type: isTable ? 'table' : 'view', columns, key, editable, readOnlyReason, insteadOf };
    }

    _publicMeta(meta) {
        return {
            database: meta.database, schema: meta.schema, name: meta.name, type: meta.type,
            columns: meta.columns.map(column => ({
                name: column.name, type: column.type, storageType: column.storageType, baseType: column.baseType,
                nullable: column.nullable, identity: column.identity, computed: column.computed,
                editable: column.editable, readOnlyReason: column.readOnlyReason
            })),
            key: meta.key, editable: meta.editable, readOnlyReason: meta.readOnlyReason
        };
    }

    // === Reading rows =======================================================

    async _loadPage(state, search, offset, limit) {
        const meta = state.meta;
        const normalizedSearch = String(search == null ? '' : search).trim();
        const count = buildCountQuery(meta, normalizedSearch);
        const countResult = await this._connectionManager.executeQueryInDatabase(meta.database, count.sql, count.params);
        const first = countResult.recordset && countResult.recordset[0];
        const totalRows = Number(first ? first.total : 0) || 0;

        let safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
        if (totalRows === 0) safeOffset = 0;
        else if (safeOffset >= totalRows) safeOffset = Math.floor((totalRows - 1) / limit) * limit;

        const rows = [];
        if (totalRows > 0) {
            const page = buildPageQuery(meta, { search: normalizedSearch, offset: safeOffset, limit });
            const result = await this._connectionManager.executeQueryInDatabase(meta.database, page.sql, page.params);
            const keyIndexes = meta.key.map(keyName => meta.columns.findIndex(column => column.name.toLowerCase() === keyName.toLowerCase()));
            for (const record of result.recordset || []) {
                const cells = meta.columns.map((column, index) => formatValue(record[`c${index}`]));
                let id;
                if (keyIndexes.length > 0) {
                    const keyText = JSON.stringify(keyIndexes.map(index => cells[index]));
                    id = state.keyIds.get(keyText);
                    if (!id) {
                        id = `r${state.nextRowId++}`;
                        state.keyIds.set(keyText, id);
                    }
                } else {
                    id = `r${state.nextRowId++}`;
                }
                state.rows.set(id, { cells });
                rows.push({ id, cells });
            }
        }
        return { rows, totalRows, offset: safeOffset, limit, search: normalizedSearch };
    }

    async handleOpen(database, schema, name, requestId) {
        try {
            const meta = await this._readMetadata(database, schema, name);
            const state = { meta, rows: new Map(), keyIds: new Map(), nextRowId: 1 };
            this._table = state;
            this._import = null;
            const page = await this._loadPage(state, '', 0, PAGE_SIZE);
            if (this._table !== state) return; // another open superseded this one
            this._post({
                command: 'dataBrowserTable',
                requestId, database, schema, name,
                meta: this._publicMeta(meta),
                ...page
            });
        } catch (error) {
            this._error('open', error, { requestId, database, schema, name });
        }
    }

    async handlePage(database, schema, name, options, requestId) {
        try {
            const state = this._table;
            if (!state || state.meta.database !== database || state.meta.schema !== schema || state.meta.name !== name) {
                throw new Error('Reload the table first.');
            }
            const opts = options || {};
            if (opts.reloadStructure === true) {
                await this._reloadPage(state, opts, requestId);
                return;
            }
            // A fresh read (Refresh, a new search, a reload) starts a
            // clean cache: the page has no pending edit that points at old ids.
            if (opts.resetCache === true) {
                state.rows.clear();
                state.keyIds.clear();
            }
            const limit = resolvePageSize(opts.limit);
            const search = typeof opts.search === 'string' ? opts.search : '';
            const page = await this._loadPage(state, search, opts.offset, limit);
            if (this._table !== state) return;
            this._post({ command: 'dataBrowserPage', requestId, database, schema, name, ...page });
        } catch (error) {
            this._error('page', error, { requestId, database, schema, name });
        }
    }

    // Refresh: the columns and the key are read again too, a query may have
    // altered the table since it was opened. The new state replaces the old
    // one only once its rows are there.
    async _reloadPage(state, opts, requestId) {
        const { database, schema, name } = state.meta;
        const meta = await this._readMetadata(database, schema, name);
        const fresh = { meta, rows: new Map(), keyIds: new Map(), nextRowId: state.nextRowId };
        const search = typeof opts.search === 'string' ? opts.search : '';
        const page = await this._loadPage(fresh, search, opts.offset, resolvePageSize(opts.limit));
        if (this._table !== state) return;
        this._table = fresh;
        this._import = null;
        this._post({ command: 'dataBrowserPage', requestId, database, schema, name, meta: this._publicMeta(meta), ...page });
    }

    // === Turning staged changes into SQL ====================================

    _requireTable(database, schema, name) {
        const state = this._table;
        if (!state || state.meta.database !== database || state.meta.schema !== schema || state.meta.name !== name) {
            throw new Error('The table was reloaded or closed. Open it again and redo your changes.');
        }
        return state;
    }

    _resolveChanges(state, changes) {
        const meta = state.meta;
        if (!meta.editable) throw new Error(meta.readOnlyReason || 'This object is read-only.');
        if (!changes || typeof changes !== 'object') throw new Error('There are no changes to generate.');

        const indexByName = new Map(meta.columns.map((column, index) => [column.name.toLowerCase(), index]));
        const columnOf = columnName => {
            const index = indexByName.get(String(columnName).toLowerCase());
            if (index === undefined) throw new Error(`Unknown column: ${columnName}.`);
            return { column: meta.columns[index], index };
        };
        const keyOfRow = rowId => {
            const row = state.rows.get(rowId);
            if (!row) throw new Error('The row data is stale. Refresh the table and make your changes again.');
            const key = {};
            for (const keyName of meta.key) {
                const { column, index } = columnOf(keyName);
                key[column.name] = row.cells[index];
            }
            return key;
        };
        const cellsOf = rawCells => {
            const cells = [];
            const seen = new Set();
            for (const cell of Array.isArray(rawCells) ? rawCells : []) {
                const { column } = columnOf(cell.column);
                if (!columnEditable(column)) throw new Error(`[${column.name}] is read-only: ${column.readOnlyReason || 'generated by the server'}`);
                const lower = column.name.toLowerCase();
                if (seen.has(lower)) throw new Error(`[${column.name}] appears twice in one row.`);
                seen.add(lower);
                cells.push({ column: column.name, value: cell.value === null || cell.value === undefined ? null : String(cell.value) });
            }
            return cells;
        };

        const resolved = { deletes: [], updates: [], inserts: [] };
        for (const rowId of Array.isArray(changes.deletes) ? changes.deletes : []) {
            resolved.deletes.push({ key: keyOfRow(rowId) });
        }
        for (const update of Array.isArray(changes.updates) ? changes.updates : []) {
            const rowId = update && update.rowId;
            const key = keyOfRow(rowId);
            const row = state.rows.get(rowId);
            const cells = [];
            for (const cell of cellsOf(update && update.cells)) {
                const { column, index } = columnOf(cell.column);
                const original = row.cells[index];
                const same = original === null ? cell.value === null : cell.value === original;
                if (!same) cells.push({ column: column.name, value: cell.value, original });
            }
            if (cells.length > 0) resolved.updates.push({ key, cells });
        }
        for (const insert of Array.isArray(changes.inserts) ? changes.inserts : []) {
            resolved.inserts.push({ cells: cellsOf(insert && insert.cells) });
        }
        if (resolved.deletes.length + resolved.updates.length + resolved.inserts.length === 0) {
            throw new Error('There are no changes to generate.');
        }
        return resolved;
    }

    _build(database, schema, name, changes) {
        const state = this._requireTable(database, schema, name);
        const resolved = this._resolveChanges(state, changes);
        return buildChangeScript(state.meta, resolved, { now: this._now(), database });
    }

    // Preview: only text, nothing is executed.
    async handlePreview(database, schema, name, changes, requestId) {
        try {
            const built = this._build(database, schema, name, changes);
            this._post({
                command: 'dataBrowserPreview',
                requestId, database, schema, name,
                script: built.script, steps: built.steps, summary: built.summary
            });
        } catch (error) {
            this._error('preview', error, { requestId, database, schema, name });
        }
    }

    // The SQL in a new query tab, for review or changes; still nothing runs.
    async handleOpenQuery(database, schema, name, changes, requestId) {
        try {
            const built = this._build(database, schema, name, changes);
            this._post({
                command: 'scriptGenerated',
                objectName: `${schema}.${name}`,
                scriptType: 'data-browser',
                script: built.script,
                preview: false,
                database
            });
            this._post({ command: 'dataBrowserScriptOpened', requestId, database, schema, name });
        } catch (error) {
            this._error('script', error, { requestId, database, schema, name });
        }
    }

    // === CSV / TXT import ===================================================
    // The file is read and parsed here once; the dialog re-parses it when the
    // delimiter or header row changes, and the INSERT script is built from the
    // mapping the page sends. Nothing is executed - the script goes to the
    // preview dialog, then a query tab, like the other Data Browser scripts.

    _requireImport(database, schema, name) {
        const state = this._requireTable(database, schema, name);
        const importState = this._import;
        if (!importState || importState.database !== database || importState.schema !== schema || importState.name !== name) {
            throw new Error('Choose a CSV or TXT file first.');
        }
        return { state, importState };
    }

    async handleImportPick(database, schema, name, requestId) {
        try {
            const state = this._requireTable(database, schema, name);
            if (state.meta.type !== 'table') throw new Error('Only tables can be imported into.');
            if (!state.meta.columns.some(column => columnEditable(column))) {
                throw new Error('This table has no writable column to import into.');
            }
            if (!this._importFileUi) throw new Error('No file dialog is available.');
            const filePath = await this._importFileUi.pickFile();
            if (!filePath) {
                this._post({ command: 'dataBrowserImportCancelled', requestId });
                return;
            }
            // The table may have been closed or replaced while the dialog was open.
            if (this._table !== state) throw new Error('The table changed while the file was being chosen. Open it again.');
            const bytes = await this._readFile(filePath);
            const text = decodeImportBuffer(bytes);
            const analysis = analyzeImport(text, state.meta);
            const fileName = String(filePath).split(/[\\/]/).filter(Boolean).pop() || 'file.csv';
            this._import = { database, schema, name, path: filePath, fileName, text, analysis, mapping: null };
            this._post({
                command: 'dataBrowserImportReady', requestId, database, schema, name, fileName,
                preview: importPreview(analysis)
            });
        } catch (error) {
            this._error('importPick', error, { requestId, database, schema, name });
        }
    }

    async handleImportOptions(database, schema, name, options, requestId) {
        try {
            const { state, importState } = this._requireImport(database, schema, name);
            const opts = options || {};
            const analysis = analyzeImport(importState.text, state.meta, {
                delimiter: opts.delimiter === undefined ? importState.analysis.delimiter : opts.delimiter,
                hasHeader: opts.hasHeader === undefined ? importState.analysis.hasHeader : !!opts.hasHeader
            });
            importState.analysis = analysis;
            this._post({
                command: 'dataBrowserImportReady', requestId, database, schema, name,
                fileName: importState.fileName, preview: importPreview(analysis)
            });
        } catch (error) {
            this._error('importOptions', error, { requestId, database, schema, name });
        }
    }

    async handleImportScript(database, schema, name, mapping, requestId) {
        try {
            const { state, importState } = this._requireImport(database, schema, name);
            const built = buildImportScript(state.meta, importState.analysis.dataRows, mapping, {
                database,
                now: this._now(),
                columnCount: importState.analysis.columnCount,
                delimiter: importState.analysis.delimiter
            });
            importState.mapping = mapping;
            this._post({
                command: 'dataBrowserImportPreview', requestId, database, schema, name,
                fileName: importState.fileName,
                script: built.script, steps: built.steps, summary: built.summary
            });
        } catch (error) {
            this._error('importScript', error, { requestId, database, schema, name });
        }
    }

    async handleImportOpenQuery(database, schema, name, requestId) {
        try {
            const { state, importState } = this._requireImport(database, schema, name);
            if (!importState.mapping) throw new Error('Generate the SQL from the import dialog first.');
            const built = buildImportScript(state.meta, importState.analysis.dataRows, importState.mapping, {
                database,
                now: this._now(),
                columnCount: importState.analysis.columnCount,
                delimiter: importState.analysis.delimiter
            });
            this._post({
                command: 'scriptGenerated',
                objectName: `${schema}.${name}`,
                scriptType: 'csv-import',
                script: built.script,
                preview: false,
                database
            });
            this._post({ command: 'dataBrowserScriptOpened', requestId, database, schema, name });
        } catch (error) {
            this._error('importQuery', error, { requestId, database, schema, name });
        }
    }

    // === Table designer =====================================================
    // Reads the full definition of one table (defaults, identity, indexes,
    // foreign keys) for the designer form, lists the columns of a referenced
    // table for the foreign key picker, and turns a table design into the SQL
    // that creates or alters it. The script is only text: nothing here runs it.

    async _readTableDesign(database, schema, name) {
        if (!database) throw new Error('No database selected.');
        if (!schema || !name) throw new Error('Pick a table.');
        const found = await this._connectionManager.executeQueryInDatabase(database, FIND_OBJECT_SQL, { schema, name });
        const objectRow = found.recordset && found.recordset[0];
        if (!objectRow) throw new Error(`The table ${schema}.${name} was not found in ${database}.`);
        if (objectRow.object_type !== 'U') throw new Error(`${schema}.${name} is a view: only tables can be designed.`);
        const objectId = objectRow.object_id;

        const colRows = await this._connectionManager.executeQueryInDatabase(database, TABLE_DESIGN_COLUMNS_SQL, { objectId });
        const columns = (colRows.recordset || []).map(row => {
            const dataType = String(row.data_type || '');
            const typeText = formatColumnType(dataType, row.max_length, row.precision, row.scale);
            const collection = xmlCollection(row);
            // A type of the user is written with its schema, and as it was created.
            const alias = row.is_user_defined && row.type_schema ? `${plainName(row.type_schema)}.${plainName(dataType)}` : '';
            const split = collection ? { type: 'xml', args: collection } : alias ? { type: alias, args: '' } : splitColumnType(typeText);
            return {
                name: row.name,
                type: split.type,
                args: split.args,
                typeText: collection ? `xml(${collection})` : alias || typeText,
                ...(row.is_rowguidcol ? { rowGuid: true } : {}),
                ...(row.is_ansi_padded === false && /^(?:var)?(?:char|binary)$/i.test(row.base_type || dataType) ? { ansiPadded: false } : {}),
                ...(row.permissions_json ? { permissions: JSON.parse(row.permissions_json) } : {}),
                ...(row.generated_always_type ? { generated: true } : {}),
                baseType: String(row.base_type || dataType).toLowerCase(),
                nullable: !!row.is_nullable,
                identity: !!row.is_identity,
                identitySeed: row.seed_value != null ? formatValue(row.seed_value) : null,
                identityIncrement: row.increment_value != null ? formatValue(row.increment_value) : null,
                ...(row.own_collation ? { collation: row.own_collation } : {}),
                ...(row.is_sparse ? { sparse: true } : {}),
                ...(row.masking_function ? { mask: row.masking_function } : {}),
                computed: !!row.is_computed,
                computedDefinition: row.computed_definition || null,
                ...(row.is_persisted ? { persisted: true } : {}),
                ...describedBy(row.properties_json),
                defaultName: row.default_name || null,
                defaultValue: row.default_definition ? unwrapDefault(row.default_definition) : ''
            };
        });
        if (columns.length === 0) throw new Error(`${schema}.${name} has no readable columns.`);

        const { primaryKey, indexes } = await this._readDesignIndexes(database, objectId);

        const fkRows = await this._connectionManager.executeQueryInDatabase(database, TABLE_DESIGN_FOREIGN_KEYS_SQL, { objectId });
        const foreignKeysByFk = new Map();
        for (const row of fkRows.recordset || []) {
            let entry = foreignKeysByFk.get(row.fk_name);
            if (!entry) {
                entry = {
                    name: row.fk_name,
                    columns: [],
                    refSchema: row.ref_schema,
                    refTable: row.ref_table,
                    refColumns: [],
                    onDelete: String(row.on_delete || 'NO_ACTION').replace(/_/g, ' '),
                    onUpdate: String(row.on_update || 'NO_ACTION').replace(/_/g, ' '),
                    ...constraintState(row)
                };
                foreignKeysByFk.set(row.fk_name, entry);
            }
            entry.columns.push(row.column_name);
            entry.refColumns.push(row.ref_column);
        }

        const checkRows = await this._connectionManager.executeQueryInDatabase(database, TABLE_DESIGN_CHECKS_SQL, { objectId });
        const checks = (checkRows.recordset || []).map(row => ({
            name: row.check_name,
            expression: unwrapDefault(row.check_definition || ''),
            ...constraintState(row)
        }));

        const referenceRows = await this._connectionManager.executeQueryInDatabase(database, TABLE_DESIGN_REFERENCES_SQL, { objectId });
        const references = grouped(referenceRows.recordset, row => `${row.parent_schema}.${row.parent_table}.${row.reference_name}`, row => ({
            name: row.reference_name, schema: row.parent_schema, table: row.parent_table, self: !!row.is_self, keyIndex: row.key_index,
            columns: [], refColumns: [],
            onDelete: String(row.on_delete || 'NO_ACTION').replace(/_/g, ' '),
            onUpdate: String(row.on_update || 'NO_ACTION').replace(/_/g, ' '),
            ...constraintState(row)
        }), (entry, row) => { entry.columns.push(row.column_name); entry.refColumns.push(row.ref_column); });

        const statistics = await this._readDesignStatistics(database, objectId);
        const bound = await this._readBoundModules(database, objectId);
        const temporal = await this._readTemporal(database, objectId);

        const descriptionRows = await this._connectionManager.executeQueryInDatabase(database, TABLE_DESIGN_DESCRIPTION_SQL, { objectId });
        const description = String((descriptionRows.recordset && descriptionRows.recordset[0] && descriptionRows.recordset[0].table_description) || '');

        return {
            schema,
            name,
            description,
            columns,
            primaryKey,
            indexes,
            foreignKeys: [...foreignKeysByFk.values()],
            checks,
            references,
            statistics,
            bound,
            policies: await this._readOrNone(database, TABLE_DESIGN_POLICIES_SQL, objectId),
            changeTracking: (await this._readOrNone(database, 'SELECT object_id FROM sys.change_tracking_tables WHERE object_id = @objectId', objectId)).length > 0,
            ...(temporal ? { temporal } : {})
        };
    }

    async _readDesignIndexes(database, objectId) {
        const indexRows = await this._connectionManager.executeQueryInDatabase(database, TABLE_DESIGN_INDEXES_SQL, { objectId });
        const indexesById = new Map();
        const indexOrder = [];
        for (const row of indexRows.recordset || []) {
            let entry = indexesById.get(row.index_id);
            if (!entry) {
                entry = {
                    indexId: row.index_id,
                    name: row.index_name,
                    primaryKey: !!row.is_primary_key,
                    unique: !!row.is_unique,
                    constraint: !!row.is_unique_constraint,
                    columns: [],
                    rows: []
                };
                indexesById.set(row.index_id, entry);
                indexOrder.push(entry);
            }
            entry.rows.push(row);
            if (Number(row.key_ordinal) > 0 && row.column_name) entry.columns.push(row.column_name);
        }
        const primaryKeyEntry = indexOrder.find(index => index.primaryKey) || null;
        // How each one is made: what an ALTER COLUMN has to drop is created again as it was.
        const withDefinition = (index, entry) => {
            const definition = readIndexDefinition(entry.rows[0], entry.rows);
            return definition ? { ...index, definition } : index;
        };
        const primaryKey = primaryKeyEntry ? withDefinition({ name: primaryKeyEntry.name, columns: primaryKeyEntry.columns }, primaryKeyEntry) : null;
        const indexes = indexOrder
            .filter(index => !index.primaryKey && index.name && index.rows.some(row => row.column_name))
            .map(index => withDefinition({ name: index.name, unique: index.unique, columns: index.columns, isConstraint: index.constraint }, index));
        return { primaryKey, indexes };
    }

    async _readDesignStatistics(database, objectId) {
        const statisticsRows = await this._connectionManager.executeQueryInDatabase(database, TABLE_DESIGN_STATISTICS_SQL, { objectId });
        return grouped(statisticsRows.recordset, row => row.statistics_name, row => ({
            name: row.statistics_name, columns: [], filter: row.filter_definition || null, noRecompute: !!row.no_recompute
        }), (entry, row) => entry.columns.push(row.column_name));
    }

    // What a small account may not see: the table opens without it, and the server still refuses,
    // in the transaction of the script, what stands in the way.
    async _readOrNone(database, sql, objectId) {
        try {
            return (await this._connectionManager.executeQueryInDatabase(database, sql, { objectId })).recordset || [];
        } catch {
            return [];
        }
    }

    // The script changes a structure: the triggers of the database, and of the server, run with it.
    async _withTriggerNotes(database, built) {
        if (!this._ddlTriggers || this._ddlTriggers.database !== database) {
            const read = Promise.all([readDdlTriggers(this._connectionManager, database), readServerTriggers(this._connectionManager, database)]);
            this._ddlTriggers = { database, list: read.then(lists => lists.flat()) };
        }
        const notes = scriptNotes(await this._ddlTriggers.list, built.script);
        return notes.length ? { ...built, script: built.script.replace('\n\nBEGIN TRY', () => `\n${notes.join('\n')}\n\nBEGIN TRY`) } : built;
    }

    // The history of a table with SYSTEM_VERSIONING, or null.
    async _readTemporal(database, objectId) {
        const row = ((await this._connectionManager.executeQueryInDatabase(database, TABLE_DESIGN_TEMPORAL_SQL, { objectId })).recordset || [])[0];
        if (!row || !row.history_name) return null;
        let table = {};
        try { table = JSON.parse(row.table_json || '{}'); } catch { /* no retention */ }
        return {
            schema: row.history_schema, name: row.history_name,
            retention: table.history_retention_period > 0 ? `${table.history_retention_period} ${table.history_retention_period_unit_desc}` : null,
            indexes: (await this._readDesignIndexes(database, row.history_id)).indexes
        };
    }

    // The views and functions bound to the table, with what a view loses when its binding goes.
    async _readBoundModules(database, objectId) {
        let bound;
        try {
            bound = readBoundModules((await this._connectionManager.executeQueryInDatabase(database, TABLE_DESIGN_BOUND_SQL, { objectId })).recordset);
        } catch {
            // The dependencies are not for every account. The table opens without them, and the
            // server still refuses, in the transaction of the script, what a bound view prevents.
            return [];
        }
        for (const entry of bound) {
            if (entry.type !== 'V') continue;
            entry.indexes = (await this._readDesignIndexes(database, entry.id)).indexes;
            entry.statistics = await this._readDesignStatistics(database, entry.id);
        }
        return bound;
    }

    async handleDesignerLoad(database, schema, name, requestId) {
        this._designer = null;
        this._ddlTriggers = null;
        try {
            const original = await this._readTableDesign(database, schema, name);
            this._designer = { database, schema: original.schema, name: original.name, original };
            this._post({ command: 'dataBrowserDesignerTable', requestId, database, original });
        } catch (error) {
            this._error('designerLoad', error, { requestId, database, schema, name });
        }
    }

    async handleDesignerColumns(database, schema, name, requestId) {
        try {
            if (!database) throw new Error('No database selected.');
            if (!schema || !name) throw new Error('Pick a table.');
            const result = await this._connectionManager.executeQueryInDatabase(database, TARGET_COLUMNS_SQL, { schema, name });
            const columns = (result.recordset || []).map(row => ({
                name: row.name,
                type: formatColumnType(row.data_type, row.max_length, row.precision, row.scale)
            }));
            if (columns.length === 0) throw new Error(`The table ${schema}.${name} was not found in ${database}.`);
            this._post({ command: 'dataBrowserDesignerColumns', requestId, database, schema, name, columns });
        } catch (error) {
            this._error('designerColumns', error, { requestId, database, schema, name });
        }
    }

    async handleDesignerCollations(database, requestId) {
        try {
            const result = await this._connectionManager.executeQueryInDatabase(database, COLLATIONS_SQL, {});
            this._post({ command: 'dataBrowserDesignerCollations', requestId, collations: (result.recordset || []).map(row => row.collation) });
        } catch (error) {
            this._error('designerCollations', error, { requestId, database });
        }
    }

    _buildDesigner(database, mode, design) {
        if (!database) throw new Error('No database selected.');
        if (!design || typeof design !== 'object') throw new Error('No table definition was given.');
        if (mode === 'create') {
            return buildCreateTableScript(design, { database, now: this._now() });
        }
        if (mode === 'alter') {
            const state = this._designer;
            if (!state || state.database !== database) throw new Error('Open the table in the designer again.');
            const same = (a, b) => String(a == null ? '' : a).trim().toLowerCase() === String(b == null ? '' : b).trim().toLowerCase();
            if ((design.schema && !same(design.schema, state.original.schema))
                || (design.name && !same(design.name, state.original.name))) {
                throw new Error('The schema and table name cannot be changed when altering a table.');
            }
            return buildAlterTableScript(state.original, design, { database, now: this._now() });
        }
        throw new Error(`Unknown designer mode: ${mode}.`);
    }

    async handleDesignerScript(database, mode, design, requestId) {
        try {
            const built = await this._withTriggerNotes(database, this._buildDesigner(database, mode, design));
            this._post({
                command: 'dataBrowserDesignerPreview',
                requestId, database, mode,
                schema: built.schema, name: built.name,
                script: built.script, steps: built.steps
            });
        } catch (error) {
            this._error('designerScript', error, {
                requestId, database, mode,
                schema: design && design.schema, name: design && design.name
            });
        }
    }

    async handleDesignerOpenQuery(database, mode, design, requestId) {
        try {
            const built = await this._withTriggerNotes(database, this._buildDesigner(database, mode, design));
            this._post({
                command: 'scriptGenerated',
                objectName: `${built.schema}.${built.name}`,
                scriptType: 'table-designer',
                script: built.script,
                preview: false,
                database
            });
            this._post({
                command: 'dataBrowserScriptOpened',
                requestId, database, schema: built.schema, name: built.name
            });
        } catch (error) {
            this._error('designerQuery', error, {
                requestId, database, mode,
                schema: design && design.schema, name: design && design.name
            });
        }
    }
}

module.exports = DataBrowserHandlers;
