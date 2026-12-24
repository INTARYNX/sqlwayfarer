'use strict';

// === Data compare: which tables, with what key, and in what order ===
//
// planDataTables(reference, current) looks at the two schema models already
// read by schemaCatalog.readSchemaModel() and says, for every table that
// exists on both sides, the key its rows are matched by and the columns
// whose value is actually compared - pure, no connection, like diffModels()
// in schemaDiff.js. compareTableData() (next commit) does the actual
// reading, row by row, for one table that came out of this plan.

const { underlyingType } = require('./schemaDiff');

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
// comparison - said, never silently dropped. Both sides count: the rows are read
// from the two of them, and written to the reference.
function excludeReason(sides, { isKey, types, masked }) {
    if (sides.some(column => !column)) return 'Not on both sides of the comparison.';
    if (sides.some(column => column.computed)) return 'Computed column: a view of other columns, not data of its own.';
    if (sides.some(column => column.identity) && !isKey) return 'Identity column outside the key: a new value is assigned by the server.';
    if (masked) return 'Masked: this account only sees the mask (it needs UNMASK), not what the column holds.';
    const excluded = types.map(baseTypeName).find(type => EXCLUDED_TYPES.has(type) || type.startsWith('['));
    return excluded ? `Type ${excluded} is not compared.` : null;
}

// The keys that stand in the way of any order: a table that points to itself, or to one that comes
// after it because they point to each other. They are left out while the rows are written.
function lateForeignKeys(table, position) {
    const own = position.get(lower(fullName(table)));
    return (table.foreignKeys || []).filter(fk => {
        const target = position.get(lower(`${fk.refSchema}.${fk.refTable}`));
        return target !== undefined && target >= own && !fk.disabled;
    }).map(fk => ({ name: fk.name, untrusted: !!fk.untrusted }));
}

function planTable(refTable, curTable, { reference, current, position, triggers }) {
    const notComparable = reason => ({ notComparable: { schema: curTable.schema, name: curTable.name, reason } });
    const tableKey = keyOf(curTable);
    if (!tableKey) return notComparable('No primary key, and no unique key whose columns are all NOT NULL.');

    const refColumns = new Map(refTable.columns.map(c => [lower(c.name), c]));
    const keyNames = new Set(tableKey.columns.map(c => lower(c.name)));
    const isMasked = (model, table, column) => !!(model.maskedColumns && model.maskedColumns.has(lower(`${fullName(table)}.${column.name}`)));
    const compared = [];
    const excludedColumns = [];
    for (const column of curTable.columns) {
        const other = refColumns.get(lower(column.name));
        const reason = excludeReason([column, other], {
            isKey: keyNames.has(lower(column.name)),
            types: other ? [underlyingType(column.type, current), underlyingType(other.type, reference)] : [],
            masked: isMasked(current, curTable, column) || isMasked(reference, refTable, column)
        });
        if (reason) excludedColumns.push({ name: column.name, reason });
        else compared.push({ name: column.name, column, other });
    }
    for (const column of refTable.columns) {
        if (!curTable.columns.some(c => lower(c.name) === lower(column.name))) excludedColumns.push({ name: column.name, reason: 'Not on both sides of the comparison.' });
    }
    const lostKey = excludedColumns.find(c => keyNames.has(lower(c.name)));
    if (lostKey) return notComparable(`Its key column ${lostKey.name} cannot be read on both sides. ${lostKey.reason}`);
    const byName = value => Object.fromEntries(compared.map(c => [c.name, value(c)]));

    return {
        comparable: {
            schema: curTable.schema, name: curTable.name,
            // The names as the columns spell them: a key may be written in another case.
            key: tableKey.columns.map(k => compared.find(c => lower(c.name) === lower(k.name)).name),
            columns: compared.map(c => c.name), excludedColumns,
            columnTypes: byName(c => underlyingType(c.column.type, current)),
            // The script writes to the reference: its types and its collations are the ones that decide
            // there which row a key names, and which columns are given by the server.
            referenceTypes: byName(c => underlyingType(c.other.type, reference)),
            referenceCollations: byName(c => c.other.collation || reference.collation || ''),
            identityColumn: (compared.find(c => c.other.identity) || {}).name || null,
            lateForeignKeys: lateForeignKeys(refTable, position),
            triggers: triggers.get(lower(fullName(refTable))) || []
        }
    };
}

