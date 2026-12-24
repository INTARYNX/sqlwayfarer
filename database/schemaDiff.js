'use strict';

const { normalizeDefinition, withCurrentName, parseModuleName } = require('./sqlHeader');

// === The difference between two schema models ===
//
// diffModels(reference, current) says what changed to go from the reference
// (the snapshot, the baseline) to the current state, the way git says it of a
// working tree: an object that is only in the current model is "added", one
// that is only in the reference is "removed". Pure: no connection, no clock.
//
// Every change is a list of small operations, each with a risk:
//   safe         cannot lose data nor fail on the data that is there
//   caution      can fail on existing data (NOT NULL, a key, a foreign key),
//                or lose something that is not data (an index, the code of a view)
//   destructive  loses data (a column, a table, a type that does not hold every value)
//   manual       cannot be done in place (the identity of a column)

const RISK = { SAFE: 'safe', CAUTION: 'caution', DESTRUCTIVE: 'destructive', MANUAL: 'manual' };
const SEVERITY = [RISK.SAFE, RISK.CAUTION, RISK.DESTRUCTIVE, RISK.MANUAL];

const worst = (...risks) => risks.reduce((a, b) => (SEVERITY.indexOf(b) > SEVERITY.indexOf(a) ? b : a), RISK.SAFE);

// Client and CLIENT are one object, except in a database whose collation tells them apart.
let foldsCase = true;
const lower = text => (foldsCase ? String(text).toLowerCase() : String(text));
const isCaseSensitive = collation => /_(CS|BIN2?)(_|$)/i.test(String(collation || ''));

// An expression (a default, a check, a computed column, an index filter) as
// it is compared: no blanks and no case, except inside string literals, and without the
// parentheses the server adds around a constant or a whole expression (it writes 0 as (0) or ((0))
// depending on how the column was made).
function normalizeExpression(text) {
    if (text === null || text === undefined) return null;
    let out = '';
    let inLiteral = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inLiteral) {
            out += ch;
            if (ch === "'") {
                if (text[i + 1] === "'") { out += "'"; i++; } else inLiteral = false;
            }
        } else if (ch === "'") {
            inLiteral = true;
            out += ch;
        } else if (!/\s/.test(ch)) {
            out += lower(ch);
        }
    }
    return withoutSpareParentheses(out);
}

// Whether the first parenthesis closes at the very end: (a)+(b) does not.
function wrapped(text) {
    if (text[0] !== '(' || text[text.length - 1] !== ')') return false;
    let depth = 0;
    let inLiteral = false;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === "'") inLiteral = !inLiteral;
        else if (inLiteral) continue;
        else if (text[i] === '(') depth++;
        else if (text[i] === ')' && --depth === 0) return i === text.length - 1;
    }
    return false;
}

function withoutSpareParentheses(text) {
    // Outside the literals only: a constant in parentheses, unless it is the argument of a function.
    let out = text;
    for (let before = null; before !== out;) {
        before = out;
        out = out.split(/('(?:[^']|'')*')/).map((part, i) => (i % 2 ? part : part.replace(/(^|[^\w\])"])\(([-+]?\d+(?:\.\d*)?)\)/g, '$1$2'))).join('');
    }
    while (wrapped(out)) out = out.slice(1, -1);
    return out;
}

// === Types ===

const INTEGERS = ['tinyint', 'smallint', 'int', 'bigint'];
const SIZED = new Set(['char', 'varchar', 'nchar', 'nvarchar', 'binary', 'varbinary']);
const SCALED = new Set(['datetime2', 'datetimeoffset', 'time']);

