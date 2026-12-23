'use strict';

const { bracketIdentifier, escapeLiteral } = require('./sqlIdentifier');

// === Table Designer: the SQL of a new or altered table ======================
//
// Pure helpers behind the Data Browser's table designer. They turn the form's
// description of a table into T-SQL; nothing here connects to a server, and
// the generated script is only text: the designer never runs it.
//
// design (create):
//   { schema, name, columns: [{ name, type, args, nullable, identity,
//     primaryKey, default }], indexes: [{ name, unique, columns: [names] }],
//   foreignKeys: [{ name, columns: [names], refSchema, refTable,
//     refColumns: [names], onDelete, onUpdate }],
//   checks: [{ name, expression }] }
//
// design (alter):
//   same columns (each existing row carries originalName; a column without
//   one is new), plus dropIndexes: [names], dropForeignKeys: [names],
//   dropChecks: [names], indexes (new only), foreignKeys (new only), checks
//   (new only).
//
// original is what the catalog held when the designer opened (see
// DataBrowserHandlers._readTableDesign): columns with type/args/nullable/
// identity/computed/defaultName/defaultValue, primaryKey { name, columns },
// indexes [{ name, unique, columns, isConstraint }], foreignKeys,
// checks [{ name, expression }].

const q = bracketIdentifier;
const MAX_NAME = 128;

// === Column types ==========================================================

// kind: how the type takes its arguments; defaultArgs prefills an empty
// argument box in the designer. Types omitted here can still be preserved by
// name (a user-defined alias type), with no arguments.
const TYPE_SPECS = {
    bigint: { kind: 'none' },
    int: { kind: 'none' },
    smallint: { kind: 'none' },
    tinyint: { kind: 'none' },
    bit: { kind: 'none' },
    money: { kind: 'none' },
    smallmoney: { kind: 'none' },
    real: { kind: 'none' },
    date: { kind: 'none' },
    datetime: { kind: 'none' },
    smalldatetime: { kind: 'none' },
    text: { kind: 'none' },
    ntext: { kind: 'none' },
    image: { kind: 'none' },
    uniqueidentifier: { kind: 'none' },
    xml: { kind: 'none' },
    timestamp: { kind: 'none' },
    rowversion: { kind: 'none' },
    sql_variant: { kind: 'none' },
    geometry: { kind: 'none' },
    geography: { kind: 'none' },
    hierarchyid: { kind: 'none' },
    float: { kind: 'float' },
    decimal: { kind: 'decimal', defaultArgs: '18,2' },
    numeric: { kind: 'decimal', defaultArgs: '18,2' },
    time: { kind: 'scale', defaultArgs: '7' },
    datetime2: { kind: 'scale', defaultArgs: '7' },
    datetimeoffset: { kind: 'scale', defaultArgs: '7' },
    char: { kind: 'length', maxLength: 8000, defaultArgs: '10' },
    varchar: { kind: 'length', maxLength: 8000, defaultArgs: '50', allowMax: true },
    nchar: { kind: 'length', maxLength: 4000, defaultArgs: '10' },
    nvarchar: { kind: 'length', maxLength: 4000, defaultArgs: '50', allowMax: true },
    binary: { kind: 'length', maxLength: 8000, defaultArgs: '16' },
    varbinary: { kind: 'length', maxLength: 8000, defaultArgs: '50', allowMax: true }
};

// The types offered by the type picker in the designer.
const COLUMN_TYPES = [
    'bigint', 'int', 'smallint', 'tinyint', 'bit', 'decimal', 'numeric', 'money', 'smallmoney',
    'float', 'real', 'date', 'time', 'datetime', 'datetime2', 'smalldatetime', 'datetimeoffset',
    'char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext', 'binary', 'varbinary', 'image',
    'uniqueidentifier', 'xml'
];

const INTEGER_TYPES = new Set(['bigint', 'int', 'smallint', 'tinyint']);
const ACTIONS = ['NO ACTION', 'CASCADE', 'SET NULL', 'SET DEFAULT'];

function splitColumnType(typeText) {
    const text = String(typeText == null ? '' : typeText).trim();
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^()]*)\))?$/.exec(text);
    if (!match) return { type: text, args: '' };
    return { type: match[1], args: (match[2] || '').trim() };
}

function defaultArgsForType(type) {
    const spec = TYPE_SPECS[String(type || '').toLowerCase()];
    return spec && spec.defaultArgs ? spec.defaultArgs : '';
}

// The canonical type text ("nvarchar(50)", "decimal(18,2)", "datetime2(7)")
// or an error. An unknown identifier is kept as written, without arguments:
// it is a user-defined alias type read from an existing table.
function normalizeColumnType(type, args) {
    let baseText = String(type == null ? '' : type).trim();
    let argText = args === undefined || args === null ? null : String(args).trim();
    if (baseText.includes('(')) {
        const split = splitColumnType(baseText);
        baseText = split.type;
        if (argText === null || argText === '') argText = split.args;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(baseText)) {
        throw new Error(`Invalid type "${baseText}".`);
    }
    const lower = baseText.toLowerCase();
    const spec = TYPE_SPECS[lower];
    if (!spec) {
        if (argText) throw new Error(`Type ${baseText} does not take arguments.`);
        return baseText;
    }
    if (spec.kind === 'none') {
        if (argText) throw new Error(`Type ${lower} does not take arguments.`);
        return lower;
    }
    if (argText === null || argText === '') argText = spec.defaultArgs || '';
    if (spec.kind === 'length') {
        if (argText.toLowerCase() === 'max') {
            if (!spec.allowMax) throw new Error(`Type ${lower} does not allow (max).`);
            return `${lower}(max)`;
        }
        if (!/^\d+$/.test(argText)) throw new Error(`Type ${lower} expects a length such as 50${spec.allowMax ? ' or max' : ''}.`);
        const n = Number(argText);
        if (!Number.isInteger(n) || n < 1 || n > spec.maxLength) {
            throw new Error(`Type ${lower} expects a length between 1 and ${spec.maxLength}${spec.allowMax ? ', or max' : ''}.`);
        }
        return `${lower}(${n})`;
    }
    if (spec.kind === 'decimal') {
        const m = /^(\d+)(?:\s*,\s*(\d+))?$/.exec(argText);
        if (!m) throw new Error(`Type ${lower} expects a precision and scale such as 18,2.`);
        const precision = Number(m[1]);
        const scale = m[2] === undefined ? 0 : Number(m[2]);
        if (precision < 1 || precision > 38) throw new Error(`Type ${lower} expects a precision between 1 and 38.`);
        if (scale < 0 || scale > precision) throw new Error(`Type ${lower} expects a scale between 0 and the precision.`);
        return `${lower}(${precision},${scale})`;
    }
    if (spec.kind === 'scale') {
        if (!/^\d+$/.test(argText)) throw new Error(`Type ${lower} expects a scale between 0 and 7.`);
        const scale = Number(argText);
        if (scale < 0 || scale > 7) throw new Error(`Type ${lower} expects a scale between 0 and 7.`);
        return `${lower}(${scale})`;
    }
    if (spec.kind === 'float') {
        if (argText === '') return 'float';
        if (!/^\d+$/.test(argText)) throw new Error('Type float expects a precision between 1 and 53.');
        const precision = Number(argText);
        if (precision < 1 || precision > 53) throw new Error('Type float expects a precision between 1 and 53.');
        return `float(${precision})`;
    }
    throw new Error(`Unsupported type ${baseText}.`);
}

