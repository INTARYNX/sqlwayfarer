'use strict';

// === Data compare: which tables, with what key, and in what order ===
//
// planDataTables(reference, current) looks at the two schema models already
// read by schemaCatalog.readSchemaModel() and says, for every table that
// exists on both sides, the key its rows are matched by and the columns
// whose value is actually compared - pure, no connection, like diffModels()
// in schemaDiff.js. compareTableData() (next commit) does the actual
// reading, row by row, for one table that came out of this plan.

const lower = text => String(text).toLowerCase();
const fullName = t => `${t.schema}.${t.name}`;

// Types a row is never meaningfully compared on: always changing
// (rowversion/timestamp), or not writable back as a plain literal (spatial,
// XML, sql_variant, CLR). Computed columns are a view of other columns, not
// data of their own.
const EXCLUDED_TYPES = new Set(['timestamp', 'rowversion', 'xml', 'geometry', 'geography', 'hierarchyid', 'sql_variant']);

function baseTypeName(type) {
    const match = /^[a-z_]+/i.exec(String(type).trim());
    return (match ? match[0] : String(type)).toLowerCase();
}

// The primary key if there is one, else the first unique constraint whose
// columns are all NOT NULL (a nullable unique column can hold several NULLs,
// so it cannot tell rows apart on its own).
function keyOf(table) {
    if (table.primaryKey) return table.primaryKey;
    return table.uniques.find(unique => unique.columns.every(keyColumn => {
        const column = table.columns.find(c => lower(c.name) === lower(keyColumn.name));
        return column && !column.nullable;
    })) || null;
}

// Tables in an order where a table another one points to with a foreign key
// comes first, so writing rows in this order (and deleting in the reverse)
// never trips a constraint. A cycle breaks arbitrarily, in the order the
// tables came - same shape as orderModules() in migrationScript.js.
function orderByForeignKey(tables) {
    const indexOf = new Map(tables.map((t, i) => [lower(fullName(t)), i]));
    const waitingFor = tables.map((table, i) => {
        const found = new Set();
        for (const fk of table.foreignKeys || []) {
            const j = indexOf.get(lower(`${fk.refSchema}.${fk.refTable}`));
            if (j !== undefined && j !== i) found.add(j);
        }
        return found;
    });
    const dependents = tables.map(() => []);
    waitingFor.forEach((set, i) => set.forEach(j => dependents[j].push(i)));
    const missing = waitingFor.map(set => set.size);

    const ordered = [];
    const queued = new Array(tables.length).fill(false);
    const queue = [];
    const push = i => { queued[i] = true; queue.push(i); };
    missing.forEach((count, i) => { if (count === 0) push(i); });
    for (let head = 0; ordered.length < tables.length;) {
        if (head >= queue.length) push(queued.indexOf(false));
        const i = queue[head++];
        ordered.push(tables[i]);
        for (const dependent of dependents[i]) {
            if (!queued[dependent] && --missing[dependent] === 0) push(dependent);
        }
    }
    return ordered;
}

// Why a column of a table that is otherwise comparable is left out of the
// comparison - said, never silently dropped.
function excludeReason(column, { onOtherSide, isKey }) {
    if (!onOtherSide) return 'Not on both sides of the comparison.';
    if (column.computed) return 'Computed column: a view of other columns, not data of its own.';
    if (column.identity && !isKey) return 'Identity column outside the key: a new value is assigned by the server.';
    const type = baseTypeName(column.type);
    if (EXCLUDED_TYPES.has(type)) return `Type ${type} is not compared.`;
    return null;
}

