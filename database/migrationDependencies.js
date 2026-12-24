'use strict';

const { skipTrivia } = require('./sqlHeader');

// === What stands in the way of a migration ===
//
// The server refuses to change a column while a key, a check, a computed column or a view bound to
// the table uses it, and to change a function that one of them calls. releasePlan() says, from the
// two models of a comparison, everything that has to go for the picked changes to be possible,
// and what has to come back after. It follows the chains: a column holds a computed column,
// which holds an index and a bound view, which holds an index of its own.
//
// The names are read in the text of the code: an object of the same name in another schema can be
// taken for the one that matters. It is then released for nothing, and comes back the same.

const lower = text => String(text).toLowerCase();

const words = new Map();

// The identifiers of a text, in lower case, bracketed names whole: not its comments nor its literals.
function codeWords(text) {
    const source = String(text || '');
    const known = words.get(source);
    if (known) return known;
    const found = new Set();
    for (let i = 0; i < source.length;) {
        const ch = source[i];
        if (/\s/.test(ch) || (ch === '-' && source[i + 1] === '-') || (ch === '/' && source[i + 1] === '*')) { i = Math.max(skipTrivia(source, i), i + 1); continue; }
        if (ch === "'") {
            i++;
            while (i < source.length && (source[i] !== "'" || source[i + 1] === "'")) i += source[i] === "'" ? 2 : 1;
            i++;
            continue;
        }
        if (ch === '[' || ch === '"') {
            const close = ch === '[' ? ']' : '"';
            let name = '';
            let end = i + 1;
            while (end < source.length && (source[end] !== close || source[end + 1] === close)) { name += source[end]; end += source[end] === close ? 2 : 1; }
            found.add(lower(name));
            i = end + 1;
            continue;
        }
        const match = /[\p{L}_@#][\p{L}\p{N}_@#$]*/uy;
        match.lastIndex = i;
        const word = match.exec(source);
        if (word) { found.add(lower(word[0])); i = match.lastIndex; } else i++;
    }
    if (words.size > 20000) words.clear();
    words.set(source, found);
    return found;
}

const mentions = (text, name) => codeWords(text).has(lower(name));
const keyOf = item => lower(`${item.schema}.${item.name}`);
const byKey = items => new Map(Object.values(items || {}).map(item => [keyOf(item), item]));
const names = columns => (columns || []).map(c => lower(typeof c === 'string' ? c : c.name));

// columns: Map of the key of a table -> Map of the column (lower case) -> the SQL condition that says the
//   change is still to do on the target (null: not known, always).
// modules: Map of the key of a view or function that is rewritten or dropped -> true.
// Returns { constraints, computed, bound, expressions }:
//   constraints  [{ table, kind, item, reasons }], kind in primaryKey, unique, index, foreignKey, check, default
//   computed     [{ table, column, reasons }]
//   bound        [{ module, reasons, held }] the bound modules to unbind, held when a table uses it
// keys: [{ table, item, why }] the keys and unique indexes that are dropped or changed themselves: only
//   what relies on them is released, not they.
function releasePlan(reference, { columns, modules, keys = [] }) {
    const tables = byKey(reference.tables);
    const code = byKey(reference.modules);
    const boundModules = [...code.values()].filter(m => m.schemaBound && m.definition);
    const constraints = new Map();
    const computed = new Map();
    const bound = new Map();
    const seen = new Set();
    const pending = [];

    const reason = (entry, why) => { if (why === null) entry.reasons = null; else if (entry.reasons) entry.reasons.add(why); };
    const release = (map, id, value, why) => {
        if (!map.has(id)) map.set(id, { ...value, reasons: new Set() });
        reason(map.get(id), why);
    };
    const once = (id, why, visit) => {
        const key = `${id}|${why}`;
        if (seen.has(key)) return;
        seen.add(key);
        pending.push(visit);
    };
    const constraint = (table, kind, item, why) => {
        release(constraints, `${keyOf(table)}|${kind}|${item.name || item.definition || kind}`, { table, kind, item }, why);
        if (kind === 'primaryKey' || kind === 'unique' || (kind === 'index' && item.unique)) keyGoes(table, item, why);
    };
    // The foreign keys that rely on this key, or on this unique index.
    const keyGoes = (table, item, why) => {
        const own = names(item.columns).sort().join('|');
        for (const [other, fk] of pointingTo(table)) if (names(fk.refColumns).sort().join('|') === own) constraint(other, 'foreignKey', fk, why);
    };
    const pointingTo = table => {
        const found = [];
        for (const other of tables.values()) for (const fk of other.foreignKeys) if (lower(`${fk.refSchema}.${fk.refTable}`) === keyOf(table)) found.push([other, fk]);
        return found;
    };

    const column = (table, name, why) => once(`column|${keyOf(table)}|${name}`, why, () => {
        const uses = list => names(list).includes(name);
        if (table.primaryKey && uses(table.primaryKey.columns)) constraint(table, 'primaryKey', table.primaryKey, why);
        for (const unique of table.uniques) if (uses(unique.columns)) constraint(table, 'unique', unique, why);
        for (const index of table.indexes) if (uses(index.columns) || uses(index.included) || (index.filter && mentions(index.filter, name))) constraint(table, 'index', index, why);
        for (const fk of table.foreignKeys) if (uses(fk.columns)) constraint(table, 'foreignKey', fk, why);
        for (const [other, fk] of pointingTo(table)) if (uses(fk.refColumns)) constraint(other, 'foreignKey', fk, why);
        for (const check of table.checks) if (mentions(check.definition, name)) constraint(table, 'check', check, why);
        for (const other of table.columns) if (other.computed && mentions(other.computed.definition, name)) computedColumn(table, other, why);
        for (const module of boundModules) if (mentions(module.definition, table.name) && mentions(module.definition, name)) unbind(module, why);
    });
    const computedColumn = (table, item, why) => {
        release(computed, `${keyOf(table)}|${lower(item.name)}`, { table, column: item }, why);
        column(table, lower(item.name), why);
    };
    const unbind = (module, why) => {
        release(bound, keyOf(module), { module }, why);
        moduleChanges(module, why);
    };
    // A view or a function that is altered, unbound or dropped: what holds it.
    const moduleChanges = (module, why) => once(`module|${keyOf(module)}`, why, () => {
        if (module.type === 'function') {
            for (const table of tables.values()) {
                for (const check of table.checks) if (mentions(check.definition, module.name)) constraint(table, 'check', check, why);
                for (const other of table.columns) {
                    if (other.computed && mentions(other.computed.definition, module.name)) computedColumn(table, other, why);
                    if (other.default && mentions(other.default.definition, module.name)) constraint(table, 'default', { ...other.default, column: other.name }, why);
                }
            }
        }
        for (const other of boundModules) if (other !== module && mentions(other.definition, module.name)) unbind(other, why);
    });

    for (const [table, list] of columns) if (tables.has(table)) for (const [name, why] of list) column(tables.get(table), name, why);
    for (const { table, item, why } of keys) if (tables.has(table)) keyGoes(tables.get(table), item, why);
    for (const key of modules.keys()) if (code.has(key)) moduleChanges(code.get(key), null);
    while (pending.length > 0) pending.shift()();

    const usedByTable = module => [...tables.values()].some(t => t.checks.some(c => mentions(c.definition, module.name)) || t.columns.some(c => (c.computed && mentions(c.computed.definition, module.name)) || (c.default && mentions(c.default.definition, module.name))));
    return {
        constraints: [...constraints.values()],
        computed: [...computed.values()],
        // The one that is bound to another goes first.
        bound: holdersFirst([...bound.values()]).map(entry => ({ ...entry, held: entry.module.type === 'function' && usedByTable(entry.module) }))
    };
}

function holdersFirst(entries) {
    const ordered = [];
    const seen = new Set();
    const visit = entry => {
        if (seen.has(entry)) return;
        seen.add(entry);
        for (const other of entries) if (other !== entry && mentions(other.module.definition, entry.module.name)) visit(other);
        ordered.push(entry);
    };
    entries.forEach(visit);
    return ordered;
}

module.exports = { codeWords, mentions, keyOf, byKey, releasePlan };
