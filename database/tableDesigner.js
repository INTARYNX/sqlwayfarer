'use strict';

const { bracketIdentifier, escapeLiteral } = require('./sqlIdentifier');
const { nameParts } = require('./synonyms');
const { typeChangeRisk, RISK } = require('./schemaDiff');
const { modulesInTheWay, alterModuleSql, cannotUnbind, moduleKind } = require('./boundModules');

// === Table Designer: the SQL of a new or altered table ======================
//
// Pure helpers behind the Data Browser's table designer. They turn the form's
// description of a table into T-SQL; nothing here connects to a server, and
// the generated script is only text: the designer never runs it.
//
// design:
//   { schema, name, description,
//     columns: [{ originalName, name, type, args, nullable, identity, identitySeed,
//       identityIncrement, primaryKey, default, collation, sparse, mask, description,
//       computed, expression, persisted }],
//     primaryKey: { name, clustered, keys: [{ name, descending }], fillFactor, compression },
//     indexes: [{ originalName, name, constraint, unique, clustered, columnstore,
//       keys: [{ name, descending }], included, filter, fillFactor, compression }],
//     foreignKeys: [{ name, columns, refSchema, refTable, refColumns, onDelete, onUpdate }],
//     checks: [{ name, expression }],
//     dropIndexes, dropForeignKeys, dropChecks: [names] }
//
//   A column with an originalName is one the table has; an index with one replaces that index.
//   The other indexes, foreign keys and checks are new, and what is not named in the drop lists
//   stays. Without `primaryKey`, the key is made of the columns whose primaryKey is true.
//
// original is what the catalog held when the designer opened (see
// DataBrowserHandlers._readTableDesign).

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
    xml: { kind: 'xml' },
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
    if (/^(?:\[(?:[^\]]|\]\])+\]|[^.[\]()\s]+)\.(?:\[(?:[^\]]|\]\])+\]|[^.[\]()\s]+)$/.test(baseText)) {
        // A type of the user, with its schema.
        if (argText) throw new Error(`Type ${baseText} does not take arguments.`);
        return nameParts(baseText).map(q).join('.');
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
    if (spec.kind === 'xml') {
        if (!argText) return lower;
        // xml(dbo.Orders): the collection of schemas the documents are checked against.
        const [, facet, name] = /^(?:(CONTENT|DOCUMENT)\s+)?([\s\S]+)$/i.exec(argText);
        const parts = nameParts(name);
        if (parts.length < 1 || parts.length > 2) throw new Error('Type xml expects the name of an XML schema collection, such as dbo.Orders, or nothing.');
        if (parts.length === 1) parts.unshift('dbo');
        return `xml(${/^document$/i.test(facet || '') ? 'DOCUMENT ' : ''}${parts.map(q).join('.')})`;
    }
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
            // Between brackets, a quote or a parenthesis is part of a name.
            if (ch === '[') {
                for (i++; i < s.length && (s[i] !== ']' || s[i + 1] === ']'); i++) if (s[i] === ']') i++;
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
    if (/;|--|\/\*|\*\//.test(stripStringLiterals(text))) throw new Error('a single expression without ; or comments');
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
    const bracketed = name.replace(/]/g, ']]').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

const CHARACTER_TYPE = /^(n?char|n?varchar|n?text)\b/i;

function integerText(value, fallback, label) {
    const text = String(value == null ? '' : value).trim() || fallback;
    if (!/^-?\d+$/.test(text)) throw new Error(`${label} must be a whole number.`);
    return text;
}

// `original` is the column as the catalog holds it, or null for a new one: what the form does
// not say (an attribute left undefined) stays as it is.
function normalizeDesignColumn(raw, index, original = null) {
    if (!raw || typeof raw !== 'object') throw new Error(`Column ${index + 1} is invalid.`);
    const name = cleanColumnName(raw.name, index);
    const kept = (key, fallback) => (raw[key] === undefined ? (original && original[key]) || fallback : raw[key]);
    const description = String(kept('description', '') || '').replace(/\r\n/g, '\n').trim();
    if (description.length > 3750) throw new Error(`The description of [${name}] is longer than 3750 characters.`);
    const common = {
        name, description,
        primaryKey: !!raw.primaryKey,
        isNew: !raw.originalName,
        originalName: raw.originalName == null || raw.originalName === '' ? null : String(raw.originalName).trim()
    };
    if (raw.computed) return { ...common, ...computedPart(raw, name, original), nullable: raw.nullable !== false && !raw.primaryKey, identity: false, computed: true, defaultText: '', defaultKey: '', collation: '', sparse: false, mask: '' };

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
    let seed = '1';
    let increment = '1';
    if (identity) {
        if (!isIdentityType(canonicalType)) {
            throw new Error(`[${name}] must be an integer type (or decimal with scale 0) to be an identity column.`);
        }
        if (nullable) throw new Error(`[${name}] is an identity column and must be NOT NULL.`);
        if (defaultText) throw new Error(`[${name}] is an identity column and cannot have a default value.`);
        seed = integerText(raw.identitySeed, '1', `The first value of [${name}]`);
        increment = integerText(raw.identityIncrement, '1', `The step of [${name}]`);
        if (/^-?0+$/.test(increment)) throw new Error(`The step of [${name}] cannot be 0.`);
    }
    if (primaryKey && nullable) {
        throw new Error(`[${name}] is in the primary key and must be NOT NULL.`);
    }
    // A type that is not a character one any more has no collation left to keep.
    const character = CHARACTER_TYPE.test(canonicalType);
    const collation = character || raw.collation ? String(kept('collation', '') || '').trim() : '';
    if (collation && !/^\w+$/.test(collation)) throw new Error(`[${name}] has an invalid collation: "${collation}".`);
    if (collation && !character) throw new Error(`[${name}] is not a character column: it has no collation.`);
    const sparse = raw.sparse === undefined ? !!(original && original.sparse && nullable) : !!raw.sparse;
    if (sparse && !nullable) throw new Error(`[${name}] is sparse and must allow NULL.`);
    const mask = String(kept('mask', '') || '').trim();
    return {
        ...common, canonicalType, nullable, identity, seed, increment, collation, sparse, mask,
        defaultText, defaultKey: defaultText ? defaultKey(defaultText) : '',
        computed: false
    };
}

function computedPart(raw, name, original) {
    const given = raw.expression != null ? raw.expression : raw.computedDefinition;
    let expression = '';
    if (String(given == null ? '' : given).trim()) {
        try {
            expression = validateDefaultExpression(given);
        } catch (error) {
            throw new Error(`[${name}] has an invalid expression: ${error.message}`);
        }
    } else if (original && original.computed) {
        expression = unwrapDefault(original.computedDefinition || '');
    } else {
        throw new Error(`[${name}] is computed: it needs an expression, such as [Quantity] * [Price].`);
    }
    const persisted = raw.persisted === undefined ? !!(original && original.persisted) : !!raw.persisted;
    if (raw.primaryKey && !persisted) throw new Error(`[${name}] is computed: it has to be persisted to be in the primary key.`);
    return { expression, persisted };
}

// `defaultName` names the default: a name of its own is the one the next script can refer to.
function columnDefinition(column, defaultName) {
    if (column.computed) return `${q(column.name)} AS (${column.expression})${column.persisted ? ` PERSISTED${column.nullable ? '' : ' NOT NULL'}` : ''}`;
    let text = `${q(column.name)} ${column.canonicalType}`;
    if (column.collation) text += ` COLLATE ${column.collation}`;
    if (column.sparse) text += ' SPARSE';
    if (column.mask) text += ` MASKED WITH (FUNCTION = '${escapeLiteral(column.mask)}')`;
    if (column.identity) text += ` IDENTITY(${column.seed},${column.increment})`;
    text += column.nullable ? ' NULL' : ' NOT NULL';
    if (column.defaultText) text += `${defaultName ? ` CONSTRAINT ${q(defaultName)}` : ''} DEFAULT (${column.defaultText})`;
    return text;
}

function tableRef(schema, name) {
    return `${q(schema)}.${q(name)}`;
}

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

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

// === Indexes and keys ======================================================
//
// What the form says of an index: { originalName, name, constraint, unique, clustered,
// columnstore, keys: [{ name, descending }] (or columns: [names]), included: [names], filter,
// fillFactor, compression }. It becomes the same `definition` as the one read from the catalog
// (readIndexDefinition), so one function writes both.

const CLUSTERED_TYPES = new Set([1, 5]);
const COLUMNSTORE_TYPES = new Set([5, 6]);
const COMPRESSIONS = { rowstore: ['NONE', 'ROW', 'PAGE'], columnstore: ['COLUMNSTORE', 'COLUMNSTORE_ARCHIVE'] };

function normalizeKeys(raw, columns, context) {
    const keys = Array.isArray(raw.keys) ? raw.keys : (raw.columns || []).map(name => ({ name }));
    const names = resolveColumnList(keys.map(key => key && key.name), columns, context);
    return names.map((name, index) => ({ name, descending: !!keys[index].descending }));
}

// The options of the form, and those it does not show (`others`), kept from the catalog.
function indexOptions(raw, context, columnstore, others = []) {
    const options = [];
    const fill = String(raw.fillFactor == null ? '' : raw.fillFactor).trim();
    if (fill && fill !== '0') {
        if (!/^\d+$/.test(fill) || Number(fill) > 100) throw new Error(`${context}: the fill factor is between 1 and 100.`);
        if (columnstore) throw new Error(`${context} is a columnstore index: it has no fill factor.`);
        options.push(`FILLFACTOR = ${Number(fill)}`);
    }
    options.push(...others.filter(option => !/^(FILLFACTOR|DATA_COMPRESSION)\b/.test(option)));
    const compression = String(raw.compression == null ? '' : raw.compression).trim().toUpperCase();
    if (compression === 'BY PARTITION') options.push(...others.filter(option => /^DATA_COMPRESSION\b/.test(option)));
    else if (compression) {
        if (!COMPRESSIONS[columnstore ? 'columnstore' : 'rowstore'].includes(compression)) throw new Error(`${context}: unknown compression "${raw.compression}".`);
        if (compression !== 'NONE' && compression !== 'COLUMNSTORE') options.push(`DATA_COMPRESSION = ${compression}`);
    }
    return options;
}

function normalizeIndex(raw, index, { columns, tableName, usedNames, label, original, columnName }) {
    if (!raw || typeof raw !== 'object') throw new Error(`Index ${index + 1} is invalid.`);
    let name = String(raw.name == null ? '' : raw.name).trim();
    const context = name ? `Index [${name}]` : `Index ${index + 1}`;
    const constraint = !!raw.constraint;
    const columnstore = !!raw.columnstore;
    const clustered = !!raw.clustered;
    const unique = constraint || (!!raw.unique && !columnstore);
    const everyColumn = columnstore && clustered;
    const keys = columnstore ? [] : normalizeKeys(raw, columns, context);
    const listed = columnstore && !everyColumn ? normalizeKeys(raw, columns, context).map(key => key.name) : [];
    const included = columnstore ? listed : (Array.isArray(raw.included) && raw.included.length ? resolveColumnList(raw.included, columns, context) : []);
    if (!columnstore) {
        for (const column of included) if (keys.some(key => same(key.name, column))) throw new Error(`${context} has [${column}] both in its key and in INCLUDE.`);
        if (included.length && constraint) throw new Error(`${context} is a unique constraint: INCLUDE is for an index.`);
        if (included.length && clustered) throw new Error(`${context} is clustered: it already holds every column, INCLUDE is for a nonclustered index.`);
    }
    let filter = null;
    if (String(raw.filter == null ? '' : raw.filter).trim()) {
        if (constraint) throw new Error(`${context} is a unique constraint: a filter is for an index.`);
        if (clustered) throw new Error(`${context} is clustered: a filter is for a nonclustered index.`);
        try {
            filter = validateDefaultExpression(raw.filter);
            // A filter nobody touched follows the columns that are renamed.
            const kept = original && original.definition && original.definition.filter;
            if (kept && defaultKey(kept) === defaultKey(filter)) filter = renameInExpression(unwrapDefault(kept), columnName);
        } catch (error) {
            throw new Error(`${context} has an invalid filter: ${error.message}`);
        }
    }
    if (name) {
        cleanName(name, 'Index name');
        if (usedNames.has(name.toLowerCase())) throw new Error(`An index named [${name}] already exists on ${label}.`);
        usedNames.add(name.toLowerCase());
    } else {
        name = uniqueGeneratedName(autoName(constraint ? 'UQ' : everyColumn ? 'CCI' : columnstore ? 'NCCI' : 'IX', tableName, keys.map(key => key.name)), usedNames);
    }
    const before = (original && original.definition) || {};
    return {
        name, unique, isConstraint: constraint, columns: keys.map(key => key.name),
        definition: {
            type: columnstore ? (clustered ? 5 : 6) : (clustered ? 1 : 2),
            keys, included, filter,
            options: indexOptions(raw, context, columnstore, before.options),
            disabled: !!before.disabled,
            space: before.space || null, partitionColumn: before.partitionColumn || null,
            properties: before.properties || []
        }
    };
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

function finishScript(kind, schema, name, database, statements, now, notes = []) {
    // The script runs in a transaction: a statement that fails leaves the
    // table as it was, instead of half changed.
    const body = statements.join('\n\n');
    const script = `${header(kind, schema, name, database, statements.length, now)}${notes.map(note => `\n-- ${note}`).join('')}\n\nBEGIN TRY\n    BEGIN TRANSACTION;\n\n${body}\n\n    COMMIT TRANSACTION;\nEND TRY\nBEGIN CATCH\n    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;\n    THROW;\nEND CATCH;\n`;
    return { script, steps: statements.length, schema, name };
}

// === CREATE TABLE ==========================================================

function checkColumnNames(columns) {
    const seen = new Set();
    for (const column of columns) {
        const lower = column.name.toLowerCase();
        if (seen.has(lower)) throw new Error(`Column name [${column.name}] is used twice.`);
        seen.add(lower);
    }
    if (columns.filter(column => column.identity).length > 1) throw new Error('A table can have only one identity column.');
}

// The keys of the primary key: those of `primaryKey.keys`, else the columns ticked in the list.
// `before` gives the order and the directions of the key the table has: opening a table does not
// change the order of its key.
function primaryKeyColumns(design, columns, before = []) {
    if (design.primaryKey && Array.isArray(design.primaryKey.keys)) {
        if (design.primaryKey.keys.length === 0) return [];
        const keys = normalizeKeys(design.primaryKey, columns, 'The primary key');
        for (const key of keys) {
            const column = columns.find(item => item.name === key.name);
            if (column.computed) {
                if (!column.persisted) throw new Error(`[${key.name}] is computed: it has to be persisted to be in the primary key.`);
                column.nullable = false;
            } else if (column.nullable) throw new Error(`[${key.name}] is in the primary key and must be NOT NULL.`);
        }
        return keys;
    }
    const ticked = columns.filter(column => column.primaryKey).map(column => column.name);
    const known = before.filter(key => ticked.some(name => same(name, key.name)));
    if (known.length === before.length && known.length === ticked.length) return known;
    return ticked.map(name => ({ name, descending: known.some(key => same(key.name, name) && key.descending) }));
}

function checkClustered(indexes) {
    const clustered = indexes.filter(ix => ix && ix.definition && CLUSTERED_TYPES.has(ix.definition.type));
    if (clustered.length > 1) throw new Error(`A table can have only one clustered index: ${clustered.map(ix => `[${ix.name}]`).join(' and ')} are clustered.`);
}

function primaryKeyIndex(design, name, keys, { columns, original, otherIndexes }) {
    const raw = design.primaryKey || {};
    const before = (original && original.definition) || {};
    const clustered = raw.clustered !== undefined ? !!raw.clustered
        : before.type ? before.type === 1 : !otherIndexes.some(ix => CLUSTERED_TYPES.has(ix.definition.type));
    // A key that does not hold the column of the partitions any more leaves the partition scheme.
    const partitioned = before.partitionColumn && !keys.some(key => same(key.name, columns(before.partitionColumn)));
    return {
        name, unique: true, isPrimaryKey: true, isConstraint: true, columns: keys.map(key => key.name),
        definition: {
            type: clustered ? 1 : 2, keys, included: [], filter: null,
            options: design.primaryKey && ('fillFactor' in raw || 'compression' in raw) ? indexOptions(raw, 'The primary key', false, before.options) : before.options || [],
            space: partitioned ? null : before.space || null, partitionColumn: partitioned ? null : before.partitionColumn || null,
            properties: before.properties || []
        }
    };
}

function propertySql(procedure, name, value, schema, table, level, item, parent = 'TABLE') {
    const text = part => `N'${escapeLiteral(part)}'`;
    return `EXEC sys.${procedure} @name = ${text(name)}${value === null ? '' : `, @value = ${text(value)}`}, @level0type = N'SCHEMA', @level0name = ${text(schema)}, @level1type = N'${parent}', @level1name = ${text(table)}${level ? `, @level2type = N'${level}', @level2name = ${text(item)}` : ''};`;
}

// The statement that brings a description from `before` to `after`, or none.
function descriptionSql(before, after, schema, table, column) {
    // The form trims what it holds: spaces at the end of the old text are not a change.
    if (String(before || '').replace(/\r\n/g, '\n').trim() === (after || '')) return [];
    const procedure = !after ? 'sp_dropextendedproperty' : before ? 'sp_updateextendedproperty' : 'sp_addextendedproperty';
    return [propertySql(procedure, 'MS_Description', after ? after : null, schema, table, column ? 'COLUMN' : '', column)];
}

function buildCreateTableScript(design, { database = '', now = new Date() } = {}) {
    if (!design || typeof design !== 'object') throw new Error('No table definition was given.');
    const schema = cleanName(design.schema, 'Schema name');
    const name = cleanName(design.name, 'Table name');
    const rawColumns = Array.isArray(design.columns) ? design.columns : [];
    if (rawColumns.length === 0) throw new Error('A table needs at least one column.');

    const columns = rawColumns.map((raw, index) => {
        if (raw && raw.originalName) throw new Error(`Column [${String(raw.name || '').trim()}] refers to an existing column: creating a table takes only new columns.`);
        return normalizeDesignColumn(raw, index);
    });
    checkColumnNames(columns);
    if (columns.every(column => column.computed)) throw new Error('A table needs at least one column that is not computed.');

    const label = tableRef(schema, name);
    const constraintNames = new Set();
    const indexNames = new Set();

    const keys = primaryKeyColumns(design, columns);
    let pkName = null;
    if (keys.length > 0) {
        const given = String((design.primaryKey && design.primaryKey.name) || '').trim();
        pkName = given ? cleanName(given, 'Primary key name') : autoName('PK', name, []);
        constraintNames.add(pkName.toLowerCase());
        indexNames.add(pkName.toLowerCase());
    }
    const indexes = (Array.isArray(design.indexes) ? design.indexes : [])
        .map((raw, index) => normalizeIndex(raw, index, { columns, tableName: name, usedNames: indexNames, label }));
    const primaryKey = pkName ? primaryKeyIndex(design, pkName, keys, { columns: column => column, otherIndexes: indexes }) : null;
    checkClustered([primaryKey, ...indexes]);
    for (const ix of indexes) if (ix.isConstraint) constraintNames.add(ix.name.toLowerCase());

    const checks = normalizeChecks(design.checks, name, constraintNames, label);
    const foreignKeys = normalizeForeignKeys(design.foreignKeys, columns, constraintNames, name, label);
    const lines = columns.map(column => `    ${columnDefinition(column, column.defaultText ? uniqueGeneratedName(autoName('DF', name, [column.name]), constraintNames) : '')}`);
    if (primaryKey) lines.push(`    ${keyConstraint(primaryKey, column => column)}`);
    for (const check of checks) lines.push(`    CONSTRAINT ${q(check.name)} CHECK (${check.expression})`);
    const createSql = `CREATE TABLE ${label} (\n${lines.join(',\n')}\n);`;

    const place = { schema, name, label, columnName: column => column };
    return finishScript('new table', schema, name, database, [
        createSql,
        ...clusteredFirst(indexes).flatMap(ix => recreateIndex(ix, place)),
        ...foreignKeys.map(fk => fk.sql),
        ...descriptionSql('', String(design.description || '').trim(), schema, name),
        ...columns.flatMap(column => descriptionSql('', column.description, schema, name, column.name))
    ], now);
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
    let xml = null;
    try { xml = JSON.parse(row.xml_json || 'null'); } catch { /* an older reader */ }
    if (!info.type) return null;
    const kinds = [...new Set(partitions.map(part => part.kind))];
    return {
        type: info.type,
        kind: String(info.type_desc || ''),
        keys: columnRows.filter(item => Number(item.key_ordinal) > 0).map(item => ({ name: item.column_name, descending: !!item.is_descending_key })),
        included: columnRows.filter(item => !!item.is_included_column).map(item => item.column_name),
        filter: info.has_filter ? info.filter_definition : null,
        // A primary or a secondary XML index; a selective one has paths of its own, that are not read.
        ...(xml && xml.xml_index_type <= 1 ? { xml: { primary: !xml.xml_index_type, using: xml.using_name || null, purpose: xml.secondary_type_desc || null } } : {}),
        // An XML or a spatial index has no key of its own: every column it lists counts.
        others: Number(info.type) > 2 ? columnRows.map(item => item.column_name) : [],
        order: columnRows.map(columnOrder).filter(item => item.ordinal > 0).sort((a, b) => a.ordinal - b.ordinal).map(item => item.name),
        fillFactor: Number(info.fill_factor) > 0 ? Number(info.fill_factor) : null,
        compression: kinds.length > 1 ? 'BY PARTITION' : kinds[0] || 'NONE',
        options: [
            info.fill_factor > 0 && `FILLFACTOR = ${Number(info.fill_factor)}`,
            info.is_padded && 'PAD_INDEX = ON',
            info.ignore_dup_key && 'IGNORE_DUP_KEY = ON',
            row.no_recompute && 'STATISTICS_NORECOMPUTE = ON',
            !COLUMNSTORE_TYPES.has(info.type) && info.allow_row_locks === false && 'ALLOW_ROW_LOCKS = OFF',
            !COLUMNSTORE_TYPES.has(info.type) && info.allow_page_locks === false && 'ALLOW_PAGE_LOCKS = OFF',
            info.compression_delay > 0 && `COMPRESSION_DELAY = ${Number(info.compression_delay)}`,
            info.optimize_for_sequential_key && 'OPTIMIZE_FOR_SEQUENTIAL_KEY = ON',
            ...compressionOptions(partitions),
            ...xmlCompression(partitions)
        ].filter(Boolean),
        disabled: !!info.is_disabled,
        space: row.data_space && (row.data_space_type === 'PS' || !row.data_space_is_default) ? row.data_space : null,
        partitionColumn: row.data_space_type === 'PS' ? (columnRows.find(item => Number(item.partition_ordinal) === 1) || {}).column_name || null : null,
        properties
    };
}

// The place of a column in the ORDER of a columnstore index: SQL Server 2022 and later.
function columnOrder(row) {
    let info = {};
    try { info = JSON.parse(row.column_json || '{}'); } catch { /* an older reader */ }
    return { name: row.column_name, ordinal: Number(info.column_store_order_ordinal) || 0 };
}

// One option when every partition is compressed the same way, else one by kind.
function compressionOptions(partitions) {
    const kinds = new Map();
    for (const part of partitions) kinds.set(part.kind, [...(kinds.get(part.kind) || []), part.number]);
    if (kinds.size < 2) return [...kinds.keys()].filter(kind => kind !== 'NONE' && kind !== 'COLUMNSTORE').map(kind => `DATA_COMPRESSION = ${kind}`);
    return [...kinds].map(([kind, numbers]) => `DATA_COMPRESSION = ${kind} ON PARTITIONS (${numbers.join(', ')})`);
}

// SQL Server 2022: the XML of a table or of an XML index can be compressed too.
function xmlCompression(partitions) {
    const on = partitions.filter(part => part.xml_compression).map(part => part.number);
    if (on.length === 0) return [];
    return [`XML_COMPRESSION = ON${on.length < partitions.length ? ` ON PARTITIONS (${on.join(', ')})` : ''}`];
}

// The indexes this designer can make again: a spatial one is not, nor a selective XML one.
const canRemake = ix => ix.definition.type <= 2 || COLUMNSTORE_TYPES.has(ix.definition.type) || !!ix.definition.xml;

// Every column an index depends on: its keys, its INCLUDE, its filter, its partitions.
function indexUsesColumn(ix, column) {
    const definition = ix.definition;
    if ((ix.columns || []).some(name => same(name, column))) return true;
    return !!definition && ([...definition.included, ...(definition.others || [])].some(name => same(name, column))
        || (!!definition.partitionColumn && same(definition.partitionColumn, column))
        || (!!definition.filter && expressionReferencesColumn(definition.filter, column)));
}

// An expression of the catalog with the columns that are renamed: SQL Server always writes them
// in brackets. What is between quotes stays.
function renameInExpression(expression, columnName) {
    return String(expression).replace(/'(?:[^']|'')*'|\[((?:[^\]]|\]\])+)\]/g, (text, inside) => {
        if (inside === undefined) return text;
        const name = inside.replace(/\]\]/g, ']');
        return columnName(name) === name ? text : q(columnName(name));
    });
}

