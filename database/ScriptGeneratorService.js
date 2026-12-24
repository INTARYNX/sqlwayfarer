'use strict';

const parseObjectName = require('./parseObjectName');
const DataDictionaryService = require('./DataDictionaryService');
const { bracketIdentifier } = require('./sqlIdentifier');
const { moduleScript } = require('./sqlHeader');
const { parameterDefaults } = require('./parameterDefaults');
const { readTableModel } = require('./schemaCatalog');
const { buildTableScript } = require('./tableScript');

const DROP_KEYWORD = { Table: 'TABLE', View: 'VIEW', Procedure: 'PROCEDURE', Function: 'FUNCTION' };

// Generates ready-to-edit SQL scripts for the Explorer "Script" button:
// SELECT / INSERT / UPDATE / DELETE / CREATE for tables, SELECT / CREATE for views,
// EXEC / CREATE for procedures, SELECT / CREATE for functions; DROP and CREATE
// for the code objects, to change them (it works on every version of SQL Server).
// Table DDL is rebuilt from metadata (tableScript.js); code objects reuse OBJECT_DEFINITION.
class ScriptGeneratorService {
    constructor(connectionManager, databaseService) {
        this._connectionManager = connectionManager;
        this._databaseService = databaseService;
    }

    async generateScript(database, objectName, objectType, scriptType) {
        const { schema, objectName: name } = parseObjectName(objectName);
        const bracketed = `${ScriptGeneratorService.bracket(schema)}.${ScriptGeneratorService.bracket(name)}`;

        if (scriptType === 'drop' && DROP_KEYWORD[objectType]) return ScriptGeneratorService.buildDrop(bracketed, objectType);

        switch (`${objectType}:${scriptType}`) {
            // All table-shaped scripts start from the same metadata fetch
            case 'Table:select':
            case 'View:select':
            case 'Table:insert':
            case 'Table:update':
            case 'Table:delete': {
                const details = await this._databaseService.getTableDetails(database, objectName);
                switch (scriptType) {
                    case 'select': return ScriptGeneratorService.buildSelect(bracketed, details.columns);
                    case 'insert': return ScriptGeneratorService.buildInsert(bracketed, details.columns);
                    case 'update': return ScriptGeneratorService.buildUpdate(bracketed, details.columns, details.indexes);
                    default:       return ScriptGeneratorService.buildDelete(bracketed, details.columns, details.indexes);
                }
            }
            case 'Table:create': {
                const table = await readTableModel(this._connectionManager, database, schema, name);
                if (!table) throw new Error(`The columns of ${objectName} could not be read: it was dropped, or this account is not shown it.`);
                return buildTableScript(table);
            }
            case 'Procedure:exec': {
                const params = await this._getParameters(database, schema, name);
                // An encrypted procedure has no text to read the defaults in: they are left out, not refused.
                const module = await this._databaseService.getObjectModule(database, `${schema}.${name}`).catch(() => null);
                const defaults = parameterDefaults(module && module.definition);
                return ScriptGeneratorService.buildExec(bracketed, params.map(p => ({ ...p, default_text: defaults[p.name.toLowerCase()] })));
            }
            case 'Function:select': {
                const params = await this._getParameters(database, schema, name);
                const isScalar = await this._isScalarFunction(database, schema, name);
                return ScriptGeneratorService.buildFunctionSelect(bracketed, params, isScalar);
            }
            case 'View:create':
            case 'Procedure:create':
            case 'Function:create':
            case 'View:alter':
            case 'Procedure:alter':
            case 'Function:alter':
            case 'View:dropcreate':
            case 'Procedure:dropcreate':
            case 'Function:dropcreate': {
                const module = await this._databaseService.getObjectModule(database, `${schema}.${name}`);
                if (!module) {
                    throw new Error(`No definition available for ${objectName} (the object may be encrypted).`);
                }
                if (scriptType === 'alter') return ScriptGeneratorService.buildAlter(module);
                if (scriptType === 'dropcreate') return ScriptGeneratorService.buildDropCreate(bracketed, objectType, module);
                return moduleScript(module);
            }
            default:
                throw new Error(`Unsupported script type '${scriptType}' for object type '${objectType}'.`);
        }
    }

    // The object is dropped if it is there, then created again (its
    // permissions go with the drop).
    static buildDropCreate(bracketed, objectType, module) {
        return `${ScriptGeneratorService.buildDrop(bracketed, objectType)}\nGO\n${moduleScript(module, 'CREATE')}`;
    }

    // To change a module and keep its permissions ("Modify").
    static buildAlter(module) {
        return moduleScript(module, 'ALTER');
    }