// The triggers of the reference that fire when the script writes: name by table.
function enabledTriggers(model) {
    const byTable = new Map();
    for (const module of Object.values(model.modules || {})) {
        if (module.type !== 'trigger' || module.disabled || !module.parent) continue;
        const key = lower(module.parent);
        if (!byTable.has(key)) byTable.set(key, []);
        byTable.get(key).push(module.name);
    }
    return byTable;
}

function planDataTables(reference, current) {
    const refByKey = new Map(Object.values(reference.tables).map(t => [lower(fullName(t)), t]));
    const curByKey = new Map(Object.values(current.tables).map(t => [lower(fullName(t)), t]));

    const onlyInReference = [...refByKey.keys()].filter(key => !curByKey.has(key)).map(key => fullName(refByKey.get(key))).sort();
    const onlyInCurrent = [...curByKey.keys()].filter(key => !refByKey.has(key)).map(key => fullName(curByKey.get(key))).sort();

    // The order is the one of the reference, where the rows are written.
    const inOrder = orderByForeignKey([...refByKey.values()].filter(t => curByKey.has(lower(fullName(t)))));
    const common = inOrder.map(t => curByKey.get(lower(fullName(t))));
    const context = { reference, current, position: new Map(inOrder.map((t, i) => [lower(fullName(t)), i])), triggers: enabledTriggers(reference) };
    const comparable = [];
    const notComparable = [];
    for (const curTable of common) {
        const { comparable: ok, notComparable: bad } = planTable(refByKey.get(lower(fullName(curTable))), curTable, context);
        if (ok) comparable.push(ok);
        else notComparable.push(bad);
    }
    // The tables the schema model leaves out are named too: they are not a table without a difference.
    const named = new Set();
    for (const special of [...(reference.specialTables || []), ...(current.specialTables || [])]) {
        if (named.has(lower(fullName(special)))) continue;
        named.add(lower(fullName(special)));
        const kind = String(special.kind).replace(/([A-Z])/g, ' $1').toLowerCase().replace(/s$/, '');
        notComparable.push({ schema: special.schema, name: special.name, reason: `Its rows are not compared: ${kind}.` });
    }
    notComparable.sort((a, b) => fullName(a).localeCompare(fullName(b)));

    return { comparable, notComparable, onlyInReference, onlyInCurrent };
}

// The first SQL Server with FOR JSON, which the row-hash query needs: 2016 RTM.
function supportsDataCompare(version) {
    const [major, , build] = String(version || '').split('.').map(n => parseInt(n, 10));
    return major > 13 || (major === 13 && (build || 0) >= 1601);
}

// The columns of a row that changed. What JavaScript would round is the exact text of the
// server on both sides (exactText()), so two values that look the same are the same.
function changedColumnsOf(table, before, after) {
    return table.columns.filter(c => !isEqualValue(before[c], after[c]));
}

