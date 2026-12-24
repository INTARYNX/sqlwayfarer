/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const { parseXml } = require('./miniXml');

// === What the actual plans of an execution prove ===
//
// With SET STATISTICS XML ON, the server sends the actual plan of every statement it runs:
// those of the procedure, of the procedures it calls, of the triggers, of the dynamic SQL.
// Each one names the tables that were really read and written, with their rows, and where
// each written column comes from. Nothing here is guessed from the text of the code.
//
// What has no plan says nothing: TRUNCATE (see ExecutionProof), and the inside of a scalar
// function that is not inlined (`opaque`).

const MAX_SOURCES = 40;

// "[a]]b]" -> "a]b"
const bare = name => (/^\[.*\]$/s.test(name || '') ? name.slice(1, -1).replace(/\]\]/g, ']') : name || '');
const walk = (element, visit) => { visit(element); for (const child of element.children) walk(child, visit); };
const child = (element, name) => element.children.find(c => c.name === name);

// The table an <Object> or a <ColumnReference> names, or null for what is not one of the
// user's: temporary tables, table variables, the tables of the system.
function tableOf({ attributes }) {
    const table = { database: bare(attributes.Database), schema: bare(attributes.Schema), name: bare(attributes.Table) };
    if (!table.name || /^[#@]/.test(table.name) || !table.schema || /^(sys|INFORMATION_SCHEMA)$/i.test(table.schema)) return null;
    if (/^(tempdb|mssqlsystemresource)$/i.test(table.database)) return null;
    return table;
}
const keyOf = table => `${table.database}.${table.schema}.${table.name}`.toLowerCase();

// The rows an operator gave, or null when it never ran.
function rowsOf(relOp) {
    const runtime = child(relOp, 'RunTimeInformation');
    if (!runtime) return null;
    let rows = 0, executions = 0;
    for (const thread of runtime.children) {
        rows += Number(thread.attributes.ActualRows) || 0;
        executions += Number(thread.attributes.ActualExecutions) || 0;
    }
    return executions > 0 ? rows : null;
}

// Where the written columns come from: the assignments of the write, whose names of the
// optimizer (Expr1005) are replaced by what they stand for.
function assignmentsOf(statement) {
    const definitions = new Map();
    const assigns = [];
    walk(statement, element => {
        if (element.name === 'DefinedValue') {
            const reference = child(element, 'ColumnReference');
            const value = child(element, 'ScalarOperator');
            if (reference && value && !reference.attributes.Table) definitions.set(reference.attributes.Column, value);
        } else if (element.name === 'Assign') assigns.push(element);
    });
    const sourcesOf = (value, found, seen) => {
        walk(value, element => {
            if (element.name !== 'ColumnReference') return;
            const { Table, Column } = element.attributes;
            if (Table) {
                const table = tableOf(element);
                if (table && found.size < MAX_SOURCES) found.add(`${table.schema}.${table.name}.${Column}`);
            } else if (definitions.has(Column) && !seen.has(Column)) {
                seen.add(Column);
                sourcesOf(definitions.get(Column), found, seen);
            }
        });
        return found;
    };
    // The text of the optimizer, without the database it repeats everywhere.
    const textOf = value => {
        const name = /^\[(\w+)\]$/.exec(value.attributes.ScalarString || '');
        const reference = value.children[0] && value.children[0].name === 'Identifier' ? value.children[0].children[0] : null;
        const column = reference && !reference.attributes.Table ? reference.attributes.Column : name && name[1];
        const real = definitions.get(column) || value;
        const text = real.attributes.ScalarString || '';
        if (!text) {
            // A parameter given as is has no text, only its name, sometimes inside RaiseIfNullInsert.
            const parameters = new Set();
            walk(value, ({ name: kind, attributes }) => { if (kind === 'ColumnReference' && /^@/.test(attributes.Column || '')) parameters.add(attributes.Column); });
            return [...parameters].join(', ');
        }
        if (/^getidentity\(/i.test(text)) return 'identity';
        return text.replace(/\[[^\]]*\]\.(?=\[[^\]]*\]\.\[[^\]]*\]\.\[)/g, '').replace(/\[|\]/g, '');
    };
    return assigns.map(assign => {
        const target = child(assign, 'ColumnReference');
        const value = child(assign, 'ScalarOperator');
        const table = target && tableOf(target);
        if (!table || !value) return null;
        return { table, column: target.attributes.Column, sources: [...sourcesOf(value, new Set(), new Set())], expression: textOf(value) };
    }).filter(Boolean);
}

// `moduleId` is null when the server does not say it (before SQL Server 2022).
// One plan: { type, text, order, moduleId, elapsedMs, rows, touches, assignments, opaque }, or
// null when it holds no statement. A touch is { table, write, rows }.
function readPlan(xml) {
    const root = parseXml(String(xml).replace(/^\uFEFF/, '').replace(/^<\?xml[^>]*\?>\s*/i, ''));
    let statement = null;
    walk(root, element => { if (!statement && /^Stmt/.test(element.name)) statement = element; });
    if (!statement) return null;
    const { attributes } = statement;
    const touches = new Map();
    const opaque = new Set();
    let elapsedMs = 0, rows = null;
    walk(statement, element => {
        if (element.name === 'QueryTimeStats') elapsedMs += Number(element.attributes.ElapsedTime) || 0;
        if (element.name === 'UserDefinedFunction') opaque.add(element.attributes.FunctionName.split('].[').slice(-2).map(part => part.replace(/^\[|\]$/g, '')).join('.'));
        if (element.name !== 'RelOp') return;
        const count = rowsOf(element);
        if (rows === null) rows = count || 0;
        const operator = element.attributes.PhysicalOp || '';
        // The rows of a trigger ("Inserted Scan") are not read in the table they are named after.
        if (count === null || /^(Inserted|Deleted|Log Row) Scan$/.test(operator)) return;
        const write = / (Insert|Update|Delete|Merge)$/.test(operator);
        for (const holder of element.children) {
            for (const object of holder.children.filter(c => c.name === 'Object')) {
                const table = tableOf(object);
                if (!table) continue;
                const key = `${keyOf(table)}|${write}`;
                const known = touches.get(key);
                // Each index of a table has its own operator: the rows are counted once.
                if (known) known.rows = Math.max(known.rows, count);
                else touches.set(key, { table, write, rows: count });
            }
        }
    });
    return {
        type: attributes.StatementType || '', text: attributes.StatementText || '',
        order: Number(attributes.StatementCompId) || 0, moduleId: attributes.ParentObjectId === undefined ? null : Number(attributes.ParentObjectId) || 0,
        elapsedMs, rows: rows || 0, touches: [...touches.values()], assignments: assignmentsOf(statement), opaque: [...opaque]
    };
}

// === The evidence of a whole execution, built plan after plan ===

class PlanEvidence {
    // `locate` finds the module of a statement from its text, when the plan does not tell it.
    constructor(locate = () => 0) {
        this._locate = locate;
        this.plans = 0;
        this.unreadable = 0;
        this.tables = new Map();
        this.statements = new Map();
        this.columns = new Map();
        this.opaque = new Set();
    }

    add(xml) {
        this.plans++;
        let plan;
        try { plan = readPlan(xml); } catch { plan = null; }
        if (!plan) { this.unreadable++; return; }
        const { type, text, order } = plan;
        const moduleId = plan.moduleId === null ? this._locate(text) : plan.moduleId;
        const key = `${moduleId}|${order}|${text}`;
        const statement = this.statements.get(key) || { moduleId, order, type, text, count: 0, elapsedMs: 0, rows: 0 };
        this.statements.set(key, statement);
        statement.count++;
        statement.elapsedMs += plan.elapsedMs;
        statement.rows += plan.rows;
        for (const name of plan.opaque) this.opaque.add(name);

        const isWrite = /^(INSERT|UPDATE|DELETE|MERGE)/.test(type);
        for (const { table, write, rows } of plan.touches) {
            const entry = this.tables.get(keyOf(table)) || { ...table, reads: 0, writes: 0, rowsRead: 0, rowsWritten: 0, modules: new Set(), unnamed: true };
            this.tables.set(keyOf(table), entry);
            if (write) { entry.writes++; entry.rowsWritten += rows; } else { entry.reads++; entry.rowsRead += rows; }
            entry.modules.add(moduleId);
            // A table the statement does not name was touched by the server itself: a foreign
            // key it checks or cascades. (A view may also stand for it: see ExecutionProof.)
            if (!isWrite || text.toLowerCase().includes(table.name.toLowerCase())) entry.unnamed = false;
        }
        for (const { table, column, sources, expression } of plan.assignments) {
            const name = `${keyOf(table)}.${column.toLowerCase()}`;
            const entry = this.columns.get(name) || { ...table, column, sources: new Set(), expressions: new Set() };
            this.columns.set(name, entry);
            for (const source of sources) entry.sources.add(source);
            if (expression && entry.expressions.size < 5) entry.expressions.add(expression.slice(0, 500));
        }
    }

    toJSON() {
        return {
            plans: this.plans, unreadable: this.unreadable, opaque: [...this.opaque],
            tables: [...this.tables.values()].map(t => ({ ...t, modules: [...t.modules] })),
            statements: [...this.statements.values()],
            columns: [...this.columns.values()].map(c => ({ ...c, sources: [...c.sources], expressions: [...c.expressions] }))
        };
    }
}

module.exports = { readPlan, PlanEvidence, bare };