function isIdentityType(canonicalType) {
    const split = splitColumnType(canonicalType);
    const base = split.type.toLowerCase();
    if (INTEGER_TYPES.has(base)) return true;
    if (!['decimal', 'numeric'].includes(base)) return false;
    const args = split.args.split(',').map(part => part.trim());
    return args.length === 2 && Number(args[1]) === 0;
}

// === Defaults: one expression, options in any order ========================

// Removes the parentheses the server adds around a default definition:
// "((0))" -> "0", "(getdate())" -> "getdate()".
function unwrapDefault(text) {
    let s = String(text == null ? '' : text).trim();
    while (s.length >= 2 && s[0] === '(' && s[s.length - 1] === ')') {
        let depth = 0;
        let inQuote = false;
        let enclosesAll = true;
        for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (inQuote) {
                if (ch === "'") {
                    if (s[i + 1] === "'") i++;
                    else inQuote = false;
                }
                continue;
            }
            if (ch === "'") { inQuote = true; continue; }
            if (ch === '(') depth++;
            else if (ch === ')') {
                depth--;
                if (depth === 0 && i < s.length - 1) { enclosesAll = false; break; }
                if (depth < 0) { enclosesAll = false; break; }
            }
        }
        if (!enclosesAll || depth !== 0 || inQuote) break;
        s = s.slice(1, -1).trim();
    }
    return s;
}

function defaultKey(text) {
    return unwrapDefault(text).replace(/\s+/g, ' ').trim().toLowerCase();
}

// The expression as it is written in DEFAULT (...), or an error. Only the
// shape is checked (balanced quotes and parentheses, no statement separator):
// SQL Server validates the expression itself when the script runs.
function validateDefaultExpression(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return '';
    if (/;|--|\/\*|\*\//.test(text)) throw new Error('a single expression without ; or comments');
    let depth = 0;
    let inQuote = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuote) {
            if (ch === "'") {
                if (text[i + 1] === "'") i++;
                else inQuote = false;
            }
            continue;
        }
        if (ch === "'") { inQuote = true; continue; }
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth < 0) throw new Error('unbalanced parentheses');
        }
    }
    if (inQuote) throw new Error('unterminated string');
    if (depth !== 0) throw new Error('unbalanced parentheses');
    return unwrapDefault(text);
}

// Reads a CHECK expression the way a default is read: only the shape is
// checked, SQL Server validates the expression itself when the script runs.
function validateCheckExpression(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) throw new Error('a check constraint needs an expression');
    return validateDefaultExpression(text);
}

// The text of an expression with string literals blanked out, so a column
// name inside a string is not mistaken for a reference to the column.
function stripStringLiterals(text) {
    let out = '';
    let inQuote = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuote) {
            if (ch === "'") {
                if (text[i + 1] === "'") i++;
                else inQuote = false;
            }
            out += ' ';
            continue;
        }
        if (ch === "'") { inQuote = true; out += ' '; continue; }
        out += ch;
    }
    return out;
}

