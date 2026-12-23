/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// What the business domains know about the query being written (experimental).
// Pure functions, no DOM. A rule says which objects or columns it is `about`, and
// what has to be done to them for it to matter (`on`: read, insert, update,
// delete; nothing: any). A hint that is wrong costs more than a hint that is
// missing: when a name cannot be tied to its table, nothing is underlined.
const HintContext = typeof SqlContext !== 'undefined' ? SqlContext : require('./sqlContext');

const HINT_AFTER_TABLE = new Set(['from', 'join', 'into', 'update', 'apply', 'using', 'merge', 'delete', 'table']);
const HINT_NOT_ALIAS = new Set(['where', 'on', 'join', 'inner', 'left', 'right', 'full', 'cross', 'outer', 'group', 'order', 'having', 'union', 'except',
    'intersect', 'set', 'values', 'select', 'insert', 'update', 'delete', 'merge', 'with', 'using', 'when', 'output', 'option', 'for', 'go', 'default', 'exec',
    'execute', 'apply', 'pivot', 'unpivot', 'if', 'else', 'begin', 'end', 'return', 'declare', 'top', 'from', 'into', 'as', 'while', 'print', 'tablesample']);
const HINT_ACTIONS = new Set(['insert', 'update', 'delete']);

class DomainHints {
    // The rules worth an underline in a query on this database. A plain rule is
    // knowledge, not a warning: it only counts when it says on what (`on`).
    static rulesFor(domains, database) {
        const wanted = String(database || '').toLowerCase();
        if (!wanted) return [];
        const rules = [];
        for (const domain of domains) {
            if (domain.database.toLowerCase() !== wanted) continue;
            domain.rules.forEach((rule, index) => {
                if (rule.status === 'rejected' || (rule.kind === 'rule' && !(rule.on || []).length)) return;
                rules.push({ ...rule, index, domain });
            });
        }
        return rules;
    }

    // [{ from, to, rule }] in the order of the text. `rules`: rules of the domains
    // of the database, each kept as it was given.
    static find(text, rules) {
        const wanted = rules.filter(rule => (rule.about || []).length);
        if (!wanted.length || !text) return [];
        const lexed = HintContext._lex(text);
        const hints = new Map();
        for (const range of lexed.statements) {
            const statement = DomainHints._read(lexed.tokens.slice(range.from, range.to));
            for (const rule of wanted) {
                for (const about of rule.about) {
                    for (const at of DomainHints._places(statement, about, rule.on)) {
                        const id = `${at.from}:${at.to}`;
                        if (!hints.has(id)) hints.set(id, { from: at.from, to: at.to, rules: [] });
                        const list = hints.get(id).rules;
                        if (!list.includes(rule)) list.push(rule);
                    }
                }
            }
        }
        return [...hints.values()].sort((a, b) => a.from - b.from || a.to - b.to);
    }

