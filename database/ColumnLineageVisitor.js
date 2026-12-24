'use strict';

// Column-level lineage and table-level writes of a definition.
const TSqlParser = require('./generated/TSqlParser');
const TSqlParserVisitor = require('./generated/TSqlParserVisitor');
const { cleanTableKey, aliasName, firstCtx, findFirstRule, findAllRule, DERIVED, collectStatementScope, collectDerivedSources } = require('./sqlParseHelpers');

/**
 * Column-level lineage: which columns of which tables does a definition touch?
 * Result: { tableKey: { columnName: { write, confident } } }, all keys lowercase.
 *
 * Scoping is per top-level DML statement: the tables of a whole statement
 * (subqueries included) live in one scope, but the ALIASES are scoped: a
 * subquery has its own, and may reuse the alias of the statement around it -
 * the innermost scope that knows an alias wins. Qualified refs resolve
 * through the alias scopes; unqualified refs are attributed to the single
 * table in scope (confident) or to every table in scope (confident: false).
 * A CTE is only a name for the tables of its body: a write through it writes
 * them. It lives for its statement only: in the next one, the same name is a
 * table again. Inside triggers the inserted/deleted pseudo-tables resolve to the
 * trigger's target.
 */
class ColumnLineageVisitor extends TSqlParserVisitor {
    constructor() {
        super();
        this._result = new Map(); // table -> Map(column -> { write, confident })
        this._writes = new Map(); // table -> Set of 'insert' | 'update' | 'delete' : tables written by the statement itself
        this._scope = null;
        this._level = 0; // the scope of the statement being visited
        this._ctes = new Set();
        this._triggerTable = null;
        this._literals = []; // the statements written as a literal in EXEC('...') or sp_executesql N'...'
        // The variables that hold a statement written once as a literal and run by EXEC(@s):
        // how many times each name appears, how many of those are accounted for, and what it is given.
        this._variableTotal = new Map();
        this._variableKnown = new Map();
        this._variableValues = new Map();
        this._variableRuns = [];
        this._aliasNames = new Set(); // every alias of a FROM: names of the text, not of the database
        this._dynamicUnread = false; // a statement is built at run time, and the code does not say which
        this._calls = new Set(); // the procedures it calls
        this._maybe = 0; // > 0 while visiting code that runs only on some executions (CATCH, WHILE)
        this._branch = 0; // > 0 inside a branch of an IF
        this._sure = new Set(); // tables written, and "exec <procedure>" called, at least once by code that always runs
    }

    getResult() {
        const out = {};
        for (const [table, cols] of this._result.entries()) {
            out[table] = {};
            for (const [col, info] of cols.entries()) {
                out[table][col] = { write: info.write, confident: info.confident };
            }
        }
        return out;
    }

    // The text of the statements written as a literal in EXEC('...') or in
    // sp_executesql N'...': they are code, and the caller analyzes them.
    getLiterals() {
        this._resolveVariables();
        return this._literals.map(literal => literal.text);
    }

    // The tree is read once for the variables before it is visited: a variable
    // is followed only when every place it appears is known.
    visit(tree) {
        const count = node => {
            if (node.symbol && node.symbol.type === TSqlParser.LOCAL_ID) {
                const name = node.getText().toLowerCase();
                this._variableTotal.set(name, (this._variableTotal.get(name) || 0) + 1);
            }
            for (let i = 0; i < node.getChildCount(); i++) count(node.getChild(i));
        };
        if (!Array.isArray(tree)) count(tree);
        return super.visit(tree);
    }

    _knowVariable(name) {
        this._variableKnown.set(name, (this._variableKnown.get(name) || 0) + 1);
    }

    // The statements EXEC(...) and sp_executesql run, when the code alone says what they are.
    _resolveVariables() {
        for (const { expression, maybe } of this._variableRuns.splice(0)) {
            const text = this._fold(expression);
            if (text === null) this._dynamicUnread = true;
            else this._literals.push({ text, maybe });
        }
    }

