'use strict';

// === Reading a T-SQL parse tree ===
//
// What the visitors of the parser have in common: the names of tables as they
// are written, the aliases of a statement, and the tables behind a derived table
// or a CTE.

const TSqlParser = require('./generated/TSqlParser');

// Keeps the schema (and the database) when the SQL makes it explicit, so that
// e.g. dbo.Orders and sales.Orders do not end up under the same "orders" key.
function extractFromFullObjectName(fonCtx) {
    if (!fonCtx || !fonCtx.object_name) return null;
    const parts = [fonCtx.database, fonCtx.schema, fonCtx.object_name]
        .filter(Boolean)
        .map(idCtx => idCtx.getText());
    return parts.join('.');
}

function extractFromDdlObject(ddlCtx) {
    if (!ddlCtx) return null;
    const fon = ddlCtx.full_object_name ? ddlCtx.full_object_name() : null;
    if (fon) return extractFromFullObjectName(fon);
    return null;
}

// Common normalization of the table keys: delimiters removed + lower-cased,
// aligned with the DependencyService lookup. Used by both visitors.
function cleanTableKey(name) {
    return stripDelimitedQuotes(name)
        // The delimiters of a delimited identifier ([dbo].[Users]) are not
        // part of the name: the index keys are the bare names.
        .replace(/\[|\]/g, '')
        .toLowerCase();
}

// Removes the delimiting double quotes of the identifiers of a name, and
// unescapes the quotes they hold: "my""table" is the name my"table, and
// its key is the one of the index - the quote belongs to the name, only
// the delimiting pairs are removed.
function stripDelimitedQuotes(name) {
    const text = String(name);
    let out = '';
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch !== '"') {
            out += ch;
            i++;
            continue;
        }
        // The name of the identifier, up to its closing delimiter: a doubled
        // quote is a quote of the name itself.
        let content = '';
        let j = i + 1;
        let closed = false;
        while (j < text.length) {
            if (text[j] === '"') {
                if (text[j + 1] === '"') {
                    content += '"';
                    j += 2;
                    continue;
                }
                closed = true;
                j++;
                break;
            }
            content += text[j];
            j++;
        }
        // No closing delimiter: the text is left as it is.
        if (!closed) {
            out += text.slice(i);
            break;
        }
        out += content;
        i = j;
    }
    return out;
}

// Generated accessors return an array when the rule can repeat - normalize
function firstCtx(ctxOrArray) {
    return Array.isArray(ctxOrArray) ? (ctxOrArray[0] || null) : ctxOrArray;
}

function findFirstRule(node, ruleIndex) {
    if (!node || node.symbol !== undefined) return null;
    if (node.ruleIndex === ruleIndex) return node;
    const count = node.getChildCount();
    for (let i = 0; i < count; i++) {
        const found = findFirstRule(node.getChild(i), ruleIndex);
        if (found) return found;
    }
    return null;
}

// The name an alias gives: 'FROM Orders o (NOLOCK)' is the alias o, and the grammar puts the hint
// that follows in the same rule.
function aliasName(aliasNode) {
    const id = firstCtx(aliasNode.id ? aliasNode.id() : null);
    return cleanTableKey((id || aliasNode).getText());
}

// Every node of a given rule under a subtree, in document order.
function findAllRule(node, ruleIndex, out = []) {
    if (!node || node.symbol !== undefined) return out;
    if (node.ruleIndex === ruleIndex) out.push(node);
    const count = node.getChildCount();
    for (let i = 0; i < count; i++) findAllRule(node.getChild(i), ruleIndex, out);
    return out;
}

// alias -> real table name pairs from the leaf table_source_item nodes of a
// FROM clause, so aliased UPDATE/DELETE targets resolve to the real table.
function collectTableAliases(tableSources, out = new Map()) {
    if (!tableSources) return out;
    const items = tableSources.table_source_item ? tableSources.table_source_item() : [];
    for (const item of items) collectAliasesFromItem(item, out);
    return out;
}

function collectAliasesFromItem(item, out) {
    if (!item) return;
    const nested = item.table_source_item ? item.table_source_item() : [];
    if (nested && nested.length > 0) {
        for (const child of nested) collectAliasesFromItem(child, out);
        return;
    }
    const fon = firstCtx(item.full_object_name ? item.full_object_name() : null);
    const aliasCtx = firstCtx(item.as_table_alias ? item.as_table_alias() : null);
    const called = fon ? null : userFunction(item);
    if ((!fon && !called) || !aliasCtx) return;
    const aliasNode = findFirstRule(aliasCtx, TSqlParser.RULE_table_alias);
    if (aliasNode) out.set(aliasName(aliasNode), called || extractFromFullObjectName(fon));
}

// Sentinel for aliases that point at a derived table (subquery) instead of a
// physical table: qualified refs through them are not physical columns.
const DERIVED = Symbol('derived-table');

