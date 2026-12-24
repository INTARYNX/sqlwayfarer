'use strict';

// The join graph of a SQL text.
const TSqlParser = require('./generated/TSqlParser');
const { cleanTableKey, aliasName, firstCtx, findFirstRule, findAllRule, DERIVED, collectStatementScope, collectDerivedSources, userFunction } = require('./sqlParseHelpers');

/**
 * Join graph of a SQL text: which sources are joined to which, and on which
 * columns. Complements analyzeColumns (what a statement reads) with the
 * relational structure (which source is joined to which).
 *
 * Result: { tables, functions, joins }
 *  - `tables`: the physical tables read by the text (lowercase, schema kept
 *    when the SQL spells it out)
 *  - `functions`: the schema-qualified functions called by the text, and the
 *    procedures it EXECs - they are code objects, not tables: their own tables
 *    are followed elsewhere
 *  - `joins`: [{ from, to, condition, columns, confident, kind }]
 *    `columns` maps each side of the join to the columns its condition uses
 *    `confident` is false when the condition does not qualify its columns:
 *    the partner is then taken from the join order, not from the condition.
 *    `from` or `to` is the name of a function when the source is one: the caller
 *    knows which tables it reads. `kind` is 'correlated' for a subquery tied to
 *    the statement around it, 'where' for a join written in the WHERE
 *
 * The tree is walked directly rather than through the visitor mechanism, so
 * the traversal (and the statement scoping) is fully under our control.
 */
class JoinGraphVisitor {
    constructor() {
        this._tables = new Set();
        this._functions = new Set();
        // The calls whose name looks like a system procedure (sp_..., xp_...):
        // they are usually one, but the user may have created one too.
        this._possibleSystemCalls = new Set();
        this._joins = [];
        this._seen = new Set();
        this._tokens = null;
    }

    analyze(tree, tokens) {
        this._tokens = tokens;
        this._walk(tree, [], new Set());
        return this.getResult();
    }

    getResult() {
        return {
            tables: [...this._tables],
            functions: [...this._functions],
            possibleSystemCalls: [...this._possibleSystemCalls],
            joins: this._certainJoins()
        };
    }

    // FROM a, b and CROSS APPLY (SELECT ...) say no condition: once the WHERE gave it, the link
    // without one says nothing more.
    _certainJoins() {
        const pair = join => [join.from, join.to].sort().join('|');
        const known = new Set(this._joins.filter(join => join.kind === 'where' || join.kind === 'correlated').map(pair));
        return this._joins.filter(join => join.condition || !known.has(pair(join)));
    }

    _isStatement(ruleIndex) {
        return ruleIndex === TSqlParser.RULE_select_statement
            || ruleIndex === TSqlParser.RULE_select_statement_standalone
            || ruleIndex === TSqlParser.RULE_insert_statement
            || ruleIndex === TSqlParser.RULE_update_statement
            || ruleIndex === TSqlParser.RULE_delete_statement
            || ruleIndex === TSqlParser.RULE_merge_statement;
    }

    // Walks the parse tree. A DML statement opens a scope of its own - a
    // subquery then resolves its aliases against its own sources first, and
    // only then against the enclosing statement (correlated references).
    _walk(node, scopes, ctes) {
        if (!node || node.symbol !== undefined) return;

        if (node.ruleIndex === TSqlParser.RULE_execute_body) this._collectExecuted(node);

        if (this._isStatement(node.ruleIndex)) {
            // A CTE lives for its statement only: the names start again.
            if (scopes.length === 0) ctes = new Set();
            const scope = { aliases: new Map(), tables: new Set(), derived: new Map(), called: this._functionAliases(node) };
            collectStatementScope(node, scope, ctes);
            collectDerivedSources(node, scope, ctes);
            scopes.push(scope);
            for (const t of scope.tables) {
                if (t !== DERIVED && !ctes.has(t)) this._tables.add(t);
            }
            this._collectFunctions(node);
            this._collectJoins(node, scopes, ctes, true);
            this._collectWhereJoins(node, scopes, ctes);
            const count = node.getChildCount();
            for (let i = 0; i < count; i++) this._walk(node.getChild(i), scopes, ctes);
            scopes.pop();
            return;
        }

        const count = node.getChildCount();
        for (let i = 0; i < count; i++) this._walk(node.getChild(i), scopes, ctes);
    }