// The masked columns this account does not see the content of, as "schema.table.column": comparing
// them would only compare the masks. Before SQL Server 2016 there is none; before 2022 the
// permission is the one of the database, since then a table can have its own.
async function hiddenMaskedColumns(connectionManager, database) {
    try {
        const { recordset } = await connectionManager.executeQueryInDatabase(database, `
            SELECT s.name AS schema_name, o.name AS object_name, m.name AS column_name
            FROM sys.masked_columns m
            JOIN sys.objects o ON o.object_id = m.object_id
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            WHERE m.is_masked = 1
              AND ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'UNMASK'), 0) = 0
              AND ISNULL(HAS_PERMS_BY_NAME(QUOTENAME(s.name) + '.' + QUOTENAME(o.name), 'OBJECT', 'UNMASK'), 0) = 0
        `);
        return new Set((recordset || []).map(r => lower(`${r.schema_name}.${r.object_name}.${r.column_name}`)));
    } catch {
        return new Set();
    }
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

// The text of a value, exact: a CONVERT without a style drops the seconds of a datetime, the digits
// of a float after the sixth and the last two of a money, and reads a binary as letters.
// Returns null for a type whose plain CONVERT is already exact.
function styledText(column, sqlType) {
    const text = (size, style) => `CONVERT(nvarchar(${size}), ${column}, ${style})`;
    switch (baseTypeName(sqlType)) {
        case 'date': case 'time': case 'datetime': case 'datetime2': case 'smalldatetime': case 'datetimeoffset': return text(60, 121);
        case 'money': case 'smallmoney': return text(60, 2);
        case 'float': case 'real': return text(60, 3);
        case 'binary': case 'varbinary': return text('max', 1);
        case 'image': return `CONVERT(nvarchar(max), CONVERT(varbinary(max), ${column}), 1)`;
        case 'decimal': case 'numeric': return `CONVERT(nvarchar(60), ${column})`;
        default: return null;
    }
}

// The values of a row the hash is made of: every column but the key. Two values that are not the same
// to the letter are a difference, whatever the collation says of their case: the data differs.
function hashExpression(table) {
    const nonKey = table.columns.filter(c => !table.key.includes(c));
    return nonKey.map(c => `${styledText(`t.${q(c)}`, (table.columnTypes || {})[c] || '') || `CONVERT(nvarchar(max), t.${q(c)})`} AS ${q(c)}`).join(', ');
}

// What is read of a column: the value itself, or its exact text when JavaScript would
// round it (a decimal of more than 15 digits, a datetime2(7), the offset of a datetimeoffset).
// A float and a binary come exact from the driver.
const ROUNDED_TYPES = new Set(['decimal', 'numeric', 'money', 'smallmoney', 'date', 'time', 'datetime', 'datetime2', 'smalldatetime', 'datetimeoffset']);
function readExpression(table, name) {
    const type = (table.columnTypes || {})[name] || '';
    return ROUNDED_TYPES.has(baseTypeName(type)) ? `${styledText(`t.${q(name)}`, type)} AS ${q(name)}` : `t.${q(name)}`;
}

async function hashRows(conn, database, table) {
    // A table that is nothing but its key (a link between two others) has no more to compare.
    const values = hashExpression(table);
    const hash = values ? `HASHBYTES('SHA2_256', CAST((SELECT ${values} FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES) AS NVARCHAR(MAX)))` : 'CAST(NULL AS varbinary(32))';
    const sql = `USE ${q(database)};\n`
        + `SELECT TOP (${MAX_HASH_ROWS_PER_TABLE + 1}) ${table.key.map(c => readExpression(table, c)).join(', ')}, `
        + `${hash} AS [__hash]\n`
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

// A value of a key, as the server compares it in its own column: an nvarchar literal against a varchar
// column would be compared as nvarchar, for which "ss" and "ß" can be the same when they are two keys.
// It is also what lets the server seek in the index.
function keyLiteral(value, sqlType, collation) {
    const literal = sqlLiteral(value, sqlType);
    if (!/^(?:var)?char\b/i.test(String(sqlType || '')) || literal === 'NULL') return literal;
    return `CAST(${literal}${/^\w+$/.test(collation || '') ? ` COLLATE ${collation}` : ''} AS ${sqlType})`;
}

// The predicate that finds exactly the given keys - IN(...) for a single
// column, OR'd tuples for a composite one. keys: an array of key-value
// arrays, in table.key order. types and collations: those of the side it is for.
function keyPredicate(table, keys, { types = table.columnTypes, collations = {}, alias = '' } = {}) {
    const literal = (col, value) => keyLiteral(value, (types || {})[col], (collations || {})[col]);
    if (table.key.length === 1) {
        const [col] = table.key;
        return `${alias}${q(col)} IN (${keys.map(k => literal(col, k[0])).join(', ')})`;
    }
    return keys.map(k => `(${table.key.map((col, i) => `${alias}${q(col)} = ${literal(col, k[i])}`).join(' AND ')})`).join(' OR ');
}

async function fetchRows(conn, database, table, keys, side) {
    const rows = new Map();
    const selectList = table.columns.map(c => readExpression(table, c)).join(', ');
    for (let i = 0; i < keys.length; i += FETCH_CHUNK) {
        const chunk = keys.slice(i, i + FETCH_CHUNK);
        const sql = `USE ${q(database)};\nSELECT ${selectList} FROM ${q(table.schema)}.${q(table.name)} AS t WHERE ${keyPredicate(table, chunk, { ...side, alias: 't.' })};`;
        const { recordsets } = await conn.createRequest().batch(sql);
        for (const row of recordsets[0]) rows.set(keyString(table.key.map(c => row[c])), row);
    }
    return rows;
}

// Two text keys can be written differently and be one key for the server: another case, spaces at the
// end, "ß" and "ss". Taken for one row added and another removed, the script would update the row then
// delete it. The server says which are the same, in the collation of the reference, where the
// script runs. Returns [{ key, was }].
const isTextType = type => /^n?(?:var)?char\b/i.test(String(type || ''));
async function sameKeys(conn, table, added, removed) {
    const types = table.referenceTypes || table.columnTypes || {};
    if (added.length === 0 || removed.length === 0 || !table.key.some(c => isTextType(types[c]))) return [];
    const json = keys => JSON.stringify(keys.map(key => key.map(v => (Buffer.isBuffer(v) ? v.toString('hex') : String(v)))));
    const literal = text => `N'${text.replace(/'/g, "''")}'`;
    const side = name => `(SELECT CONVERT(int, k.[key]) AS i, ${table.key.map((c, i) => {
        const value = `JSON_VALUE(k.value, '$[${i}]')`;
        const collation = (table.referenceCollations || {})[c];
        return `${isTextType(types[c])
            ? `CAST(${value}${/^\w+$/.test(collation || '') ? ` COLLATE ${collation}` : ''} AS ${types[c]})`
            : `${value} COLLATE Latin1_General_BIN2`} AS c${i}`;
    }).join(', ')} FROM OPENJSON(${name}) k)`;
    // tempdb has the compatibility level of the server: OPENJSON is not known under 130.
    const { recordsets } = await conn.createRequest().batch('USE [tempdb];\n'
        + `DECLARE @added nvarchar(max) = ${literal(json(added))}, @removed nvarchar(max) = ${literal(json(removed))};\n`
        + `SELECT a.i AS added, r.i AS removed FROM ${side('@added')} a JOIN ${side('@removed')} r ON ${table.key.map((c, i) => `a.c${i} = r.c${i}`).join(' AND ')} ORDER BY a.i, r.i;`);
    const taken = { added: new Set(), removed: new Set() };
    const pairs = [];
    for (const row of recordsets[0] || []) {
        // One row of a side goes with one of the other: a second one is a row of its own.
        if (taken.added.has(row.added) || taken.removed.has(row.removed)) continue;
        taken.added.add(row.added);
        taken.removed.add(row.removed);
        pairs.push({ key: added[row.added], was: removed[row.removed] });
    }
    return pairs;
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

        let added = [];
        const modified = []; // { key, was }: the key on each side
        for (const [key, cur] of curHashes) {
            const ref = refHashes.get(key);
            if (!ref) added.push(cur.key);
            else if (ref.hash !== cur.hash) modified.push({ key: cur.key, was: ref.key });
        }
        let removed = [...refHashes.keys()].filter(key => !curHashes.has(key)).map(key => refHashes.get(key).key);

        const renamed = await sameKeys(conn, table, added, removed);
        if (renamed.length > 0) {
            const now = new Set(renamed.map(pair => pair.key));
            const was = new Set(renamed.map(pair => pair.was));
            added = added.filter(key => !now.has(key));
            removed = removed.filter(key => !was.has(key));
            modified.push(...renamed);
        }

        const counts = { added: added.length, modified: modified.length, removed: removed.length, same: curHashes.size - added.length - modified.length };
        const truncated = (added.length + modified.length + removed.length) > MAX_DIFF_ROWS_PER_TABLE;
        const capped = capAt({ added, modified, removed }, MAX_DIFF_ROWS_PER_TABLE);

        const afterRows = await fetchRows(conn, database, table, [...capped.added, ...capped.modified.map(m => m.key)]);
        const beforeRows = await fetchRows(conn, reference, table, [...capped.removed, ...capped.modified.map(m => m.was)],
            { types: table.referenceTypes, collations: table.referenceCollations });

        return {
            schema: table.schema, name: table.name, counts, truncated,
            added: capped.added.map(key => afterRows.get(keyString(key))).filter(Boolean),
            removed: capped.removed.map(key => beforeRows.get(keyString(key))).filter(Boolean),
            modified: capped.modified.map(({ key, was }) => {
                const before = beforeRows.get(keyString(was));
                const after = afterRows.get(keyString(key));
                return before && after ? { key, before, after, changedColumns: changedColumnsOf(table, before, after) } : null;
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

module.exports = { planDataTables, isTextType, supportsDataCompare, compareTableData, rowCountEstimates, hiddenMaskedColumns, keyOf, baseTypeName, keyPredicate, keyLiteral, hashExpression, changedColumnsOf, MAX_HASH_ROWS_PER_TABLE };