// The rules that open a scope of their own: a statement inside another
// one (a subquery) has its own aliases, and may even reuse the alias of the
// statement around it.
const SCOPE_RULES = new Set([
    TSqlParser.RULE_select_statement,
    TSqlParser.RULE_select_statement_standalone,
    TSqlParser.RULE_insert_statement,
    TSqlParser.RULE_update_statement,
    TSqlParser.RULE_delete_statement,
    TSqlParser.RULE_merge_statement
]);

// Collects the tables and aliases of a statement. The leaf table_source_item
// nodes carry the reliable table/alias pairing: a joined source is ONE
// flattened ctx with nested table_source_item children, and only the leaves
// are actual sources. Shared by the column lineage and the join graph.
//
// The aliases are collected twice: in scope.aliases (one entry per name, the
// last one wins - what the join graph reads) and in scope.aliasScopes (one
// scope per statement, each one chained to the scope of the statement around
// it): only the scopes tell an alias of a subquery from the alias of the same
// name in the statement around it.
function collectStatementScope(node, scope, ctes) {
    if (!node || node.symbol !== undefined) return;
    const levels = scope.aliasScopes || (scope.aliasScopes = []);
    collectScope(node, scope, ctes, levels, null);
}

// FROM dbo.fn_Orders(1) o: the function of the database a source calls, or null. Not a method of an
// xml column (o.Lines.nodes(...)), nor a function of the server.
function userFunction(item) {
    const call = firstCtx(item.function_call ? item.function_call() : null);
    const called = call && firstCtx(call.func_proc_name_server_database_schema ? call.func_proc_name_server_database_schema() : null);
    const name = called ? cleanTableKey(called.getText()) : '';
    return name.includes('.') && !/^sys\./.test(name) && !/\.nodes$/.test(name) ? name : null;
}

function collectScope(node, scope, ctes, levels, level) {
    if (!node || node.symbol !== undefined) return;

    // A statement of its own opens a scope: its aliases are its own, and it
    // is resolved inside the scope of the statement around it.
    let current = level;
    if (SCOPE_RULES.has(node.ruleIndex)) {
        current = { aliases: new Map(), parent: level };
        levels.push(current);
    }

    if (node.ruleIndex === TSqlParser.RULE_table_source_item) {
        const nested = node.table_source_item ? node.table_source_item() : [];
        const isLeaf = !nested || nested.length === 0;
        if (isLeaf) {
            const fon = firstCtx(node.full_object_name ? node.full_object_name() : null);
            const aliasCtx = firstCtx(node.as_table_alias ? node.as_table_alias() : null);
            // The join graph draws tables; the lineage also follows the functions that return one.
            const called = !fon && scope.functions ? userFunction(node) : null;
            const table = fon ? cleanTableKey(fon.getText()) : called || DERIVED;
            if (table !== DERIVED) scope.tables.add(table);
            if (aliasCtx) {
                const aliasNode = findFirstRule(aliasCtx, TSqlParser.RULE_table_alias);
                if (aliasNode) {
                    const alias = aliasName(aliasNode);
                    scope.aliases.set(alias, table);
                    if (current) current.aliases.set(alias, table);
                }
            }
        }
        else {
            // ... PIVOT (...) AS p: a name for the result, not a table.
            const own = firstCtx(node.as_table_alias ? node.as_table_alias() : null);
            const aliasNode = own && findFirstRule(own, TSqlParser.RULE_table_alias);
            if (aliasNode) {
                scope.aliases.set(aliasName(aliasNode), DERIVED);
                if (current) current.aliases.set(aliasName(aliasNode), DERIVED);
            }
        }
    } else if (node.ruleIndex === TSqlParser.RULE_common_table_expression) {
        const idNode = findFirstRule(node, TSqlParser.RULE_id);
        if (idNode) ctes.add(cleanTableKey(idNode.getText()));
    }

    const count = node.getChildCount();
    for (let i = 0; i < count; i++) collectScope(node.getChild(i), scope, ctes, levels, current);
}

// The physical tables of a statement body (a derived table or a CTE body). A
// CTE it selects from is replaced with the tables already known behind it.
function statementTables(node, ctes, derived = new Map()) {
    const scope = { aliases: new Map(), tables: new Set(), derived: new Map() };
    collectStatementScope(node, scope, ctes);
    const tables = new Set();
    for (const table of scope.tables) {
        if (table === DERIVED) continue;
        for (const real of (ctes.has(table) ? derived.get(table) || [] : [table])) tables.add(real);
    }
    return [...tables];
}