    static _name(token) {
        if (!token || (token.t !== 'w' && token.t !== 'b')) return null;
        return String(token.v).replace(/^[["]|["\]]$/g, '').replace(/\]\]/g, ']').toLowerCase();
    }

    // The names of a statement (a.b.c as one), its tables with their aliases, and what it changes.
    static _read(tokens) {
        const chains = [];
        for (let k = 0; k < tokens.length; k++) {
            if (DomainHints._name(tokens[k]) === null) continue;
            const first = k;
            const parts = [DomainHints._name(tokens[k])];
            const ends = [tokens[k]];
            while (tokens[k + 1] && tokens[k + 1].v === '.' && DomainHints._name(tokens[k + 2]) !== null) {
                k += 2;
                parts.push(DomainHints._name(tokens[k]));
                ends.push(tokens[k]);
            }
            chains.push({ first, last: k, parts, ends, before: tokens[first - 1], after: tokens[k + 1] });
        }
        // MERGE writes in branches that are not told apart: it is any of the three.
        const action = DomainHints._action(tokens);
        const aliases = new Map();
        const tables = [];
        chains.forEach((chain, index) => {
            const before = chain.before;
            const afterKeyword = before && before.t === 'w' && HINT_AFTER_TABLE.has(before.lc);
            if (!afterKeyword && !(before && before.v === ',' && DomainHints._inFrom(tokens, chain.first - 1))) return;
            const word = chain.ends[0];
            if (word.t === 'w' && HINT_NOT_ALIAS.has(word.lc)) return;
            tables.push(chain);
            let next = chains[index + 1];
            if (next && next.first === chain.last + 1 && next.parts.length === 1 && next.ends[0].lc === 'as') next = chains[index + 2];
            const adjacent = next && (next.first === chain.last + 1 || next.first === chain.last + 2) && next.parts.length === 1;
            if (adjacent && !(next.ends[0].t === 'w' && HINT_NOT_ALIAS.has(next.ends[0].lc)) && !(tokens[next.first - 1] && tokens[next.first - 1].t === 'p')) {
                // The same alias on two tables (two subqueries): nobody knows which one is meant.
                const other = aliases.get(next.parts[0]);
                aliases.set(next.parts[0], other === undefined || (other && other.parts.join('.') === chain.parts.join('.')) ? chain : null);
                next.isAlias = true;
            }
        });
        // What is changed: the first name after the verb, an alias resolved to its table.
        let target = null;
        if (action) {
            const at = tokens.findIndex(token => token.t === 'w' && (token.lc === action || (action === 'merge' && token.lc === 'merge')));
            target = chains.find(chain => chain.first > at && !['into', 'from', 'top'].includes(chain.ends[0].lc)) || null;
            if (target && target.parts.length === 1 && aliases.get(target.parts[0])) { target.isAlias = true; target = aliases.get(target.parts[0]); }
        }
        return { tokens, chains, aliases, tables, action, target, listed: action === 'insert' && target ? DomainHints._group(tokens, target.last + 1) : null, assigned: action === 'update' ? DomainHints._assigned(tokens) : null };
    }

    // Is this comma between two tables of a FROM?
    static _inFrom(tokens, k) {
        let depth = 0;
        for (; k >= 0; k--) {
            const token = tokens[k];
            if (token.v === ')') depth++;
            else if (token.v === '(') { if (depth === 0) return false; depth--; }
            else if (depth === 0 && token.t === 'w') {
                if (token.lc === 'from') return true;
                if (['select', 'where', 'on', 'set', 'by', 'having', 'values', 'into', 'output', 'with'].includes(token.lc)) return false;
            }
        }
        return false;
    }

    // The tokens between the parenthesis at k and the one that closes it.
    static _group(tokens, k) {
        const found = new Set();
        if (!tokens[k] || tokens[k].v !== '(') return found;
        for (let depth = 0; k < tokens.length; k++) {
            if (tokens[k].v === '(') depth++;
            else if (tokens[k].v === ')' && --depth === 0) break;
            else found.add(tokens[k]);
        }
        return found;
    }

    static _action(tokens) {
        let depth = 0;
        for (let k = 0; k < tokens.length; k++) {
            const token = tokens[k];
            if (token.v === '(') depth++;
            else if (token.v === ')') depth--;
            else if (depth === 0 && token.t === 'w') {
                // "IF UPDATE(Column)" and "AFTER INSERT, UPDATE" of a trigger change nothing.
                const before = tokens[k - 1];
                const event = (tokens[k + 1] && tokens[k + 1].v === '(') || (before && (before.v === ',' || ['after', 'for', 'of'].includes(before.lc)));
                if ((HINT_ACTIONS.has(token.lc) && !event) || token.lc === 'merge') return token.lc;
                if (token.lc === 'select') return null;
            }
        }
        return null;
    }

    // Where the columns an UPDATE sets are: a name followed by "=" right after SET or a comma.
    static _assigned(tokens) {
        const set = new Set();
        let k = tokens.findIndex(token => token.t === 'w' && token.lc === 'set');
        if (k < 0) return set;
        let depth = 0;
        let expected = true;
        for (k++; k < tokens.length; k++) {
            const token = tokens[k];
            if (token.v === '(') depth++;
            else if (token.v === ')') depth--;
            else if (depth === 0 && token.t === 'w' && ['from', 'where', 'output', 'option'].includes(token.lc)) break;
            else if (depth === 0 && token.v === ',') { expected = true; continue; }
            if (!expected || DomainHints._name(token) === null) continue;
            if (tokens[k + 1] && tokens[k + 1].v === '.') continue;
            set.add(token);
            expected = false;
        }
        return set;
    }

    // Is this name the object "Schema.Name" of a domain? The schema can only be left out for dbo.
    static _isObject(chain, object) {
        const [name, schema] = [...chain.parts].reverse();
        const wanted = object.toLowerCase();
        return `${schema || 'dbo'}.${name}` === wanted;
    }

    static _places(statement, about, on) {
        const { chains, tables, aliases, action, target, assigned, listed } = statement;
        const readTables = action === 'insert' ? tables.filter(chain => chain !== target) : tables;
        const reads = !on || !on.length || on.includes('read');
        const verbs = action === 'merge' ? ['insert', 'update', 'delete'] : [action];
        const writes = !!action && (!on || !on.length || verbs.some(verb => on.includes(verb)));
        const place = token => ({ from: token.s, to: token.e });
        const isTarget = target && DomainHints._isObject(target, about.object);

        if (!about.column) {
            const found = [];
            for (const chain of chains) {
                if (chain.isAlias || !DomainHints._isObject(chain, about.object)) continue;
                const isTable = tables.includes(chain) || chain === target;
                // A function or a procedure is called; a name alone is only one when it is.
                const called = chain.after && chain.after.v === '(' || (chain.before && chain.before.t === 'w' && ['exec', 'execute'].includes(chain.before.lc));
                if (!isTable && !called) continue;
                if (chain === target ? writes : reads) found.push(place(chain.ends[chain.ends.length - 1]));
            }
            return found;
        }

        const sources = tables.filter(chain => DomainHints._isObject(chain, about.object));
        if (isTarget && !sources.includes(target)) sources.push(target);
        if (!sources.length) return [];
        const column = about.column.toLowerCase();
        const found = [];
        for (const chain of chains) {
            const token = chain.ends[chain.ends.length - 1];
            if (chain.isAlias || tables.includes(chain) || chain === target || chain.parts[chain.parts.length - 1] !== column) continue;
            // "AS SalesYTD" names a result, not the column.
            if (chain.parts.length === 1 && chain.before && chain.before.t === 'w' && chain.before.lc === 'as') continue;
            if (chain.after && chain.after.v === '(') continue;
            if (chain.parts.length > 1) {
                const owner = chain.parts.slice(0, -1);
                const named = owner.length === 1 && aliases.get(owner[0]);
                const byName = !named && sources.some(source => source.parts.slice(-owner.length).join('.') === owner.join('.') && ![...aliases.values()].includes(source));
                if (!(named && sources.includes(named)) && !byName) continue;
            } else if (!(assigned && assigned.has(token)) && !(listed && listed.has(token))) {
                // Several tables and no prefix: it could be the column of another one.
                const names = new Set(readTables.map(source => source.parts.join('.')));
                if (action === 'update' && target) names.add(target.parts.join('.'));
                for (const alias of aliases.keys()) names.delete(alias);
                if (names.size !== 1 || !readTables.concat(target || []).some(source => names.has(source.parts.join('.')) && DomainHints._isObject(source, about.object))) continue;
            }
            const written = action === 'insert' ? isTarget && listed.has(token) : assigned ? assigned.has(token) && isTarget : action === 'merge' && isTarget;
            if (written ? writes : reads) found.push(place(token));
        }
        return found;
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = DomainHints;
}
