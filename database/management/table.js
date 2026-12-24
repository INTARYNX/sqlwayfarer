'use strict';

const { id, literal, text, required, integer, optionalInteger, choice, warning, buildCreateIndex, yes, requiredNames, lines, options, splitObjectName, qualifiedObject, qualified, databaseList } = require('./kit');

// The history table: in the schema of its table, unless the name says another one.
function historyName(raw, table) {
    const name = text(raw);
    if (!name) return qualified(table.schema, `${table.name}_History`);
    if (!name.replace(/\[(?:[^\]]|\]\])*\]/g, 'x').includes('.')) return qualified(table.schema, splitObjectName(name, 'History table').name);
    const parts = splitObjectName(name, 'History table');
    return qualified(parts.schema, parts.name);
}

// === The tables: compression, partitions, history, constraints, types ... ===

const objectId = name => `OBJECT_ID(${literal(qualifiedObject(name, 'Table name'))})`;
const TABLE_OF = alias => `OBJECT_SCHEMA_NAME(${alias}.object_id) + '.' + OBJECT_NAME(${alias}.object_id) AS table_name`;
const onlyTable = (name, column) => (text(name) ? ` AND ${column} = ${objectId(name)}` : '');

// What an index is rebuilt or moved with. `type` is the one of sys.indexes (0 is the heap).
const INDEXES_SQL = `SELECT i.index_id, i.name, i.type, i.type_desc, i.is_unique, i.is_primary_key, i.is_unique_constraint, i.has_filter, i.filter_definition, i.fill_factor, i.is_padded, i.ignore_dup_key,
       i.allow_row_locks, i.allow_page_locks, (SELECT MAX(p.data_compression_desc) FROM sys.partitions p WHERE p.object_id = i.object_id AND p.index_id = i.index_id) AS compression,
       (SELECT c.name, ic.key_ordinal, ic.is_descending_key, ic.is_included_column FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND (ic.key_ordinal > 0 OR ic.is_included_column = 1) ORDER BY ic.is_included_column, ic.key_ordinal, ic.index_column_id FOR JSON PATH) AS columns_json,
       (SELECT MIN(c.name) FROM sys.columns c WHERE c.object_id = i.object_id AND c.is_computed = 0) AS any_column
FROM sys.indexes i WHERE i.object_id = OBJECT_ID(@table) AND i.is_hypothetical = 0 ORDER BY i.index_id`;

async function indexesOf(reader, database, name) {
    return reader.rows(database, INDEXES_SQL, { table: qualifiedObject(name, 'Table name') });
}

function indexMeta(table, index) {
    const columns = JSON.parse(index.columns_json || '[]');
    return {
        ...index, schema: table.schema, table: table.name, is_primary_key: false, is_unique_constraint: false,
        keyColumns: columns.filter(column => !column.is_included_column).map(column => ({ name: column.name, descending: column.is_descending_key })),
        includedColumns: columns.filter(column => column.is_included_column).map(column => column.name)
    };
}

// DROP_EXISTING goes with the other options, the destination at the end.
function moveIndex(table, index, target) {
    if (index.type === 5 || index.type === 6) {
        const columns = index.type === 6 ? ` (${JSON.parse(index.columns_json || '[]').map(column => id(column.name)).join(', ')})` : '';
        return `CREATE ${index.type === 5 ? 'CLUSTERED' : 'NONCLUSTERED'} COLUMNSTORE INDEX ${id(index.name)} ON ${qualified(table.schema, table.name)}${columns}${index.has_filter ? `\nWHERE ${index.filter_definition}` : ''}\nWITH (DROP_EXISTING = ON)\nON ${target};`;
    }
    if (index.type !== 1 && index.type !== 2) return `-- ${index.name} (${index.type_desc}) follows the table: it is dropped and created again.`;
    const sql = buildCreateIndex({ indexMeta: indexMeta(table, index) }).replace(/;$/, '');
    return `${sql.includes('\nWITH (') ? sql.replace('\nWITH (', '\nWITH (DROP_EXISTING = ON, ') : `${sql}\nWITH (DROP_EXISTING = ON)`}\nON ${target};`;
}

const PARTITION_TYPES = ['date', 'datetime2(0)', 'datetime2(7)', 'datetime', 'datetimeoffset', 'smallint', 'int', 'bigint', 'uniqueidentifier', 'nvarchar(50)', 'varchar(50)'];
const TIME_UNITS = ['DAYS', 'WEEKS', 'MONTHS', 'YEARS'];

function retention(p) {
    const length = optionalInteger(p.length, 'Keep', 1, 1000000);
    return length === null ? null : `HISTORY_RETENTION_PERIOD = ${length} ${choice(p.unit, 'Unit', TIME_UNITS, 'MONTHS')}`;
}