function planTable(refTable, curTable, { curCollation = '' } = {}) {
    const tableKey = keyOf(curTable);
    if (!tableKey) return { notComparable: { schema: curTable.schema, name: curTable.name, reason: 'No primary key, and no unique key whose columns are all NOT NULL.' } };

    const refColumns = new Map(refTable.columns.map(c => [lower(c.name), c]));
    const keyNames = new Set(tableKey.columns.map(c => lower(c.name)));
    const columns = [];
    const excludedColumns = [];
    for (const column of curTable.columns) {
        const isKey = keyNames.has(lower(column.name));
        const reason = excludeReason(column, { onOtherSide: refColumns.has(lower(column.name)), isKey });
        if (reason) excludedColumns.push({ name: column.name, reason });
        else columns.push(column.name);
    }
    for (const column of refTable.columns) {
        if (!curTable.columns.some(c => lower(c.name) === lower(column.name))) excludedColumns.push({ name: column.name, reason: 'Not on both sides of the comparison.' });
    }
    if (columns.length <= keyNames.size) return { notComparable: { schema: curTable.schema, name: curTable.name, reason: 'No column besides the key can be compared.' } };

    return {
        comparable: {
            schema: curTable.schema, name: curTable.name,
            key: tableKey.columns.map(c => c.name),
            columns, excludedColumns,
            columnTypes: Object.fromEntries(columns.map(name => [name, curTable.columns.find(c => c.name === name).type])),
            // The collation of each column - the one of the database when the
            // column does not name its own: it decides whether two values
            // that differ only by their case are the same value.
            columnCollations: Object.fromEntries(columns.map(name => {
                const column = curTable.columns.find(c => c.name === name);
                return [name, (column && column.collation) || curCollation || ''];
            })),
            identityColumn: (curTable.columns.find(c => c.identity && columns.includes(c.name)) || {}).name || null
        }
    };
}

function planDataTables(reference, current) {
    const refByKey = new Map(Object.values(reference.tables).map(t => [lower(fullName(t)), t]));
    const curByKey = new Map(Object.values(current.tables).map(t => [lower(fullName(t)), t]));

    const onlyInReference = [...refByKey.keys()].filter(key => !curByKey.has(key)).map(key => fullName(refByKey.get(key))).sort();
    const onlyInCurrent = [...curByKey.keys()].filter(key => !refByKey.has(key)).map(key => fullName(curByKey.get(key))).sort();

    const common = orderByForeignKey([...curByKey.values()].filter(t => refByKey.has(lower(fullName(t)))));
    const comparable = [];
    const notComparable = [];
    for (const curTable of common) {
        // The collation of the current side decides how two values are
        // compared: it is the one the values are read with.
        const { comparable: ok, notComparable: bad } = planTable(refByKey.get(lower(fullName(curTable))), curTable, {
            curCollation: current.collation || ''
        });
        if (ok) comparable.push(ok);
        else notComparable.push(bad);
    }
    notComparable.sort((a, b) => fullName(a).localeCompare(fullName(b)));

    return { comparable, notComparable, onlyInReference, onlyInCurrent };
}

// The first SQL Server with FOR JSON, which the row-hash query needs: 2016 RTM.
function supportsDataCompare(version) {
    const [major, , build] = String(version || '').split('.').map(n => parseInt(n, 10));
    return major > 13 || (major === 13 && (build || 0) >= 1601);
}

// The columns of a row that changed: the values differ, or they only
// differ in the precision that did not survive the trip to JavaScript.
function changedColumnsOf(table, before, after) {
    return table.columns.filter(c => {
        if (!isEqualValue(before.row[c], after.row[c])) return true;
        const b = before.exact[c];
        const a = after.exact[c];
        return b !== undefined && a !== undefined && String(b) !== String(a);
    });
}

// === Reading the rows of one table, on both sides ===
//
// compareTableData() does the hashing pass (one row per table on each side:
// its key and a hash of its other columns, from FOR JSON so no type needs
// its own handling) then, only for the keys that differ, a second pass that
// reads the full row. A table with a huge number of differences is capped
// (MAX_DIFF_ROWS_PER_TABLE): the counts stay exact, the rows fetched do not.

const { bracketIdentifier } = require('./sqlIdentifier');
const { sqlLiteral } = require('./sqlLiteral');

const FETCH_CHUNK = 500;
const MAX_DIFF_ROWS_PER_TABLE = 5000;
// A table bigger than this is not read row by row: every row would come
// into the extension host, and a table of millions of rows would freeze it.
// The comparison says the table was not compared, instead of pretending
// there is no difference.
const MAX_HASH_ROWS_PER_TABLE = 200000;
const q = bracketIdentifier;
const keyString = values => JSON.stringify(values);