    // FROM dbo.fn_Orders(1) o: alias -> function.
    _functionAliases(node) {
        const out = new Map();
        for (const item of findAllRule(node, TSqlParser.RULE_table_source_item)) {
            // (SELECT ... FROM dbo.fn_Orders(1)) o is the function too.
            const inner = userFunction(item) || !firstCtx(item.derived_table ? item.derived_table() : null) ? [] : findAllRule(firstCtx(item.derived_table()), TSqlParser.RULE_table_source_item).map(userFunction).filter(Boolean);
            const name = userFunction(item) || (new Set(inner).size === 1 ? inner[0] : null);
            const aliasCtx = name && firstCtx(item.as_table_alias ? item.as_table_alias() : null);
            const aliasNode = aliasCtx ? findFirstRule(aliasCtx, TSqlParser.RULE_table_alias) : null;
            if (aliasNode) out.set(aliasName(aliasNode), name);
        }
        return out;
    }

    // The joins the WHERE of a statement says: a subquery tied to the statement around it
    // (EXISTS (SELECT 1 FROM b WHERE b.id = a.id)), and FROM a, b WHERE a.id = b.id.
    _collectWhereJoins(node, scopes, ctes) {
        const own = scopes.length - 1;
        const levelOf = ref => {
            for (let i = own; i >= 0; i--) if (scopes[i].aliases.has(ref.qualifier) || scopes[i].tables.has(ref.qualifier)) return i;
            return -1;
        };
        const commas = findAllRule(node, TSqlParser.RULE_table_sources).some(list => (list.table_source_item ? list.table_source_item() : []).length > 1);
        const visit = (current, isRoot) => {
            if (!current || current.symbol !== undefined) return;
            // The ON of a join was read with the join, a nested statement reads its own WHERE.
            if (!isRoot && (this._isStatement(current.ruleIndex) || current.ruleIndex === TSqlParser.RULE_table_sources)) return;
            if (current.ruleIndex === TSqlParser.RULE_predicate) {
                const sides = current.expression ? [].concat(current.expression() || []) : [];
                const compared = firstCtx(current.comparison_operator ? current.comparison_operator() : null);
                if (compared && sides.length === 2 && !sides.some(side => findFirstRule(side, TSqlParser.RULE_subquery))) {
                    const refs = sides.map(side => this._conditionRefs(side, scopes, ctes));
                    if (refs.every(list => list.length === 1 && list[0].table && list[0].qualifier) && refs[0][0].qualifier !== refs[1][0].qualifier) {
                        const [first, second] = refs.map(list => ({ ...list[0], level: levelOf(list[0]) })).sort((a, b) => a.level - b.level);
                        const correlated = second.level === own && first.level >= 0 && first.level < own;
                        if (correlated || (commas && first.level === own && second.level === own)) {
                            const columns = { [first.table]: [first.column] };
                            columns[second.table] = [...(columns[second.table] || []), second.column];
                            this._addJoin(first.table, second.table, this._text(current), columns, true, correlated ? 'correlated' : 'where');
                        }
                        return;
                    }
                }
            }
            for (let i = 0; i < current.getChildCount(); i++) visit(current.getChild(i), false);
        };
        visit(node, true);
    }

    // The functions called by a statement. Only schema-qualified ones are
    // kept: a bare name is a built-in (LEN, ISNULL...) more often than not.
    _collectFunctions(node) {
        for (const fc of findAllRule(node, TSqlParser.RULE_function_call)) {
            const name = this._functionName(fc);
            if (name && name.includes('.')) this._functions.add(name);
        }
    }

