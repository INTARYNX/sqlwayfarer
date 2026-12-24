'use strict';

const parseObjectName = require('./parseObjectName');
const { bracketIdentifier } = require('./sqlIdentifier');
const { findMatches } = require('./textSearch');
const { MODULE_SELECT } = require('./sqlHeader');

// The instance-wide search (Instance tab) stops collecting past this many
// hits, the same way QueryFileHandlers' file search caps at SEARCH_MAX_FILES.
const INSTANCE_SEARCH_MAX_RESULTS = 500;

// The four databases every SQL Server instance has. They are listed with the
// others - the Explorer works on master as well as on any database of the
// user's own - but first and apart, so one of them is never mistaken for a
// database of the user's own.
const SYSTEM_DATABASES = ['master', 'model', 'msdb', 'tempdb'];

// "nvarchar" + max_length 100 -> "nvarchar(50)". max_length is in bytes (-1 = max).
function formatSqlType(type, maxLength, precision, scale) {
    const t = String(type || '').toLowerCase();
    if (['char', 'varchar', 'binary', 'varbinary'].includes(t)) return `${t}(${maxLength === -1 ? 'max' : maxLength})`;
    if (['nchar', 'nvarchar'].includes(t)) return `${t}(${maxLength === -1 ? 'max' : maxLength / 2})`;
    if (['decimal', 'numeric'].includes(t)) return `${t}(${precision},${scale})`;
    if (['datetime2', 'datetimeoffset', 'time'].includes(t) && scale !== 7 && scale !== undefined) return `${t}(${scale})`;
    return type;
}

class DatabaseService {
    constructor(connectionManager) {
        this._connectionManager = connectionManager;
    }

    // Every database of the connection, the system ones included: the
    // Explorer works on master as well as on any database of the user's own.
    async getDatabases() {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const result = await this._connectionManager.executeQuery(`
            SELECT name FROM sys.databases
            ORDER BY name
        `);
        return DatabaseService.sortDatabases(result.recordset.map(row => row.name));
    }

    // The same list without the system databases: the instance-wide search
    // runs over these. A search in the definitions of msdb is a rarity, and
    // its hits would come first, ahead of the databases of the user.
    async getUserDatabases() {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const result = await this._connectionManager.executeQuery(`
            SELECT name FROM sys.databases
            WHERE name NOT IN ('master', 'tempdb', 'model', 'msdb')
            ORDER BY name
        `);
        return result.recordset.map(row => row.name);
    }

    // One of the four databases every SQL Server instance has?
    static isSystemDatabase(name) {
        return SYSTEM_DATABASES.includes(String(name || '').toLowerCase());
    }

    // The system databases first, in their usual order, then the databases of
    // the user by name: the list the Explorer shows starts with master, the
    // database it opens on when nothing is selected.
    static sortDatabases(names) {
        const system = [];
        const own = [];
        for (const name of names || []) {
            const at = SYSTEM_DATABASES.indexOf(String(name).toLowerCase());
            if (at >= 0) system[at] = name;
            else own.push(name);
        }
        return [...system.filter(Boolean), ...own.sort((a, b) => a.localeCompare(b))];
    }

    // Whether this account sees every object of the database and its code. Without VIEW DEFINITION
    // the server leaves out, without an error, the objects it has no right on.
    async seesDefinitions(database) {
        const result = await this._connectionManager.executeQueryInDatabase(database, "SELECT HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION') AS definitions");
        const row = (result.recordset || [])[0];
        return !row || row.definitions !== 0;
    }