function parseType(type) {
    const match = /^([^(]+?)(?:\((.*)\))?$/.exec(type);
    const args = match && match[2] !== undefined ? match[2].split(',').map(a => a.trim()) : [];
    return { name: match ? match[1].toLowerCase() : type.toLowerCase(), args };
}

const toNumber = arg => (arg === 'max' ? Infinity : Number(arg));

// How many whole digits an exact number type holds.
const WHOLE_DIGITS = { bit: 1, tinyint: 3, smallint: 5, int: 10, bigint: 19, smallmoney: 6, money: 15 };
const TEXT_TYPES = { char: 'narrow', varchar: 'narrow', text: 'narrow', nchar: 'wide', nvarchar: 'wide', ntext: 'wide' };
const BINARY_TYPES = new Set(['binary', 'varbinary', 'image', 'timestamp', 'rowversion']);
// The decimals of a second each type keeps (datetime keeps thirds of a hundredth: 3 is enough to hold it).
const SECOND_DECIMALS = { smalldatetime: 0, datetime: 3 };

// The digits before and after the point, or null when it is not an exact number.
function exactDigits({ name, args }) {
    if (name === 'decimal' || name === 'numeric') return { whole: Number(args[0]) - Number(args[1]), scale: Number(args[1]) };
    if (name === 'money' || name === 'smallmoney') return { whole: WHOLE_DIGITS[name], scale: 4 };
    return name in WHOLE_DIGITS ? { whole: WHOLE_DIGITS[name], scale: 0 } : null;
}

// The length of a text or binary type; the old types have no limit.
const lengthOf = ({ name, args }) => (['text', 'ntext', 'image'].includes(name) ? Infinity : ['timestamp', 'rowversion'].includes(name) ? 8 : toNumber(args[0]));

function dateDetail({ name, args }) {
    if (name === 'date') return { day: true, decimals: null, offset: false };
    if (name === 'time') return { day: false, decimals: Number(args[0]), offset: false };
    if (name in SECOND_DECIMALS) return { day: true, decimals: SECOND_DECIMALS[name], offset: false, minutes: name === 'smalldatetime', short: true };
    if (name === 'datetime2' || name === 'datetimeoffset') return { day: true, decimals: Number(args[0]), offset: name === 'datetimeoffset' };
    return null;
}

// Two types of another family (the same name is dealt with before). SQL Server converts most of
// them without an error while it drops what does not fit: the time of a datetime, the decimals of
// a price, the letters a code page does not have. Only what keeps every value is not destructive.
function familyChangeRisk(a, b) {
    // Exact numbers: what does not fit before the point is refused, after the point it is rounded.
    const na = exactDigits(a);
    const nb = exactDigits(b);
    if (na && nb) {
        if (b.name === 'bit') return RISK.DESTRUCTIVE;
        if (nb.scale < na.scale) return RISK.DESTRUCTIVE;
        return nb.whole >= na.whole ? RISK.SAFE : RISK.CAUTION;
    }
    if (na && (b.name === 'float' || b.name === 'real')) {
        const kept = b.name === 'real' || Number(b.args[0] || 53) <= 24 ? 6 : 15;
        return na.whole + na.scale <= kept ? RISK.SAFE : RISK.DESTRUCTIVE;
    }
    if (a.name === 'real' && b.name === 'float') return RISK.SAFE;
    // A number written as text: it only has to be long enough. The style of money rounds to cents.
    if (na && b.name in TEXT_TYPES) {
        if (a.name === 'money' || a.name === 'smallmoney') return RISK.DESTRUCTIVE;
        return lengthOf(b) >= na.whole + na.scale + (na.scale > 0 ? 3 : 1) ? RISK.SAFE : RISK.DESTRUCTIVE;
    }

    const ta = TEXT_TYPES[a.name];
    const tb = TEXT_TYPES[b.name];
    if (ta && tb) {
        if (ta === 'wide' && tb === 'narrow') return RISK.DESTRUCTIVE;
        if (lengthOf(b) < lengthOf(a)) return RISK.DESTRUCTIVE;
        // A fixed length pads every value with blanks.
        return b.name === 'char' || b.name === 'nchar' ? RISK.CAUTION : RISK.SAFE;
    }
    if (BINARY_TYPES.has(a.name) && BINARY_TYPES.has(b.name)) return b.name !== 'binary' && lengthOf(b) >= lengthOf(a) ? RISK.SAFE : RISK.DESTRUCTIVE;
    if (a.name === 'uniqueidentifier' && tb) return lengthOf(b) >= 36 ? RISK.SAFE : RISK.DESTRUCTIVE;

    const da = dateDetail(a);
    const db = dateDetail(b);
    if (da && db) {
        if (!db.day || !da.day || (da.offset && !db.offset)) return RISK.DESTRUCTIVE;
        if (da.decimals !== null) {
            if (db.decimals === null || db.decimals < da.decimals || (db.minutes && !da.minutes)) return RISK.DESTRUCTIVE;
            // The third of a hundredth of datetime holds two decimals, not three.
            if (b.name === 'datetime' && a.name !== 'smalldatetime' && da.decimals > 2) return RISK.DESTRUCTIVE;
        }
        // datetime starts in 1753 and smalldatetime in 1900: an older date is refused.
        return db.short && !da.short ? RISK.CAUTION : RISK.SAFE;
    }
    return RISK.DESTRUCTIVE;
}

// How risky it is to change a column from one type to another.
function typeChangeRisk(from, to) {
    const a = parseType(from);
    const b = parseType(to);
    if (a.name === b.name) {
        if (SIZED.has(a.name)) {
            const [la, lb] = [toNumber(a.args[0]), toNumber(b.args[0])];
            return lb >= la ? RISK.SAFE : RISK.DESTRUCTIVE;
        }
        if (a.name === 'decimal' || a.name === 'numeric') {
            const [pa, sa] = a.args.map(Number);
            const [pb, sb] = b.args.map(Number);
            return pb >= pa && sb >= sa && (pb - sb) >= (pa - sa) ? RISK.SAFE : RISK.DESTRUCTIVE;
        }
        if (SCALED.has(a.name)) return Number(b.args[0]) >= Number(a.args[0]) ? RISK.SAFE : RISK.DESTRUCTIVE;
        if (a.name === 'float') return Number(b.args[0] || 53) >= Number(a.args[0] || 53) ? RISK.SAFE : RISK.DESTRUCTIVE;
        return RISK.CAUTION;
    }
    const ia = INTEGERS.indexOf(a.name);
    const ib = INTEGERS.indexOf(b.name);
    if (ia !== -1 && ib !== -1) return ib > ia ? RISK.SAFE : RISK.DESTRUCTIVE;
    return familyChangeRisk(a, b);
}

// The type a user-defined alias stands for, so that a change from or to one is judged by its values.
function underlyingType(type, model) {
    const udt = /^\[(.*)\]\.\[(.*)\]$/.exec(type);
    if (udt) {
        const alias = ((model && model.userTypes) || {})[`${udt[1].replace(/]]/g, ']')}.${udt[2].replace(/]]/g, ']')}`];
        return alias && alias.kind === 'alias' ? alias.type : type;
    }
    return lower(type) === 'sysname' ? 'nvarchar(128)' : type;
}

// The code page a collation stores char and varchar in: a letter that is not in the new one becomes
// another letter or a question mark. The families that are not known are only equal to themselves.
function codePageOf(collation) {
    const name = String(collation || '');
    if (!name) return null;
    if (/_UTF8(_|$)/i.test(name)) return 'utf8';
    const old = /_CP(\d+)_/i.exec(name);
    if (old) return old[1] === '1' ? '1252' : old[1];
    if (/^(Latin1_General|French|Modern_Spanish|Traditional_Spanish|Danish_(Greenlandic_|Norwegian)|Danish|Finnish_Swedish|German_PhoneBook|Icelandic|Norwegian|Breton|Corsican|Frisian|Romansh)/i.test(name)) return '1252';
    if (/^(Albanian|Croatian|Czech|Hungarian|Polish|Romanian|Slovak|Slovenian|Bosnian_Latin|Serbian_Latin|Turkmen)/i.test(name)) return '1250';
    if (/^(Cyrillic|Ukrainian|Macedonian|Kazakh|Bashkir|Tatar|Yakut|Serbian_Cyrillic|Bosnian_Cyrillic)/i.test(name)) return '1251';
    return name.replace(/_\d+/g, '').replace(/_(CI|CS|AI|AS|KI|KS|WI|WS|SC|VSS|BIN2?).*$/i, '').toLowerCase();
}

// === Matching ===

// Pairs the items of the two sides that are the same thing. The items that
// are only on one side come out as added / removed, the pairs as both.
function pair(referenceItems, currentItems, keyOf) {
    const currentByKey = new Map(currentItems.map(item => [keyOf(item), item]));
    const referenceKeys = new Set();
    const removed = [];
    const both = [];
    for (const item of referenceItems) {
        const key = keyOf(item);
        referenceKeys.add(key);
        if (currentByKey.has(key)) both.push([item, currentByKey.get(key)]);
        else removed.push(item);
    }
    const added = currentItems.filter(item => !referenceKeys.has(keyOf(item)));
    return { added, removed, both };
}

const columnList = columns => columns.map(c => `${lower(c.name)}${c.desc ? ' desc' : ''}`).join(',');

// A constraint or index the server named itself has a name that means nothing
// (PK__T__3213E83F, DF__T__c__1A2B): it is told by what it does.
function keyedByNameOrDefinition(item, signature) {
    return item.systemNamed ? `definition:${signature(item)}` : `name:${lower(item.name)}`;
}

// === Tables ===

function diffColumn(reference, current, models) {
    const ops = [];
    const changes = [];
    let risk = RISK.SAFE;

    if (reference.type !== current.type) {
        changes.push('type');
        risk = worst(risk, typeChangeRisk(underlyingType(reference.type, models.reference), underlyingType(current.type, models.current)));
    }
    if (reference.nullable !== current.nullable) {
        changes.push('nullable');
        risk = worst(risk, current.nullable ? RISK.SAFE : RISK.CAUTION);
    }
    if ((reference.collation || null) !== (current.collation || null)) {
        changes.push('collation');
        const narrow = [underlyingType(reference.type, models.reference), underlyingType(current.type, models.current)].some(type => TEXT_TYPES[parseType(type).name] === 'narrow');
        const pages = [codePageOf(reference.collation || models.reference.collation), codePageOf(current.collation || models.current.collation)];
        risk = worst(risk, narrow && pages[0] && pages[1] && pages[0] !== pages[1] && pages[1] !== 'utf8' ? RISK.DESTRUCTIVE : RISK.CAUTION);
    }
    if (JSON.stringify(reference.identity) !== JSON.stringify(current.identity)) {
        changes.push('identity');
        risk = worst(risk, RISK.MANUAL);
    }
    const refComputed = reference.computed ? `${normalizeExpression(reference.computed.definition)}|${reference.computed.persisted}` : null;
    const curComputed = current.computed ? `${normalizeExpression(current.computed.definition)}|${current.computed.persisted}` : null;
    if (refComputed !== curComputed) {
        changes.push('computed');
        // A column that becomes computed loses what it held; the other ways are a rebuild of the column.
        risk = worst(risk, !reference.computed && current.computed ? RISK.DESTRUCTIVE : RISK.CAUTION);
    }
    for (const setting of ['sparse', 'rowguid']) {
        if (Boolean(reference[setting]) !== Boolean(current[setting])) changes.push(setting);
    }
    if (changes.length > 0) ops.push({ op: 'alterColumn', name: current.name, from: reference, to: current, changes, risk });

    const refDefault = reference.default;
    const curDefault = current.default;
    if (!refDefault && curDefault) ops.push({ op: 'addDefault', column: current.name, default: curDefault, risk: RISK.SAFE });
    else if (refDefault && !curDefault) ops.push({ op: 'dropDefault', column: reference.name, default: refDefault, risk: RISK.SAFE });
    else if (refDefault && curDefault) {
        const sameName = (refDefault.systemNamed && curDefault.systemNamed) || lower(refDefault.name) === lower(curDefault.name);
        if (!sameName || normalizeExpression(refDefault.definition) !== normalizeExpression(curDefault.definition)) {
            ops.push({ op: 'alterDefault', column: current.name, from: refDefault, to: curDefault, risk: RISK.SAFE });
        }
    }
    return ops;
}

const sameKey = (a, b) => a.clustered === b.clustered && columnList(a.columns) === columnList(b.columns) && ignoresDuplicates(a) === ignoresDuplicates(b);
const keySignature = key => `${key.clustered ? 'c' : 'n'}:${columnList(key.columns)}`;

const ignoresDuplicates = item => Boolean(item.options && item.options.ignoreDupKey);
const indexSignature = ix => [ix.unique, ix.clustered, columnList(ix.columns), [...ix.included].map(lower).sort().join(','), normalizeExpression(ix.filter), ix.disabled, ignoresDuplicates(ix)].join('|');

function diffTable(reference, current, models) {
    const ops = [];

    const columns = pair(reference.columns, current.columns, c => lower(c.name));
    for (const column of columns.removed) ops.push({ op: 'dropColumn', column, risk: RISK.DESTRUCTIVE });
    for (const column of columns.added) {
        const fillsItself = column.nullable || column.identity || column.computed || column.default;
        ops.push({ op: 'addColumn', column, risk: fillsItself ? RISK.SAFE : RISK.CAUTION, needsDefault: !fillsItself });
    }
    for (const [before, after] of columns.both) ops.push(...diffColumn(before, after, models));

    const refPk = reference.primaryKey;
    const curPk = current.primaryKey;
    if (!refPk && curPk) ops.push({ op: 'addPrimaryKey', primaryKey: curPk, risk: RISK.CAUTION });
    else if (refPk && !curPk) ops.push({ op: 'dropPrimaryKey', primaryKey: refPk, risk: RISK.CAUTION });
    else if (refPk && curPk) {
        const sameName = (refPk.systemNamed && curPk.systemNamed) || lower(refPk.name) === lower(curPk.name);
        if (!sameName || !sameKey(refPk, curPk)) ops.push({ op: 'alterPrimaryKey', from: refPk, to: curPk, risk: RISK.CAUTION });
    }

    const uniques = pair(reference.uniques, current.uniques, u => keyedByNameOrDefinition(u, keySignature));
    for (const unique of uniques.removed) ops.push({ op: 'dropUnique', unique, risk: RISK.SAFE });
    for (const unique of uniques.added) ops.push({ op: 'addUnique', unique, risk: RISK.CAUTION });
    for (const [before, after] of uniques.both) {
        if (!sameKey(before, after)) ops.push({ op: 'alterUnique', from: before, to: after, risk: RISK.CAUTION });
    }

    const indexes = pair(reference.indexes, current.indexes, ix => lower(ix.name));
    for (const index of indexes.removed) ops.push({ op: 'dropIndex', index, risk: RISK.SAFE });
    for (const index of indexes.added) ops.push({ op: 'addIndex', index, risk: index.unique ? RISK.CAUTION : RISK.SAFE });
    for (const [before, after] of indexes.both) {
        if (indexSignature(before) !== indexSignature(after)) ops.push({ op: 'alterIndex', from: before, to: after, risk: after.unique ? RISK.CAUTION : RISK.SAFE });
    }

    const foreignKeySignature = fk => [fk.columns.map(lower).join(','), lower(`${fk.refSchema}.${fk.refTable}`), fk.refColumns.map(lower).join(','), fk.onDelete, fk.onUpdate].join('|');
    const foreignKeys = pair(reference.foreignKeys, current.foreignKeys, fk => keyedByNameOrDefinition(fk, foreignKeySignature));
    for (const foreignKey of foreignKeys.removed) ops.push({ op: 'dropForeignKey', foreignKey, risk: RISK.SAFE });
    for (const foreignKey of foreignKeys.added) ops.push({ op: 'addForeignKey', foreignKey, risk: RISK.CAUTION });
    for (const [before, after] of foreignKeys.both) {
        if (foreignKeySignature(before) !== foreignKeySignature(after) || before.disabled !== after.disabled) {
            ops.push({ op: 'alterForeignKey', from: before, to: after, risk: RISK.CAUTION });
        }
    }

    const checkSignature = ck => normalizeExpression(ck.definition);
    const checks = pair(reference.checks, current.checks, ck => keyedByNameOrDefinition(ck, checkSignature));
    for (const check of checks.removed) ops.push({ op: 'dropCheck', check, risk: RISK.SAFE });
    for (const check of checks.added) ops.push({ op: 'addCheck', check, risk: RISK.CAUTION });
    for (const [before, after] of checks.both) {
        if (checkSignature(before) !== checkSignature(after) || before.disabled !== after.disabled) {
            ops.push({ op: 'alterCheck', from: before, to: after, risk: RISK.CAUTION });
        }
    }
    return ops;
}

// === Code objects ===

// The code of a module under the name it has: a text that still says the name it had before
// sp_rename is not another code.
function ownDefinition(module) {
    const [parentSchema, ...parentName] = String(module.parent || '').split('.');
    return withCurrentName(module.definition, { schema: module.schema, name: module.name, parentSchema, parentName: parentName.join('.') || null });
}

// Two ways to write the name (p, dbo.p, [dbo].[p]) are the same code.
function sameCode(reference, current) {
    if (normalizeDefinition(reference.definition) === normalizeDefinition(current.definition)) return true;
    const [before, after] = [reference, current].map(module => {
        const text = ownDefinition(module);
        const found = parseModuleName(text);
        return normalizeDefinition(found ? `${text.slice(0, found.name.start)}?${text.slice(found.name.end)}` : text);
    });
    return before === after;
}

const viewIndexes = module => (module.indexes || []).map(ix => `${lower(ix.name)}=${indexSignature(ix)}`).sort().join('\n');

// What differs in a module that exists on both sides; undefined when the
// definition cannot be read on one side (encrypted, or not enough rights).
function diffModule(reference, current, skipped, name) {
    const what = [];
    let recreate = false;
    if (reference.definition === null || current.definition === null) {
        skipped.push({ name, kind: current.type, reason: 'The definition cannot be read (encrypted, or VIEW DEFINITION is missing).' });
    } else if (!sameCode(reference, current)) {
        what.push('definition');
    }
    if (reference.ansiNulls !== current.ansiNulls || reference.quotedIdentifier !== current.quotedIdentifier) what.push('options');
    if (current.type === 'trigger') {
        if (reference.disabled !== current.disabled) what.push('disabled');
        if (lower(reference.parent || '') !== lower(current.parent || '')) { what.push('parent'); recreate = true; }
    }
    // A scalar function cannot be altered into one that returns a table: it is another object.
    if (reference.code && current.code && reference.code !== current.code) { what.push('kind'); recreate = true; }
    if (viewIndexes(reference) !== viewIndexes(current)) what.push('indexes');
    return what.length === 0 ? [] : [{ op: recreate ? 'recreate' : 'alter', what, risk: recreate ? RISK.CAUTION : RISK.SAFE }];
}

// === Synonyms, sequences and user-defined types ===

// A synonym's target as it is compared: brackets and blanks do not make a
// different target.
function normalizeSynonymTarget(text) {
    return String(text == null ? '' : text).replace(/[[\]]/g, '').replace(/\s+/g, '').toLowerCase();
}

const synonymSignature = synonym => normalizeSynonymTarget(synonym.baseObject);
const sequenceSignature = seq => [seq.type, seq.start, seq.increment, seq.min, seq.max, seq.cycling, seq.cached, seq.cacheSize].join('|');

function userTypeSignature(type) {
    if (type.kind !== 'table') return `alias|${lower(type.type)}|${type.nullable ? 'null' : 'notnull'}`;
    const key = k => `${k.clustered}:${Boolean(k.unique)}:${columnList(k.columns)}:${Boolean(k.ignoreDupKey)}`;
    const column = c => [lower(c.name), lower(c.type), c.nullable ? 'null' : 'notnull', c.identity ? `${c.identity.seed},${c.identity.increment}` : '',
        c.computed ? `${normalizeExpression(c.computed.definition)}:${c.computed.persisted}` : '', normalizeExpression(c.default) || ''].join(':');
    return ['table', (type.columns || []).map(column).join('|'), type.primaryKey ? key(type.primaryKey) : '',
        (type.uniques || []).map(key).sort().join('|'), (type.indexes || []).map(key).sort().join('|'), (type.checks || []).map(normalizeExpression).sort().join('|')].join('\n');
}

// The columns that use a user-defined type: SQL Server refuses to drop a type
// that is still in use, so the change has to say which columns hold it. The
// script leaves the columns it drops out of the way itself.
function columnsUsingType(model, schema, name) {
    const target = lower(`${schema}.${name}`);
    const out = [];
    for (const table of Object.values((model && model.tables) || {})) {
        for (const column of table.columns || []) {
            if (lower(String(column.type || '').replace(/[[\]]/g, '')) !== target) continue;
            out.push(`${table.schema}.${table.name}.${column.name}`);
        }
    }
    return out;
}

// === The whole comparison ===

const KIND_ORDER = ['schema', 'table', 'view', 'function', 'procedure', 'trigger', 'sequence', 'synonym', 'userType'];

function diffModels(reference, current) {
    foldsCase = !isCaseSensitive(reference.collation) && !isCaseSensitive(current.collation);
    try {
        return compareModels(reference, current);
    } finally {
        foldsCase = true;
    }
}

function compareModels(reference, current) {
    const changes = [];
    const skipped = [];

    const schemas = pair(reference.schemas.map(name => ({ name })), current.schemas.map(name => ({ name })), s => lower(s.name));
    for (const schema of schemas.removed) changes.push({ kind: 'schema', name: schema.name, status: 'removed', ops: [{ op: 'dropSchema', risk: RISK.CAUTION }] });
    for (const schema of schemas.added) changes.push({ kind: 'schema', name: schema.name, status: 'added', ops: [{ op: 'createSchema', risk: RISK.SAFE }] });

    const tables = pair(Object.values(reference.tables), Object.values(current.tables), t => lower(`${t.schema}.${t.name}`));
    for (const table of tables.removed) changes.push({ kind: 'table', name: `${table.schema}.${table.name}`, status: 'removed', reference: table, ops: [{ op: 'dropTable', risk: RISK.DESTRUCTIVE }] });
    for (const table of tables.added) changes.push({ kind: 'table', name: `${table.schema}.${table.name}`, status: 'added', current: table, ops: [{ op: 'createTable', risk: RISK.SAFE }] });
    for (const [before, after] of tables.both) {
        const ops = diffTable(before, after, { reference, current });
        if (ops.length > 0) changes.push({ kind: 'table', name: `${after.schema}.${after.name}`, status: 'modified', reference: before, current: after, ops });
    }

    // A module of another kind under the same name is one removed and one added.
    const moduleKey = m => `${lower(`${m.schema}.${m.name}`)}|${m.type}`;
    const modules = pair(Object.values(reference.modules), Object.values(current.modules), moduleKey);
    for (const module of modules.removed) changes.push({ kind: module.type, name: `${module.schema}.${module.name}`, status: 'removed', reference: module, ops: [{ op: 'dropModule', risk: RISK.CAUTION }] });
    for (const module of modules.added) changes.push({ kind: module.type, name: `${module.schema}.${module.name}`, status: 'added', current: module, ops: [{ op: 'createModule', risk: RISK.SAFE }] });
    for (const [before, after] of modules.both) {
        const name = `${after.schema}.${after.name}`;
        const ops = diffModule(before, after, skipped, name);
        if (ops.length > 0) changes.push({ kind: after.type, name, status: 'modified', reference: before, current: after, ops });
    }

    const synonyms = pair(Object.values(reference.synonyms || {}), Object.values(current.synonyms || {}), s => lower(`${s.schema}.${s.name}`));
    for (const synonym of synonyms.removed) changes.push({ kind: 'synonym', name: `${synonym.schema}.${synonym.name}`, status: 'removed', reference: synonym, ops: [{ op: 'dropSynonym', synonym, risk: RISK.SAFE }] });
    for (const synonym of synonyms.added) changes.push({ kind: 'synonym', name: `${synonym.schema}.${synonym.name}`, status: 'added', current: synonym, ops: [{ op: 'createSynonym', synonym, risk: RISK.SAFE }] });
    for (const [before, after] of synonyms.both) {
        if (synonymSignature(before) !== synonymSignature(after)) {
            changes.push({ kind: 'synonym', name: `${after.schema}.${after.name}`, status: 'modified', reference: before, current: after, ops: [{ op: 'alterSynonym', from: before, to: after, risk: RISK.SAFE }] });
        }
    }

    const sequences = pair(Object.values(reference.sequences || {}), Object.values(current.sequences || {}), s => lower(`${s.schema}.${s.name}`));
    for (const sequence of sequences.removed) changes.push({ kind: 'sequence', name: `${sequence.schema}.${sequence.name}`, status: 'removed', reference: sequence, ops: [{ op: 'dropSequence', sequence, risk: RISK.CAUTION }] });
    for (const sequence of sequences.added) changes.push({ kind: 'sequence', name: `${sequence.schema}.${sequence.name}`, status: 'added', current: sequence, ops: [{ op: 'createSequence', sequence, risk: RISK.SAFE }] });
    for (const [before, after] of sequences.both) {
        if (sequenceSignature(before) !== sequenceSignature(after)) {
            const risk = lower(before.type) === lower(after.type) && before.start === after.start ? RISK.SAFE : RISK.CAUTION;
            changes.push({ kind: 'sequence', name: `${after.schema}.${after.name}`, status: 'modified', reference: before, current: after, ops: [{ op: 'alterSequence', from: before, to: after, risk }] });
        }
    }

    const typeKey = type => `${lower(`${type.schema}.${type.name}`)}|${type.kind}`;
    const userTypes = pair(Object.values(reference.userTypes || {}), Object.values(current.userTypes || {}), typeKey);
    for (const type of userTypes.removed) changes.push({ kind: 'userType', name: `${type.schema}.${type.name}`, status: 'removed', reference: type, usedBy: columnsUsingType(reference, type.schema, type.name), ops: [{ op: 'dropUserType', userType: type, risk: RISK.CAUTION }] });
    for (const type of userTypes.added) changes.push({ kind: 'userType', name: `${type.schema}.${type.name}`, status: 'added', current: type, ops: [{ op: 'createUserType', userType: type, risk: RISK.SAFE }] });
    for (const [before, after] of userTypes.both) {
        if (userTypeSignature(before) !== userTypeSignature(after)) {
            changes.push({ kind: 'userType', name: `${after.schema}.${after.name}`, status: 'modified', reference: before, current: after, usedBy: columnsUsingType(reference, before.schema, before.name), ops: [{ op: 'alterUserType', from: before, to: after, risk: RISK.CAUTION }] });
        }
    }

    changes.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name));

    const summary = { added: 0, removed: 0, modified: 0, risks: { safe: 0, caution: 0, destructive: 0, manual: 0 } };
    for (const change of changes) {
        summary[change.status]++;
        for (const op of change.ops) summary.risks[op.risk]++;
    }
    const diff = {
        identical: changes.length === 0,
        changes,
        summary,
        skipped,
        notCompared: { reference: reference.notCompared || {}, current: current.notCompared || {} }
    };
    // The script needs what did not change as well (what points to a table that changes). It stays on
    // this side: a property that is not listed does not go to the page.
    Object.defineProperty(diff, 'models', { value: { reference, current }, enumerable: false });
    return diff;
}

module.exports = { diffModels, ownDefinition, normalizeExpression, typeChangeRisk, parseType, underlyingType, RISK };