function indexTail(definition, columnName) {
    let tail = definition.options.length ? ` WITH (${definition.options.join(', ')})` : '';
    if (definition.space) tail += ` ON ${q(definition.space)}${definition.partitionColumn ? ` (${q(columnName(definition.partitionColumn))})` : ''}`;
    return tail;
}

const keyList = (definition, columnName) => definition.keys.map(key => `${q(columnName(key.name))}${key.descending ? ' DESC' : ''}`).join(', ');
// An index stands on another: a secondary XML one on the primary one, which stands on the clustered key.
const indexRank = ix => (CLUSTERED_TYPES.has(ix.definition.type) ? 0 : ix.definition.xml && ix.definition.xml.primary ? 1 : 2);
const clusteredFirst = list => [...list].sort((a, b) => indexRank(a) - indexRank(b));
const clusteredLast = list => [...list].sort((a, b) => indexRank(b) - indexRank(a));

// An older reader (or a test) only gives the columns.
function withDefinition(ix, type) {
    if (!ix || ix.definition) return ix;
    return { ...ix, definition: { type, keys: (ix.columns || []).map(name => ({ name, descending: false })), included: [], filter: null, options: [], properties: [] } };
}

function restoreProperties(properties, schema, table, level, name, parent) {
    return (properties || []).map(property => propertySql('sp_addextendedproperty', property.name, String(property.value), schema, table, level, name, parent));
}