    // The procedure an EXEC runs. Unlike a function call, a bare name is a procedure
    // (EXEC uspClose); the system ones (sp_help, xp_cmdshell) are left out.
    _collectExecuted(body) {
        const nameCtx = firstCtx(body.func_proc_name_server_database_schema ? body.func_proc_name_server_database_schema() : null);
        const name = nameCtx ? cleanTableKey(nameCtx.getText()) : null;
        if (!name) return;
        if (name.includes('.')) { this._functions.add(name); return; }
        // A bare name that looks like a system procedure (sp_..., xp_...) is
        // usually one - but the user may have created one too, and it would
        // then be followed as any other procedure. It is not dropped: the
        // caller resolves it against the catalog, and a system procedure that
        // is not there is simply left alone.
        if (/^(?:sp|xp)_/i.test(name)) { this._possibleSystemCalls.add(name); return; }
        this._functions.add(name);
    }

    _functionName(fc) {
        const nameCtx = firstCtx(fc.func_proc_name_server_database_schema ? fc.func_proc_name_server_database_schema() : null);
        return nameCtx ? cleanTableKey(nameCtx.getText()) : null;
    }

    // Finds the join structures of a statement: a table_source_item holding
    // two nested table_source_item is a JOIN (the right one is the joined
    // source, the left one the accumulated sources).
    _collectJoins(node, scopes, ctes, isRoot) {
        if (!node || node.symbol !== undefined) return;
        // A nested statement has its own joins - they are collected there.
        if (!isRoot && this._isStatement(node.ruleIndex)) return;

        if (node.ruleIndex === TSqlParser.RULE_table_source_item) {
            const nested = node.table_source_item ? node.table_source_item() : [];
            if (nested.length === 2) this._recordJoin(node, nested, scopes, ctes);
        } else if (node.ruleIndex === TSqlParser.RULE_table_sources) {
            this._recordCommaJoins(node, scopes);
        }

        const count = node.getChildCount();
        for (let i = 0; i < count; i++) this._collectJoins(node.getChild(i), scopes, ctes, false);
    }

    // FROM a, b, c: comma joins have no condition, the partner is the order.
    _recordCommaJoins(node, scopes) {
        const items = node.table_source_item ? node.table_source_item() : [];
        if (items.length < 2) return;
        const left = this._sources(items[0], scopes);
        for (let i = 1; i < items.length; i++) {
            for (const rt of this._sources(items[i], scopes)) {
                for (const lt of left) this._addJoin(lt, rt, '', {}, false, 'comma');
            }
        }
    }

    _recordJoin(node, nested, scopes, ctes) {
        let rightTables = this._sources(nested[1], scopes);
        const leftTables = this._sources(nested[0], scopes);
        if (rightTables.length === 0) return;

        const conditionCtx = firstCtx(node.search_condition ? node.search_condition() : null);
        const condition = conditionCtx ? this._text(conditionCtx) : '';
        const kind = this._joinKind(node);
        const refs = conditionCtx ? this._conditionRefs(conditionCtx, scopes, ctes) : [];
        // The grammar reads "c CROSS APPLY fn(c.id) x JOIN b ON ..." as c APPLY (fn JOIN b): b is
        // not what c is applied to.
        if (!conditionCtx && kind === 'apply') rightTables = this._sources(this._firstLeaf(nested[1]), scopes);
        // The aliases of each side: a self-join has the same table on both
        // sides, and the alias is what tells the two apart.
        const leftAliases = this._aliasesOf(nested[0]);
        const rightAliases = this._aliasesOf(nested[1]);

        for (const rt of rightTables) {
            const columns = {};
            const partners = new Set();
            let confident = true;
            let opaque = false; // tied to a source that has no table: VALUES, a function of the server...

            for (const ref of refs) {
                if (ref.table) {
                    if (!columns[ref.table]) columns[ref.table] = [];
                    if (!columns[ref.table].includes(ref.column)) columns[ref.table].push(ref.column);
                    // Which side the qualified column belongs to decides the
                    // partner: an alias of the left side is the partner of the
                    // right table, even when both sides are the same table (a
                    // self-join), which the names alone would hide.
                    if (ref.qualifier && rightAliases.has(ref.qualifier)) {
                        // The right side qualifies itself: not a partner.
                    } else if (ref.qualifier && leftAliases.has(ref.qualifier)) {
                        partners.add(ref.table);
                    } else if (ref.table !== rt) {
                        partners.add(ref.table);
                    }
                } else if (ref.qualifier) {
                    if (leftAliases.has(ref.qualifier)) opaque = true;
                } else {
                    // Unqualified column: which side it belongs to is unknown.
                    confident = false;
                    if (!columns[rt]) columns[rt] = [];
                    columns[rt].push(ref.column);
                }
            }

            if (partners.size === 0 && !opaque) {
                // No qualified partner in the condition: fall back to the join
                // order, but the edge is no longer certain.
                for (const lt of leftTables) if (lt !== rt) partners.add(lt);
                confident = false;
            }

            for (const pt of partners) this._addJoin(pt, rt, condition, columns, confident, kind);
        }
    }