function partitionNumbers(raw) {
    const list = requiredNames(raw, 'Partitions');
    if (!list.every(item => /^\d+(\s+TO\s+\d+)?$/i.test(item))) throw new Error('Partitions are numbers or ranges, for example 1, 3 TO 5.');
    return list.join(', ').toUpperCase();
}

const scripts = {
    T12: {
        scope: 'database',
        context: async (reader, database, p) => ({ indexes: await indexesOf(reader, database, p.tableName) }),
        build(p, _database, c) {
            const table = qualifiedObject(p.tableName, 'Table name');
            const wanted = text(p.indexName);
            const compression = choice(p.compression, 'Compression', ['PAGE', 'ROW', 'NONE', 'COLUMNSTORE', 'COLUMNSTORE_ARCHIVE'], 'PAGE');
            const columnstore = compression.startsWith('COLUMNSTORE');
            const partition = optionalInteger(p.partition, 'Partition', 1, 15000);
            const kinds = columnstore ? [5, 6] : [0, 1, 2];
            const indexes = (c.indexes || []).filter(index => kinds.includes(index.type) && (!wanted || index.name === wanted));
            const known = indexes.length ? indexes : (wanted ? [{ name: wanted, type: 2 }] : []);
            if (!known.length) throw new Error(columnstore ? 'The table has no columnstore index.' : 'The table has no index of rows to compress.');
            const set = [`DATA_COMPRESSION = ${compression}`];
            if (yes(p.online) && !columnstore) set.push('ONLINE = ON');
            const rebuild = `REBUILD${partition === null ? (columnstore ? '' : ' PARTITION = ALL') : ` PARTITION = ${partition}`} WITH (${set.join(', ')});`;
            return `-- Rebuilds what it compresses: the log and the free space must hold a copy of it.\n${known.map(index => (index.type === 0 ? `ALTER TABLE ${table} ${rebuild}` : `ALTER INDEX ${id(index.name)} ON ${table} ${rebuild}`)).join('\nGO\n')}`;
        }
    },
    T14: {
        scope: 'database',
        build(p) {
            const name = required(p.name, 'Name');
            const scheme = id(text(p.schemeName) || `${name}_scheme`);
            if (choice(p.mode, 'Action', ['CREATE', 'DROP'], 'CREATE') === 'DROP') return warning('no table may use the scheme any more.', `DROP PARTITION SCHEME ${scheme};\nDROP PARTITION FUNCTION ${id(name)};`);
            const bounds = requiredNames(p.boundaries, 'Boundaries').map(literal);
            return lines(
                `CREATE PARTITION FUNCTION ${id(name)} (${choice(p.dataType, 'Type of the column', PARTITION_TYPES, 'date')})\nAS RANGE ${choice(p.range, 'Boundary in the partition on its', ['RIGHT', 'LEFT'], 'RIGHT')} FOR VALUES (${bounds.join(', ')});`,
                'GO',
                `CREATE PARTITION SCHEME ${scheme}\nAS PARTITION ${id(name)} ALL TO (${id(text(p.fileGroup) || 'PRIMARY')});`,
                '-- Then "Move a table" puts a table on the scheme.'
            );
        }
    },
    T15: {
        scope: 'database',
        context: async (reader, database, p) => ({ schemes: (await reader.rows(database, 'SELECT s.name FROM sys.partition_schemes s JOIN sys.partition_functions f ON f.function_id = s.function_id WHERE f.name = @name ORDER BY s.name', { name: text(p.functionName) })).map(row => row.name) }),
        build(p, _database, c) {
            const name = id(required(p.functionName, 'Partition function'));
            const bound = literal(required(p.boundary, 'Boundary'));
            if (choice(p.mode, 'Action', ['SPLIT', 'MERGE'], 'SPLIT') === 'MERGE') return warning('moves the rows of the partition that disappears: empty it first (switch it out).', `ALTER PARTITION FUNCTION ${name}() MERGE RANGE (${bound});`);
            const group = id(text(p.fileGroup) || 'PRIMARY');
            return `-- Fast on an empty partition; the rows of the other ones are moved, and logged.\n${(c.schemes || []).map(scheme => `ALTER PARTITION SCHEME ${id(scheme)} NEXT USED ${group};\n`).join('')}ALTER PARTITION FUNCTION ${name}() SPLIT RANGE (${bound});`;
        }
    },
    T16: {
        scope: 'database',
        build(p) {
            const part = (number, label) => { const n = optionalInteger(number, label, 1, 15000); return n === null ? '' : ` PARTITION ${n}`; };
            const wait = optionalInteger(p.minutes, 'Wait at low priority', 0, 71582);
            return lines(
                '-- Same columns, same indexes, same filegroup, and the target must be empty. No row is moved.',
                `ALTER TABLE ${qualifiedObject(p.tableName, 'Table name')} SWITCH${part(p.partition, 'Partition')}`,
                `TO ${qualifiedObject(p.targetTable, 'Target table')}${part(p.targetPartition, 'Partition of the target')}${wait === null ? ';' : `\nWITH (WAIT_AT_LOW_PRIORITY (MAX_DURATION = ${wait} MINUTES, ABORT_AFTER_WAIT = SELF));`}`
            );
        }
    },
    T17: {
        scope: 'database',
        build: p => warning('deletes every row of these partitions.', `TRUNCATE TABLE ${qualifiedObject(p.tableName, 'Table name')} WITH (PARTITIONS (${partitionNumbers(p.partitions)}));`)
    },
    T19: {
        scope: 'database',
        context: async (reader, database, p) => (await reader.rows(database, `SELECT p.object_id AS period, t.temporal_type, OBJECT_SCHEMA_NAME(t.history_table_id) AS history_schema, OBJECT_NAME(t.history_table_id) AS history_table,
    (SELECT COUNT(*) FROM sys.columns c WHERE c.object_id = t.object_id AND c.name IN (N'ValidFrom', N'ValidTo')) AS period_columns
FROM sys.tables t LEFT JOIN sys.periods p ON p.object_id = t.object_id WHERE t.object_id = OBJECT_ID(@table)`, { table: qualifiedObject(p.tableName, 'Table name') }))[0] || {},
        build(p, _database, c) {
            const parts = splitObjectName(p.tableName, 'Table name');
            const table = qualified(parts.schema, parts.name);
            const mode = choice(p.mode, 'Action', ['ENABLE', 'RETENTION', 'CLEAN', 'DISABLE'], 'ENABLE');
            const keep = retention(p);
            if (mode === 'ENABLE') {
                const history = c.history_table ? qualified(c.history_schema, c.history_table) : historyName(p.historyTable, parts);
                return lines(
                    '-- The table needs a primary key.',
                    // DISABLE leaves the two columns: they are the period again.
                    !c.period && c.period_columns === 2 && `ALTER TABLE ${table} ADD PERIOD FOR SYSTEM_TIME (ValidFrom, ValidTo);\nGO`,
                    !c.period && c.period_columns !== 2 && `ALTER TABLE ${table} ADD
    ValidFrom datetime2(7) GENERATED ALWAYS AS ROW START HIDDEN NOT NULL CONSTRAINT ${id(`DF_${parts.name}_ValidFrom`)} DEFAULT SYSUTCDATETIME(),
    ValidTo datetime2(7) GENERATED ALWAYS AS ROW END HIDDEN NOT NULL CONSTRAINT ${id(`DF_${parts.name}_ValidTo`)} DEFAULT CONVERT(datetime2(7), '9999-12-31 23:59:59.9999999'),
    PERIOD FOR SYSTEM_TIME (ValidFrom, ValidTo);\nGO`,
                    `ALTER TABLE ${table} SET (SYSTEM_VERSIONING = ON (HISTORY_TABLE = ${history}${keep ? `, ${keep}` : ''}));`
                );
            }
            if (mode === 'RETENTION') return `-- The server deletes the older versions in the background.\nALTER TABLE ${table} SET (SYSTEM_VERSIONING = ON (${keep || 'HISTORY_RETENTION_PERIOD = INFINITE'}));`;
            if (mode === 'CLEAN') return `-- Deletes now what is older than the retention period of the table.\nDECLARE @rows int;\nEXEC sys.sp_cleanup_temporal_history @schema_name = ${literal(parts.schema)}, @table_name = ${literal(parts.name)}, @rowcount = @rows OUTPUT;\nSELECT @rows AS deleted_rows;`;
            return warning('the changes are not kept any more. The history table and the two columns stay.', `ALTER TABLE ${table} SET (SYSTEM_VERSIONING = OFF);\nALTER TABLE ${table} DROP PERIOD FOR SYSTEM_TIME;`);
        }
    },
    T20: {
        scope: 'database',
        context: async (reader, database, p) => ({ indexes: await indexesOf(reader, database, p.tableName) }),
        build(p, _database, c) {
            const table = splitObjectName(p.tableName, 'Table name');
            const scheme = choice(p.kind, 'To', ['FILEGROUP', 'PARTITION_SCHEME'], 'FILEGROUP') === 'PARTITION_SCHEME';
            const column = scheme ? required(p.columnName, 'Column') : null;
            const target = scheme ? `${id(required(p.schemeName, 'Partition scheme'))} (${id(column)})` : id(required(p.fileGroup, 'Filegroup'));
            const indexes = c.indexes || [];
            const heap = indexes.find(index => index.type === 0);
            const steps = [];
            if (heap || !indexes.length) {
                const temporary = id(`CIX_${table.name}_move`);
                steps.push(`-- The table has no clustered index: one is created to move the rows, then dropped.\nCREATE CLUSTERED INDEX ${temporary} ON ${qualified(table.schema, table.name)} (${id(column || (heap && heap.any_column) || 'Id')})\nON ${target};\nDROP INDEX ${temporary} ON ${qualified(table.schema, table.name)};`);
            }
            for (const index of indexes.filter(item => item.type !== 0)) steps.push(moveIndex(table, index, target));
            return lines(
                '-- Builds the indexes again at the destination. The LOB columns (varchar(max), xml ...) stay where they were created.',
                scheme && '-- A unique index or a primary key must hold the partitioning column.',
                steps.join('\nGO\n')
            );
        }
    },
    T21: {
        scope: 'database',
        build: p => `-- The permissions given on the object are dropped, and the code that names the old schema must be changed.\nALTER SCHEMA ${id(required(p.schemaName, 'Schema'))} TRANSFER OBJECT::${qualifiedObject(p.objectName, 'Object')};`
    },
    T23: {
        scope: 'database',
        context: async (reader, database, p) => ({
            constraints: await reader.rows(database, `SELECT OBJECT_SCHEMA_NAME(c.parent_object_id) AS schema_name, OBJECT_NAME(c.parent_object_id) AS table_name, c.name
FROM (SELECT parent_object_id, name, is_not_trusted, is_disabled, is_not_for_replication FROM sys.foreign_keys UNION ALL SELECT parent_object_id, name, is_not_trusted, is_disabled, is_not_for_replication FROM sys.check_constraints) c
WHERE ${choice(p.mode, 'Action', ['CHECK', 'NOCHECK'], 'CHECK') === 'CHECK' ? '(c.is_not_trusted = 1 OR c.is_disabled = 1) AND c.is_not_for_replication = 0' : 'c.is_disabled = 0'}${onlyTable(p.tableName, 'c.parent_object_id')} ORDER BY 1, 2, 3`)
        }),
        build(p, _database, c) {
            const check = choice(p.mode, 'Action', ['CHECK', 'NOCHECK'], 'CHECK') === 'CHECK';
            const list = c.constraints || [];
            if (!list.length) return check ? '-- Every constraint is enabled and trusted: nothing to do.' : '-- No constraint is enabled.';
            const head = check
                ? '-- Reads every row again. A constraint whose rows do not comply raises an error: DBCC CHECKCONSTRAINTS lists them.'
                : '-- Warning: the rows are not checked until the constraints are enabled again, and the optimizer does not trust them until then.';
            return `${head}\n${list.map(row => `ALTER TABLE ${qualified(row.schema_name, row.table_name)} ${check ? 'WITH CHECK CHECK' : 'NOCHECK'} CONSTRAINT ${id(row.name)};`).join('\n')}`;
        }
    },
    T25: {
        scope: 'database',
        build(p) {
            const table = literal(qualifiedObject(p.tableName, 'Table name'));
            const mode = choice(p.mode, 'Action', ['NORESEED', 'RESEED', 'VALUE'], 'NORESEED');
            if (mode === 'NORESEED') return `-- Only tells the current value and the highest one of the column.\nDBCC CHECKIDENT (${table}, NORESEED);`;
            if (mode === 'RESEED') return `-- Brings the value to the highest one of the column, if it is below it.\nDBCC CHECKIDENT (${table}, RESEED);`;
            return `-- The next row takes this value plus the increment (this value itself in a table that never had a row).\nDBCC CHECKIDENT (${table}, RESEED, ${integer(p.value, 'Value', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)});`;
        }
    },
    T27: {
        scope: 'database',
        build(p) {
            const name = qualifiedObject(p.synonym, 'Synonym');
            if (choice(p.mode, 'Action', ['CREATE', 'DROP'], 'CREATE') === 'DROP') return `DROP SYNONYM IF EXISTS ${name};`;
            const target = required(p.target, 'Stands for').split('.');
            if (target.length > 4) throw new Error('Stands for: an object has at most four parts, server.database.schema.name.');
            return `CREATE SYNONYM ${name} FOR ${target.map(part => id(part.replace(/^\[|\]$/g, ''))).join('.')};`;
        }
    },
    T28: {
        scope: 'database',
        build(p) {
            const name = qualifiedObject(p.sequence, 'Sequence');
            const number = (raw, label) => { const n = text(raw); if (n && !/^-?\d+$/.test(n)) throw new Error(`${label} must be a whole number.`); return n; };
            const start = number(p.start, 'Start');
            switch (choice(p.mode, 'Action', ['CREATE', 'RESTART', 'CACHE', 'DROP'], 'CREATE')) {
                case 'CREATE': return `CREATE SEQUENCE ${name} AS ${choice(p.dataType, 'Type', ['bigint', 'int', 'smallint', 'tinyint'], 'bigint')}\n    START WITH ${start || '1'}\n    INCREMENT BY ${number(p.increment, 'Increment') || '1'}\n    ${yes(p.cycle) ? 'CYCLE' : 'NO CYCLE'};`;
                case 'RESTART': return `ALTER SEQUENCE ${name} RESTART${start ? ` WITH ${start}` : ''};`;
                case 'CACHE': {
                    const cache = optionalInteger(p.cache, 'Cache', 0, 2147483647);
                    return cache ? `-- What is in the cache is lost when the server stops: numbers are then skipped.\nALTER SEQUENCE ${name} CACHE ${cache};` : `ALTER SEQUENCE ${name} NO CACHE;`;
                }
                default: return warning('drops the sequence; a DEFAULT that uses it prevents it.', `DROP SEQUENCE IF EXISTS ${name};`);
            }
        }
    },
    T29: {
        scope: 'database',
        build(p) {
            const name = qualifiedObject(p.typeName, 'Type');
            switch (choice(p.mode, 'Action', ['ALIAS', 'TABLE', 'DROP'], 'ALIAS')) {
                case 'ALIAS': return `CREATE TYPE ${name} FROM ${required(p.baseType, 'Stands for')}${yes(p.nullable) ? ' NULL' : ' NOT NULL'};`;
                case 'TABLE': return `-- A parameter of this type is READONLY.\nCREATE TYPE ${name} AS TABLE (\n    ${required(p.columns, 'Columns').split(/\r?\n/).map(line => line.trim().replace(/,$/, '')).filter(Boolean).join(',\n    ')}\n);`;
                default: return warning('nothing may use the type any more.', `DROP TYPE IF EXISTS ${name};`);
            }
        }
    },
    T31: {
        scope: 'database',
        build(p) {
            const table = qualifiedObject(p.tableName, 'Table name');
            const option = choice(p.option, 'Option', ['LOCK_ESCALATION', 'large value types out of row', 'text in row', 'table lock on bulk load', 'vardecimal storage format'], 'LOCK_ESCALATION');
            const wanted = required(p.value, 'Value').toUpperCase();
            if (option === 'LOCK_ESCALATION') return `ALTER TABLE ${table} SET (LOCK_ESCALATION = ${choice(wanted, 'Value', ['TABLE', 'AUTO', 'DISABLE'])});`;
            if (option === 'text in row' && /^\d+$/.test(wanted)) return `EXEC sys.sp_tableoption @TableNamePattern = ${literal(table)}, @OptionName = 'text in row', @OptionValue = '${integer(wanted, 'Value', 24, 8000)}';`;
            return `-- The rows already there keep their place until they are written again.\nEXEC sys.sp_tableoption @TableNamePattern = ${literal(table)}, @OptionName = ${literal(option)}, @OptionValue = '${choice(wanted, 'Value', ['ON', 'OFF'])}';`;
        }
    }
};