function keyConstraint(ix, columnName) {
    const definition = ix.definition;
    return `CONSTRAINT ${q(ix.name)} ${ix.isPrimaryKey ? 'PRIMARY KEY' : 'UNIQUE'} ${definition.type === 1 ? 'CLUSTERED' : 'NONCLUSTERED'} (${keyList(definition, columnName)})${indexTail(definition, columnName)}`;
}

// The statements that create an index, or the key behind a constraint, the way it is described.
function recreateIndex(ix, { schema, name, label, columnName, parent }) {
    const definition = ix.definition;
    const names = list => list.map(columnName).map(q).join(', ');
    const tail = indexTail(definition, columnName);
    const filter = definition.filter ? ` WHERE ${renameInExpression(definition.filter, columnName)}` : '';
    const ordered = definition.order && definition.order.length ? ` ORDER (${names(definition.order)})` : '';
    let create;
    if (ix.isConstraint) create = `ALTER TABLE ${label} ADD ${keyConstraint(ix, columnName)};`;
    else if (definition.type === 5) create = `CREATE CLUSTERED COLUMNSTORE INDEX ${q(ix.name)} ON ${label}${ordered}${tail};`;
    else if (definition.type === 6) create = `CREATE NONCLUSTERED COLUMNSTORE INDEX ${q(ix.name)} ON ${label} (${names(definition.included)})${ordered}${filter}${tail};`;
    else if (definition.xml) {
        const { primary, using, purpose } = definition.xml;
        const options = definition.options.filter(option => /^(PAD_INDEX|FILLFACTOR|ALLOW_ROW_LOCKS|ALLOW_PAGE_LOCKS|XML_COMPRESSION)\b/.test(option));
        create = `CREATE ${primary ? 'PRIMARY ' : ''}XML INDEX ${q(ix.name)} ON ${label} (${names(definition.others.slice(0, 1))})${primary ? '' : ` USING XML INDEX ${q(using)}${purpose ? ` FOR ${purpose}` : ''}`}${options.length ? ` WITH (${options.join(', ')})` : ''};`;
    } else {
        const included = definition.included.length ? ` INCLUDE (${names(definition.included)})` : '';
        create = `CREATE ${ix.unique ? 'UNIQUE ' : ''}${definition.type === 1 ? 'CLUSTERED' : 'NONCLUSTERED'} INDEX ${q(ix.name)} ON ${label} (${keyList(definition, columnName)})${included}${filter}${tail};`;
    }
    return [
        create,
        ...(definition.disabled ? [`ALTER INDEX ${q(ix.name)} ON ${label} DISABLE;`] : []),
        ...restoreProperties(definition.properties, schema, name, ix.isConstraint ? 'CONSTRAINT' : 'INDEX', ix.name, parent)
    ];
}

