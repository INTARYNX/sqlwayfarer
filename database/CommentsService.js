'use strict';

const parseObjectName = require('./parseObjectName');

// The name of an object, split the way the server reads it: the schemas of
// the database are what tells "my.schema.T" from "my" + "schema.T".
function splitObjectName(objectName, database) {
    return parseObjectName(objectName, { schemas: parseObjectName.schemasFor(database) });
}

class CommentsService {
    constructor(connectionManager) {
        this._connectionManager = connectionManager;
    }

    async getTableExtendedProperties(database, tableName) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName } = splitObjectName(tableName, database);
        const objectIdExpr = "OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@objectName))";

        const tableDescResult = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT ep.value as table_description
            FROM sys.extended_properties ep
            INNER JOIN sys.objects o ON ep.major_id = o.object_id
            INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
            WHERE ep.class = 1 AND ep.minor_id = 0 AND ep.name = 'MS_Description'
            AND s.name = @schema AND o.name = @objectName
        `, { schema, objectName });

        const columnsResult = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT
                c.COLUMN_NAME as columnName,
                c.DATA_TYPE as dataType,
                c.IS_NULLABLE as isNullable,
                c.CHARACTER_MAXIMUM_LENGTH as maxLength,
                c.NUMERIC_PRECISION as numericPrecision,
                c.NUMERIC_SCALE as numericScale,
                c.ORDINAL_POSITION as ordinalPosition,
                ep.value as description,
                CASE WHEN ep.value IS NOT NULL THEN 1 ELSE 0 END as hasDescription
            FROM INFORMATION_SCHEMA.COLUMNS c
            LEFT JOIN sys.extended_properties ep
                ON ep.major_id = ${objectIdExpr}
                AND ep.class = 1
                -- Not ORDINAL_POSITION: once a column was dropped, the two are no longer the same.
                AND ep.minor_id = COLUMNPROPERTY(${objectIdExpr}, c.COLUMN_NAME, 'ColumnId')
                AND ep.name = 'MS_Description'
            WHERE c.TABLE_SCHEMA = @schema AND c.TABLE_NAME = @objectName
            ORDER BY c.ORDINAL_POSITION
        `, { schema, objectName });

        const tableDescription = tableDescResult.recordset[0]?.table_description || null;
        const allColumns = columnsResult.recordset.map(row => ({
            columnName: row.columnName,
            dataType: row.dataType,
            isNullable: row.isNullable === 'YES',
            maxLength: row.maxLength,
            numericPrecision: row.numericPrecision,
            numericScale: row.numericScale,
            ordinalPosition: row.ordinalPosition,
            description: row.description,
            hasDescription: row.hasDescription === 1
        }));

        return {
            tableName,
            tableDescription,
            columnDescriptions: allColumns.filter(c => c.hasDescription),
            allColumns,
            hasDescriptions: tableDescription !== null || allColumns.some(c => c.hasDescription)
        };
    }

    async getObjectExtendedProperties(database, objectName, objectType) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName: parsedName } = splitObjectName(objectName, database);

        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT ep.value as description
            FROM sys.extended_properties ep
            INNER JOIN sys.objects o ON ep.major_id = o.object_id
            INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
            WHERE ep.class = 1 AND ep.minor_id = 0 AND ep.name = 'MS_Description'
            AND s.name = @schema AND o.name = @objectName
        `, { schema, objectName: parsedName });

        const description = result.recordset[0]?.description || null;
        return { objectName, objectType, description, hasDescription: description !== null };
    }

    async updateTableDescription(database, tableName, description) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName } = splitObjectName(tableName, database);
        await this._upsertOrDeleteExtendedProperty(database, schema, objectName, 'TABLE', null, description);
        return { success: true, message: description?.trim() ? 'Table description updated successfully' : 'Table description deleted successfully' };
    }

    async updateColumnDescription(database, tableName, columnName, description) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName } = splitObjectName(tableName, database);
        await this._upsertOrDeleteExtendedProperty(database, schema, objectName, 'TABLE', columnName, description);
        return { success: true, message: description?.trim() ? 'Column description updated successfully' : 'Column description deleted successfully' };
    }

    async updateObjectDescription(database, objectName, objectType, description) {
        if (!this._connectionManager.isConnected()) throw new Error('No active connection');

        const { schema, objectName: parsedName } = splitObjectName(objectName, database);
        const level1type = this._mapObjectTypeToLevel1(objectType);
        await this._upsertOrDeleteExtendedProperty(database, schema, parsedName, level1type, null, description);
        return { success: true, message: description?.trim() ? 'Object description updated successfully' : 'Object description deleted successfully' };
    }

    async deleteTableDescription(database, tableName) {
        return this.updateTableDescription(database, tableName, '');
    }

    async deleteColumnDescription(database, tableName, columnName) {
        return this.updateColumnDescription(database, tableName, columnName, '');
    }

    // PRIVATE HELPERS

    async _upsertOrDeleteExtendedProperty(database, schema, objectName, level1type, columnName, description) {
        const hasDescription = description && description.trim() !== '';

        const existsCheck = columnName
            ? `EXISTS (
                SELECT 1 FROM sys.extended_properties ep
                INNER JOIN sys.objects o ON ep.major_id = o.object_id
                INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
                INNER JOIN sys.columns c ON c.object_id = o.object_id AND c.name = @columnName AND ep.minor_id = c.column_id
                WHERE ep.class = 1 AND ep.name = 'MS_Description' AND s.name = @schema AND o.name = @objectName
            )`
            : `EXISTS (
                SELECT 1 FROM sys.extended_properties ep
                INNER JOIN sys.objects o ON ep.major_id = o.object_id
                INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
                WHERE ep.class = 1 AND ep.minor_id = 0 AND ep.name = 'MS_Description'
                AND s.name = @schema AND o.name = @objectName
            )`;

        const level2clause = columnName ? `@level2type = N'COLUMN', @level2name = @columnName` : '';

        const commonParams = `
            @name = N'MS_Description',
            @level0type = N'SCHEMA', @level0name = @schema,
            @level1type = @level1type, @level1name = @objectName
            ${columnName ? ', ' + level2clause : ''}
        `;

        let sql;
        if (hasDescription) {
            sql = `
                IF ${existsCheck}
                    EXEC sp_updateextendedproperty ${commonParams}, @value = @descValue
                ELSE
                    EXEC sp_addextendedproperty ${commonParams}, @value = @descValue
            `;
        } else {
            sql = `
                IF ${existsCheck}
                    EXEC sp_dropextendedproperty ${commonParams}
            `;
        }

        const params = { schema, objectName, level1type };
        if (columnName) params.columnName = columnName;
        if (hasDescription) params.descValue = description;

        await this._connectionManager.executeQueryInDatabase(database, sql, params);
    }

    _mapObjectTypeToLevel1(objectType) {
        const map = {
            'Table':       'TABLE',
            'View':        'VIEW',
            'Procedure':   'PROCEDURE',
            'Function':    'FUNCTION',
            'Trigger':     'TRIGGER',
            // DatabaseService falls back to o.type_desc for triggers (no CASE
            // branch for type 'TR'), which SQL Server reports as this string.
            'SQL TRIGGER': 'TRIGGER'
        };
        if (!map[objectType]) throw new Error(`Unknown object type for extended properties: '${objectType}'`);
        return map[objectType];
    }
}

module.exports = CommentsService;