    // The first source of a chain of joins.
    _firstLeaf(node) {
        const nested = node && node.table_source_item ? node.table_source_item() : [];
        return nested.length ? this._firstLeaf(nested[0]) : node;
    }

    // The aliases of the sources of one side of a join: the alias is what
    // tells a self-join (the same table twice) from a join of two tables.
    _aliasesOf(node, out = new Set()) {
        if (!node || node.symbol !== undefined) return out;
        if (node.ruleIndex === TSqlParser.RULE_table_source_item) {
            const nested = node.table_source_item ? node.table_source_item() : [];
            if (!nested || nested.length === 0) {
                const aliasCtx = firstCtx(node.as_table_alias ? node.as_table_alias() : null);
                const aliasNode = aliasCtx ? findFirstRule(aliasCtx, TSqlParser.RULE_table_alias) : null;
                if (aliasNode) out.add(aliasName(aliasNode));
                return out;
            }
        }
        const count = node.getChildCount();
        for (let i = 0; i < count; i++) this._aliasesOf(node.getChild(i), out);
        return out;
    }

    // The columns of a join condition, resolved to the table they belong to.
    _conditionRefs(conditionCtx, scopes, ctes) {
        const refs = [];
        for (const fcn of findAllRule(conditionCtx, TSqlParser.RULE_full_column_name)) {
            const parts = cleanTableKey(fcn.getText()).split('.').filter(Boolean);
            const column = parts.pop();
            if (!column) continue;
            const qualifier = parts.join('.');
            let table = null;
            if (qualifier) {
                // Innermost scope first, then the enclosing statements.
                let resolved = null;
                for (let i = scopes.length - 1; i >= 0; i--) {
                    const alias = scopes[i].aliases.get(qualifier);
                    if (alias) { resolved = alias; break; }
                }
                // Not an alias: a direct table reference (maybe schema-qualified).
                if (!resolved) resolved = qualifier;
                if (resolved === DERIVED) {
                    // A derived table: the columns belong to its base tables.
                    const base = this._expandAlias(qualifier, scopes);
                    resolved = base.length ? base[0] : this._functionOf(qualifier, scopes);
                } else {
                    const base = this._expandAlias(resolved, scopes);
                    resolved = base.length ? base[0] : resolved;
                }
                if (resolved && ctes.has(resolved)) resolved = null;
                table = resolved;
            }
            refs.push({ table, column, qualifier: qualifier || null });
        }
        return refs;
    }

