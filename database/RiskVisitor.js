'use strict';

// UPDATE and DELETE statements without a WHERE clause.
const TSqlParserVisitor = require('./generated/TSqlParserVisitor');
const { extractFromDdlObject, collectTableAliases, cleanTableKey } = require('./sqlParseHelpers');

// Flags UPDATE/DELETE statements that have no WHERE clause. `ctx.WHERE()` returns
// null when the clause is absent (and also covers WHERE CURRENT OF, which is fine:
// a positioned cursor update is not a mass write).
class RiskVisitor extends TSqlParserVisitor {
    constructor() {
        super();
        this.risks = []; // { type: 'UPDATE'|'DELETE', table: string|null }
    }

    visitUpdate_statement(ctx) {
        if (!ctx.WHERE()) {
            this.risks.push({ type: 'UPDATE', table: this._target(ctx, ctx.ddl_object ? ctx.ddl_object() : null) });
        }
        this.visitChildren(ctx);
    }

    visitDelete_statement(ctx) {
        if (!ctx.WHERE()) {
            const from = ctx.delete_statement_from ? ctx.delete_statement_from() : null;
            const ddl = from && from.ddl_object ? from.ddl_object() : null;
            this.risks.push({ type: 'DELETE', table: this._target(ctx, ddl) });
        }
        this.visitChildren(ctx);
    }

    // The table the statement writes: the target as it is written, or the table
    // its alias stands for ("UPDATE t ... FROM dbo.Task AS t") - the name the
    // user wrote is not the name of the table at risk.
    _target(ctx, ddlCtx) {
        const name = extractFromDdlObject(ddlCtx);
        if (!name || name.includes('.')) return name;
        const aliases = collectTableAliases(ctx.table_sources ? ctx.table_sources() : null);
        return aliases.get(cleanTableKey(name)) || name;
    }
}

module.exports = RiskVisitor;