// Whether a CHECK expression names a column, written bare or bracketed.
function expressionReferencesColumn(expression, columnName) {
    const source = stripStringLiterals(String(expression == null ? '' : expression));
    const name = String(columnName == null ? '' : columnName);
    if (!name) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const bracketed = name.replace(/]/g, '\\]').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\[${bracketed}\\]`, 'i').test(source)) return true;
    return new RegExp(`(^|[^A-Za-z0-9_@#$])${escaped}([^A-Za-z0-9_@#$]|$)`, 'i').test(source);
}

function cleanName(value, label) {
    const text = String(value == null ? '' : value).trim();
    if (!text) throw new Error(`${label} is required.`);
    if (text.length > MAX_NAME) throw new Error(`${label} is longer than ${MAX_NAME} characters.`);
    if (/[\u0000-\u001f]/.test(text)) throw new Error(`${label} contains control characters.`);
    return text;
}

function cleanColumnName(value, index) {
    const text = String(value == null ? '' : value).trim();
    if (!text) throw new Error(`Column ${index + 1} needs a name.`);
    if (text.length > MAX_NAME) throw new Error(`Column name "${text}" is longer than ${MAX_NAME} characters.`);
    if (/[\u0000-\u001f]/.test(text)) throw new Error(`Column name contains control characters.`);
    return text;
}

function truncate(text, max) {
    return text.length <= max ? text : text.slice(0, max);
}

function uniqueGeneratedName(base, used) {
    let candidate = truncate(base, MAX_NAME);
    let n = 2;
    while (used.has(candidate.toLowerCase())) {
        candidate = truncate(`${base.slice(0, MAX_NAME - 6)}_${n}`, MAX_NAME);
        n++;
    }
    used.add(candidate.toLowerCase());
    return candidate;
}

function autoName(prefix, tableName, columns) {
    const parts = [prefix, tableName, ...columns].map(part => String(part).replace(/\s+/g, '_')).filter(Boolean);
    return truncate(parts.join('_'), MAX_NAME);
}

// === Columns of the form ===================================================

function normalizeDesignColumn(raw, index) {
    if (!raw || typeof raw !== 'object') throw new Error(`Column ${index + 1} is invalid.`);
    const name = cleanColumnName(raw.name, index);
    let canonicalType;
    try {
        canonicalType = normalizeColumnType(raw.type, raw.args);
    } catch (error) {
        throw new Error(`[${name}] has an invalid type: ${error.message}`);
    }
    const nullable = !!raw.nullable;
    const identity = !!raw.identity;
    const primaryKey = !!raw.primaryKey;
    let defaultText = '';
    const rawDefault = raw.default == null ? '' : String(raw.default);
    if (rawDefault.trim()) {
        try {
            defaultText = validateDefaultExpression(rawDefault);
        } catch (error) {
            throw new Error(`[${name}] has an invalid default value: ${error.message}`);
        }
    }
    if (identity) {
        if (!isIdentityType(canonicalType)) {
            throw new Error(`[${name}] must be an integer type (or decimal with scale 0) to be an identity column.`);
        }
        if (nullable) throw new Error(`[${name}] is an identity column and must be NOT NULL.`);
        if (defaultText) throw new Error(`[${name}] is an identity column and cannot have a default value.`);
    }
    if (primaryKey && nullable) {
        throw new Error(`[${name}] is in the primary key and must be NOT NULL.`);
    }
    return {
        name, canonicalType, nullable, identity, primaryKey,
        defaultText, defaultKey: defaultText ? defaultKey(defaultText) : '',
        computed: !!raw.computed,
        isNew: !raw.originalName,
        originalName: raw.originalName == null || raw.originalName === '' ? null : String(raw.originalName).trim()
    };
}

function columnDefinition(column) {
    let text = `${q(column.name)} ${column.canonicalType}`;
    if (column.identity) text += ' IDENTITY(1,1)';
    text += column.nullable ? ' NULL' : ' NOT NULL';
    if (column.defaultText) text += ` DEFAULT (${column.defaultText})`;
    return text;
}

function tableRef(schema, name) {
    return `${q(schema)}.${q(name)}`;
}

// Resolves the column names an index or a foreign key lists against the final
// columns of the table (case-insensitive), in the order given.
function resolveColumnList(list, columns, context) {
    if (!Array.isArray(list) || list.length === 0) throw new Error(`${context} needs at least one column.`);
    const byLower = new Map(columns.map(column => [column.name.toLowerCase(), column.name]));
    const out = [];
    const seen = new Set();
    for (const raw of list) {
        const text = String(raw == null ? '' : raw).trim();
        if (!text) throw new Error(`${context} lists an empty column name.`);
        const lower = text.toLowerCase();
        if (!byLower.has(lower)) throw new Error(`${context} uses the unknown column [${text}].`);
        if (seen.has(lower)) throw new Error(`${context} lists the column [${text}] twice.`);
        seen.add(lower);
        out.push(byLower.get(lower));
    }
    return out;
}

function normalizeIndexes(rawIndexes, columns, tableName, usedNames, label) {
    const list = Array.isArray(rawIndexes) ? rawIndexes : [];
    return list.map((raw, index) => {
        if (!raw || typeof raw !== 'object') throw new Error(`Index ${index + 1} is invalid.`);
        let name = String(raw.name == null ? '' : raw.name).trim();
        const cols = resolveColumnList(raw.columns, columns, name ? `Index [${name}]` : `Index ${index + 1}`);
        if (name) {
            cleanName(name, 'Index name');
            if (usedNames.has(name.toLowerCase())) throw new Error(`An index named [${name}] already exists on ${label}.`);
            usedNames.add(name.toLowerCase());
        } else {
            name = uniqueGeneratedName(autoName('IX', tableName, cols), usedNames);
        }
        return {
            name,
            unique: !!raw.unique,
            columns: cols,
            sql: `CREATE ${raw.unique ? 'UNIQUE ' : ''}INDEX ${q(name)} ON ${label} (${cols.map(q).join(', ')});`
        };
    });
}

function normalizeChecks(rawChecks, tableName, usedNames, label) {
    const list = Array.isArray(rawChecks) ? rawChecks : [];
    return list.map((raw, index) => {
        if (!raw || typeof raw !== 'object') throw new Error(`Check ${index + 1} is invalid.`);
        let name = String(raw.name == null ? '' : raw.name).trim();
        const context = name ? `Check [${name}]` : `Check ${index + 1}`;
        let expression;
        try {
            expression = validateCheckExpression(raw.expression);
        } catch (error) {
            throw new Error(`${context} has an invalid expression: ${error.message}`);
        }
        if (name) {
            cleanName(name, 'Check name');
            if (usedNames.has(name.toLowerCase())) throw new Error(`A constraint named [${name}] already exists on ${label}.`);
            usedNames.add(name.toLowerCase());
        } else {
            name = uniqueGeneratedName(autoName('CK', tableName, []), usedNames);
        }
        return { name, expression, sql: `ALTER TABLE ${label} ADD CONSTRAINT ${q(name)} CHECK (${expression});` };
    });
}

function normalizeAction(value) {
    const text = String(value == null ? 'NO ACTION' : value).replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
    if (!text) return 'NO ACTION';
    if (!ACTIONS.includes(text)) throw new Error(`Unknown foreign key action "${value}".`);
    return text;
}

function normalizeForeignKeys(rawForeignKeys, localColumns, usedNames, tableName, label) {
    const list = Array.isArray(rawForeignKeys) ? rawForeignKeys : [];
    return list.map((raw, index) => {
        if (!raw || typeof raw !== 'object') throw new Error(`Foreign key ${index + 1} is invalid.`);
        let name = String(raw.name == null ? '' : raw.name).trim();
        const context = name ? `Foreign key [${name}]` : `Foreign key ${index + 1}`;
        const refSchema = String(raw.refSchema == null ? '' : raw.refSchema).trim();
        const refTable = String(raw.refTable == null ? '' : raw.refTable).trim();
        if (!refSchema) throw new Error(`${context} needs the schema of the referenced table.`);
        if (!refTable) throw new Error(`${context} needs the referenced table.`);
        const cols = resolveColumnList(raw.columns, localColumns, context);
        const refCols = raw.refColumns;
        if (!Array.isArray(refCols) || refCols.length === 0) throw new Error(`${context} needs at least one referenced column.`);
        const cleanRefCols = refCols.map(col => String(col == null ? '' : col).trim());
        if (cleanRefCols.some(col => !col)) throw new Error(`${context} lists an empty referenced column.`);
        if (cleanRefCols.length !== cols.length) {
            throw new Error(`${context} pairs ${cols.length} column(s) with ${cleanRefCols.length} referenced column(s).`);
        }
        const onDelete = normalizeAction(raw.onDelete);
        const onUpdate = normalizeAction(raw.onUpdate);
        if (name) {
            cleanName(name, 'Foreign key name');
            if (usedNames.has(name.toLowerCase())) throw new Error(`A constraint named [${name}] already exists on ${label}.`);
            usedNames.add(name.toLowerCase());
        } else {
            name = uniqueGeneratedName(autoName('FK', tableName, [refTable]), usedNames);
        }
        let sql = `ALTER TABLE ${label} ADD CONSTRAINT ${q(name)} FOREIGN KEY (${cols.map(q).join(', ')})`;
        sql += ` REFERENCES ${q(refSchema)}.${q(refTable)} (${cleanRefCols.map(q).join(', ')})`;
        if (onDelete !== 'NO ACTION') sql += ` ON DELETE ${onDelete}`;
        if (onUpdate !== 'NO ACTION') sql += ` ON UPDATE ${onUpdate}`;
        sql += ';';
        return { name, columns: cols, refSchema, refTable, refColumns: cleanRefCols, onDelete, onUpdate, sql };
    });
}

function header(kind, schema, name, database, steps, now) {
    const stamp = (now instanceof Date ? now : new Date(now)).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
    const lines = [
        `-- SQL Wayfarer: ${kind} ${schema}.${name}`,
        `-- ${database ? `Database: ${database}   ` : ''}Generated: ${stamp}`,
        `-- ${steps} statement(s)`
    ];
    return lines.join('\n');
}

function finishScript(kind, schema, name, database, statements, now) {
    // The script runs in a transaction: a statement that fails leaves the
    // table as it was, instead of half changed.
    const body = statements.join('\n\n');
    const script = `${header(kind, schema, name, database, statements.length, now)}\n\nBEGIN TRY\n    BEGIN TRANSACTION;\n\n${body}\n\n    COMMIT TRANSACTION;\nEND TRY\nBEGIN CATCH\n    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;\n    THROW;\nEND CATCH;\n`;
    return { script, steps: statements.length, schema, name };
}

// === CREATE TABLE ==========================================================

function buildCreateTableScript(design, { database = '', now = new Date() } = {}) {
    if (!design || typeof design !== 'object') throw new Error('No table definition was given.');
    const schema = cleanName(design.schema, 'Schema name');
    const name = cleanName(design.name, 'Table name');
    const rawColumns = Array.isArray(design.columns) ? design.columns : [];
    if (rawColumns.length === 0) throw new Error('A table needs at least one column.');

    const columns = rawColumns.map((raw, index) => {
        if (raw && raw.computed) throw new Error(`[${String(raw.name || '').trim() || 'Column ' + (index + 1)}] is computed: computed columns can only be kept from an existing table.`);
        if (raw && raw.originalName) throw new Error(`Column [${String(raw.name || '').trim()}] refers to an existing column: creating a table takes only new columns.`);
        return normalizeDesignColumn(raw, index);
    });

    const seen = new Map();
    for (const column of columns) {
        const lower = column.name.toLowerCase();
        if (seen.has(lower)) throw new Error(`Column name [${column.name}] is used twice.`);
        seen.set(lower, column);
    }
    const identities = columns.filter(column => column.identity);
    if (identities.length > 1) throw new Error('A table can have only one identity column.');

    const label = tableRef(schema, name);
    const constraintNames = new Set();
    const indexNames = new Set();
    const pkColumns = columns.filter(column => column.primaryKey);

    const lines = columns.map(column => `    ${columnDefinition(column)}`);
    let pkName = null;
    if (pkColumns.length > 0) {
        pkName = uniqueGeneratedName(autoName('PK', name, []), constraintNames);
        indexNames.add(pkName.toLowerCase());
        lines.push(`    CONSTRAINT ${q(pkName)} PRIMARY KEY (${pkColumns.map(column => q(column.name)).join(', ')})`);
    }
    const checks = normalizeChecks(design.checks, name, constraintNames, label);
    for (const check of checks) {
        lines.push(`    CONSTRAINT ${q(check.name)} CHECK (${check.expression})`);
    }
    const createSql = `CREATE TABLE ${label} (\n${lines.join(',\n')}\n);`;

    const indexes = normalizeIndexes(design.indexes, columns, name, indexNames, label);
    const foreignKeys = normalizeForeignKeys(design.foreignKeys, columns, constraintNames, name, label);

    return finishScript('new table', schema, name, database, [createSql, ...indexes.map(ix => ix.sql), ...foreignKeys.map(fk => fk.sql)], now);
}

// === What is dropped for an ALTER COLUMN, and created again as it was =======
// `definition` is what readIndexDefinition kept of sys.indexes: an index comes back with its
// direction, INCLUDE, filter, options, compression and place, not only with its columns.

function readIndexDefinition(row, columnRows) {
    let info = {};
    let partitions = [];
    let properties = [];
    try { info = JSON.parse(row.index_json || '{}'); } catch { /* an older reader */ }
    try { partitions = JSON.parse(row.partitions_json || '[]'); } catch { /* an older reader */ }
    try { properties = JSON.parse(row.properties_json || '[]'); } catch { /* an older reader */ }
    if (!info.type) return null;
    return {
        type: info.type,
        kind: String(info.type_desc || ''),
        keys: columnRows.filter(item => Number(item.key_ordinal) > 0).map(item => ({ name: item.column_name, descending: !!item.is_descending_key })),
        included: columnRows.filter(item => !!item.is_included_column).map(item => item.column_name),
        filter: info.has_filter ? info.filter_definition : null,
        options: [
            info.fill_factor > 0 && `FILLFACTOR = ${Number(info.fill_factor)}`,
            info.is_padded && 'PAD_INDEX = ON',
            info.ignore_dup_key && 'IGNORE_DUP_KEY = ON',
            row.no_recompute && 'STATISTICS_NORECOMPUTE = ON',
            info.allow_row_locks === false && 'ALLOW_ROW_LOCKS = OFF',
            info.allow_page_locks === false && 'ALLOW_PAGE_LOCKS = OFF',
            info.optimize_for_sequential_key && 'OPTIMIZE_FOR_SEQUENTIAL_KEY = ON',
            ...compressionOptions(partitions)
        ].filter(Boolean),
        disabled: !!info.is_disabled,
        space: row.data_space && (row.data_space_type === 'PS' || !row.data_space_is_default) ? row.data_space : null,
        partitionColumn: row.data_space_type === 'PS' ? (columnRows.find(item => Number(item.partition_ordinal) === 1) || {}).column_name || null : null,
        properties
    };
}

// One option when every partition is compressed the same way, else one by kind.
function compressionOptions(partitions) {
    const kinds = new Map();
    for (const part of partitions) kinds.set(part.kind, [...(kinds.get(part.kind) || []), part.number]);
    if (kinds.size < 2) return [...kinds.keys()].filter(kind => kind !== 'NONE').map(kind => `DATA_COMPRESSION = ${kind}`);
    return [...kinds].map(([kind, numbers]) => `DATA_COMPRESSION = ${kind} ON PARTITIONS (${numbers.join(', ')})`);
}

// Every column an index depends on: its keys, its INCLUDE, its filter, its partitions.
function indexUsesColumn(ix, column) {
    const same = name => String(name).toLowerCase() === String(column).toLowerCase();
    const definition = ix.definition;
    if ((ix.columns || []).some(same)) return true;
    return !!definition && (definition.included.some(same)
        || (!!definition.partitionColumn && same(definition.partitionColumn))
        || (!!definition.filter && expressionReferencesColumn(definition.filter, column)));
}

function indexTail(definition, columnName) {
    let tail = definition.options.length ? ` WITH (${definition.options.join(', ')})` : '';
    if (definition.space) tail += ` ON ${q(definition.space)}${definition.partitionColumn ? ` (${q(columnName(definition.partitionColumn))})` : ''}`;
    return tail;
}

const keyList = (definition, columnName) => definition.keys.map(key => `${q(columnName(key.name))}${key.descending ? ' DESC' : ''}`).join(', ');

function restoreProperties(properties, schema, table, level, name) {
    return (properties || []).map(property => `EXEC sys.sp_addextendedproperty @name = N'${escapeLiteral(property.name)}', @value = N'${escapeLiteral(property.value)}', @level0type = N'SCHEMA', @level0name = N'${escapeLiteral(schema)}', @level1type = N'TABLE', @level1name = N'${escapeLiteral(table)}', @level2type = N'${level}', @level2name = N'${escapeLiteral(name)}';`);
}

// The statements that create an index, or the key behind a constraint, the way it was.
function recreateIndex(ix, { schema, name, label, columnName }) {
    const definition = ix.definition;
    if (!definition) {
        const cols = ix.columns.map(columnName).map(q).join(', ');
        return [ix.isConstraint ? `ALTER TABLE ${label} ADD CONSTRAINT ${q(ix.name)} UNIQUE (${cols});` : `CREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX ${q(ix.name)} ON ${label} (${cols});`];
    }
    const keys = keyList(definition, columnName);
    const kind = definition.type === 1 ? 'CLUSTERED' : 'NONCLUSTERED';
    const tail = indexTail(definition, columnName);
    const included = definition.included.length ? ` INCLUDE (${definition.included.map(columnName).map(q).join(', ')})` : '';
    const filter = definition.filter ? ` WHERE ${definition.filter}` : '';
    return [
        ix.isConstraint
            ? `ALTER TABLE ${label} ADD CONSTRAINT ${q(ix.name)} UNIQUE ${kind} (${keys})${tail};`
            : `CREATE ${ix.unique ? 'UNIQUE ' : ''}${kind} INDEX ${q(ix.name)} ON ${label} (${keys})${included}${filter}${tail};`,
        ...(definition.disabled ? [`ALTER INDEX ${q(ix.name)} ON ${label} DISABLE;`] : []),
        ...restoreProperties(definition.properties, schema, name, ix.isConstraint ? 'CONSTRAINT' : 'INDEX', ix.name)
    ];
}

// What an ALTER COLUMN takes away when it does not repeat it: the collation (back to the one of
// the database), SPARSE, and the mask that hides the data.
function keptAttributes(column) {
    const original = column.original || {};
    let kept = original.collation && /char|text/i.test(column.canonicalType) ? ` COLLATE ${original.collation}` : '';
    if (original.sparse && column.nullable) kept += ' SPARSE';
    if (original.mask) kept += ` MASKED WITH (FUNCTION = '${escapeLiteral(original.mask)}')`;
    return kept;
}

// Making a varchar, nvarchar or varbinary longer is done with its indexes in place.
function onlyWidens(before, after) {
    const parts = type => /^(varchar|nvarchar|varbinary)\((\d+)\)$/i.exec(String(type));
    const [from, to] = [parts(before), parts(after)];
    return !!from && !!to && from[1].toLowerCase() === to[1].toLowerCase() && Number(to[2]) >= Number(from[2]);
}

// === ALTER TABLE ===========================================================

function sameNameList(a, b) {
    if (a.length !== b.length) return false;
    return a.every((name, index) => name.toLowerCase() === b[index].toLowerCase());
}

function buildAlterTableScript(original, design, { database = '', now = new Date() } = {}) {
    if (!original || typeof original !== 'object') throw new Error('Open the table in the designer first.');
    if (!design || typeof design !== 'object') throw new Error('No table definition was given.');
    const schema = cleanName(original.schema, 'Schema name');
    const name = cleanName(original.name, 'Table name');
    const label = tableRef(schema, name);

    const originalColumns = Array.isArray(original.columns) ? original.columns : [];
    const originalByName = new Map();
    for (const column of originalColumns) {
        let canonicalType;
        try {
            canonicalType = normalizeColumnType(column.type, column.args);
        } catch (error) {
            throw new Error(`[${column.name}] in the database has an unsupported type: ${error.message}`);
        }
        originalByName.set(String(column.name).toLowerCase(), {
            ...column,
            canonicalType,
            defaultText: column.defaultValue ? unwrapDefault(column.defaultValue) : '',
            defaultKey: column.defaultValue ? defaultKey(column.defaultValue) : ''
        });
    }

    const rawColumns = Array.isArray(design.columns) ? design.columns : [];
    if (rawColumns.length === 0) throw new Error('A table needs at least one column.');

    const desired = [];
    const referencedOriginals = new Set();
    rawColumns.forEach((raw, index) => {
        const nameText = cleanColumnName(raw && raw.name, index);
        const originalName = raw && raw.originalName != null && raw.originalName !== '' ? String(raw.originalName).trim() : null;
        let orig = null;
        if (originalName) {
            orig = originalByName.get(originalName.toLowerCase());
            if (!orig) throw new Error(`The column [${originalName}] is not part of ${schema}.${name} any more. Open the designer again.`);
            if (referencedOriginals.has(orig.name.toLowerCase())) throw new Error(`Column [${originalName}] appears twice.`);
            referencedOriginals.add(orig.name.toLowerCase());
        }
        const column = normalizeDesignColumn(raw, index);
        column.name = nameText;
        column.originalName = orig ? orig.name : null;

        if (orig) {
            const isComputed = !!orig.computed;
            const isIdentity = !!orig.identity;
            if (!!raw.identity !== isIdentity) {
                throw new Error(`[${orig.name}] is ${isIdentity ? 'an identity column' : 'not an identity column'}: identity cannot be ${isIdentity ? 'removed from' : 'added to'} an existing column.`);
            }
            if (isComputed) {
                const changed = column.name.toLowerCase() !== orig.name.toLowerCase()
                    || column.canonicalType !== orig.canonicalType
                    || column.nullable !== !!orig.nullable
                    || column.identity !== isIdentity
                    || !!column.defaultText;
                if (changed) throw new Error(`[${orig.name}] is a computed column and cannot be altered here.`);
            } else if (isIdentity) {
                if (column.nullable !== !!orig.nullable || column.canonicalType !== orig.canonicalType) {
                    throw new Error(`[${orig.name}] is an identity column: only its name can be changed.`);
                }
            }
            column.computed = isComputed;
            column.original = orig;
            column.alterNeeded = !isComputed && (column.canonicalType !== orig.canonicalType || column.nullable !== !!orig.nullable);
            column.defaultChanged = column.defaultKey !== orig.defaultKey;
            column.defaultAdded = !isComputed && column.defaultChanged && !!column.defaultText;
            column.defaultDropped = !isComputed && column.defaultChanged && !!orig.defaultName;
            column.renameNeeded = !isComputed && column.name !== orig.name;
        } else {
            if (raw && raw.computed) throw new Error(`[${nameText}] is computed: new columns cannot be computed here.`);
            column.computed = false;
            column.original = null;
            column.alterNeeded = false;
            column.defaultChanged = false;
            column.defaultAdded = false;
            column.defaultDropped = false;
            column.renameNeeded = false;
            if (!column.nullable && !column.identity && !column.defaultText) {
                throw new Error(`New column [${nameText}] is NOT NULL with no default: existing rows need a value. Give it a default, an identity, or allow NULL.`);
            }
        }
        desired.push(column);
    });

    const finalSeen = new Map();
    for (const column of desired) {
        const lower = column.name.toLowerCase();
        if (finalSeen.has(lower)) throw new Error(`Column name [${column.name}] is used twice.`);
        finalSeen.set(lower, column);
    }
    if (desired.filter(column => column.identity).length > 1) throw new Error('A table can have only one identity column.');

    const dropped = originalColumns
        .filter(column => !referencedOriginals.has(String(column.name).toLowerCase()))
        .map(column => originalByName.get(String(column.name).toLowerCase()));
    const droppedNames = new Map(dropped.map(column => [column.name.toLowerCase(), column.name]));

    // Existing indexes, foreign keys and check constraints stay unless named
    // in the drop lists.
    const originalIndexes = Array.isArray(original.indexes) ? original.indexes : [];
    const originalForeignKeys = Array.isArray(original.foreignKeys) ? original.foreignKeys : [];
    const originalChecks = Array.isArray(original.checks) ? original.checks : [];
    const normalizeDropList = (list, pool, kind) => {
        const names = [];
        const seenLower = new Set();
        for (const raw of Array.isArray(list) ? list : []) {
            const text = String(raw == null ? '' : raw).trim();
            if (!text) continue;
            const lower = text.toLowerCase();
            if (seenLower.has(lower)) continue;
            const found = pool.find(item => String(item.name).toLowerCase() === lower);
            if (!found) throw new Error(`The ${kind} [${text}] does not exist on ${schema}.${name}.`);
            seenLower.add(lower);
            names.push(found);
        }
        return names;
    };
    const droppedIndexes = normalizeDropList(design.dropIndexes, originalIndexes, 'index');
    const droppedForeignKeys = normalizeDropList(design.dropForeignKeys, originalForeignKeys, 'foreign key');
    const droppedChecks = normalizeDropList(design.dropChecks, originalChecks, 'check constraint');
    const droppedIndexLower = new Set(droppedIndexes.map(ix => String(ix.name).toLowerCase()));
    const droppedFkLower = new Set(droppedForeignKeys.map(fk => String(fk.name).toLowerCase()));
    const droppedCheckLower = new Set(droppedChecks.map(check => String(check.name).toLowerCase()));
    const keptIndexes = originalIndexes.filter(ix => !droppedIndexLower.has(String(ix.name).toLowerCase()));
    const keptForeignKeys = originalForeignKeys.filter(fk => !droppedFkLower.has(String(fk.name).toLowerCase()));
    const keptChecks = originalChecks.filter(check => !droppedCheckLower.has(String(check.name).toLowerCase()));

    for (const check of keptChecks) {
        for (const originalName of droppedNames.values()) {
            const expression = check.expression != null ? check.expression : check.definition;
            if (expressionReferencesColumn(expression, originalName)) {
                throw new Error(`Check [${check.name}] uses the dropped column [${originalName}]: drop the check constraint too.`);
            }
        }
    }

    for (const ix of keptIndexes) {
        for (const column of droppedNames.values()) {
            if (indexUsesColumn(ix, column)) throw new Error(`Index [${ix.name}] uses the dropped column [${column}]: drop the index too.`);
        }
    }
    for (const fk of keptForeignKeys) {
        for (const col of fk.columns || []) {
            const lower = String(col).toLowerCase();
            if (droppedNames.has(lower)) {
                throw new Error(`Foreign key [${fk.name}] uses the dropped column [${droppedNames.get(lower)}]: drop the foreign key too.`);
            }
        }
    }

    // Primary key: the columns checked in the list, in list order.
    const originalPkColumns = original.primaryKey && Array.isArray(original.primaryKey.columns) ? original.primaryKey.columns : [];
    const desiredPkColumns = desired.filter(column => column.primaryKey).map(column => column.name);
    const pkChanged = originalPkColumns.length !== desiredPkColumns.length
        || !sameNameList(desiredPkColumns, originalPkColumns);

    const constraintNames = new Set();
    for (const fk of keptForeignKeys) constraintNames.add(String(fk.name).toLowerCase());
    for (const check of keptChecks) constraintNames.add(String(check.name).toLowerCase());
    for (const column of originalColumns) {
        const defaultName = originalByName.get(String(column.name).toLowerCase()).defaultName;
        if (defaultName) constraintNames.add(String(defaultName).toLowerCase());
    }
    let pkName = null;
    if (desiredPkColumns.length > 0) {
        if (original.primaryKey) {
            pkName = original.primaryKey.name;
            constraintNames.add(String(pkName).toLowerCase());
        } else {
            pkName = uniqueGeneratedName(autoName('PK', name, []), constraintNames);
        }
    } else if (original.primaryKey) {
        constraintNames.add(String(original.primaryKey.name).toLowerCase());
    }

    const indexNames = new Set(keptIndexes.map(ix => String(ix.name).toLowerCase()));
    if (original.primaryKey) indexNames.add(String(original.primaryKey.name).toLowerCase());
    if (pkName) indexNames.add(String(pkName).toLowerCase());
    const indexes = normalizeIndexes(design.indexes, desired, name, indexNames, label);
    const foreignKeys = normalizeForeignKeys(design.foreignKeys, desired, constraintNames, name, label);
    const checks = normalizeChecks(design.checks, name, constraintNames, label);

    // The columns whose type or nullability changes: the server refuses the
    // ALTER COLUMN while a key, an index or a foreign key uses them. Those
    // are dropped before the change and created again after it.
    const altered = desired
        .filter(column => column.alterNeeded && column.original)
        .map(column => String(column.original.name).toLowerCase());
    const usesAlteredColumn = names => (names || []).some(name => altered.includes(String(name).toLowerCase()));
    const altersIndexed = desired.filter(column => column.alterNeeded && column.original
        && !(column.nullable === !!column.original.nullable && onlyWidens(column.original.canonicalType, column.canonicalType)));
    const blockedIndexes = keptIndexes.filter(ix => altersIndexed.some(column => indexUsesColumn(ix, column.original.name)));
    for (const ix of blockedIndexes) {
        if (ix.definition && ix.definition.type > 2) {
            throw new Error(`Index [${ix.name}] (${ix.definition.kind.toLowerCase()}) uses a column whose type changes: drop it first, and create it again after.`);
        }
    }
    const blockedForeignKeys = keptForeignKeys.filter(fk => usesAlteredColumn(fk.columns));
    const primaryKeyBlocked = !!original.primaryKey && usesAlteredColumn(original.primaryKey.columns);

    // A column that was renamed keeps its place in the indexes and the foreign
    // keys: they are created again with the new name.
    const renamedColumns = new Map(desired
        .filter(column => column.renameNeeded && column.original)
        .map(column => [String(column.original.name).toLowerCase(), column.name]));
    const columnName = name => renamedColumns.get(String(name).toLowerCase()) || name;

    const statements = [];

    // 1. Constraints and indexes that were removed or must make way.
    for (const fk of droppedForeignKeys) statements.push(`ALTER TABLE ${label} DROP CONSTRAINT ${q(fk.name)};`);
    for (const check of droppedChecks) statements.push(`ALTER TABLE ${label} DROP CONSTRAINT ${q(check.name)};`);
    for (const ix of droppedIndexes) {
        if (ix.isConstraint) statements.push(`ALTER TABLE ${label} DROP CONSTRAINT ${q(ix.name)};`);
        else statements.push(`DROP INDEX ${q(ix.name)} ON ${label};`);
    }

    // 2. Default constraints that go away (dropped columns, changed defaults).
    const droppedDefaults = new Set();
    for (const column of dropped) {
        if (column.defaultName) droppedDefaults.add(column.defaultName.toLowerCase());
    }
    for (const column of desired) {
        if (column.defaultDropped && column.original.defaultName) droppedDefaults.add(column.original.defaultName.toLowerCase());
    }
    for (const column of [...dropped.map(c => ({ defaultName: c.defaultName })), ...desired.filter(c => c.original).map(c => ({ defaultName: c.original.defaultName }))]) {
        if (!column.defaultName) continue;
        const lower = column.defaultName.toLowerCase();
        if (!droppedDefaults.has(lower)) continue;
        droppedDefaults.delete(lower);
        statements.push(`ALTER TABLE ${label} DROP CONSTRAINT ${q(column.defaultName)};`);
    }

    // 3. What uses a column whose type changes: the server refuses the ALTER COLUMN while it is
    //    there (Msg 5074, Msg 4922). The clustered index goes last, and comes back first: the
    //    others are not built twice.
    const clusteredLast = [...blockedIndexes].sort((a, b) => Number(!!a.definition && a.definition.type === 1) - Number(!!b.definition && b.definition.type === 1));
    for (const fk of blockedForeignKeys) statements.push(`ALTER TABLE ${label} DROP CONSTRAINT ${q(fk.name)};`);
    for (const ix of clusteredLast) {
        if (ix.isConstraint) statements.push(`ALTER TABLE ${label} DROP CONSTRAINT ${q(ix.name)};`);
        else statements.push(`DROP INDEX ${q(ix.name)} ON ${label};`);
    }

    //    The primary key, when its columns changed (a rename counts as a change),
    //    or when a column of it changes.
    if ((pkChanged || primaryKeyBlocked) && original.primaryKey) {
        statements.push(`ALTER TABLE ${label} DROP CONSTRAINT ${q(original.primaryKey.name)};`);
    }

    // 4. Dropped columns.
    for (const column of dropped) statements.push(`ALTER TABLE ${label} DROP COLUMN ${q(column.name)};`);

    // 5. Renames, ordered so a name is free before it is taken.
    const pendingRenames = desired.filter(column => column.renameNeeded).map(column => ({ from: column.original.name, to: column.name }));
    if (pendingRenames.length > 0) {
        const currentNames = new Set(originalColumns
            .filter(column => !droppedNames.has(String(column.name).toLowerCase()))
            .map(column => String(column.name).toLowerCase()));
        while (pendingRenames.length > 0) {
            const index = pendingRenames.findIndex(rename => !currentNames.has(rename.to.toLowerCase()));
            if (index === -1) {
                throw new Error('Column renames swap names: rename one column through a temporary name instead.');
            }
            const rename = pendingRenames.splice(index, 1)[0];
            const oldPath = `${q(schema)}.${q(name)}.${q(rename.from)}`;
            statements.push(`EXEC sp_rename N'${escapeLiteral(oldPath)}', N'${escapeLiteral(rename.to)}', N'COLUMN';`);
            currentNames.delete(rename.from.toLowerCase());
            currentNames.add(rename.to.toLowerCase());
        }
    }

    // 6. Altered columns and new ones.
    for (const column of desired) {
        if (column.alterNeeded) {
            statements.push(`ALTER TABLE ${label} ALTER COLUMN ${q(column.name)} ${column.canonicalType}${keptAttributes(column)} ${column.nullable ? 'NULL' : 'NOT NULL'};`);
        }
    }
    for (const column of desired) {
        if (column.isNew) statements.push(`ALTER TABLE ${label} ADD ${columnDefinition(column)};`);
    }

    // 7. New defaults on columns that already existed.
    for (const column of desired) {
        if (column.defaultAdded) {
            statements.push(`ALTER TABLE ${label} ADD DEFAULT (${column.defaultText}) FOR ${q(column.name)};`);
        }
    }

    // 8. The new primary key, then indexes and foreign keys.
    // The indexes and the foreign keys that were dropped for the altered columns come back as
    // they were, once the columns are changed.
    const comesBack = [...clusteredLast].reverse().map(ix => ({ clustered: !!ix.definition && ix.definition.type === 1, sql: recreateIndex(ix, { schema, name, label, columnName }) }));
    if ((pkChanged || primaryKeyBlocked) && desiredPkColumns.length > 0) {
        const definition = original.primaryKey && original.primaryKey.definition;
        const known = definition ? new Map(definition.keys.map(key => [columnName(key.name).toLowerCase(), key.descending])) : new Map();
        const keys = desiredPkColumns.map(column => `${q(column)}${known.get(column.toLowerCase()) ? ' DESC' : ''}`).join(', ');
        const partitioned = definition && definition.partitionColumn && !desiredPkColumns.some(column => column.toLowerCase() === columnName(definition.partitionColumn).toLowerCase());
        const kind = definition ? ` ${definition.type === 1 ? 'CLUSTERED' : 'NONCLUSTERED'}` : '';
        comesBack.push({
            clustered: !definition || definition.type === 1,
            sql: [
                `ALTER TABLE ${label} ADD CONSTRAINT ${q(pkName)} PRIMARY KEY${kind} (${keys})${definition && !partitioned ? indexTail(definition, columnName) : ''};`,
                ...(definition ? restoreProperties(definition.properties, schema, name, 'CONSTRAINT', pkName) : [])
            ]
        });
    }
    for (const item of [...comesBack.filter(entry => entry.clustered), ...comesBack.filter(entry => !entry.clustered)]) statements.push(...item.sql);
    for (const fk of blockedForeignKeys) {
        // A key that was not trusted, or was disabled, stays so: the rows are not checked again.
        let sql = `ALTER TABLE ${label}${fk.notTrusted || fk.disabled ? ' WITH NOCHECK' : ''} ADD CONSTRAINT ${q(fk.name)} FOREIGN KEY (${fk.columns.map(columnName).map(q).join(', ')}) REFERENCES ${q(fk.refSchema)}.${q(fk.refTable)} (${fk.refColumns.map(q).join(', ')})`;
        if (fk.onDelete && fk.onDelete !== 'NO ACTION') sql += ` ON DELETE ${fk.onDelete}`;
        if (fk.onUpdate && fk.onUpdate !== 'NO ACTION') sql += ` ON UPDATE ${fk.onUpdate}`;
        if (fk.notForReplication) sql += ' NOT FOR REPLICATION';
        statements.push(`${sql};`);
        if (fk.disabled) statements.push(`ALTER TABLE ${label} NOCHECK CONSTRAINT ${q(fk.name)};`);
        statements.push(...restoreProperties(fk.properties, schema, name, 'CONSTRAINT', fk.name));
    }
    for (const ix of indexes) statements.push(ix.sql);
    for (const fk of foreignKeys) statements.push(fk.sql);
    for (const check of checks) statements.push(check.sql);

    if (statements.length === 0) throw new Error('There are no changes to generate.');
    return finishScript('alter table', schema, name, database, statements, now);
}

// === Catalog queries of the designer =======================================

const TABLE_DESIGN_COLUMNS_SQL = `
    SELECT c.column_id, c.name, t.name AS data_type, bt.name AS base_type,
           c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, c.is_computed,
           ic.seed_value, ic.increment_value,
           cc.definition AS computed_definition,
           dc.name AS default_name, dc.definition AS default_definition,
           CASE WHEN c.collation_name <> CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS sysname) THEN c.collation_name END AS own_collation,
           c.is_sparse, (SELECT mc.masking_function FROM sys.masked_columns mc WHERE mc.object_id = c.object_id AND mc.column_id = c.column_id AND mc.is_masked = 1) AS masking_function
    FROM sys.columns c
    JOIN sys.types t ON t.user_type_id = c.user_type_id
    LEFT JOIN sys.types bt ON bt.user_type_id = c.system_type_id
    LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
    LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
    LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
    WHERE c.object_id = @objectId
    ORDER BY c.column_id
`;

const TABLE_DESIGN_INDEXES_SQL = `
    SELECT i.index_id, i.name AS index_name, i.is_primary_key, i.is_unique, i.is_unique_constraint,
           i.has_filter, c.name AS column_name, ic.key_ordinal, ic.is_included_column, ic.is_descending_key, ic.partition_ordinal,
           ds.name AS data_space, RTRIM(ds.type) AS data_space_type, ds.is_default AS data_space_is_default, st.no_recompute,
           (SELECT x.* FROM sys.indexes x WHERE x.object_id = i.object_id AND x.index_id = i.index_id FOR JSON PATH, WITHOUT_ARRAY_WRAPPER) AS index_json,
           (SELECT p.partition_number AS number, p.data_compression_desc AS kind FROM sys.partitions p
            WHERE p.object_id = i.object_id AND p.index_id = i.index_id ORDER BY p.partition_number FOR JSON PATH) AS partitions_json,
           (SELECT ep.name, CAST(ep.value AS nvarchar(4000)) AS value FROM sys.extended_properties ep
            WHERE (ep.class = 7 AND ep.major_id = i.object_id AND ep.minor_id = i.index_id AND kc.object_id IS NULL)
               OR (ep.class = 1 AND ep.major_id = kc.object_id AND ep.minor_id = 0) FOR JSON PATH) AS properties_json
    FROM sys.indexes i
    JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
    JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
    LEFT JOIN sys.data_spaces ds ON ds.data_space_id = i.data_space_id
    LEFT JOIN sys.stats st ON st.object_id = i.object_id AND st.stats_id = i.index_id
    LEFT JOIN sys.key_constraints kc ON kc.parent_object_id = i.object_id AND kc.unique_index_id = i.index_id
    WHERE i.object_id = @objectId AND i.index_id > 0 AND i.is_hypothetical = 0
    ORDER BY i.is_primary_key DESC, i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id
`;

const TABLE_DESIGN_FOREIGN_KEYS_SQL = `
    SELECT fk.name AS fk_name,
           fk.delete_referential_action_desc AS on_delete,
           fk.update_referential_action_desc AS on_update,
           rs.name AS ref_schema, rt.name AS ref_table,
           pc.name AS column_name, rc.name AS ref_column,
           fkc.constraint_column_id, fk.is_disabled, fk.is_not_trusted, fk.is_not_for_replication,
           (SELECT ep.name, CAST(ep.value AS nvarchar(4000)) AS value FROM sys.extended_properties ep
            WHERE ep.class = 1 AND ep.major_id = fk.object_id AND ep.minor_id = 0 FOR JSON PATH) AS properties_json
    FROM sys.foreign_keys fk
    JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
    JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id
    JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
    JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
    JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
    WHERE fk.parent_object_id = @objectId
    ORDER BY fk.name, fkc.constraint_column_id
`;

const TABLE_DESIGN_CHECKS_SQL = `
    SELECT cc.name AS check_name, cc.definition AS check_definition,
           cc.is_disabled, cc.is_not_trusted
    FROM sys.check_constraints cc
    WHERE cc.parent_object_id = @objectId
    ORDER BY cc.name
`;

const TARGET_COLUMNS_SQL = `
    SELECT c.name, t.name AS data_type, bt.name AS base_type,
           c.max_length, c.precision, c.scale
    FROM sys.columns c
    JOIN sys.objects o ON o.object_id = c.object_id
    JOIN sys.schemas s ON s.schema_id = o.schema_id
    JOIN sys.types t ON t.user_type_id = c.user_type_id
    LEFT JOIN sys.types bt ON bt.user_type_id = c.system_type_id
    WHERE s.name = @schema AND o.name = @name AND o.type = 'U'
    ORDER BY c.column_id
`;

module.exports = {
    COLUMN_TYPES, TYPE_SPECS, ACTIONS,
    splitColumnType, defaultArgsForType, normalizeColumnType, isIdentityType,
    unwrapDefault, defaultKey, validateDefaultExpression, validateCheckExpression,
    expressionReferencesColumn,
    buildCreateTableScript, buildAlterTableScript, readIndexDefinition,
    TABLE_DESIGN_COLUMNS_SQL, TABLE_DESIGN_INDEXES_SQL, TABLE_DESIGN_FOREIGN_KEYS_SQL,
    TABLE_DESIGN_CHECKS_SQL, TARGET_COLUMNS_SQL
};