function createStatistics(item, label, columnName) {
    return `CREATE STATISTICS ${q(item.name)} ON ${label} (${item.columns.map(columnName).map(q).join(', ')})${item.filter ? ` WHERE ${renameInExpression(item.filter, columnName)}` : ''}${item.noRecompute ? ' WITH NORECOMPUTE' : ''};`;
}

// Two indexes that are made the same way, whatever their names.
function sameIndex(before, after, columnName) {
    const picture = (ix, rename) => {
        const definition = ix.definition;
        const list = names => names.map(name => rename(name).toLowerCase()).sort();
        return JSON.stringify([
            definition.type, !!ix.unique, !!ix.isConstraint,
            definition.keys.map(key => [rename(key.name).toLowerCase(), !!key.descending]),
            definition.type === 5 ? [] : list(definition.included),
            definition.filter ? defaultKey(renameInExpression(definition.filter, rename)) : '',
            [...definition.options].sort()
        ]);
    };
    return picture(before, columnName) === picture(after, name => name);
}

// What an ALTER COLUMN takes away when it does not repeat it: the collation (back to the one of
// the database), SPARSE, and the mask that hides the data.
function keptAttributes(column) {
    const original = column.original || {};
    let kept = column.collation ? ` COLLATE ${column.collation}` : '';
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

function addForeignKeySql(label, fk, columnName, refColumnName) {
    // A key that was not trusted, or was disabled, stays so: the rows are not checked again.
    let sql = `ALTER TABLE ${label}${fk.notTrusted || fk.disabled ? ' WITH NOCHECK' : ''} ADD CONSTRAINT ${q(fk.name)} FOREIGN KEY (${fk.columns.map(columnName).map(q).join(', ')}) REFERENCES ${q(fk.refSchema)}.${q(fk.refTable)} (${fk.refColumns.map(refColumnName).map(q).join(', ')})`;
    if (fk.onDelete && fk.onDelete !== 'NO ACTION') sql += ` ON DELETE ${fk.onDelete}`;
    if (fk.onUpdate && fk.onUpdate !== 'NO ACTION') sql += ` ON UPDATE ${fk.onUpdate}`;
    if (fk.notForReplication) sql += ' NOT FOR REPLICATION';
    return [`${sql};`, ...(fk.disabled ? [`ALTER TABLE ${label} NOCHECK CONSTRAINT ${q(fk.name)};`] : [])];
}

// The columns of the form, each beside the one it comes from, with what changes in it.
function pairColumns(original, design, tableLabel) {
    const originalByName = new Map();
    for (const column of original.columns || []) {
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
    const referenced = new Set();
    const desired = rawColumns.map((raw, index) => {
        const nameText = cleanColumnName(raw && raw.name, index);
        const originalName = raw && raw.originalName != null && raw.originalName !== '' ? String(raw.originalName).trim() : null;
        let orig = null;
        if (originalName) {
            orig = originalByName.get(originalName.toLowerCase());
            if (!orig) throw new Error(`The column [${originalName}] is not part of ${tableLabel} any more. Open the designer again.`);
            if (referenced.has(orig.name.toLowerCase())) throw new Error(`Column [${originalName}] appears twice.`);
            referenced.add(orig.name.toLowerCase());
            if (!!raw.computed !== !!orig.computed) throw new Error(`[${orig.name}] is ${orig.computed ? 'a computed column' : 'not a computed column'}: remove it, and add ${orig.computed ? 'a column' : 'a computed one'} instead.`);
            if (!!raw.identity !== !!orig.identity) {
                throw new Error(`[${orig.name}] is ${orig.identity ? 'an identity column' : 'not an identity column'}: identity cannot be ${orig.identity ? 'removed from' : 'added to'} an existing column.`);
            }
        }
        const column = normalizeDesignColumn(raw, index, orig);
        column.originalName = orig ? orig.name : null;
        column.original = orig;
        if (!orig) {
            if (!column.nullable && !column.identity && !column.defaultText && !column.computed) {
                throw new Error(`New column [${nameText}] is NOT NULL with no default: existing rows need a value. Give it a default, an identity, or allow NULL.`);
            }
            return column;
        }
        column.renameNeeded = column.name !== orig.name;
        if (column.computed) {
            // The type of a computed column is the one of its expression.
            if (raw.type !== undefined && normalizeColumnType(raw.type, raw.args) !== orig.canonicalType) {
                throw new Error(`[${orig.name}] is a computed column: its type is the one of its expression.`);
            }
            column.nullable = !!orig.nullable && !column.primaryKey;
            column.expressionChanged = defaultKey(column.expression) !== defaultKey(orig.computedDefinition || '');
            column.changed = column.expressionChanged || column.persisted !== !!orig.persisted;
            return column;
        }
        column.collationChanged = !same(column.collation, orig.collation || '') && CHARACTER_TYPE.test(orig.canonicalType) && CHARACTER_TYPE.test(column.canonicalType);
        column.alterNeeded = column.canonicalType !== orig.canonicalType || column.nullable !== !!orig.nullable || column.collationChanged;
        if (orig.identity && column.alterNeeded) throw new Error(`[${orig.name}] is an identity column: only its name can be changed.`);
        column.widens = column.alterNeeded && !column.collationChanged && column.nullable === !!orig.nullable && onlyWidens(orig.canonicalType, column.canonicalType);
        column.defaultChanged = column.defaultKey !== orig.defaultKey;
        return column;
    });
    checkColumnNames(desired);
    const dropped = [...originalByName.values()].filter(column => !referenced.has(column.name.toLowerCase()));
    return { desired, dropped };
}

function buildAlterTableScript(original, design, { database = '', now = new Date() } = {}) {
    if (!original || typeof original !== 'object') throw new Error('Open the table in the designer first.');
    if (!design || typeof design !== 'object') throw new Error('No table definition was given.');
    const schema = cleanName(original.schema, 'Schema name');
    const name = cleanName(original.name, 'Table name');
    const label = tableRef(schema, name);
    const { desired, dropped } = pairColumns(original, design, `${schema}.${name}`);

    // A renamed column keeps its place in what is created again.
    const renamed = new Map(desired.filter(column => column.renameNeeded).map(column => [column.original.name.toLowerCase(), column.name]));
    const columnName = column => renamed.get(String(column).toLowerCase()) || column;
    const asIs = column => column;

    // === What goes away because the form says so.
    const pick = (list, pool, kind) => {
        const found = new Map();
        for (const raw of Array.isArray(list) ? list : []) {
            const text = String(raw == null ? '' : raw).trim();
            if (!text) continue;
            const item = pool.find(entry => same(entry.name, text));
            if (!item) throw new Error(`The ${kind} [${text}] does not exist on ${schema}.${name}.`);
            found.set(item.name, item);
        }
        return [[...found.values()], pool.filter(item => !found.has(item.name))];
    };
    const [droppedIndexes, keptIndexes] = pick(design.dropIndexes, (original.indexes || []).map(ix => withDefinition(ix, 2)), 'index');
    const [droppedForeignKeys, keptForeignKeys] = pick(design.dropForeignKeys, original.foreignKeys || [], 'foreign key');
    const [droppedChecks, keptChecks] = pick(design.dropChecks, original.checks || [], 'check constraint');
    const checkText = check => (check.expression != null ? check.expression : check.definition);

    // === What the columns that change take with them. The server refuses an ALTER COLUMN, a DROP
    // COLUMN or a rename while something depends on the column (Msg 5074, 4922, 15336): it is
    // dropped before, and created again after, as it was.
    const altered = desired.filter(column => column.alterNeeded).map(column => column.original.name);
    const strictlyAltered = desired.filter(column => column.alterNeeded && !column.widens).map(column => column.original.name);
    const renamedFrom = desired.filter(column => column.renameNeeded).map(column => column.original.name);
    const mentions = (expression, names) => names.some(column => expressionReferencesColumn(expression, column));
    for (const column of desired) {
        if (!column.computed || !column.original || column.expressionChanged) continue;
        const text = column.original.computedDefinition || '';
        const gone = dropped.find(item => expressionReferencesColumn(text, item.name));
        if (gone) throw new Error(`Computed column [${column.original.name}] uses the dropped column [${gone.name}]: change its expression, or remove it too.`);
        if (mentions(text, renamedFrom)) column.expression = unwrapDefault(renameInExpression(text, columnName));
        // The server does not rename a computed column (Msg 4928): it is made again under its new name.
        column.changed = column.changed || column.renameNeeded || mentions(text, [...altered, ...renamedFrom]);
    }
    const remade = desired.filter(column => column.computed && column.original && column.changed);
    const remadeNames = remade.map(column => column.original.name);
    const uses = (names, list) => (names || []).some(item => list.some(column => same(column, item)));

    const editedIndexes = new Map();
    for (const raw of Array.isArray(design.indexes) ? design.indexes : []) {
        if (!raw || !raw.originalName) continue;
        const found = keptIndexes.find(ix => same(ix.name, raw.originalName));
        if (!found) throw new Error(`The index [${raw.originalName}] is not part of ${schema}.${name} any more. Open the designer again.`);
        if (found.definition.type > 2) throw new Error(`Index [${found.name}] cannot be changed here: drop it, and add another one.`);
        editedIndexes.set(found.name, raw);
    }

    for (const column of dropped) {
        const check = keptChecks.find(item => expressionReferencesColumn(checkText(item), column.name));
        if (check) throw new Error(`Check [${check.name}] uses the dropped column [${column.name}]: drop the check constraint too.`);
        const ix = keptIndexes.find(item => !editedIndexes.has(item.name) && item.definition.type !== 5 && indexUsesColumn(item, column.name));
        if (ix) throw new Error(`Index [${ix.name}] uses the dropped column [${column.name}]: drop the index too.`);
        const fk = keptForeignKeys.find(item => uses(item.columns, [column.name]));
        if (fk) throw new Error(`Foreign key [${fk.name}] uses the dropped column [${column.name}]: drop the foreign key too.`);
    }

    // === Names.
    const constraintNames = new Set([...keptForeignKeys, ...keptChecks].map(item => String(item.name).toLowerCase()));
    for (const column of original.columns || []) if (column.defaultName) constraintNames.add(String(column.defaultName).toLowerCase());
    const indexNames = new Set(keptIndexes.filter(ix => !editedIndexes.has(ix.name)).map(ix => String(ix.name).toLowerCase()));

    // === The primary key.
    const beforeKey = original.primaryKey ? { ...withDefinition(original.primaryKey, 1), isConstraint: true, isPrimaryKey: true, unique: true } : null;
    const keys = primaryKeyColumns(design, desired, beforeKey ? beforeKey.definition.keys.map(key => ({ ...key, name: columnName(key.name) })) : []);
    let keyName = null;
    if (keys.length > 0) {
        const given = String((design.primaryKey && design.primaryKey.name) || '').trim();
        keyName = given ? cleanName(given, 'Primary key name') : beforeKey ? beforeKey.name : uniqueGeneratedName(autoName('PK', name, []), new Set([...constraintNames, ...indexNames]));
        if (constraintNames.has(keyName.toLowerCase()) || indexNames.has(keyName.toLowerCase())) throw new Error(`The name [${keyName}] is already used on ${label}.`);
        constraintNames.add(keyName.toLowerCase());
        indexNames.add(keyName.toLowerCase());
    }

    // === The indexes: those that change, those that make way, the new ones.
    const context = { columns: desired, tableName: name, usedNames: indexNames, label, columnName };
    const changedIndexes = [];
    const renamedIndexes = [];
    const newIndexes = [];
    (Array.isArray(design.indexes) ? design.indexes : []).forEach((raw, index) => {
        const before = raw && raw.originalName ? keptIndexes.find(ix => same(ix.name, raw.originalName)) : null;
        const after = normalizeIndex(before && !raw.name ? { ...raw, name: before.name } : raw, index, { ...context, original: before });
        if (!before) newIndexes.push(after);
        else if (!sameIndex(before, after, columnName)) changedIndexes.push({ before, after });
        else if (before.name !== after.name) renamedIndexes.push({ before, after });
    });
    const isChanged = ix => changedIndexes.some(item => item.before === ix);
    const blockedIndexes = keptIndexes.filter(ix => !isChanged(ix) && (
        [...strictlyAltered, ...remadeNames].some(column => indexUsesColumn(ix, column)) || (!!ix.definition.filter && mentions(ix.definition.filter, renamedFrom))));
    const mustRemake = ix => {
        // An XML index only stands on a column that is still xml.
        const noLongerXml = ix.definition.xml && desired.some(column => column.alterNeeded && !/^xml/i.test(column.canonicalType) && indexUsesColumn(ix, column.original.name));
        if (!canRemake(ix) || noLongerXml) throw new Error(`Index [${ix.name}] (${String(ix.definition.kind || '').toLowerCase()}) uses a column that changes: drop it first, and create it again after.`);
    };
    blockedIndexes.forEach(mustRemake);
    for (const ix of keptIndexes) {
        const below = ix.definition.xml && droppedIndexes.find(item => same(item.name, ix.definition.xml.using || ''));
        if (below) throw new Error(`Index [${ix.name}] stands on the XML index [${below.name}]: drop it too.`);
    }
    const finalName = ix => (renamedIndexes.find(item => item.before === ix) || { after: ix }).after.name;
    const comesBack = [
        ...blockedIndexes.map(ix => ({ ...ix, name: finalName(ix), rename: columnName })),
        ...changedIndexes.map(item => ({ ...item.after, rename: asIs })),
        ...newIndexes.map(ix => ({ ...ix, rename: asIs }))
    ];
    const untouched = keptIndexes.filter(ix => !isChanged(ix) && !blockedIndexes.includes(ix));
    const primaryKey = keyName ? primaryKeyIndex(design, keyName, keys, { columns: columnName, original: beforeKey, otherIndexes: [...untouched, ...comesBack] }) : null;
    checkClustered([primaryKey, ...untouched, ...comesBack]);
    const keySame = !!primaryKey && !!beforeKey && sameIndex(beforeKey, primaryKey, columnName);
    const keyRemade = !keySame ? !!(primaryKey || beforeKey) : uses(beforeKey.definition.keys.map(key => key.name), [...altered, ...remadeNames]);
    // The XML and the spatial indexes stand on the clustered key.
    if (keyRemade && beforeKey && beforeKey.definition.type === 1) {
        for (const ix of untouched.filter(item => [3, 4].includes(item.definition.type))) {
            if (!primaryKey || primaryKey.definition.type !== 1) throw new Error(`Index [${ix.name}] (${String(ix.definition.kind || '').toLowerCase()}) needs a clustered primary key: drop it too.`);
            mustRemake(ix);
            blockedIndexes.push(ix);
            comesBack.push({ ...ix, rename: columnName });
        }
    }
    // The server renames no column of the clustered key while one of them stands on it (Msg 5074).
    if (!keyRemade && beforeKey && beforeKey.definition.type === 1 && beforeKey.definition.keys.some(key => renamedFrom.some(from => same(from, key.name)))) {
        for (const ix of untouched.filter(item => [3, 4].includes(item.definition.type))) {
            if (!canRemake(ix)) throw new Error(`Index [${ix.name}] (${String(ix.definition.kind || '').toLowerCase()}) stands on the primary key, whose column is renamed: drop it first, and create it again after.`);
            blockedIndexes.push(ix);
            comesBack.push({ ...ix, rename: columnName });
        }
    }
    if (primaryKey && keyRemade) comesBack.push({ ...primaryKey, rename: asIs });
    const goneIndexes = new Set([...droppedIndexes, ...blockedIndexes, ...changedIndexes.map(item => item.before)].map(ix => ix.name));
    if (beforeKey && keyRemade) goneIndexes.add(beforeKey.name);

    // === The foreign keys: those of the table, and those that point to it.
    const references = (original.references || []).filter(fk => !fk.self || keptForeignKeys.some(own => own.name === fk.name));
    const finalKeys = [primaryKey, ...untouched, ...comesBack].filter(ix => ix && ix.unique && !ix.definition.filter);
    const blockedReferences = references.filter(fk => goneIndexes.has(fk.keyIndex) || uses(fk.refColumns, altered) || dropped.some(column => uses(fk.refColumns, [column.name])));
    const keyOrders = new Map();
    const inKeyOrder = fk => {
        const order = keyOrders.get(fk.name);
        return order ? { ...fk, columns: order.map(index => fk.columns[index]), refColumns: order.map(index => fk.refColumns[index]) } : fk;
    };
    for (const fk of blockedReferences) {
        const from = `The foreign key [${fk.name}] of ${fk.schema}.${fk.table}`;
        const wanted = fk.refColumns.map(column => columnName(column).toLowerCase()).sort().join('\n');
        const keyNames = ix => ix.definition.keys.map(key => (ix.rename || columnName)(key.name).toLowerCase());
        const matching = finalKeys.filter(ix => keyNames(ix).sort().join('\n') === wanted);
        if (matching.length === 0) throw new Error(`${from} needs a primary key or a unique index on (${fk.refColumns.map(column => q(columnName(column))).join(', ')}): keep it, or drop that foreign key first.`);
        // The server wants the columns in the order of the key: the pairs follow it.
        const order = keyNames(matching[0]);
        keyOrders.set(fk.name, [...fk.refColumns.keys()].sort((a, b) => order.indexOf(columnName(fk.refColumns[a]).toLowerCase()) - order.indexOf(columnName(fk.refColumns[b]).toLowerCase())));
        const retyped = fk.self ? null : desired.find(column => column.alterNeeded && column.canonicalType !== column.original.canonicalType && uses(fk.refColumns, [column.original.name]));
        if (retyped) throw new Error(`${from} points to [${retyped.original.name}]: both columns need the same type. Drop that foreign key, change ${fk.schema}.${fk.table} as well, and create it again.`);
    }
    const blockedForeignKeys = keptForeignKeys.filter(fk => uses(fk.columns, [...altered, ...remadeNames]) || blockedReferences.some(ref => ref.self && ref.name === fk.name));
    const incoming = blockedReferences.filter(fk => !fk.self);

    // === Checks, defaults and statistics.
    const blockedChecks = keptChecks.filter(check => mentions(checkText(check), [...strictlyAltered, ...remadeNames, ...renamedFrom]));
    const statistics = (original.statistics || []).filter(item => uses(item.columns, [...strictlyAltered, ...remadeNames, ...dropped.map(column => column.name)]) || (!!item.filter && mentions(item.filter, [...strictlyAltered, ...remadeNames, ...renamedFrom, ...dropped.map(column => column.name)])));
    const statisticsBack = statistics.filter(item => !dropped.some(column => uses(item.columns, [column.name]) || (!!item.filter && expressionReferencesColumn(item.filter, column.name))));
    const baseType = type => splitColumnType(type).type.toLowerCase();
    // A default stands in the way of a new type, not of a new length.
    const blockedDefaults = desired.filter(column => column.original && column.original.defaultName && !column.defaultChanged && column.alterNeeded
        && (column.collationChanged || baseType(column.canonicalType) !== baseType(column.original.canonicalType)));
    const newConstraints = {
        foreignKeys: normalizeForeignKeys(design.foreignKeys, desired, constraintNames, name, label),
        checks: normalizeChecks(design.checks, name, constraintNames, label)
    };

    // The script is one batch, and SQL Server binds the expressions of a batch before it runs: one
    // that names a column this script adds or renames is only read when its turn comes.
    const fresh = desired.filter(column => !column.original || column.renameNeeded).map(column => column.name);
    const late = (sql, ...expressions) => (expressions.some(text => text && mentions(text, fresh)) ? `EXEC sys.sp_executesql N'${escapeLiteral(sql)}';` : sql);

    // === The views and functions bound to the table (SCHEMABINDING).
    const bound = original.bound || [];
    for (const [names, what] of [[dropped.map(column => column.name), 'dropped'], [renamedFrom, 'renamed']]) {
        for (const entry of bound) {
            const column = names.find(item => uses(entry.columns, [item]));
            if (column) throw new Error(`The ${moduleKind(entry)} ${entry.schema}.${entry.name} is bound to the ${what} column [${column}] (SCHEMABINDING): change it first.`);
        }
    }
    const reshaped = desired.filter(column => column.original && !column.computed && (column.sparse !== !!column.original.sparse || column.mask !== (column.original.mask || ''))).map(column => column.original.name);
    const unbound = modulesInTheWay(bound, [...altered, ...remadeNames, ...reshaped]);
    for (const entry of unbound) {
        const reason = cannotUnbind(entry) || (!entry.indexes.every(canRemake) ? 'is bound to it, and has an index that cannot be made again here' : null);
        if (reason) throw new Error(`A column of ${schema}.${name} cannot change: the ${moduleKind(entry)} ${entry.schema}.${entry.name} ${reason}. Drop it first, and create it again after.`);
    }

    // === A table with a history (SYSTEM_VERSIONING). The server carries every change of a column to
    // the history by itself, and keeps a few for a table without versioning.
    const { temporal } = original;
    for (const column of [...dropped, ...desired.filter(item => item.alterNeeded).map(item => item.original)]) {
        if (column.generated) throw new Error(`[${column.name}] is a column of the period (SYSTEM_TIME): only its name can be changed.`);
    }
    if (temporal) {
        const refused = desired.find(column => (!column.original && (column.computed || column.identity)) || remade.includes(column));
        if (refused) throw new Error(`[${refused.name}]: SQL Server does not add ${refused.computed ? 'a computed' : 'an identity'} column to a table with a history while SYSTEM_VERSIONING is ON. Turn it off first.`);
        if (keyRemade && !primaryKey) throw new Error(`${schema}.${name} has a history (SYSTEM_VERSIONING): it needs a primary key.`);
        const ix = temporal.indexes.find(item => dropped.some(column => indexUsesColumn(item, column.name)) || (!canRemake(item) && altered.some(column => indexUsesColumn(item, column))));
        if (ix) throw new Error(`Index [${ix.name}] of the history ${temporal.schema}.${temporal.name} uses a column that changes: drop it first.`);
    }
    const history = temporal ? tableRef(temporal.schema, temporal.name) : null;
    const historyIndexes = temporal ? temporal.indexes.filter(ix => strictlyAltered.some(column => indexUsesColumn(ix, column))) : [];
    // The key cannot go while the versioning is on: the history then takes each change by hand.
    const versioningOff = !!temporal && keyRemade && !!beforeKey;

    // === The security policies: a predicate leaves the policy and comes back in the same transaction,
    // so no row is read or written without it, and the policy keeps its state and its permissions.
    const policies = original.policies || [];
    for (const [names, action] of [[dropped.map(column => column.name), 'dropped']]) {
        const policy = policies.find(item => mentions(item.predicate, names));
        if (policy) throw new Error(`The security policy ${policy.policy_schema}.${policy.policy_name} uses a ${action} column: ${unwrapDefault(policy.predicate)}. Change it first.`);
    }
    const blockedPolicies = policies.filter(item => mentions(item.predicate, [...altered, ...remadeNames, ...renamedFrom]));
    const policySql = (item, verb, predicate) => `ALTER SECURITY POLICY ${tableRef(item.policy_schema, item.policy_name)} ${verb} ${item.kind} PREDICATE ${predicate}ON ${label}${item.operation ? ` ${item.operation}` : ''};`;
    const notes = [...new Set(blockedPolicies.filter(item => desired.some(column => column.alterNeeded && column.canonicalType !== column.original.canonicalType && mentions(item.predicate, [column.original.name])))
        .map(item => `The function of the security policy ${item.policy_schema}.${item.policy_name} keeps the type of its parameters: a longer value may be cut there. Check ${unwrapDefault(item.predicate)}`))];

    // What the script loses, at the top of it: the server does it without a word.
    for (const column of dropped) if (!column.computed) notes.push(`DATA LOST: what the column ${q(column.name)} holds goes with it.`);
    for (const column of desired) {
        if (!column.alterNeeded || !column.original || column.computed) continue;
        const [from, to] = [column.original.canonicalType, column.canonicalType];
        const base = String(to).replace(/\(.*$/, '').toLowerCase();
        if (from !== to && COLUMN_TYPES.includes(base) && typeChangeRisk(from, to) === RISK.DESTRUCTIVE) notes.push(`DATA AT RISK: ${q(column.name)} goes from ${from} to ${to}: a value that does not fit is rounded, cut or refused.`);
        if (column.original.ansiPadded === false) notes.push(`${q(column.name)} was made with ANSI_PADDING OFF, and the server turns it ON when it changes a column: the blanks and the zeros at the end of a value are kept from now on.`);
    }

    // === What the server does not do, said before.
    if (original.changeTracking && beforeKey && keyRemade) throw new Error(`${schema}.${name} has CHANGE_TRACKING, which stands on its primary key: turn it off first (what it tracked is then lost).`);
    for (const ix of [beforeKey, ...keptIndexes]) {
        const column = ix && ix.definition.partitionColumn && desired.find(item => item.alterNeeded && item.canonicalType !== item.original.canonicalType && same(item.original.name, ix.definition.partitionColumn));
        if (column) throw new Error(`[${column.original.name}] is the column of the partitions (${ix.definition.space}): SQL Server does not change its type. A new table has to be made on a partition function of that type.`);
    }

    const statements = [];
    const toHistory = sql => { if (versioningOff) statements.push(sql); };
    const dropConstraint = (constraint, table = label) => statements.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(constraint)};`);
    const dropIndex = ix => (ix.isConstraint ? dropConstraint(ix.name) : statements.push(`DROP INDEX ${q(ix.name)} ON ${label};`));

    // 1. What was removed, then what makes way. The clustered index goes last, and comes back
    //    first: the others are not built twice. A bound view or function only loses its binding:
    //    what it is granted, its description and its triggers stay.
    for (const entry of unbound) statements.push(alterModuleSql(entry, false));
    for (const item of blockedPolicies) statements.push(policySql(item, 'DROP', ''));
    for (const fk of [...droppedForeignKeys, ...blockedForeignKeys]) dropConstraint(fk.name);
    for (const fk of incoming) dropConstraint(fk.name, tableRef(fk.schema, fk.table));
    for (const check of [...droppedChecks, ...blockedChecks]) dropConstraint(check.name);
    for (const column of [...dropped, ...desired.filter(item => item.original && item.defaultChanged).map(item => item.original), ...blockedDefaults.map(item => item.original)]) {
        if (column.defaultName) dropConstraint(column.defaultName);
    }
    for (const item of statistics) statements.push(`DROP STATISTICS ${label}.${q(item.name)};`);
    const leaving = [...droppedIndexes, ...blockedIndexes, ...changedIndexes.map(item => item.before), ...(beforeKey && keyRemade ? [beforeKey] : [])];
    if (versioningOff) statements.push(`ALTER TABLE ${label} SET (SYSTEM_VERSIONING = OFF);`);
    for (const ix of clusteredLast(historyIndexes)) statements.push(`DROP INDEX ${q(ix.name)} ON ${history};`);
    for (const ix of clusteredLast(leaving)) dropIndex(ix);

    // 2. The columns: a computed one goes before those it reads.
    for (const column of [...remade.map(item => item.original), ...dropped.filter(item => item.computed), ...dropped.filter(item => !item.computed)]) {
        statements.push(`ALTER TABLE ${label} DROP COLUMN ${q(column.name)};`);
        toHistory(`ALTER TABLE ${history} DROP COLUMN ${q(column.name)};`);
    }

    //    Renames, ordered so a name is free before it is taken.
    const pending = desired.filter(column => column.renameNeeded && !remade.includes(column)).map(column => ({ from: column.original.name, to: column.name, rowGuid: !!column.original.rowGuid }));
    const taken = new Set((original.columns || []).map(column => column.name.toLowerCase()));
    for (const column of [...dropped, ...remade.map(item => item.original)]) taken.delete(column.name.toLowerCase());
    while (pending.length > 0) {
        const index = pending.findIndex(rename => !taken.has(rename.to.toLowerCase()) || same(rename.from, rename.to));
        if (index === -1) throw new Error('Column renames swap names: rename one column through a temporary name instead.');
        const [rename] = pending.splice(index, 1);
        // Nor the ROWGUIDCOL one, as long as it is.
        if (rename.rowGuid) statements.push(`ALTER TABLE ${label} ALTER COLUMN ${q(rename.from)} DROP ROWGUIDCOL;`);
        statements.push(`EXEC sp_rename N'${escapeLiteral(`${label}.${q(rename.from)}`)}', N'${escapeLiteral(rename.to)}', N'COLUMN';`);
        if (rename.rowGuid) statements.push(`EXEC(N'${escapeLiteral(`ALTER TABLE ${label} ALTER COLUMN ${q(rename.to)} ADD ROWGUIDCOL;`)}');`);
        toHistory(`EXEC sp_rename N'${escapeLiteral(`${history}.${q(rename.from)}`)}', N'${escapeLiteral(rename.to)}', N'COLUMN';`);
        taken.delete(rename.from.toLowerCase());
        taken.add(rename.to.toLowerCase());
    }

    for (const column of desired) {
        if (!column.alterNeeded) continue;
        if (column.original.rowGuid) statements.push(`ALTER TABLE ${label} ALTER COLUMN ${q(column.name)} DROP ROWGUIDCOL;`);
        const change = `ALTER COLUMN ${q(column.name)} ${column.canonicalType}${keptAttributes(column)} ${column.nullable ? 'NULL' : 'NOT NULL'};`;
        statements.push(`ALTER TABLE ${label} ${change}`);
        toHistory(`ALTER TABLE ${history} ${change}`);
        if (column.original.rowGuid && column.canonicalType === column.original.canonicalType) statements.push(`ALTER TABLE ${label} ALTER COLUMN ${q(column.name)} ADD ROWGUIDCOL;`);
    }
    for (const column of desired) {
        if (!column.original || column.computed) continue;
        const attribute = text => {
            statements.push(`ALTER TABLE ${label} ALTER COLUMN ${q(column.name)} ${text};`);
            toHistory(`ALTER TABLE ${history} ALTER COLUMN ${q(column.name)} ${text};`);
        };
        // An ALTER COLUMN to NOT NULL already left SPARSE out.
        if (column.sparse !== !!column.original.sparse && !(column.alterNeeded && !column.nullable)) attribute(column.sparse ? 'ADD SPARSE' : 'DROP SPARSE');
        if (column.mask !== (column.original.mask || '')) {
            if (column.original.mask) attribute('DROP MASKED');
            if (column.mask) attribute(`ADD MASKED WITH (FUNCTION = '${escapeLiteral(column.mask)}')`);
        }
    }
    const defaultName = column => uniqueGeneratedName(autoName('DF', name, [column.name]), constraintNames);
    const added = desired.filter(column => !column.original || remade.includes(column));
    for (const column of [...added.filter(item => !item.computed), ...added.filter(item => item.computed)]) {
        const constraint = column.defaultText ? defaultName(column) : '';
        statements.push(late(`ALTER TABLE ${label} ADD ${columnDefinition(column, constraint)};`, column.expression));
        // The rows of the history take the value too, and the history keeps no default.
        const past = constraint && truncate(`${constraint}_history`, MAX_NAME);
        toHistory(`ALTER TABLE ${history} ADD ${columnDefinition(column, past)};`);
        if (past) toHistory(`ALTER TABLE ${history} DROP CONSTRAINT ${q(past)};`);
    }

    // 3. Everything comes back: defaults, indexes, statistics, foreign keys, checks, descriptions.
    for (const column of desired) {
        if (!column.original || !column.defaultText || !(column.defaultChanged || blockedDefaults.includes(column))) continue;
        statements.push(`ALTER TABLE ${label} ADD CONSTRAINT ${q(column.original.defaultName || defaultName(column))} DEFAULT (${column.defaultText}) FOR ${q(column.name)};`);
    }
    for (const ix of clusteredFirst(comesBack)) {
        const [create, ...rest] = recreateIndex(ix, { schema, name, label, columnName: ix.rename });
        statements.push(late(create, ix.definition.filter && renameInExpression(ix.definition.filter, ix.rename)), ...rest);
    }
    for (const ix of clusteredFirst(historyIndexes)) statements.push(...recreateIndex(ix, { schema: temporal.schema, name: temporal.name, label: history, columnName }));
    if (versioningOff) statements.push(`ALTER TABLE ${label} SET (SYSTEM_VERSIONING = ON (HISTORY_TABLE = ${history}, DATA_CONSISTENCY_CHECK = ON${temporal.retention ? `, HISTORY_RETENTION_PERIOD = ${temporal.retention}` : ''}));`);
    for (const { before, after } of renamedIndexes) {
        if (goneIndexes.has(before.name)) continue;
        statements.push(before.isConstraint
            ? `EXEC sp_rename N'${escapeLiteral(`${q(schema)}.${q(before.name)}`)}', N'${escapeLiteral(after.name)}', N'OBJECT';`
            : `EXEC sp_rename N'${escapeLiteral(`${label}.${q(before.name)}`)}', N'${escapeLiteral(after.name)}', N'INDEX';`);
    }
    if (beforeKey && primaryKey && !keyRemade && beforeKey.name !== keyName) {
        statements.push(`EXEC sp_rename N'${escapeLiteral(`${q(schema)}.${q(beforeKey.name)}`)}', N'${escapeLiteral(keyName)}', N'OBJECT';`);
    }
    for (const item of statisticsBack) statements.push(late(createStatistics(item, label, columnName), item.filter && renameInExpression(item.filter, columnName)));
    for (const fk of blockedForeignKeys) {
        const self = same(fk.refSchema, schema) && same(fk.refTable, name);
        statements.push(...addForeignKeySql(label, self ? inKeyOrder(fk) : fk, columnName, self ? columnName : asIs), ...restoreProperties(fk.properties, schema, name, 'CONSTRAINT', fk.name));
    }
    for (const fk of incoming) {
        statements.push(...addForeignKeySql(tableRef(fk.schema, fk.table), { ...inKeyOrder(fk), refSchema: schema, refTable: name }, asIs, columnName), ...restoreProperties(fk.properties, fk.schema, fk.table, 'CONSTRAINT', fk.name));
    }
    for (const fk of newConstraints.foreignKeys) statements.push(fk.sql);
    for (const check of blockedChecks) {
        const text = renameInExpression(checkText(check), columnName);
        statements.push(late(`ALTER TABLE ${label}${check.notTrusted || check.disabled ? ' WITH NOCHECK' : ''} ADD CONSTRAINT ${q(check.name)} CHECK ${check.notForReplication ? 'NOT FOR REPLICATION ' : ''}(${text});`, text));
        if (check.disabled) statements.push(`ALTER TABLE ${label} NOCHECK CONSTRAINT ${q(check.name)};`);
        statements.push(...restoreProperties(check.properties, schema, name, 'CONSTRAINT', check.name));
    }
    for (const check of newConstraints.checks) statements.push(late(check.sql, check.expression));
    for (const item of blockedPolicies) {
        // Only the arguments name columns: the function is before the first parenthesis.
        const predicate = unwrapDefault(item.predicate);
        const at = /^(?:\[(?:[^\]]|\]\])*\]|[^[(])*/.exec(predicate)[0].length;
        // In a batch of its own: the server compares it with the policy as it was when the script started.
        statements.push(`EXEC sys.sp_executesql N'${escapeLiteral(policySql(item, 'ADD', `${predicate.slice(0, at)}${renameInExpression(predicate.slice(at), columnName)} `))}';`);
    }
    // The indexes and the statistics of a view went with its binding.
    for (const entry of [...unbound].reverse()) {
        const target = tableRef(entry.schema, entry.name);
        statements.push(alterModuleSql(entry, true));
        for (const ix of clusteredFirst(entry.indexes)) statements.push(...recreateIndex(ix, { schema: entry.schema, name: entry.name, label: target, columnName: asIs, parent: 'VIEW' }));
        for (const item of entry.statistics) statements.push(createStatistics(item, target, asIs));
    }
    if (design.description !== undefined) statements.push(...descriptionSql(original.description, String(design.description || '').replace(/\r\n/g, '\n').trim(), schema, name));
    for (const column of desired) {
        // A computed column that was made again lost its properties.
        if (remade.includes(column)) statements.push(...restoreProperties(column.original.properties, schema, name, 'COLUMN', column.name));
        // And who may read it, which nothing would tell.
        for (const right of remade.includes(column) ? column.original.permissions || [] : []) {
            statements.push(`${right.state === 'DENY' ? 'DENY' : 'GRANT'} ${right.permission} ON ${label} (${q(column.name)}) TO ${q(right.grantee)}${right.state === 'GRANT_WITH_GRANT_OPTION' ? ' WITH GRANT OPTION' : ''};`);
        }
        const before = column.original && !remade.includes(column) ? column.original.description : '';
        statements.push(...descriptionSql(before, column.description, schema, name, column.name));
    }

    if (statements.length === 0) throw new Error('There are no changes to generate.');
    return finishScript('alter table', schema, name, database, statements, now, notes);
}

// === Catalog queries of the designer =======================================

const TABLE_DESIGN_COLUMNS_SQL = `
    SELECT c.column_id, c.name, t.name AS data_type, bt.name AS base_type,
           c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, c.is_computed,
           ic.seed_value, ic.increment_value,
           cc.definition AS computed_definition, cc.is_persisted,
           (SELECT ep.name, CAST(ep.value AS nvarchar(4000)) AS value FROM sys.extended_properties ep
            WHERE ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id FOR JSON PATH) AS properties_json,
           dc.name AS default_name, dc.definition AS default_definition,
           CASE WHEN c.collation_name <> CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS sysname) THEN c.collation_name END AS own_collation,
           t.is_user_defined, SCHEMA_NAME(t.schema_id) AS type_schema, c.is_rowguidcol, c.is_ansi_padded,
           CASE WHEN c.is_computed = 1 THEN (SELECT dp.state_desc AS state, dp.permission_name AS permission, USER_NAME(dp.grantee_principal_id) AS grantee FROM sys.database_permissions dp
            WHERE dp.class = 1 AND dp.major_id = c.object_id AND dp.minor_id = c.column_id FOR JSON PATH) END AS permissions_json,
           c.is_xml_document, c.generated_always_type,
           (SELECT xs.name AS [schema], x.name FROM sys.xml_schema_collections x JOIN sys.schemas xs ON xs.schema_id = x.schema_id
            WHERE x.xml_collection_id = c.xml_collection_id AND c.xml_collection_id > 0 FOR JSON PATH) AS xml_collection_json,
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
           (SELECT x.* FROM sys.index_columns x WHERE x.object_id = ic.object_id AND x.index_id = ic.index_id AND x.index_column_id = ic.index_column_id FOR JSON PATH, WITHOUT_ARRAY_WRAPPER) AS column_json,
           (SELECT x.xml_index_type, x.secondary_type_desc, u.name AS using_name FROM sys.xml_indexes x
            LEFT JOIN sys.indexes u ON u.object_id = x.object_id AND u.index_id = x.using_xml_index_id
            WHERE x.object_id = i.object_id AND x.index_id = i.index_id FOR JSON PATH, WITHOUT_ARRAY_WRAPPER) AS xml_json,
           (SELECT p.partition_number AS number, p.data_compression_desc AS kind, p.* FROM sys.partitions p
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
           cc.is_disabled, cc.is_not_trusted, cc.is_not_for_replication,
           (SELECT ep.name, CAST(ep.value AS nvarchar(4000)) AS value FROM sys.extended_properties ep
            WHERE ep.class = 1 AND ep.major_id = cc.object_id AND ep.minor_id = 0 FOR JSON PATH) AS properties_json
    FROM sys.check_constraints cc
    WHERE cc.parent_object_id = @objectId
    ORDER BY cc.name
`;

// The foreign keys that point to the table (its own ones too), and the key each of them holds.
const TABLE_DESIGN_REFERENCES_SQL = `
    SELECT fk.name AS reference_name, ps.name AS parent_schema, pt.name AS parent_table,
           CASE WHEN fk.parent_object_id = fk.referenced_object_id THEN 1 ELSE 0 END AS is_self,
           fk.delete_referential_action_desc AS on_delete, fk.update_referential_action_desc AS on_update,
           fk.is_disabled, fk.is_not_trusted, fk.is_not_for_replication,
           ki.name AS key_index, pc.name AS column_name, rc.name AS ref_column,
           (SELECT ep.name, CAST(ep.value AS nvarchar(4000)) AS value FROM sys.extended_properties ep
            WHERE ep.class = 1 AND ep.major_id = fk.object_id AND ep.minor_id = 0 FOR JSON PATH) AS properties_json
    FROM sys.foreign_keys fk
    JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
    JOIN sys.tables pt ON pt.object_id = fk.parent_object_id
    JOIN sys.schemas ps ON ps.schema_id = pt.schema_id
    JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
    JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
    LEFT JOIN sys.indexes ki ON ki.object_id = fk.referenced_object_id AND ki.index_id = fk.key_index_id
    WHERE fk.referenced_object_id = @objectId
    ORDER BY ps.name, pt.name, fk.name, fkc.constraint_column_id
`;

// The statistics somebody created: those of the indexes and of the server follow by themselves.
const TABLE_DESIGN_STATISTICS_SQL = `
    SELECT s.name AS statistics_name, s.filter_definition, s.no_recompute, c.name AS column_name
    FROM sys.stats s
    JOIN sys.stats_columns sc ON sc.object_id = s.object_id AND sc.stats_id = s.stats_id
    JOIN sys.columns c ON c.object_id = sc.object_id AND c.column_id = sc.column_id
    WHERE s.object_id = @objectId AND s.user_created = 1
    ORDER BY s.name, sc.stats_column_id
`;

// The history of a table with SYSTEM_VERSIONING. `t.*`: the retention came with SQL Server 2017.
const TABLE_DESIGN_TEMPORAL_SQL = `
    SELECT h.object_id AS history_id, SCHEMA_NAME(h.schema_id) AS history_schema, h.name AS history_name,
           (SELECT x.* FROM sys.tables x WHERE x.object_id = t.object_id FOR JSON PATH, WITHOUT_ARRAY_WRAPPER) AS table_json
    FROM sys.tables t
    JOIN sys.tables h ON h.object_id = t.history_table_id
    WHERE t.object_id = @objectId
`;

const plainName = name => (/^[A-Za-z_]\w*$/.test(name) ? name : q(name));

// The collection a typed xml column is checked against, as it is written between parentheses.
function xmlCollection(row) {
    let found = [];
    try { found = JSON.parse(row.xml_collection_json || '[]'); } catch { /* none */ }
    if (!found[0]) return '';
    return `${row.is_xml_document ? 'DOCUMENT ' : ''}${plainName(found[0].schema)}.${plainName(found[0].name)}`;
}

const TABLE_DESIGN_DESCRIPTION_SQL = `
    SELECT CAST(ep.value AS nvarchar(4000)) AS table_description
    FROM sys.extended_properties ep
    WHERE ep.class = 1 AND ep.major_id = @objectId AND ep.minor_id = 0 AND ep.name = N'MS_Description'
`;

const COLLATIONS_SQL = 'SELECT name AS collation FROM sys.fn_helpcollations() ORDER BY name';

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
    TABLE_DESIGN_CHECKS_SQL, TABLE_DESIGN_REFERENCES_SQL, TABLE_DESIGN_STATISTICS_SQL,
    TABLE_DESIGN_DESCRIPTION_SQL, TABLE_DESIGN_TEMPORAL_SQL, xmlCollection, plainName, COLLATIONS_SQL, TARGET_COLUMNS_SQL
};