    async getObjects(database) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                o.name as object_name,
                o.type_desc,
                CASE
                    WHEN o.type = 'U' THEN 'Table'
                    WHEN o.type = 'V' THEN 'View'
                    WHEN o.type = 'P' THEN 'Procedure'
                    WHEN o.type IN ('FN', 'IF', 'TF') THEN 'Function'
                    ELSE o.type_desc
                END as object_type,
                s.name as schema_name,
                CASE WHEN s.name = 'dbo' THEN o.name ELSE s.name + '.' + o.name END as display_name,
                s.name + '.' + o.name as qualified_name,
                o.create_date,
                o.modify_date,
                CASE
                    WHEN o.type IN ('P', 'FN', 'IF', 'TF') THEN
                        CASE WHEN OBJECTPROPERTY(o.object_id, 'IsEncrypted') = 1 THEN 1 ELSE 0 END
                    ELSE 0
                END as is_encrypted
            FROM sys.objects o
            INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
            WHERE o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF')
            ORDER BY s.name, o.type, o.name
        `);

        this._rememberSchemas(database, result.recordset);
        return result.recordset.map(row => ({
            name: row.display_name,             // shown in UI
            object_name: row.object_name,       // bare name without schema
            qualified_name: row.qualified_name, // schema.object used for backend queries
            object_type: row.object_type,
            schema_name: row.schema_name,
            create_date: row.create_date,
            modify_date: row.modify_date,
            is_encrypted: row.is_encrypted
        }));
    }

    // LIKE treats [, % and _ as wildcards; wrap them in brackets so user input
    // is matched literally.
    static escapeLikePattern(text) {
        return String(text).replace(/[[%_]/g, ch => `[${ch}]`);
    }

    // Full-text search inside object definitions (views, procedures, functions,
    // triggers - tables have no sys.sql_modules entry).
    async searchInDefinitions(database, searchText) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const pattern = `%${DatabaseService.escapeLikePattern(searchText)}%`;
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                o.name as object_name,
                s.name as schema_name,
                s.name + '.' + o.name as qualified_name,
                CASE
                    WHEN o.type = 'V' THEN 'View'
                    WHEN o.type = 'P' THEN 'Procedure'
                    WHEN o.type IN ('FN', 'IF', 'TF') THEN 'Function'
                    ELSE o.type_desc
                END as object_type
            FROM sys.objects o
            INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
            INNER JOIN sys.sql_modules m ON m.object_id = o.object_id
            WHERE m.definition LIKE @pattern
            ORDER BY s.name, o.name
        `, { pattern });

        this._rememberSchemas(database, result.recordset);
        return result.recordset.map(row => ({
            object_name: row.object_name,
            schema_name: row.schema_name,
            qualified_name: row.qualified_name,
            object_type: row.object_type
        }));
    }

    // The Instance tab's search, across every online database of the
    // connection: either by object name, or - when inCode - inside the
    // definitions of its views, procedures and functions. `pattern` is a
    // RegExp from textSearch.searchPattern (plain text or a user regex): a
    // regex cannot be pushed into a SQL LIKE, so the matching itself always
    // happens here in JS, exactly like the Files tab's content search reads
    // whole files and matches them in JS rather than filtering at the OS level.
    //
    // Databases run concurrently (Promise.allSettled): the mssql pool hands
    // each concurrent request its own pooled connection, so N concurrent
    // "USE [db]; ..." batches do not collide - executeQueryInDatabase already
    // relies on that elsewhere. A database that is offline or denies access
    // simply contributes nothing, instead of failing the whole search.
    async searchInstanceObjects(pattern, inCode) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const databases = await this.getUserDatabases();
        const outcomes = await Promise.allSettled(
            databases.map(database => inCode
                ? this._searchDefinitionsOf(database, pattern)
                : this._searchNamesOf(database, pattern))
        );

        const results = [];
        for (const outcome of outcomes) {
            if (outcome.status === 'fulfilled') results.push(...outcome.value);
        }
        return {
            results: results.slice(0, INSTANCE_SEARCH_MAX_RESULTS),
            truncated: results.length > INSTANCE_SEARCH_MAX_RESULTS
        };
    }

    // Reuses the same object list the Explorer loads on opening a database -
    // matching a RegExp with a global flag through findMatches (matchAll)
    // rather than pattern.test(), which would carry a stale lastIndex across
    // the names of a loop.
    async _searchNamesOf(database, pattern) {
        const objects = await this.getObjects(database);
        return objects
            .filter(o => findMatches(o.object_name, pattern).count > 0
                // "sales.ord": the schema counts when the dot is typed.
                || [...o.qualified_name.matchAll(pattern)].some(match => match[0].includes('.')))
            .map(o => ({ database, object: o }));
    }

    async _searchDefinitionsOf(database, pattern) {
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                o.name as object_name,
                s.name as schema_name,
                s.name + '.' + o.name as qualified_name,
                CASE
                    WHEN o.type = 'V' THEN 'View'
                    WHEN o.type = 'P' THEN 'Procedure'
                    WHEN o.type IN ('FN', 'IF', 'TF') THEN 'Function'
                    ELSE o.type_desc
                END as object_type,
                o.create_date,
                o.modify_date,
                m.definition
            FROM sys.objects o
            INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
            INNER JOIN sys.sql_modules m ON m.object_id = o.object_id
        `);

        const hits = [];
        for (const row of result.recordset) {
            const { count, line } = findMatches(row.definition || '', pattern);
            if (count === 0) continue;
            hits.push({
                database,
                object: {
                    object_name: row.object_name,
                    schema_name: row.schema_name,
                    qualified_name: row.qualified_name,
                    object_type: row.object_type,
                    create_date: row.create_date,
                    modify_date: row.modify_date
                },
                count,
                line
            });
        }
        return hits;
    }

    // Every FK edge in the database, one row per column (multi-column FKs span
    // several rows sharing fk_name). Cheap enough to call on every database
    // switch - used by the write footprint graph and by join-condition
    // autocompletion, so it lives here rather than duplicated in each caller.
    async getForeignKeys(database) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT fk.name AS fk_name,
                   s1.name + '.' + t1.name AS from_table, c1.name AS from_column,
                   s2.name + '.' + t2.name AS to_table, c2.name AS to_column
            FROM sys.foreign_keys fk
            JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
            JOIN sys.tables t1 ON t1.object_id = fk.parent_object_id
            JOIN sys.schemas s1 ON s1.schema_id = t1.schema_id
            JOIN sys.columns c1 ON c1.object_id = fkc.parent_object_id AND c1.column_id = fkc.parent_column_id
            JOIN sys.tables t2 ON t2.object_id = fk.referenced_object_id
            JOIN sys.schemas s2 ON s2.schema_id = t2.schema_id
            JOIN sys.columns c2 ON c2.object_id = fkc.referenced_object_id AND c2.column_id = fkc.referenced_column_id
        `);
        return result.recordset.map(r => ({
            fkName: r.fk_name,
            fromTable: r.from_table, fromColumn: r.from_column,
            toTable: r.to_table, toColumn: r.to_column
        }));
    }

    // Every table of the database with the names of its columns: the tables
    // panel of the Schema tab, which is searched by table name or by column
    // name. One query over the catalog - no definition is read, so it stays
    // cheap on a database with thousands of objects.
    async getTableColumnCatalog(database) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT s.name + '.' + o.name AS qualified_name, c.name AS column_name
            FROM sys.objects o
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            JOIN sys.columns c ON c.object_id = o.object_id
            WHERE o.type = 'U'
            ORDER BY s.name, o.name, c.column_id
        `);
        const tables = [];
        const byName = new Map();
        for (const row of result.recordset) {
            const key = String(row.qualified_name).toLowerCase();
            let entry = byName.get(key);
            if (!entry) {
                entry = { name: row.qualified_name, columns: [] };
                byName.set(key, entry);
                tables.push(entry);
            }
            entry.columns.push(row.column_name);
        }
        return tables;
    }

    // Lightweight column list for query autocompletion - getTableDetails is far
    // too heavy (indexes, FKs, dependencies) to call on every completion request.
    // The type is the full one (nvarchar(50), decimal(18,2)); the flags feed the
    // details line of the suggestion list.
    async getObjectColumns(database, objectName) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        // Schema and name apart, each quoted: a name with a dot or a bracket in it is one object.
        const { schema, objectName: name } = this._parseObjectName(objectName, database);
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT c.name AS column_name,
                   TYPE_NAME(c.user_type_id) AS data_type,
                   c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity,
                   CASE WHEN EXISTS (
                       SELECT 1 FROM sys.index_columns ic
                       JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
                       WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id
                   ) THEN 1 ELSE 0 END AS is_primary_key
            FROM sys.columns c
            WHERE c.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@objectName))
            ORDER BY c.column_id
        `, { schema, objectName: name });

        return result.recordset.map(row => ({
            name: row.column_name,
            type: formatSqlType(row.data_type, row.max_length, row.precision, row.scale),
            nullable: !!row.is_nullable,
            isIdentity: !!row.is_identity,
            isPrimaryKey: !!row.is_primary_key
        }));
    }

    // Parameters of a procedure or function, for "EXEC proc @..." completion.
    // (Whether a parameter has a default is not asked: sys.parameters only
    // maintains it for CLR objects, it is 0 for every Transact-SQL one.)
    async getObjectParameters(database, objectName) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName: name } = this._parseObjectName(objectName, database);
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT p.name AS parameter_name, TYPE_NAME(p.user_type_id) AS data_type,
                   p.max_length, p.precision, p.scale, p.is_output
            FROM sys.parameters p
            WHERE p.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@objectName)) AND p.parameter_id > 0
            ORDER BY p.parameter_id
        `, { schema, objectName: name });

        return result.recordset.map(row => ({
            name: row.parameter_name,
            type: formatSqlType(row.data_type, row.max_length, row.precision, row.scale),
            isOutput: !!row.is_output
        }));
    }

    // One row per column of an index, in the order of the key, to one row per index. Put together here
    // and not with STRING_AGG, which a database at the compatibility level 100 has not.
    static groupIndexColumns(rows) {
        const indexes = new Map();
        for (const { column_name: column, is_included_column: included, is_descending_key: descending, ...index } of rows) {
            if (!indexes.has(index.index_name)) indexes.set(index.index_name, { ...index, columnNames: [], columns: [], included_columns: [] });
            const entry = indexes.get(index.index_name);
            // A columnstore marks all its columns as included.
            if (included && !/COLUMNSTORE/.test(index.type_desc)) { entry.included_columns.push(column); continue; }
            entry.columnNames.push(column);
            entry.columns.push(descending ? `${column} DESC` : column);
        }
        return [...indexes.values()].map(index => ({ ...index, columns: index.columns.join(', '), included_columns: index.included_columns.join(', ') || null }));
    }

    async getTableDetails(database, tableName) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName } = this._parseObjectName(tableName, database);
        const qualifiedTableName = `${schema}.${objectName}`;
        const objectIdExpr = "OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@objectName))";

        const columnsResult = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                c.COLUMN_NAME,
                c.DATA_TYPE,
                c.IS_NULLABLE,
                c.COLUMN_DEFAULT,
                c.CHARACTER_MAXIMUM_LENGTH,
                c.ORDINAL_POSITION,
                c.NUMERIC_PRECISION,
                c.NUMERIC_SCALE,
                c.DATETIME_PRECISION,
                CASE WHEN ic.column_id IS NOT NULL THEN 1 ELSE 0 END as IS_IDENTITY,
                CASE WHEN cc.column_id IS NOT NULL THEN 1 ELSE 0 END as IS_COMPUTED,
                CONVERT(varchar(40), ic.seed_value) as IDENTITY_SEED,
                CONVERT(varchar(40), ic.increment_value) as IDENTITY_INCREMENT,
                cc.definition as COMPUTED_DEFINITION
            FROM INFORMATION_SCHEMA.COLUMNS c
            LEFT JOIN sys.identity_columns ic
                ON ic.object_id = ${objectIdExpr} AND ic.name = c.COLUMN_NAME
            LEFT JOIN sys.computed_columns cc
                ON cc.object_id = ${objectIdExpr} AND cc.name = c.COLUMN_NAME
            WHERE c.TABLE_SCHEMA = @schema AND c.TABLE_NAME = @objectName
            ORDER BY c.ORDINAL_POSITION
        `, { schema, objectName });

        const indexesResult = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                i.name as index_name,
                i.type_desc,
                i.is_unique,
                i.is_primary_key,
                i.is_unique_constraint,
                ic.is_included_column,
                ic.is_descending_key,
                c.name as column_name,
                i.fill_factor,
                i.has_filter,
                i.filter_definition
            FROM sys.indexes i
            JOIN sys.index_columns ic ON i.object_id = ic.object_id AND i.index_id = ic.index_id
            JOIN sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id
            WHERE i.object_id = ${objectIdExpr}
            AND i.type > 0  -- exclude heaps
            -- The column of a partition scheme that is not in the key has the ordinal 0; those of
            -- a columnstore, XML or spatial index have it too, and are what the index is on.
            AND (ic.key_ordinal > 0 OR ic.is_included_column = 1 OR i.type NOT IN (1, 2))
            -- The order of the key is key_ordinal: index_column_id is the one the columns were given in.
            ORDER BY i.is_primary_key DESC, i.is_unique DESC, i.name, i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id
        `, { schema, objectName });

        const fkResult = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                fk.name as fk_name,
                SCHEMA_NAME(fk.schema_id) + '.' + OBJECT_NAME(fk.parent_object_id) as table_name,
                c1.name as column_name,
                SCHEMA_NAME(ref_obj.schema_id) + '.' + OBJECT_NAME(fk.referenced_object_id) as referenced_table,
                c2.name as referenced_column,
                fk.delete_referential_action_desc,
                fk.update_referential_action_desc
            FROM sys.foreign_keys fk
            JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id
            JOIN sys.columns c1 ON fkc.parent_object_id = c1.object_id AND fkc.parent_column_id = c1.column_id
            JOIN sys.columns c2 ON fkc.referenced_object_id = c2.object_id AND fkc.referenced_column_id = c2.column_id
            JOIN sys.objects ref_obj ON fk.referenced_object_id = ref_obj.object_id
            WHERE fk.parent_object_id = ${objectIdExpr}
            ORDER BY fk.name, fkc.constraint_column_id
        `, { schema, objectName });

        const checksResult = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT cc.name as check_name, cc.definition
            FROM sys.check_constraints cc
            WHERE cc.parent_object_id = ${objectIdExpr}
            ORDER BY cc.name
        `, { schema, objectName });

        return {
            tableName, qualifiedName: qualifiedTableName, schema, objectName,
            columns: columnsResult.recordset,
            indexes: DatabaseService.groupIndexColumns(indexesResult.recordset),
            foreignKeys: fkResult.recordset,
            checkConstraints: checksResult.recordset
        };
    }

    async getObjectDefinition(database, objectName) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        try {
            const { schema, objectName: parsedName } = this._parseObjectName(objectName, database);

            let result = await this._connectionManager.executeQueryInDatabase(database, `
                SELECT OBJECT_DEFINITION(OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@objectName))) as definition
            `, { schema, objectName: parsedName });

            let definition = result.recordset[0]?.definition;
            if (definition && definition.trim()) return definition;

            // No schema was given: the object of that name, in whatever schema it is
            // (dbo first when several have it).
            if (!objectName.includes('.')) {
                result = await this._connectionManager.executeQueryInDatabase(database, `
                    SELECT TOP 1 OBJECT_DEFINITION(o.object_id) AS definition
                    FROM sys.objects o
                    WHERE o.name = @objectName AND OBJECT_DEFINITION(o.object_id) IS NOT NULL
                    ORDER BY CASE WHEN o.schema_id = SCHEMA_ID('dbo') THEN 0 ELSE 1 END, SCHEMA_NAME(o.schema_id)
                `, { objectName: parsedName });
                definition = result.recordset[0]?.definition;
                if (definition && definition.trim()) return definition;
            }

            return null;
        } catch (error) {
            // Only "this object has no definition to show" is swallowed: the
            // object does not exist, or its definition cannot be read. A
            // connection that is gone (or a token that expired) must reach
            // the caller, so the panel can offer to reconnect instead of
            // showing an empty definition as if the object had none.
            if (!DatabaseService._isDefinitionUnavailable(error)) throw error;
            console.error(`Error getting definition for ${objectName}:`, error);
            return null;
        }
    }

    // What a script needs of a view, a procedure, a function or a trigger (see MODULE_SELECT):
    // its code, the name it has now and the options it was created with. Null when it cannot be read.
    async getObjectModule(database, objectName) {
        const definition = await this.getObjectDefinition(database, objectName);
        if (!definition) return null;
        const { schema, objectName: name } = this._parseObjectName(objectName, database);
        const rows = (await this._connectionManager.executeQueryInDatabase(database, `
            ${MODULE_SELECT}
            WHERE o.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@name))
        `, { schema, name })).recordset;
        return rows[0] || { schemaName: schema, objectName: name, definition };
    }

    // The errors that mean "this object has no definition to show": the
    // object does not exist, or the user may not read its definition.
    static _isDefinitionUnavailable(error) {
        if (!error) return false;
        // 208: invalid object name, 229/470: the permission was denied,
        // 297/298: the definition cannot be read.
        if ([208, 229, 297, 298, 470].includes(Number(error.number))) return true;
        return /invalid object name|cannot view the definition|permission (?:was )?denied/i.test(String(error.message || ''));
    }

    async getObjectInfo(database, objectName) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName: parsedName } = this._parseObjectName(objectName, database);

        // The name of the schema is compared as a column: what SCHEMA_NAME() returns has the
        // collation of the database, the parameter that of the database the connection was in,
        // and the server refuses to compare the two when they differ.
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                o.name,
                o.type_desc,
                CASE
                    WHEN o.type = 'U' THEN 'Table'
                    WHEN o.type = 'V' THEN 'View'
                    WHEN o.type = 'P' THEN 'Procedure'
                    WHEN o.type IN ('FN', 'IF', 'TF') THEN 'Function'
                    ELSE o.type_desc
                END as object_type,
                o.create_date,
                o.modify_date,
                s.name as schema_name,
                CASE WHEN OBJECTPROPERTY(o.object_id, 'IsEncrypted') = 1 THEN 1 ELSE 0 END as is_encrypted
            FROM sys.objects o
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            WHERE o.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@objectName))
               OR (s.name = @schema AND o.name = @objectName)
        `, { schema, objectName: parsedName });

        return result.recordset[0] || null;
    }

    // Type of several objects of ONE database, resolved in a single round trip.
    // The Explorer index only covers the database being browsed, so a dependency
    // pointing at another database has no local type: it has to be asked for in
    // the database that owns it. Returns { 'schema.object': 'Table' } with
    // lower-cased keys - an object that does not exist there is simply absent.
    async getObjectTypes(database, qualifiedNames) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const names = (qualifiedNames || []).filter(Boolean);
        if (names.length === 0) return {};

        // One parameter per name: caller data never reaches the SQL text.
        const params = {};
        const placeholders = names.map((n, i) => {
            params[`n${i}`] = n;
            return `@n${i}`;
        });

        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT s.name + '.' + o.name AS qualified_name,
                CASE
                    WHEN o.type = 'U' THEN 'Table'
                    WHEN o.type = 'V' THEN 'View'
                    WHEN o.type = 'P' THEN 'Procedure'
                    WHEN o.type IN ('FN', 'IF', 'TF') THEN 'Function'
                    WHEN o.type = 'TR' THEN 'Trigger'
                    ELSE o.type_desc
                END AS object_type
            FROM sys.objects o
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            WHERE (s.name + '.' + o.name) COLLATE DATABASE_DEFAULT IN (${placeholders.join(', ')})
        `, params);

        const types = {};
        for (const row of result.recordset) {
            types[String(row.qualified_name).toLowerCase()] = row.object_type;
        }
        return types;
    }

    async searchObjects(database, searchPattern, objectTypes = ['U', 'V', 'P', 'FN']) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        // Whitelist instead of interpolating caller-supplied strings directly into the IN(...) list.
        const VALID_OBJECT_TYPES = ['U', 'V', 'P', 'FN', 'IF', 'TF'];
        const safeTypes = objectTypes.filter(t => VALID_OBJECT_TYPES.includes(t));
        const typeFilter = (safeTypes.length ? safeTypes : ['U', 'V', 'P', 'FN']).map(t => `'${t}'`).join(',');

        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                o.name as object_name,
                o.type_desc,
                CASE
                    WHEN o.type = 'U' THEN 'Table'
                    WHEN o.type = 'V' THEN 'View'
                    WHEN o.type = 'P' THEN 'Procedure'
                    WHEN o.type IN ('FN', 'IF', 'TF') THEN 'Function'
                    ELSE o.type_desc
                END as object_type,
                s.name as schema_name,
                CASE WHEN s.name = 'dbo' THEN o.name ELSE s.name + '.' + o.name END as display_name,
                s.name + '.' + o.name as qualified_name
            FROM sys.objects o
            INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
            WHERE (o.name LIKE @pattern OR (s.name + '.' + o.name) LIKE @pattern)
            AND o.type IN (${typeFilter})
            ORDER BY s.name, o.type, o.name
        `, { pattern: searchPattern });

        return result.recordset.map(row => ({
            name: row.display_name,
            object_name: row.object_name,
            qualified_name: row.qualified_name,
            object_type: row.object_type,
            schema_name: row.schema_name
        }));
    }

    // Row count + reserved size for every table in one query, for the Explorer
    // list badges. Needs VIEW DATABASE STATE - callers must treat it as
    // best-effort.
    async getAllTableStats(database) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                s.name + '.' + o.name AS qualified_name,
                SUM(CASE WHEN ps.index_id IN (0, 1) THEN ps.row_count ELSE 0 END) AS row_count,
                SUM(ps.reserved_page_count) * 8 AS reserved_kb
            FROM sys.dm_db_partition_stats ps
            INNER JOIN sys.objects o ON o.object_id = ps.object_id
            INNER JOIN sys.schemas s ON s.schema_id = o.schema_id
            WHERE o.type = 'U'
            GROUP BY s.name, o.name
        `);

        return result.recordset.map(row => ({
            qualified_name: row.qualified_name,
            row_count: row.row_count,
            reserved_kb: row.reserved_kb
        }));
    }

    // Row count and disk usage from allocation metadata (same formulas as
    // sp_spaceused) - instant even on huge tables, unlike COUNT(*) which scans.
    async getTableStats(database, tableName) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName } = this._parseObjectName(tableName, database);
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                (SELECT SUM(p2.rows) FROM sys.partitions p2
                 WHERE p2.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@objectName)) AND p2.index_id IN (0, 1)) AS row_count,
                SUM(a.total_pages) * 8 AS reserved_kb,
                SUM(a.used_pages) * 8 AS used_kb,
                SUM(CASE
                    WHEN a.type <> 1 THEN a.used_pages          -- LOB / row-overflow
                    WHEN p.index_id IN (0, 1) THEN a.data_pages -- heap / clustered index
                    ELSE 0
                END) * 8 AS data_kb
            FROM sys.partitions p
            JOIN sys.allocation_units a ON a.container_id = p.partition_id
            WHERE p.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@objectName))
        `, { schema, objectName });

        const row = result.recordset[0];
        if (!row || row.row_count === null) return null;

        const usedKb = row.used_kb || 0;
        const dataKb = row.data_kb || 0;
        return {
            rowCount: row.row_count,
            reservedKb: row.reserved_kb || 0,
            dataKb,
            indexKb: Math.max(0, usedKb - dataKb)
        };
    }

    async getTableRowCount(database, tableName) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName } = this._parseObjectName(tableName, database);
        const bracketed = `${bracketIdentifier(schema)}.${bracketIdentifier(objectName)}`;
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT COUNT_BIG(*) as row_count FROM ${bracketed}
        `);
        // COUNT(*) fails past 2^31 rows; COUNT_BIG comes as text from the driver.
        return Number(result.recordset[0]?.row_count) || 0;
    }

    async getTableSampleData(database, tableName, limit = 100) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName } = this._parseObjectName(tableName, database);
        const bracketed = `${bracketIdentifier(schema)}.${bracketIdentifier(objectName)}`;
        // TOP's row count can't be a query parameter - clamp to a safe integer instead.
        const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 10000);
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT TOP ${safeLimit} * FROM ${bracketed}
        `);
        return result.recordset;
    }

    // The schemas of a database are remembered when its objects are listed: a
    // qualified name whose schema holds a dot ("my.schema.T") is ambiguous,
    // and only the server can tell the two readings apart.
    _rememberSchemas(database, rows) {
        const names = [];
        for (const row of rows || []) {
            if (row && row.schema_name) names.push(row.schema_name);
        }
        parseObjectName.rememberSchemasOf(database, names);
    }

    _parseObjectName(objectName, database) {
        return parseObjectName(objectName, { schemas: parseObjectName.schemasFor(database) });
    }
}

module.exports = DatabaseService;
module.exports.formatSqlType = formatSqlType;