    // The variables an expression reads: reading one does not change it.
    _knowReads(expression) {
        for (const [name] of ColumnLineageVisitor._withoutLiterals(expression).matchAll(/@[\w$#@]+/g)) this._knowVariable(name.toLowerCase());
    }

    static _withoutLiterals(expression) {
        return String(expression).replace(/'(?:[^']|'')*'/g, "''");
    }

    // The value of an expression made of literals, QUOTENAME, CONCAT and variables that are given
    // one value and appear nowhere they could take another (not a parameter, not passed on). Null
    // for anything else: what is received or read from a table says nothing of what runs.
    _fold(expression, open = new Set()) {
        const tokens = String(expression).match(/N?'(?:[^']|'')*'|@[\w$#@]+|\w+|[^\w\s]/gi) || [];
        let at = 0;
        const sum = () => {
            let text = term();
            while (text !== null && tokens[at] === '+') { at++; const next = term(); text = next === null ? null : text + next; }
            return text;
        };
        const list = () => {
            if (tokens[at++] !== '(') return null;
            const values = [];
            do { const value = sum(); if (value === null) return null; values.push(value); } while (tokens[at] === ',' && ++at);
            return tokens[at++] === ')' ? values : null;
        };
        const term = () => {
            const token = tokens[at] || '';
            if (/^N?'/i.test(token)) { at++; return token.replace(/^N/i, '').slice(1, -1).replace(/''/g, "'"); }
            if (token[0] === '@') { at++; return this._valueOf(token.toLowerCase(), open); }
            if (token === '(') { const values = list(); return values && values.length === 1 ? values[0] : null; }
            if (/^(?:QUOTENAME|CONCAT)$/i.test(token)) {
                at++;
                const values = list();
                if (!values) return null;
                if (/^CONCAT$/i.test(token)) return values.join('');
                return values.length === 1 ? `[${values[0].replace(/\]/g, ']]')}]` : null;
            }
            return null;
        };
        const text = sum();
        return at === tokens.length ? text : null;
    }

    _valueOf(name, open) {
        const values = this._variableValues.get(name) || [];
        if (open.has(name) || values.length !== 1 || this._variableTotal.get(name) !== this._variableKnown.get(name)) return null;
        return this._fold(values[0], new Set([...open, name]));
    }

    _giveValue(name, expression) {
        this._variableValues.set(name, [...(this._variableValues.get(name) || []), expression]);
        this._knowReads(expression);
    }

    // DECLARE @s nvarchar(max) = N'...' (or without a value).
    visitDeclare_local(ctx) {
        const id = ctx.LOCAL_ID ? ctx.LOCAL_ID() : null;
        if (id) {
            const name = id.getText().toLowerCase();
            const expression = this._first(ctx.expression ? ctx.expression() : null);
            this._knowVariable(name);
            if (expression) this._giveValue(name, expression.getText());
        }
        this.visitChildren(ctx);
    }

    // SET @s = N'...'
    visitSet_statement(ctx) {
        const id = ctx.LOCAL_ID ? ctx.LOCAL_ID() : null;
        const expression = this._first(ctx.expression ? ctx.expression() : null);
        if (id && expression && ctx.EQUAL && ctx.EQUAL() && !(ctx.DOT && ctx.DOT())) {
            const name = id.getText().toLowerCase();
            this._knowVariable(name);
            this._giveValue(name, expression.getText());
        }
        this.visitChildren(ctx);
    }

    // What EXEC(...) or sp_executesql runs, as it is written, or null when it is a plain call.
    static _dynamicExpression(body) {
        const texts = (rule, node = body, out = []) => {
            if (node.ruleIndex === rule) out.push(node.getText());
            else for (let i = 0; i < node.getChildCount(); i++) texts(rule, node.getChild(i), out);
            return out;
        };
        if (texts(TSqlParser.RULE_execute_var_string).length > 0) {
            const inside = /^\(([\s\S]*)\)(?:AS(?:LOGIN|USER)=.*)?$/i.exec(body.getText());
            return inside ? inside[1] : body.getText();
        }
        if (!/^(?:sys\.)?sp_executesql$/i.test(ColumnLineageVisitor._calledName(body))) return null;
        return (texts(TSqlParser.RULE_execute_parameter)[0] || '').replace(/^@(?:stmt|statement)=/i, '');
    }

    static _calledName(body) {
        const nameCtx = firstCtx(body.func_proc_name_server_database_schema ? body.func_proc_name_server_database_schema() : null);
        return nameCtx ? cleanTableKey(nameCtx.getText()) : '';
    }

    // What the statements of another analysis (a literal) did, as if they had
    // been written here. `index` is the position of the literal in getLiterals().
    absorb(other, index = -1) {
        for (const [table, cols] of other._result.entries()) {
            for (const [col, info] of cols.entries()) this._record(table, col, { write: info.write, confident: info.confident });
        }
        // The writes are certain only when the literal is itself in code that always runs.
        const always = this._maybe === 0 && !(index >= 0 && this._literals[index].maybe);
        this._maybe++;
        for (const [table, ops] of other._writes.entries()) this._recordWrite(table, ...ops);
        this._maybe--;
        for (const name of other._calls) this._calls.add(name);
        if (other._dynamicUnread) this._dynamicUnread = true;
        if (always) for (const table of other._sure) this._sure.add(table);
    }

    visitExecute_body(ctx) {
        const expression = ColumnLineageVisitor._dynamicExpression(ctx);
        if (expression !== null) {
            this._knowReads(expression);
            this._variableRuns.push({ expression, maybe: this._maybe > 0 || this._branch > 0 });
        } else {
            const name = ColumnLineageVisitor._calledName(ctx);
            // EXEC @proc: which procedure it is, the code does not say.
            if (ctx.proc_var) this._dynamicUnread = true;
            if (name) {
                this._calls.add(name);
                if (this._maybe === 0) this._sure.add(`exec ${name}`);
            }
        }
        return this.visitChildren(ctx);
    }

    // Tables written by the definition, whatever the columns involved.
    getWrites() {
        return [...this._writes.keys()].sort();
    }

    // What the definition does to each table it writes: { table: ['delete', 'insert', 'update'] }.
    // A trigger fires on one kind of write, not on every one.
    getWriteOps() {
        const out = {};
        for (const table of this.getWrites()) out[table] = [...this._writes.get(table)].sort();
        return out;
    }

    // The procedures called only by code that runs on some executions.
    getConditionalCalls() {
        return [...this._calls].filter(name => !this._sure.has(`exec ${name}`)).sort();
    }

    getAliases() {
        return [...this._aliasNames].sort();
    }

    // True when a statement is built from what the code does not say. After getLiterals().
    hasUnreadDynamic() {
        return this._dynamicUnread;
    }

    // The tables written only by code that runs on some executions: in a CATCH
    // block, in a loop, or in one branch of an IF.
    getConditionalWrites() {
        return this.getWrites().filter(table => !this._sure.has(table));
    }

    _clean(name) {
        return cleanTableKey(name);
    }

    _first(ctxOrArray) {
        return firstCtx(ctxOrArray);
    }

    // A temporary table (#t) or a table variable (@t): it lives in the
    // session, not in the catalog - it is not a table of the database and
    // must not be reported as an unresolved reference.
    static _isScratch(name) {
        return !!name && /^[#@]/.test(String(name));
    }

    _record(table, column, { write = false, confident = true } = {}) {
        // Trigger pseudo-tables carry the columns of the trigger's target table
        if (table === 'inserted' || table === 'deleted') table = this._triggerTable;
        if (!table || !column || table === DERIVED) return;
        if (this._ctes.has(table)) return;
        if (ColumnLineageVisitor._isScratch(table)) return;
        if (!this._result.has(table)) this._result.set(table, new Map());
        const cols = this._result.get(table);
        const prev = cols.get(column);
        cols.set(column, {
            write: (prev ? prev.write : false) || write,
            confident: (prev ? prev.confident : false) || confident
        });
    }

    // A table written by the statement itself: the target of an UPDATE, INSERT,
    // DELETE or MERGE. Tracked at the table level because some writes have no
    // column to name - a DELETE writes no column value, an INSERT without a
    // column list writes unknown ones. The column lineage cannot express them,
    // and the write footprint needs to know the table is written to follow the
    // triggers that fire on it.
    _recordWrite(table, ...ops) {
        if (!table || table === DERIVED) return;
        if (this._ctes.has(table)) return;
        if (!this._writes.has(table)) this._writes.set(table, new Set());
        for (const op of ops) this._writes.get(table).add(op);
        if (this._maybe === 0) this._sure.add(table);
    }

    // CATCH runs only when the TRY failed.
    visitCatch_block(ctx) {
        this._maybe++;
        this.visitChildren(ctx);
        this._maybe--;
        return null;
    }

    // A loop can run zero times.
    visitWhile_statement(ctx) {
        this._maybe++;
        this.visitChildren(ctx);
        this._maybe--;
        return null;
    }

    // One branch runs, or none: only what both of them do is sure.
    visitIf_statement(ctx) {
        const around = { maybe: this._maybe, sure: this._sure };
        const branches = [];
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child.ruleIndex !== TSqlParser.RULE_sql_clauses) { child.accept(this); continue; }
            this._maybe = 0;
            this._sure = new Set();
            this._branch++;
            child.accept(this);
            this._branch--;
            branches.push(this._sure);
            this._maybe = around.maybe;
            this._sure = around.sure;
        }
        if (branches.length === 2 && this._maybe === 0) for (const done of branches[0]) if (branches[1].has(done)) this._sure.add(done);
        return null;
    }

    // inserted/deleted are NOT handled here: _record() remaps them, which also
    // covers refs that reach it through an alias (FROM inserted i -> i.col).
    _resolveQualifier(qualifier) {
        // The innermost scope that knows the alias wins: a subquery may
        // reuse the alias of the statement around it.
        let level = this._currentLevel();
        while (level) {
            if (level.aliases.has(qualifier)) return level.aliases.get(qualifier);
            level = level.parent;
        }
        return qualifier; // direct table reference (possibly schema-qualified)
    }

    // The scope of the statement being visited: its own aliases, and the
    // ones of the statements around it. A MERGE registers its target alias
    // there.
    _currentLevel() {
        const levels = this._scope ? this._scope.aliasScopes : null;
        if (!levels || levels.length === 0) return null;
        return levels[Math.min(this._level, levels.length - 1)] || null;
    }

    // The tables a CTE stands for: the physical tables of its body.
    _cteTables(name) {
        const derived = this._scope ? this._scope.derived : null;
        return derived ? (derived.get(name) || []) : [];
    }

    // The tables a DML statement writes: the target itself, or - when the target is a CTE or a
    // derived table, which are only names - the tables behind it that hold the written columns.
    // SQL Server writes one of them only; when nothing says which, all of them are kept.
    _writeTargets(name, columns = []) {
        if (!name) return [];
        const text = this._clean(name);
        const resolved = this._ctes.has(text) ? text : this._resolveQualifier(text);
        const behind = this._scope && this._scope.writable.get(resolved === DERIVED ? text : resolved);
        if (!behind) return !resolved || resolved === DERIVED ? [] : this._ctes.has(resolved) ? this._cteTables(resolved) : [resolved];
        const holders = columns.map(column => behind.columns.get(column));
        return holders.length > 0 && holders.every(Boolean) ? [...new Set(holders)] : behind.tables;
    }

    // The columns a SET list writes, without their qualifier.
    _setColumns(ctx, rule) {
        return this._findAll(ctx, rule).map(element => {
            const written = element.udt_column_name || this._first(element.full_column_name ? element.full_column_name() : null);
            return written ? this._clean(written.getText()).split('.').pop() : null;
        }).filter(Boolean);
    }

    // Generic subtree walk used to pre-collect the scope of a statement
    _collectScope(node, scope) {
        collectStatementScope(node, scope, this._ctes);
        // The tables behind the derived tables and the CTEs: a CTE is only a
        // name for the tables of its body.
        collectDerivedSources(node, scope, this._ctes);
    }

    _findFirst(node, ruleIndex) {
        return findFirstRule(node, ruleIndex);
    }

    _findAll(node, ruleIndex, out = []) {
        if (!node || node.symbol !== undefined) return out;
        if (node.ruleIndex === ruleIndex) out.push(node);
        const count = node.getChildCount();
        for (let i = 0; i < count; i++) this._findAll(node.getChild(i), ruleIndex, out);
        return out;
    }

    // Only the outermost DML statement opens a scope; nested statements
    // (subqueries) reuse it - the scope was collected over the whole subtree.
    // Each of them has its own aliases though: a subquery may reuse the alias
    // of the statement around it.
    _enterStatement(ctx, fn) {
        const isRoot = !this._scope;
        if (isRoot) {
            this._scope = { functions: true, aliases: new Map(), aliasScopes: [], tables: new Set(), derived: new Map(), writable: new Map(), writeTargets: [] };
            this._ctes = new Set();
            this._collectScope(ctx, this._scope);
            for (const alias of this._scope.aliases.keys()) this._aliasNames.add(alias);
            this._level = -1;
        }
        // The scopes are collected in the order the statements are met: the
        // n-th statement met is the n-th scope collected.
        this._level++;
        fn();
        if (isRoot) {
            this._scope = null;
            this._ctes = new Set();
        }
    }

    // `defaultTables`: what an unqualified name belongs to, when it is known.
    _recordColumnRef(fcnCtx, { write = false, defaultTables = [] } = {}) {
        const parts = this._clean(fcnCtx.getText()).split('.').filter(Boolean);
        const column = parts.pop();
        if (!column) return;

        if (parts.length === 0) {
            if (defaultTables.length > 0) {
                for (const t of defaultTables) this._record(t, column, { write, confident: defaultTables.length === 1 });
                return;
            }
            const tables = this._scope ? [...this._scope.tables].filter(t => t !== DERIVED && !this._ctes.has(t)) : [];
            if (tables.length === 1) {
                this._record(tables[0], column, { write, confident: true });
            } else {
                for (const t of tables) this._record(t, column, { write, confident: false });
            }
            return;
        }

        const resolved = this._resolveQualifier(parts.join('.'));
        // A CTE is only a name for the tables of its body: the column
        // belongs to them.
        if (this._ctes.has(resolved)) {
            const tables = this._cteTables(resolved);
            for (const t of tables) this._record(t, column, { write, confident: tables.length === 1 });
            return;
        }
        this._record(resolved, column, { write, confident: true });
    }

    // === Visitor hooks ===

    visitFull_column_name(ctx) {
        this._recordColumnRef(ctx);
        return null;
    }

    // SET target: written column, attributed to the statement's write target
    // when unqualified. visitChildren re-records it as a read - harmless merge.
    visitUpdate_elem(ctx) {
        this._recordMethodWrite(ctx);
        const target = this._first(ctx.full_column_name ? ctx.full_column_name() : null);
        if (target) {
            this._recordColumnRef(target, { write: true, defaultTables: this._scope ? this._scope.writeTargets : [] });
        }
        this.visitChildren(ctx);
    }

    // SET Payload.modify('...') on an xml column, SET Notes.WRITE(...) on a (max) one: the method
    // writes the column, and the statement names no other.
    _recordMethodWrite(ctx) {
        if (!ctx.udt_column_name) return;
        const column = this._clean(ctx.udt_column_name.getText());
        const targets = this._scope ? this._scope.writeTargets : [];
        for (const target of targets) this._record(target, column, { write: true, confident: targets.length === 1 });
    }

    visitUpdate_statement(ctx) {
        this._enterStatement(ctx, () => {
            const ddl = this._first(ctx.ddl_object ? ctx.ddl_object() : null);
            if (ddl) {
                // UPDATE t ... FROM Task t: the target may be an alias.
                // A target that is a CTE writes the tables of its body.
                // Also register the target as an in-scope table so unqualified
                // WHERE columns of a FROM-less UPDATE are attributed to it.
                const targets = this._writeTargets(ddl.getText(), this._setColumns(ctx, TSqlParser.RULE_update_elem));
                this._scope.writeTargets = targets;
                for (const target of targets) {
                    this._scope.tables.add(target);
                    this._recordWrite(target, 'update');
                }
            }
            this.visitChildren(ctx);
        });
    }

    visitInsert_statement(ctx) {
        this._enterStatement(ctx, () => {
            const ddl = this._first(ctx.ddl_object ? ctx.ddl_object() : null);
            // A target that is a CTE writes the tables of its body.
            const listed = this._first(ctx.insert_column_name_list ? ctx.insert_column_name_list() : null);
            const targets = this._writeTargets(ddl ? ddl.getText() : null, listed ? listed.getText().split(',').map(column => this._clean(column).split('.').pop()) : []);
            if (targets.length > 0) {
                this._scope.writeTargets = targets;
                // The table is written even without a column list: the written
                // columns are then unknown, but the write itself is certain.
                for (const target of targets) this._recordWrite(target, 'insert');
                const list = this._first(ctx.insert_column_name_list ? ctx.insert_column_name_list() : null);
                if (list) {
                    // Some grammar paths expose plain ids instead of insert_column_id
                    let idNodes = this._findAll(list, TSqlParser.RULE_insert_column_id);
                    if (idNodes.length === 0) idNodes = this._findAll(list, TSqlParser.RULE_id);
                    for (const idNode of idNodes) {
                        const column = this._clean(idNode.getText());
                        for (const target of targets) {
                            this._record(target, column, { write: true, confident: targets.length === 1 });
                        }
                    }
                }
            }
            this.visitChildren(ctx);
        });
    }

    visitDelete_statement(ctx) {
        this._enterStatement(ctx, () => {
            // Register the delete target as an in-scope table so unqualified
            // WHERE columns of a plain 'DELETE FROM t WHERE ...' are attributed
            const from = this._first(ctx.delete_statement_from ? ctx.delete_statement_from() : null);
            const ddl = from ? this._first(from.ddl_object ? from.ddl_object() : null) : null;
            if (ddl) {
                // A target that is a CTE writes the tables of its body.
                for (const target of this._writeTargets(ddl.getText())) {
                    this._scope.tables.add(target);
                    // A DELETE writes the table but no column value: only the
                    // table level can carry that.
                    this._recordWrite(target, 'delete');
                }
            }
            this.visitChildren(ctx);
        });
    }

    // OUTPUT ... INTO target: the clause writes that table (a table variable
    // or a temp table included), with the listed columns when there is a list.
    visitOutput_clause(ctx) {
        const tableCtx = this._first(ctx.table_name ? ctx.table_name() : null);
        if (tableCtx) {
            const target = this._resolveQualifier(this._clean(tableCtx.getText()));
            if (target && target !== DERIVED) {
                this._recordWrite(target, 'insert');
                const list = this._first(ctx.column_name_list ? ctx.column_name_list() : null);
                if (list) {
                    for (const idNode of this._findAll(list, TSqlParser.RULE_id)) {
                        this._record(target, this._clean(idNode.getText()), { write: true, confident: true });
                    }
                }
            }
        }
        this.visitChildren(ctx);
    }

    // TRUNCATE TABLE writes the table (it empties it) and fires no trigger:
    // its operation is neither an insert, an update nor a delete.
    visitTruncate_table(ctx) {
        const name = this._first(ctx.table_name ? ctx.table_name() : null);
        if (name) {
            const resolved = this._resolveQualifier(this._clean(name.getText()));
            if (resolved && resolved !== DERIVED) this._recordWrite(resolved, 'truncate');
        }
        this.visitChildren(ctx);
    }

    // BULK INSERT fires no trigger, unless it is asked to.
    visitBulk_insert_statement(ctx) {
        const target = this._first(ctx.ddl_object ? ctx.ddl_object() : null);
        if (target) this._recordWrite(this._clean(target.getText()), /FIRE_TRIGGERS/i.test(ctx.getText()) ? 'insert' : 'bulk');
        this.visitChildren(ctx);
    }

    // ALTER TABLE a SWITCH TO b: the rows leave a table for the other, and no trigger fires.
    visitAlter_table(ctx) {
        if (ctx.SWITCH && ctx.SWITCH()) for (const table of ctx.table_name()) this._recordWrite(this._clean(table.getText()), 'switch');
        this.visitChildren(ctx);
    }

    visitMerge_statement(ctx) {
        this._enterStatement(ctx, () => {
            const ddl = this._first(ctx.ddl_object ? ctx.ddl_object() : null);
            // A target that is a CTE writes the tables of its body.
            const targets = this._writeTargets(ddl ? ddl.getText() : null, this._setColumns(ctx, TSqlParser.RULE_update_elem_merge));
            const target = targets.length === 1 ? targets[0] : null;
            if (targets.length > 0) {
                this._scope.writeTargets = targets;
                // A MERGE always writes its target (insert, update or
                // delete), even when the WHEN clauses name no column. The
                // clauses say which of the three it does.
                const ops = ColumnLineageVisitor._mergeOps(ctx);
                for (const t of targets) {
                    this._scope.tables.add(t);
                    this._recordWrite(t, ...(ops.length > 0 ? ops : ['insert', 'update', 'delete']));
                }
            }

            // MERGE dbo.Target AS tgt: the target alias is a direct child of the
            // statement (the USING source aliases live inside table_sources)
            const aliasCtx = this._first(ctx.as_table_alias ? ctx.as_table_alias() : null);
            const level = this._currentLevel();
            if (aliasCtx && level && targets.length > 0) {
                const aliasNode = this._findFirst(aliasCtx, TSqlParser.RULE_table_alias);
                if (aliasNode) {
                    // The alias of a target that is a CTE stands for the CTE:
                    // the columns written through it belong to the tables of
                    // the CTE body.
                    const name = target || this._clean(ddl ? ddl.getText() : '');
                    level.aliases.set(aliasName(aliasNode), name);
                }
            }

            // WHEN NOT MATCHED THEN INSERT (col, ...): written columns of the target
            for (const t of targets) {
                for (const notMatched of this._findAll(ctx, TSqlParser.RULE_merge_not_matched)) {
                    const list = this._findFirst(notMatched, TSqlParser.RULE_column_name_list);
                    if (!list) continue;
                    for (const idNode of this._findAll(list, TSqlParser.RULE_id)) {
                        this._record(t, this._clean(idNode.getText()), { write: true, confident: targets.length === 1 });
                    }
                }
            }

            this.visitChildren(ctx);
        });
    }

    // The kinds of write the WHEN clauses of a MERGE say: 'insert', 'update'
    // or 'delete'. The clauses are read from the tree, not from the text: a
    // column named 'ThenInsert' is not an INSERT clause.
    static _mergeOps(ctx) {
        const ops = new Set();
        // WHEN MATCHED THEN UPDATE/DELETE, and WHEN NOT MATCHED BY SOURCE
        // THEN UPDATE/DELETE: both are a merge_matched clause.
        for (const clause of findAllRule(ctx, TSqlParser.RULE_merge_matched)) {
            if (findFirstRule(clause, TSqlParser.RULE_update_elem_merge)) ops.add('update');
            else ops.add('delete');
        }
        // WHEN NOT MATCHED THEN INSERT
        if (findAllRule(ctx, TSqlParser.RULE_merge_not_matched).length > 0) ops.add('insert');
        return [...ops];
    }

    // WHEN MATCHED THEN UPDATE SET x = ...: same semantics as update_elem
    visitUpdate_elem_merge(ctx) {
        this._recordMethodWrite(ctx);
        const target = this._first(ctx.full_column_name ? ctx.full_column_name() : null);
        if (target) {
            this._recordColumnRef(target, { write: true, defaultTables: this._scope ? this._scope.writeTargets : [] });
        }
        this.visitChildren(ctx);
    }

    // SELECT ... INTO target: creates and fills that table (a temp table
    // included).
    visitQuery_specification(ctx) {
        const into = this._first(ctx.table_name ? ctx.table_name() : null);
        if (into && ctx.INTO && ctx.INTO()) {
            const target = this._resolveQualifier(this._clean(into.getText()));
            if (target && target !== DERIVED) this._recordWrite(target);
        }
        this.visitChildren(ctx);
        return null;
    }

    visitSelect_statement_standalone(ctx) {
        return this.visitSelect_statement(ctx);
    }

    visitSelect_statement(ctx) {
        this._enterStatement(ctx, () => this.visitChildren(ctx));
        return null;
    }

    // Triggers: remember the ON table so inserted/deleted refs resolve to it
    // (the trigger name itself is a simple_name, the target a table_name)
    visitCreate_or_alter_dml_trigger(ctx) {
        const tableName = this._findFirst(ctx, TSqlParser.RULE_table_name);
        if (tableName) this._triggerTable = this._clean(tableName.getText());
        this.visitChildren(ctx);
    }
}

module.exports = ColumnLineageVisitor;