    _functionOf(alias, scopes) {
        for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].called.has(alias)) return scopes[i].called.get(alias);
        return null;
    }

    // The physical tables of a source: the leaves of its table_source_item
    // tree (a derived table or a subquery has no name of its own, its base
    // tables are used instead).
    _sources(node, scopes) {
        const out = [];
        for (const table of this._leafTables(node)) {
            // A CTE or a derived table is shown through the tables it selects
            // from; a plain table is itself.
            const expanded = this._expandAlias(table, scopes);
            for (const t of (expanded.length ? expanded : [table])) {
                if (!out.includes(t)) out.push(t);
            }
        }
        if (out.length === 0) {
            // A derived table on the right of a join: use the tables of its body.
            const alias = this._aliasOf(node);
            if (alias) {
                for (const expanded of this._expandAlias(alias, scopes)) {
                    if (!out.includes(expanded)) out.push(expanded);
                }
            }
        }
        return out;
    }

    _leafTables(node, out = []) {
        if (!node || node.symbol !== undefined) return out;
        if (node.ruleIndex === TSqlParser.RULE_table_source_item) {
            const nested = node.table_source_item ? node.table_source_item() : [];
            if (!nested || nested.length === 0) {
                const fon = firstCtx(node.full_object_name ? node.full_object_name() : null);
                if (fon) {
                    const table = cleanTableKey(fon.getText());
                    if (!out.includes(table)) out.push(table);
                } else if (userFunction(node)) {
                    out.push(userFunction(node));
                } else if (firstCtx(node.derived_table ? node.derived_table() : null)) {
                    // The tables of a subquery are read below: they are what it is shown through.
                    for (let i = 0; i < node.getChildCount(); i++) this._leafTables(node.getChild(i), out);
                }
                return out;
            }
        }
        const count = node.getChildCount();
        for (let i = 0; i < count; i++) this._leafTables(node.getChild(i), out);
        return out;
    }

    _aliasOf(node) {
        if (!node || node.symbol !== undefined) return null;
        if (node.ruleIndex === TSqlParser.RULE_table_source_item) {
            const aliasCtx = firstCtx(node.as_table_alias ? node.as_table_alias() : null);
            const aliasNode = aliasCtx ? findFirstRule(aliasCtx, TSqlParser.RULE_table_alias) : null;
            if (aliasNode) return aliasName(aliasNode);
        }
        const count = node.getChildCount();
        for (let i = 0; i < count; i++) {
            const alias = this._aliasOf(node.getChild(i));
            if (alias) return alias;
        }
        return null;
    }

    // The tables a derived table (or a CTE) selects from, when known.
    _expandAlias(name, scopes) {
        if (!name) return [];
        for (let i = scopes.length - 1; i >= 0; i--) {
            const derived = scopes[i].derived.get(name);
            if (derived) return derived;
        }
        return [];
    }

    // The original text of a node, whitespace included: ctx.getText() drops
    // the hidden-channel tokens and glues the words together.
    _text(ctx) {
        if (this._tokens && ctx.start && ctx.stop) {
            try {
                return this._tokens.getText({ start: ctx.start.tokenIndex, stop: ctx.stop.tokenIndex }).trim();
            } catch { /* fall back to the concatenated text */ }
        }
        return ctx.getText();
    }

    // The kind of join, read from the keyword tokens around the JOIN/APPLY
    // token: the grammar labels them (ij/oj/cj/lj) but the JS runtime does not
    // keep those labels on the context.
    _joinKind(node) {
        if (!this._tokens) return 'join';

        let keyword = null;
        for (let i = 0; i < node.getChildCount(); i++) {
            const child = node.getChild(i);
            if (child.symbol === undefined) continue;
            const text = String(child.getText() || '').toUpperCase();
            if (text === 'JOIN' || text === 'APPLY') { keyword = { text, index: child.symbol.tokenIndex }; break; }
        }
        if (!keyword) return 'join';
        if (keyword.text === 'APPLY') return 'apply';

        const before = [];
        for (let i = keyword.index - 1; i >= keyword.index - 3 && i >= 0; i--) {
            let token = null;
            try { token = this._tokens.get(i); } catch { token = null; }
            if (!token) continue;
            const text = String(token.text || '').toUpperCase();
            if (text === 'OUTER') continue;
            before.push(text);
        }
        for (const kind of ['LEFT', 'RIGHT', 'FULL', 'INNER', 'CROSS']) {
            if (before.includes(kind)) return kind.toLowerCase();
        }
        return 'join';
    }

    _addJoin(from, to, condition, columns, confident, kind) {
        const key = `${from}|${to}|${condition}`;
        if (this._seen.has(key)) return;
        this._seen.add(key);
        this._joins.push({ from, to, condition, columns, confident, kind });
    }
}

module.exports = JoinGraphVisitor;
