'use strict';

const { bracketIdentifier, escapeLiteral } = require('./sqlIdentifier');
const { columnDefinition, keyClause, indexCreate, checkClause, foreignKeyClause } = require('./migrationScript');

// === CREATE TABLE, for the "Script" button ===
// buildTableScript(table) writes the statements that make a table again, from the model of
// schemaCatalog.readTableModel: the same clauses as the scripts of Compare, without their
// guards, since this one is read and changed by hand. What it does not write is said at the top.

const SPECIAL = {
    temporalTables: 'the table is system-versioned (or the history of one): the period and SYSTEM_VERSIONING are not in this script',
    memoryOptimizedTables: 'the table is memory-optimized: MEMORY_OPTIMIZED and its hash indexes are not in this script',
    graphTables: 'the table is a node or an edge of a graph: AS NODE / AS EDGE is not in this script',
    fileTables: 'the table is a FileTable: AS FILETABLE is not in this script'
};

function leftOut(table) {
    const names = list => list.map(name => bracketIdentifier(name)).join(', ');
    const { special = [], otherIndexes = [], triggers = [], masked = [], partitioned = false, descriptions = 0 } = table.extra || {};
    return [
        ...special.map(kind => SPECIAL[kind] || kind),
        partitioned && 'the table is partitioned: its partition scheme is not in this script',
        otherIndexes.length > 0 && `indexes of another kind (columnstore, XML, spatial, full-text): ${names(otherIndexes)}`,
        triggers.length > 0 && `triggers: ${names(triggers)}`,
        masked.length > 0 && `the mask of the columns ${names(masked)}`,
        descriptions > 0 && `${descriptions} description${descriptions === 1 ? '' : 's'}`
    ].filter(Boolean);
}

function buildTableScript(table) {
    const target = `${bracketIdentifier(table.schema)}.${bracketIdentifier(table.name)}`;
    const lines = table.columns.map(c => `    ${columnDefinition(c)}`);
    if (table.primaryKey) lines.push(`    ${keyClause(table.primaryKey, 'PRIMARY KEY')}`);
    for (const unique of table.uniques) lines.push(`    ${keyClause(unique, 'UNIQUE')}`);

    const statements = [`CREATE TABLE ${target} (\n${lines.join(',\n')}\n);`];
    // The clustered index first: the others would be built twice.
    for (const ix of [...table.indexes].sort((a, b) => Number(b.clustered) - Number(a.clustered))) {
        statements.push(indexCreate(target, ix));
        if (ix.disabled) statements.push(`ALTER INDEX ${bracketIdentifier(ix.name)} ON ${target} DISABLE;`);
    }
    // A constraint that is disabled and has no name of its own cannot be named here: it is said instead.
    const constraint = (item, clause) => {
        statements.push(`ALTER TABLE ${target} ${clause(item)};`);
        if (!item.disabled) return;
        statements.push(item.systemNamed
            ? `-- The constraint above is disabled in the database; the server chooses its name (it was ${bracketIdentifier(item.name)}).`
            : `ALTER TABLE ${target} NOCHECK CONSTRAINT ${bracketIdentifier(item.name)};`);
    };
    for (const check of table.checks) constraint(check, checkClause);
    for (const fk of table.foreignKeys) constraint(fk, foreignKeyClause);
    // The defaults and the rules of the old days (CREATE DEFAULT, CREATE RULE), bound to a column.
    for (const bound of (table.extra && table.extra.bound) || []) {
        statements.push(`EXEC sys.${bound.kind === 'rule' ? 'sp_bindrule' : 'sp_bindefault'} N'${escapeLiteral(bound.object)}', N'${escapeLiteral(`${target}.${bracketIdentifier(bound.column)}`)}';`);
    }

    const notes = leftOut(table);
    const header = notes.length ? `-- Not in this script:\n${notes.map(note => `--   - ${note}`).join('\n')}\n` : '';
    return header + statements.join('\nGO\n\n');
}

module.exports = { buildTableScript };