    static buildDrop(bracketed, objectType) {
        return `IF OBJECT_ID(N'${bracketed.replace(/'/g, "''")}') IS NOT NULL\n    DROP ${DROP_KEYWORD[objectType]} ${bracketed};`;
    }

    async _getParameters(database, schema, name) {
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT p.name, ty.name AS data_type, ty.is_user_defined, ty.is_table_type, SCHEMA_NAME(ty.schema_id) AS type_schema,
                   TYPE_NAME(ty.system_type_id) AS base_type, p.max_length, p.precision, p.scale, p.is_output
            FROM sys.parameters p
            JOIN sys.types ty ON ty.user_type_id = p.user_type_id
            WHERE p.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@name)) AND p.parameter_id > 0
            ORDER BY p.parameter_id
        `, { schema, name });
        return result.recordset;
    }

    async _isScalarFunction(database, schema, name) {
        const result = await this._connectionManager.executeQueryInDatabase(database, `
            SELECT o.type FROM sys.objects o WHERE o.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@name))
        `, { schema, name });
        return result.recordset[0]?.type?.trim() === 'FN';
    }

    // === Pure builders (unit-testable without a connection) ===

    // ']' inside an identifier must be doubled inside brackets: [Foo]]Bar]
    static bracket(name) {
        return bracketIdentifier(name);
    }

    // Type label from an INFORMATION_SCHEMA.COLUMNS row (lengths in characters)
    static formatColumnType(col) {
        const t = (col.DATA_TYPE || '').toLowerCase();
        if (['varchar', 'char', 'nvarchar', 'nchar', 'binary', 'varbinary'].includes(t)) {
            const len = col.CHARACTER_MAXIMUM_LENGTH;
            return `${t}(${len === -1 ? 'MAX' : len})`;
        }
        if (['decimal', 'numeric'].includes(t)) return `${t}(${col.NUMERIC_PRECISION},${col.NUMERIC_SCALE})`;
        if (['datetime2', 'time', 'datetimeoffset'].includes(t)) return `${t}(${col.DATETIME_PRECISION})`;
        return t;
    }

    // Type label from a sys.parameters row (max_length in bytes) - same
    // byte-based rules as the data dictionary, so reuse its formatter.
    static formatParamType(param) {
        if (param.is_user_defined) return `${bracketIdentifier(param.type_schema)}.${bracketIdentifier(param.data_type)}`;
        return DataDictionaryService.formatDataType(param.data_type, param.max_length, param.precision, param.scale);
    }

    // Sensible literal for a template value slot, based on the base type
    static placeholderFor(dataType, nullable) {
        if (nullable) return 'NULL';
        const t = (dataType || '').toLowerCase();
        if (['nvarchar', 'nchar', 'ntext'].includes(t)) return "N''";
        if (['varchar', 'char', 'text', 'xml'].includes(t)) return "''";
        if (['datetime', 'datetime2', 'smalldatetime', 'date', 'datetimeoffset'].includes(t)) return 'GETDATE()';
        if (t === 'time') return "'00:00:00'";
        if (t === 'uniqueidentifier') return 'NEWID()';
        if (['binary', 'varbinary', 'image'].includes(t)) return '0x';
        if (t === 'bit') return '0';
        if (['decimal', 'numeric', 'money', 'smallmoney', 'float', 'real'].includes(t)) return '0.0';
        return '0';
    }

    // The value of an argument of EXEC, where the grammar only takes a constant: no GETDATE(), no NEWID().
    static constantFor(dataType, now = new Date()) {
        const t = (dataType || '').toLowerCase();
        const pad = n => String(n).padStart(2, '0');
        // yyyymmdd is read the same way in every language.
        if (['datetime', 'datetime2', 'smalldatetime', 'date', 'datetimeoffset'].includes(t)) return `'${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}'`;
        if (t === 'uniqueidentifier') return "'00000000-0000-0000-0000-000000000000'";
        if (['geography', 'geometry', 'hierarchyid', 'cursor'].includes(t)) return 'NULL';
        return ScriptGeneratorService.placeholderFor(dataType, false);
    }

    // Columns that cannot receive a value in INSERT/UPDATE
    static isWritable(col) {
        const t = (col.DATA_TYPE || '').toLowerCase();
        return !col.IS_IDENTITY && !col.IS_COMPUTED && t !== 'timestamp' && t !== 'rowversion';
    }

    static buildSelect(bracketed, columns) {
        const cols = columns.map(c => `    ${ScriptGeneratorService.bracket(c.COLUMN_NAME)}`).join(',\n');
        return `SELECT\n${cols}\nFROM ${bracketed};`;
    }

    static buildInsert(bracketed, columns) {
        const writable = columns.filter(ScriptGeneratorService.isWritable);
        if (writable.length === 0) return `-- ${bracketed} has no insertable column.`;

        const names = writable.map(c => `    ${ScriptGeneratorService.bracket(c.COLUMN_NAME)}`).join(',\n');
        const values = writable.map((c, i) => {
            const nullable = c.IS_NULLABLE === 'YES';
            const placeholder = ScriptGeneratorService.placeholderFor(c.DATA_TYPE, nullable);
            const type = ScriptGeneratorService.formatColumnType(c);
            // The comma goes before the comment, which would take it in.
            return `    ${placeholder}${i < writable.length - 1 ? ',' : ''} -- ${c.COLUMN_NAME} ${type}${nullable ? '' : ' NOT NULL'}`;
        }).join('\n');

        return `INSERT INTO ${bracketed} (\n${names}\n) VALUES (\n${values}\n);`;
    }

    static buildUpdate(bracketed, columns, indexes) {
        const writable = columns.filter(ScriptGeneratorService.isWritable);
        if (writable.length === 0) return `-- ${bracketed} has no updatable column.`;

        const sets = writable.map((c, i) => {
            const nullable = c.IS_NULLABLE === 'YES';
            const placeholder = ScriptGeneratorService.placeholderFor(c.DATA_TYPE, nullable);
            const prefix = i === 0 ? 'SET ' : '    ';
            const type = ScriptGeneratorService.formatColumnType(c);
            return `${prefix}${ScriptGeneratorService.bracket(c.COLUMN_NAME)} = ${placeholder}${i < writable.length - 1 ? ',' : ''} -- ${type}`;
        }).join('\n');

        return `UPDATE ${bracketed}\n${sets}\n${ScriptGeneratorService._whereKey(columns, indexes)}`;
    }

    static buildDelete(bracketed, columns, indexes) {
        return `DELETE FROM ${bracketed}\n${ScriptGeneratorService._whereKey(columns, indexes)}`;
    }

    // WHERE on the primary key so the template is safe to run once filled in
    static _whereKey(columns, indexes) {
        const pk = (indexes || []).find(ix => ix.is_primary_key);
        if (pk && pk.columnNames && pk.columnNames.length) {
            const byName = new Map(columns.map(c => [c.COLUMN_NAME, c]));
            return 'WHERE ' + pk.columnNames.map(colName => {
                const col = byName.get(colName);
                const placeholder = ScriptGeneratorService.placeholderFor(col ? col.DATA_TYPE : null, false);
                return `${ScriptGeneratorService.bracket(colName)} = ${placeholder}`;
            }).join('\n  AND ') + ';';
        }
        return 'WHERE /* no primary key - write your own condition */;';
    }

    static buildExec(bracketed, params, now = new Date()) {
        const outputs = params.filter(p => p.is_output);
        const tables = params.filter(p => p.is_table_type);
        const lines = [];

        for (const p of [...tables, ...outputs]) {
            lines.push(`DECLARE ${p.name} ${ScriptGeneratorService.formatParamType(p)};`);
        }
        if (tables.length > 0 || outputs.length > 0) lines.push('');

        if (params.length === 0) {
            lines.push(`EXEC ${bracketed};`);
        } else {
            lines.push(`EXEC ${bracketed}`);
            params.forEach((p, i) => {
                const last = i === params.length - 1;
                let value = p.default_text || ScriptGeneratorService.constantFor(p.base_type || p.data_type, now);
                if (p.is_table_type) value = p.name;
                else if (p.is_output) value = `${p.name} OUTPUT`;
                const note = p.default_text ? ', optional: this is its default' : '';
                lines.push(`    ${p.name} = ${value}${last ? ';' : ','} -- ${ScriptGeneratorService.formatParamType(p)}${p.is_output ? '' : note}`);
            });
        }

        if (outputs.length > 0) {
            lines.push('');
            lines.push(`SELECT ${outputs.map(p => `${p.name} AS ${ScriptGeneratorService.bracket(p.name.replace('@', ''))}`).join(', ')};`);
        }

        return lines.join('\n');
    }

    static buildFunctionSelect(bracketed, params, isScalar) {
        const args = params
            .filter(p => !p.is_output)
            .map(p => `${p.is_table_type ? 'DEFAULT' : ScriptGeneratorService.placeholderFor(p.base_type || p.data_type, false)} /* ${p.name} ${ScriptGeneratorService.formatParamType(p)} */`)
            .join(', ');

        return isScalar
            ? `SELECT ${bracketed}(${args}) AS result;`
            : `SELECT *\nFROM ${bracketed}(${args});`;
    }
}

module.exports = ScriptGeneratorService;