// === Reports ================================================================

const reports = {
    T11: {
        scope: 'database',
        async run(source, database, p) {
            const { schema, name } = splitObjectName(p.tableName, 'Table name');
            const sql = 'EXEC sys.sp_estimate_data_compression_savings @schema_name = @schema, @object_name = @table, @index_id = NULL, @partition_number = NULL, @data_compression = @compression';
            const indexes = await source.rows(database, 'SELECT index_id, ISNULL(name, \'(heap)\') AS name FROM sys.indexes WHERE object_id = OBJECT_ID(@table)', { table: qualified(schema, name) });
            const found = new Map();
            for (const compression of ['ROW', 'PAGE']) {
                for (const row of await source.rows(database, sql, { schema, table: name, compression })) {
                    const key = `${row.index_id}/${row.partition_number}`;
                    const current = row['size_with_current_compression_setting(KB)'];
                    const requested = row['size_with_requested_compression_setting(KB)'];
                    const known = found.get(key) || {
                        index_name: (indexes.find(index => index.index_id === row.index_id) || { name: String(row.index_id) }).name,
                        partition_number: row.partition_number, current_mb: megabytes(current)
                    };
                    known[`${compression.toLowerCase()}_mb`] = megabytes(requested);
                    known[`${compression.toLowerCase()}_saving_pct`] = current > 0 ? Math.round(100 * (1 - requested / current)) : 0;
                    found.set(key, known);
                }
            }
            return {
                sections: [{ title: 'Estimated size', columns: ['index_name', 'partition_number', 'current_mb', 'row_mb', 'row_saving_pct', 'page_mb', 'page_saving_pct'], rows: [...found.values()] }],
                sql: ['ROW', 'PAGE'].map(kind => `EXEC sys.sp_estimate_data_compression_savings ${literal(schema)}, ${literal(name)}, NULL, NULL, '${kind}';`).join('\n'),
                note: 'Estimated from a sample the server copies in tempdb. PAGE costs more CPU than ROW when the rows change.'
            };
        }
    },
    T13: {
        scope: 'database',
        sections: [
            { title: 'Functions and schemes', columns: 'function_name data_type range partitions scheme_name filegroups', sql: `SELECT f.name AS function_name, TYPE_NAME(pp.user_type_id) AS data_type, CASE f.boundary_value_on_right WHEN 1 THEN 'RIGHT' ELSE 'LEFT' END AS range, f.fanout AS partitions, s.name AS scheme_name,
       (SELECT STRING_AGG(x.name, ', ') FROM (SELECT DISTINCT g.name FROM sys.destination_data_spaces d JOIN sys.filegroups g ON g.data_space_id = d.data_space_id WHERE d.partition_scheme_id = s.data_space_id) x) AS filegroups
FROM sys.partition_functions f JOIN sys.partition_parameters pp ON pp.function_id = f.function_id AND pp.parameter_id = 1
LEFT JOIN sys.partition_schemes s ON s.function_id = f.function_id ORDER BY f.name, s.name` },
            { title: 'Partitioned tables', columns: 'table_name scheme_name column_name partitions rows', sql: p => `SELECT ${TABLE_OF('i')}, s.name AS scheme_name, c.name AS column_name, COUNT(*) AS partitions, SUM(p.rows) AS rows
FROM sys.indexes i JOIN sys.partition_schemes s ON s.data_space_id = i.data_space_id
JOIN sys.partitions p ON p.object_id = i.object_id AND p.index_id = i.index_id
LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.partition_ordinal = 1
LEFT JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
WHERE i.index_id < 2${onlyTable(p.tableName, 'i.object_id')} GROUP BY i.object_id, s.name, c.name ORDER BY 1` },
            { title: 'Partitions', columns: 'table_name partition_number lower_bound upper_bound rows compression filegroup used_mb', sql: p => `SELECT TOP (1000) ${TABLE_OF('i')}, p.partition_number, CONVERT(nvarchar(60), lo.value, 121) AS lower_bound, CONVERT(nvarchar(60), hi.value, 121) AS upper_bound,
       p.rows, p.data_compression_desc AS compression, g.name AS filegroup, CAST(st.used_page_count / 128.0 AS decimal(18, 1)) AS used_mb
FROM sys.indexes i JOIN sys.partition_schemes s ON s.data_space_id = i.data_space_id
JOIN sys.partitions p ON p.object_id = i.object_id AND p.index_id = i.index_id
JOIN sys.dm_db_partition_stats st ON st.partition_id = p.partition_id
LEFT JOIN sys.partition_range_values lo ON lo.function_id = s.function_id AND lo.boundary_id = p.partition_number - 1
LEFT JOIN sys.partition_range_values hi ON hi.function_id = s.function_id AND hi.boundary_id = p.partition_number
LEFT JOIN sys.destination_data_spaces d ON d.partition_scheme_id = s.data_space_id AND d.destination_id = p.partition_number
LEFT JOIN sys.filegroups g ON g.data_space_id = d.data_space_id
WHERE i.index_id < 2${onlyTable(p.tableName, 'i.object_id')} ORDER BY 1, p.partition_number` },
            { title: 'Indexes that are not aligned', columns: 'table_name index_name data_space', sql: p => `SELECT ${TABLE_OF('i')}, i.name AS index_name, d.name AS data_space
FROM sys.indexes i JOIN sys.indexes t ON t.object_id = i.object_id AND t.index_id < 2 JOIN sys.partition_schemes s ON s.data_space_id = t.data_space_id
JOIN sys.data_spaces d ON d.data_space_id = i.data_space_id WHERE i.index_id > 1 AND i.data_space_id <> t.data_space_id${onlyTable(p.tableName, 'i.object_id')} ORDER BY 1, 2` }
        ],
        note: sections => (sections[3].rows.length ? 'A partition cannot be switched while an index of the table is not aligned with it.' : null)
    },
    T18: {
        scope: 'database',
        sections: [
            { title: 'Temporal tables', columns: 'table_name history_table retention rows_now rows_history history_mb', sql: `SELECT ${TABLE_OF('t')}, OBJECT_SCHEMA_NAME(t.history_table_id) + '.' + OBJECT_NAME(t.history_table_id) AS history_table,
       CASE WHEN t.history_retention_period = -1 THEN 'INFINITE' ELSE CAST(t.history_retention_period AS varchar(20)) + ' ' + t.history_retention_period_unit_desc END AS retention,
       (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = t.object_id AND p.index_id < 2) AS rows_now,
       (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = t.history_table_id AND p.index_id < 2) AS rows_history,
       (SELECT CAST(SUM(s.used_page_count) / 128.0 AS decimal(18, 1)) FROM sys.dm_db_partition_stats s WHERE s.object_id = t.history_table_id) AS history_mb
FROM sys.tables t WHERE t.temporal_type = 2 ORDER BY history_mb DESC` },
            { title: 'Database', columns: 'automatic_cleanup', sql: "SELECT CASE is_temporal_history_retention_enabled WHEN 1 THEN 'ON' ELSE 'OFF: no history is ever deleted' END AS automatic_cleanup FROM sys.databases WHERE database_id = DB_ID()" }
        ]
    },
    T22: {
        scope: 'database',
        sections: [{ title: 'Constraints the server does not trust', columns: 'table_name constraint_name kind is_disabled is_not_for_replication', sql: `SELECT OBJECT_SCHEMA_NAME(c.parent_object_id) + '.' + OBJECT_NAME(c.parent_object_id) AS table_name, c.name AS constraint_name, c.kind, c.is_disabled, c.is_not_for_replication
FROM (SELECT parent_object_id, name, 'FOREIGN KEY' AS kind, is_disabled, is_not_trusted, is_not_for_replication FROM sys.foreign_keys
      UNION ALL SELECT parent_object_id, name, 'CHECK', is_disabled, is_not_trusted, is_not_for_replication FROM sys.check_constraints) c
WHERE c.is_not_trusted = 1 OR c.is_disabled = 1 ORDER BY 1, 2` }],
        note: sections => (sections[0].rows.length ? 'The optimizer ignores a constraint it does not trust, and rows may break it. One marked NOT FOR REPLICATION is never trusted.' : 'Every constraint is enabled and trusted.')
    },
    T24: {
        scope: 'database',
        sections: [
            { title: 'Identity columns', columns: 'table_name column_name data_type last_value max_value used_pct', sql: `SELECT TOP (200) ${TABLE_OF('c')}, c.name AS column_name, TYPE_NAME(c.system_type_id) AS data_type, CAST(c.last_value AS decimal(38, 0)) AS last_value, m.max_value,
       CAST(100.0 * ABS(CAST(c.last_value AS decimal(38, 0))) / m.max_value AS decimal(9, 2)) AS used_pct
FROM sys.identity_columns c JOIN sys.tables t ON t.object_id = c.object_id
CROSS APPLY (SELECT CASE TYPE_NAME(c.system_type_id) WHEN 'tinyint' THEN 255 WHEN 'smallint' THEN 32767 WHEN 'int' THEN 2147483647 WHEN 'bigint' THEN 9223372036854775807
             ELSE POWER(CAST(10 AS decimal(38, 0)), CASE WHEN c.precision > 37 THEN 37 ELSE c.precision END) - 1 END AS max_value) m
WHERE c.last_value IS NOT NULL ORDER BY used_pct DESC` },
            { title: 'Sequences', columns: 'sequence_name data_type current_value maximum_value is_cycling used_pct is_exhausted', sql: `SELECT SCHEMA_NAME(schema_id) + '.' + name AS sequence_name, TYPE_NAME(system_type_id) AS data_type, CAST(current_value AS decimal(38, 0)) AS current_value, CAST(maximum_value AS decimal(38, 0)) AS maximum_value, is_cycling,
       CAST(100.0 * ABS(CAST(current_value AS float)) / NULLIF(CAST(CASE WHEN increment > 0 THEN maximum_value ELSE minimum_value END AS float), 0) AS decimal(9, 2)) AS used_pct, is_exhausted
FROM sys.sequences ORDER BY used_pct DESC` }
        ],
        note: sections => (sections[0].rows.some(row => row.used_pct >= 80) ? 'Above 80 %: at the limit every INSERT fails with error 8115. A bigint column, or a reseed at the lowest negative value, gives room.' : null)
    },
    T26: {
        scope: 'database',
        sections: [
            { title: 'Synonyms', columns: 'synonym_name base_object found', sql: "SELECT SCHEMA_NAME(schema_id) + '.' + name AS synonym_name, base_object_name AS base_object, CASE WHEN OBJECT_ID(base_object_name) IS NOT NULL THEN 'YES' WHEN PARSENAME(base_object_name, 4) IS NOT NULL THEN '(another server)' ELSE 'NO' END AS found FROM sys.synonyms ORDER BY 1" },
            { title: 'Sequences', columns: 'sequence_name data_type start_value increment current_value is_cycling cache_size', sql: "SELECT SCHEMA_NAME(schema_id) + '.' + name AS sequence_name, TYPE_NAME(system_type_id) AS data_type, CAST(start_value AS bigint) AS start_value, CAST(increment AS bigint) AS increment, CAST(current_value AS bigint) AS current_value, is_cycling, CASE is_cached WHEN 0 THEN 'NO CACHE' ELSE ISNULL(CAST(cache_size AS varchar(20)), '(default)') END AS cache_size FROM sys.sequences WHERE system_type_id <> 108 AND system_type_id <> 106 ORDER BY 1" },
            { title: 'User types', columns: 'type_name kind base_type is_nullable used_by_columns used_by_parameters', sql: `SELECT SCHEMA_NAME(t.schema_id) + '.' + t.name AS type_name, CASE WHEN t.is_table_type = 1 THEN 'TABLE' WHEN t.is_assembly_type = 1 THEN 'CLR' ELSE 'ALIAS' END AS kind,
       CASE WHEN t.is_table_type = 1 OR t.is_assembly_type = 1 THEN '' ELSE TYPE_NAME(t.system_type_id) END AS base_type, t.is_nullable,
       (SELECT COUNT(*) FROM sys.columns c WHERE c.user_type_id = t.user_type_id) AS used_by_columns, (SELECT COUNT(*) FROM sys.parameters r WHERE r.user_type_id = t.user_type_id) AS used_by_parameters
FROM sys.types t WHERE t.is_user_defined = 1 ORDER BY 1` }
        ]
    },
    T30: {
        scope: 'database',
        sections: [
            { title: 'Memory-optimized tables', columns: 'table_name durability table_used_mb table_allocated_mb index_used_mb index_allocated_mb', sql: `SELECT ${TABLE_OF('t')}, t.durability_desc AS durability,
       CAST(s.memory_used_by_table_kb / 1024.0 AS decimal(18, 1)) AS table_used_mb, CAST(s.memory_allocated_for_table_kb / 1024.0 AS decimal(18, 1)) AS table_allocated_mb,
       CAST(s.memory_used_by_indexes_kb / 1024.0 AS decimal(18, 1)) AS index_used_mb, CAST(s.memory_allocated_for_indexes_kb / 1024.0 AS decimal(18, 1)) AS index_allocated_mb
FROM sys.tables t JOIN sys.dm_db_xtp_table_memory_stats s ON s.object_id = t.object_id WHERE t.is_memory_optimized = 1 ORDER BY s.memory_allocated_for_table_kb DESC` },
            { title: 'Hash indexes', columns: 'table_name index_name buckets empty_pct avg_chain_length max_chain_length', sql: `SELECT ${TABLE_OF('h')}, i.name AS index_name, h.total_bucket_count AS buckets, CAST(100.0 * h.empty_bucket_count / NULLIF(h.total_bucket_count, 0) AS decimal(9, 1)) AS empty_pct, h.avg_chain_length, h.max_chain_length
FROM sys.dm_db_xtp_hash_index_stats h JOIN sys.indexes i ON i.object_id = h.object_id AND i.index_id = h.index_id ORDER BY h.avg_chain_length DESC` },
            { title: 'Checkpoint files', columns: 'state_desc files size_mb', sql: 'SELECT state_desc, COUNT(*) AS files, CAST(SUM(file_size_in_bytes) / 1048576.0 AS decimal(18, 1)) AS size_mb FROM sys.dm_db_xtp_checkpoint_files GROUP BY state_desc ORDER BY size_mb DESC', optional: true },
            { title: 'Natively compiled modules', columns: 'module_name', sql: "SELECT OBJECT_SCHEMA_NAME(object_id) + '.' + OBJECT_NAME(object_id) AS module_name FROM sys.sql_modules WHERE uses_native_compilation = 1 ORDER BY 1" }
        ],
        note: sections => (sections[0].rows.length ? 'A long chain asks for more buckets; more than a third of the buckets empty is what is wanted.' : 'No memory-optimized table in this database.')
    }
};

function megabytes(kilobytes) {
    return Math.round(kilobytes / 102.4) / 10;
}

const lists = {
    columns: { scope: 'database', read: async (reader, database, tableName) => options(await reader.rows(database, 'SELECT name, TYPE_NAME(user_type_id) AS data_type FROM sys.columns WHERE object_id = OBJECT_ID(@table) ORDER BY column_id', { table: qualifiedObject(tableName, 'Table name') }), row => `${row.name} (${row.data_type})`) },
    partitionFunctions: databaseList('SELECT name FROM sys.partition_functions ORDER BY name'),
    partitionSchemes: databaseList('SELECT name FROM sys.partition_schemes ORDER BY name'),
    synonyms: databaseList("SELECT SCHEMA_NAME(schema_id) + '.' + name AS name FROM sys.synonyms ORDER BY 1"),
    sequences: databaseList("SELECT SCHEMA_NAME(schema_id) + '.' + name AS name FROM sys.sequences ORDER BY 1"),
    userTypes: databaseList("SELECT SCHEMA_NAME(schema_id) + '.' + name AS name FROM sys.types WHERE is_user_defined = 1 ORDER BY 1")
};

module.exports = { scripts, reports, lists };