// What a write through this SELECT can reach: the tables of its FROM, not those of its
// subqueries, and the one each column of its list comes from.
function writableTables(select, scope, ctes) {
    const query = findFirstRule(select, TSqlParser.RULE_query_specification);
    const from = query && firstCtx(query.table_sources ? query.table_sources() : null);
    const sources = new Map();
    const collect = item => {
        const nested = item.table_source_item ? item.table_source_item() : [];
        if (nested && nested.length > 0) { nested.forEach(collect); return; }
        const fon = firstCtx(item.full_object_name ? item.full_object_name() : null);
        const aliasCtx = firstCtx(item.as_table_alias ? item.as_table_alias() : null);
        const aliasNode = aliasCtx ? findFirstRule(aliasCtx, TSqlParser.RULE_table_alias) : null;
        const alias = aliasNode ? aliasName(aliasNode) : null;
        const table = fon ? cleanTableKey(fon.getText()) : null;
        // A CTE of the statement, or a derived table: what can be written behind it.
        const inner = firstCtx(item.derived_table ? item.derived_table() : null) || firstCtx(item.subquery ? item.subquery() : null);
        const innerSelect = inner ? findFirstRule(inner, TSqlParser.RULE_select_statement) : null;
        const behind = table && ctes.has(table) ? scope.writable.get(table) : innerSelect ? writableTables(innerSelect, scope, ctes) : null;
        if (behind) sources.set(alias || table, behind);
        else if (table) sources.set(alias || table, { tables: [table], columns: null });
    };
    for (const item of (from && from.table_source_item ? from.table_source_item() : [])) collect(item);
    const columns = new Map();
    for (const element of query ? findAllRule(firstCtx(query.select_list()), TSqlParser.RULE_expression_elem) : []) {
        const match = /^((?:[^.()+*/-]+\.)*)([^.()+*/-]+)$/.exec(cleanTableKey(firstCtx(element.expression()).getText()));
        if (!match) continue;
        const aliasNode = findFirstRule(element, TSqlParser.RULE_column_alias);
        const source = match[1] ? sources.get(match[1].slice(0, -1)) : sources.size === 1 ? [...sources.values()][0] : null;
        const table = source && (source.columns ? source.columns.get(match[2]) : source.tables[0]);
        if (table) columns.set(aliasNode ? cleanTableKey(aliasNode.getText()) : match[2], table);
    }
    return { tables: [...new Set([...sources.values()].flatMap(source => source.tables))], columns };
}

// Collects the alias -> base tables mapping of the derived tables (subqueries)
// and CTEs of a statement: a source that has no name of its own is shown
// through the tables it selects from.
function collectDerivedSources(node, scope, ctes) {
    if (!node || node.symbol !== undefined) return;

    if (node.ruleIndex === TSqlParser.RULE_table_source_item) {
        const nested = node.table_source_item ? node.table_source_item() : [];
        if (!nested || nested.length === 0) {
            const aliasCtx = firstCtx(node.as_table_alias ? node.as_table_alias() : null);
            const aliasNode = aliasCtx ? findFirstRule(aliasCtx, TSqlParser.RULE_table_alias) : null;
            const alias = aliasNode ? aliasName(aliasNode) : null;
            const inner = firstCtx(node.derived_table ? node.derived_table() : null)
                || firstCtx(node.subquery ? node.subquery() : null);
            // UPDATE f ... FROM dbo.fn(1) f: a write through an inline function.
            const call = firstCtx(node.function_call ? node.function_call() : null);
            const called = call && firstCtx(call.func_proc_name_server_database_schema ? call.func_proc_name_server_database_schema() : null);
            if (alias && called && scope.writable) scope.writable.set(alias, { tables: [cleanTableKey(called.getText())], columns: new Map() });
            if (alias && inner) {
                const innerSelect = findFirstRule(inner, TSqlParser.RULE_select_statement);
                if (innerSelect) {
                    if (scope.writable) scope.writable.set(alias, writableTables(innerSelect, scope, ctes));
                    const tables = statementTables(innerSelect, ctes, scope.derived);
                    if (tables.length) scope.derived.set(alias, tables);
                }
            }
        }
    } else if (node.ruleIndex === TSqlParser.RULE_common_table_expression) {
        const idNode = findFirstRule(node, TSqlParser.RULE_id);
        const name = idNode ? cleanTableKey(idNode.getText()) : null;
        const innerSelect = findFirstRule(node, TSqlParser.RULE_select_statement);
        if (name && innerSelect) {
            if (scope.writable) scope.writable.set(name, writableTables(innerSelect, scope, ctes));
            const tables = statementTables(innerSelect, ctes, scope.derived);
            if (tables.length) scope.derived.set(name, tables);
        }
    }

    const count = node.getChildCount();
    for (let i = 0; i < count; i++) collectDerivedSources(node.getChild(i), scope, ctes);
}

module.exports = {
    userFunction,
    extractFromFullObjectName,
    extractFromDdlObject,
    cleanTableKey,
    aliasName,
    firstCtx,
    findFirstRule,
    findAllRule,
    collectTableAliases,
    collectAliasesFromItem,
    DERIVED,
    collectStatementScope,
    statementTables,
    collectDerivedSources
};