function isEqualValue(a, b) {
    if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
    if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return a.equals(b);
    return a === b;
}

// A collation name says whether it is case-insensitive:
// SQL_Latin1_General_CP1_CI_AS is, SQL_Latin1_General_CP1_CS_AS is not.
const isCaseInsensitive = collation => /_ci[_\s]/i.test(String(collation || ''));

// The values of a row the hash is made of: every column but the key. A
// case-insensitive collation says two values that differ only by their case
// are the same value: the hash must say so too, or the row is reported as
// changed for nothing.
function hashExpression(table) {
    const nonKey = table.columns.filter(c => !table.key.includes(c));
    return nonKey.map(c => {
        const text = `CONVERT(nvarchar(max), t.${q(c)})`;
        const value = isCaseInsensitive((table.columnCollations || {})[c]) ? `LOWER(${text})` : text;
        return `${value} AS ${q(c)}`;
    }).join(', ');
}

async function hashRows(conn, database, table) {
    const sql = `USE ${q(database)};\n`
        + `SELECT TOP (${MAX_HASH_ROWS_PER_TABLE + 1}) ${table.key.map(c => q(c)).join(', ')}, `
        + `HASHBYTES('SHA2_256', CAST((SELECT ${hashExpression(table)} FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES) AS NVARCHAR(MAX))) AS [__hash]\n`
        + `FROM ${q(table.schema)}.${q(table.name)} AS t;`;
    const { recordsets } = await conn.createRequest().batch(sql);
    const rows = recordsets[0] || [];
    // One row more than the cap means there are more: the table is not read.
    if (rows.length > MAX_HASH_ROWS_PER_TABLE) return { hashes: null, tooBig: true };
    const hashes = new Map();
    for (const row of rows) {
        const key = table.key.map(c => row[c]);
        hashes.set(keyString(key), { key, hash: row.__hash ? row.__hash.toString('hex') : '' });
    }
    return { hashes, tooBig: false };
}

// The predicate that finds exactly the given keys - IN(...) for a single
// column, OR'd tuples for a composite one. keys: an array of key-value
// arrays, in table.key order.
function keyPredicate(table, keys) {
    if (table.key.length === 1) {
        const [col] = table.key;
        return `${q(col)} IN (${keys.map(k => sqlLiteral(k[0], table.columnTypes[col])).join(', ')})`;
    }
    return keys.map(k => `(${table.key.map((col, i) => `${q(col)} = ${sqlLiteral(k[i], table.columnTypes[col])}`).join(' AND ')})`).join(' OR ');
}

// The types whose value does not survive the trip to JavaScript: a decimal
// of more than 15 digits comes back as a number and a datetime2(7) as a Date
// of milliseconds - two rows that differ only there would look the same.
// Those columns are read a second time, as their exact text.
const EXACT_TYPES = /^(?:decimal|numeric|datetime2?|datetimeoffset|time)\b/i;
// The prefix of the extra column that carries the exact text of a value.
const EXACT_PREFIX = '__exact_';

async function fetchRows(conn, database, table, keys) {
    const rows = new Map();
    const exactColumns = table.columns.filter(c => EXACT_TYPES.test(String((table.columnTypes || {})[c] || '')));
    const selectList = [
        ...table.columns.map(q),
        ...exactColumns.map(c => `CONVERT(nvarchar(60), ${q(c)}) AS ${q(EXACT_PREFIX + c)}`)
    ].join(', ');
    for (let i = 0; i < keys.length; i += FETCH_CHUNK) {
        const chunk = keys.slice(i, i + FETCH_CHUNK);
        const sql = `USE ${q(database)};\nSELECT ${selectList} FROM ${q(table.schema)}.${q(table.name)} WHERE ${keyPredicate(table, chunk)};`;
        const { recordsets } = await conn.createRequest().batch(sql);
        for (const row of recordsets[0]) {
            const key = keyString(table.key.map(c => row[c]));
            // The exact values are kept apart: the row itself is what the
            // interface and the script show, and it must not carry them.
            const exact = {};
            const clean = { ...row };
            for (const c of exactColumns) {
                exact[c] = row[EXACT_PREFIX + c];
                delete clean[EXACT_PREFIX + c];
            }
            rows.set(key, { row: clean, exact });
        }
    }
    return rows;
}

