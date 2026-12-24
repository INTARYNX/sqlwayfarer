'use strict';

// The DML operations (SELECT, INSERT, UPDATE, DELETE, MERGE) a definition does on each table.
const TSqlParserVisitor = require('./generated/TSqlParserVisitor');
const { extractFromFullObjectName, extractFromDdlObject, cleanTableKey, firstCtx, collectTableAliases, collectStatementScope, collectDerivedSources } = require('./sqlParseHelpers');

class OpsVisitor extends TSqlParserVisitor {
    constructor() {
        super();
        this._ops = new Map(); // tableName(lowercase) -> Set<operation>
        this._ctes = null; // the CTEs of the statement being visited, null outside of one
        this._derived = new Map(); // CTE -> the tables of its body
        this._writable = new Map(); // CTE -> those a write through it reaches
    }

    getResult() {
        const out = {};
        for (const [table, ops] of this._ops.entries()) {
            out[table] = Array.from(ops);
        }
        return out;
    }

    _addOp(tableName, operation) {
        if (!tableName) return;
        const t = cleanTableKey(tableName);
        // A CTE is only a name for the tables of its body: a write through it
        // writes them, and its body says itself what it reads.
        const isCte = !!this._ctes && this._ctes.has(t);
        if (isCte && operation === 'SELECT') return;
        const behind = isCte && this._writable.get(t);
        for (const table of (isCte ? (behind ? behind.tables : this._derived.get(t) || []) : [t])) {
            if (!this._ops.has(table)) this._ops.set(table, new Set());
            this._ops.get(table).add(operation);
        }
    }

    // The CTEs are known for the statement they are written in, and no longer:
    // in the next one, the same name is a table again.
    _inStatement(ctx, fn) {
        if (this._ctes) return fn();
        const scope = { aliases: new Map(), tables: new Set(), derived: this._derived = new Map(), writable: this._writable = new Map() };
        this._ctes = new Set();
        collectStatementScope(ctx, scope, this._ctes);
        collectDerivedSources(ctx, scope, this._ctes);
        fn();
        this._ctes = null;
    }

    visitBulk_insert_statement(ctx) {
        this._addOp(this._extractFromDdlObject(firstCtx(ctx.ddl_object ? ctx.ddl_object() : null)), 'INSERT');
        this.visitChildren(ctx);
    }

    visitAlter_table(ctx) {
        if (ctx.SWITCH && ctx.SWITCH()) for (const table of ctx.table_name()) this._addOp(table.getText(), 'SWITCH');
        this.visitChildren(ctx);
    }

    visitSelect_statement_standalone(ctx) {
        this._inStatement(ctx, () => this.visitChildren(ctx));
    }

    // 'UPDATE t ... FROM dbo.Task t' names the target by its alias: without
    // resolution the operation would be recorded under 't' and never match the
    // dependency names reported by SQL Server (is_updated would stay false).
    _resolveTargetAlias(table, tableSourcesCtx) {
        if (!table || table.includes('.')) return table;
        const aliases = collectTableAliases(firstCtx(tableSourcesCtx));
        return aliases.get(cleanTableKey(table)) || table;
    }

    _extractFromFullObjectName(fonCtx) {
        return extractFromFullObjectName(fonCtx);
    }

    _extractFromDdlObject(ddlCtx) {
        return extractFromDdlObject(ddlCtx);
    }

    // table_source_item is a left-recursive rule (JOIN, CROSS APPLY, PIVOT, ...):
    // a FROM with a JOIN yields a single top-level item, so the tree has to be
    // walked down to find every referenced full_object_name.
    _walkTableSourceItem(item, operation) {
        if (!item) return;
        const fon = item.full_object_name ? item.full_object_name() : null;
        if (fon) this._addOp(this._extractFromFullObjectName(fon), operation);

        const nested = item.table_source_item ? item.table_source_item() : [];
        for (const child of nested) {
            this._walkTableSourceItem(child, operation);
        }
    }

    _collectFromTableSources(tableSources, operation) {
        if (!tableSources) return;
        const items = tableSources.table_source_item ? tableSources.table_source_item() : [];
        for (const item of items) {
            this._walkTableSourceItem(item, operation);
        }
    }

    // === UPDATE ===
    visitUpdate_statement(ctx) {
        this._inStatement(ctx, () => {
            const ddl = ctx.ddl_object ? ctx.ddl_object() : null;
            const tableSources = ctx.table_sources ? ctx.table_sources() : null;
            const table = this._resolveTargetAlias(this._extractFromDdlObject(ddl), tableSources);
            this._addOp(table, 'UPDATE');
            // The optional FROM clause (UPDATE ... FROM a JOIN b ON ...) is read, not written
            this._collectFromTableSources(tableSources, 'SELECT');
            // Visits the subqueries (SELECT in SET, WHERE, etc.)
            this.visitChildren(ctx);
        });
    }

    // === INSERT ===
    visitInsert_statement(ctx) {
        this._inStatement(ctx, () => {
            const ddl = ctx.ddl_object ? ctx.ddl_object() : null;
            const table = this._extractFromDdlObject(ddl);
            this._addOp(table, 'INSERT');
            this.visitChildren(ctx);
        });
    }

    // === DELETE ===
    visitDelete_statement(ctx) {
        this._inStatement(ctx, () => {
            const from = ctx.delete_statement_from ? ctx.delete_statement_from() : null;
            const ddl = from && from.ddl_object ? from.ddl_object() : null;
            const tableSources = ctx.table_sources ? ctx.table_sources() : null;
            const table = this._resolveTargetAlias(this._extractFromDdlObject(ddl), tableSources);
            this._addOp(table, 'DELETE');
            // The optional FROM clause (DELETE ... FROM a JOIN b ON ...) is read, not written
            this._collectFromTableSources(tableSources, 'SELECT');
            this.visitChildren(ctx);
        });
    }

    // === SELECT - captured via the table_sources of the query ===
    visitQuery_specification(ctx) {
        this._collectFromTableSources(ctx.table_sources ? ctx.table_sources() : null, 'SELECT');
        // Also explores the subqueries, etc.
        this.visitChildren(ctx);
    }

    // === MERGE - conservative: MERGE is noted, without detailing the WHEN clauses ===
    visitMerge_statement(ctx) {
        this._inStatement(ctx, () => {
            const target = ctx.ddl_object ? ctx.ddl_object() : null;
            const table = this._extractFromDdlObject(target);
            if (table) this._addOp(table, 'MERGE');
            // USING table_sources: the source read by the MERGE
            this._collectFromTableSources(ctx.table_sources ? ctx.table_sources() : null, 'SELECT');
            this.visitChildren(ctx);
        });
    }
}

module.exports = OpsVisitor;