// Keeps only the first `max` keys overall, counting added before modified
// before removed - what gets left out when a table has too many differences.
function capAt(buckets, max) {
    let remaining = max;
    const capped = {};
    for (const [name, keys] of Object.entries(buckets)) {
        capped[name] = keys.slice(0, remaining);
        remaining = Math.max(0, remaining - keys.length);
    }
    return capped;
}

async function compareTableData(connectionManager, { reference, database, table }) {
    const conn = await connectionManager.acquireConnection();
    try {
        const ref = await hashRows(conn, reference, table);
        const cur = await hashRows(conn, database, table);
        if (ref.tooBig || cur.tooBig) {
            return {
                schema: table.schema, name: table.name,
                counts: { added: 0, modified: 0, removed: 0, same: 0 },
                truncated: false, notCompared: true,
                reason: `More than ${MAX_HASH_ROWS_PER_TABLE.toLocaleString('en-US')} rows: the rows of this table are not compared.`,
                added: [], removed: [], modified: []
            };
        }
        const refHashes = ref.hashes;
        const curHashes = cur.hashes;

        const added = [];
        const modified = [];
        for (const [key, cur] of curHashes) {
            const ref = refHashes.get(key);
            if (!ref) added.push(cur.key);
            else if (ref.hash !== cur.hash) modified.push(cur.key);
        }
        const removed = [...refHashes.keys()].filter(key => !curHashes.has(key)).map(key => refHashes.get(key).key);

        const counts = { added: added.length, modified: modified.length, removed: removed.length, same: curHashes.size - added.length - modified.length };
        const truncated = (added.length + modified.length + removed.length) > MAX_DIFF_ROWS_PER_TABLE;
        const capped = capAt({ added, modified, removed }, MAX_DIFF_ROWS_PER_TABLE);

        const afterRows = await fetchRows(conn, database, table, [...capped.added, ...capped.modified]);
        const beforeRows = await fetchRows(conn, reference, table, [...capped.removed, ...capped.modified]);

        return {
            schema: table.schema, name: table.name, counts, truncated,
            added: capped.added.map(key => { const found = afterRows.get(keyString(key)); return found ? found.row : null; }).filter(Boolean),
            removed: capped.removed.map(key => { const found = beforeRows.get(keyString(key)); return found ? found.row : null; }).filter(Boolean),
            modified: capped.modified.map(key => {
                const before = beforeRows.get(keyString(key));
                const after = afterRows.get(keyString(key));
                if (!before || !after) return null;
                return { key, before: before.row, after: after.row, changedColumns: changedColumnsOf(table, before, after) };
            }).filter(Boolean)
        };
    } finally {
        try { await conn.createRequest().batch('USE [master];'); } catch { /* the connection is gone */ }
        conn.release();
    }
}

// A best-effort row count per table, from allocation metadata (same formulas
// as sp_spaceused - instant even on huge tables), the same spirit as
// DataDictionaryService.js. Needs VIEW DATABASE STATE; without it, the
// table picker still works, just without a size to show.
async function rowCountEstimates(connectionManager, database) {
    try {
        const { recordset } = await connectionManager.executeQueryInDatabase(database, `
            SELECT s.name AS schema_name, o.name AS object_name,
                   SUM(CASE WHEN ps.index_id IN (0, 1) THEN ps.row_count ELSE 0 END) AS row_count
            FROM sys.dm_db_partition_stats ps
            JOIN sys.objects o ON o.object_id = ps.object_id
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            WHERE o.type = 'U' AND o.is_ms_shipped = 0
            GROUP BY s.name, o.name
        `);
        return new Map(recordset.map(r => [`${r.schema_name}.${r.object_name}`, Number(r.row_count) || 0]));
    } catch {
        return new Map();
    }
}

module.exports = { planDataTables, supportsDataCompare, compareTableData, rowCountEstimates, keyOf, baseTypeName, keyPredicate, hashExpression, changedColumnsOf, MAX_HASH_ROWS_PER_TABLE };
