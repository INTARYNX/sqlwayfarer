'use strict';

const { id, literal, text, required, integer, optionalInteger, choice, warning, yes, names, lines, splitObjectName, qualifiedObject, qualified, keyColumns, databaseList } = require('./kit');

// === The indexes, the statistics and the full-text ==========================

const columnNames = (raw, label) => { const list = names(raw); if (!list.length) throw new Error(`${label} is required.`); return list.map(name => id(name.replace(/^\[(.*)\]$/, '$1'))).join(', '); };
const tableOf = p => qualifiedObject(p.tableName, 'Table name');
const indexOf = p => id(required(p.indexName, 'Index'));

const scripts = {
    I13: {
        scope: 'database',
        build(p) {
            const table = splitObjectName(p.tableName, 'Table name');
            const keys = keyColumns(p.columns, 'Key columns');
            const clustered = choice(p.kind, 'Kind', ['NONCLUSTERED', 'CLUSTERED'], 'NONCLUSTERED') === 'CLUSTERED';
            const name = text(p.newIndex) || `${clustered ? 'CIX' : 'IX'}_${table.name}_${names(p.columns).map(item => item.replace(/\s+(ASC|DESC)$/i, '').replace(/[[\]]/g, '')).join('_')}`.slice(0, 128);
            const fill = optionalInteger(p.fillFactor, 'Fill factor', 1, 100);
            const set = [
                fill !== null && `FILLFACTOR = ${fill}`,
                text(p.compression) && p.compression !== 'NONE' && `DATA_COMPRESSION = ${choice(p.compression, 'Compression', ['NONE', 'ROW', 'PAGE'])}`,
                yes(p.online) && 'ONLINE = ON',
                yes(p.resumable) && 'RESUMABLE = ON'
            ].filter(Boolean);
            if (yes(p.resumable) && !yes(p.online)) throw new Error('A resumable operation is ONLINE.');
            return lines(
                yes(p.resumable) && '-- "Resumable index operations" follows, pauses and resumes it.',
                `CREATE ${yes(p.unique) ? 'UNIQUE ' : ''}${clustered ? 'CLUSTERED ' : 'NONCLUSTERED '}INDEX ${id(name)}`,
                `ON ${qualified(table.schema, table.name)} (${keys})`,
                !clustered && text(p.include) && `INCLUDE (${columnNames(p.include, 'Included columns')})`,
                !clustered && text(p.filter) && `WHERE ${text(p.filter)}`,
                set.length > 0 && `WITH (${set.join(', ')})`,
                text(p.fileGroup) && `ON ${id(p.fileGroup)}`
            ) + ';';
        }
    },
    I14: {
        scope: 'database',
        build(p) {
            const table = splitObjectName(p.tableName, 'Table name');
            const clustered = choice(p.kind, 'Kind', ['CLUSTERED', 'NONCLUSTERED'], 'CLUSTERED') === 'CLUSTERED';
            const name = id(text(p.newIndex) || `${clustered ? 'CCI' : 'NCCI'}_${table.name}`);
            const delay = optionalInteger(p.delay, 'Compression delay', 0, 10080);
            const set = [yes(p.archive) && 'DATA_COMPRESSION = COLUMNSTORE_ARCHIVE', delay && `COMPRESSION_DELAY = ${delay} MINUTES`, text(p.order) && 'MAXDOP = 1'].filter(Boolean);
            return lines(
                clustered && '-- The whole table is stored by column. An existing clustered index must be dropped first (a primary key is made NONCLUSTERED).',
                text(p.order) && '-- MAXDOP = 1 sorts the rows completely.',
                `CREATE ${clustered ? 'CLUSTERED' : 'NONCLUSTERED'} COLUMNSTORE INDEX ${name}\nON ${qualified(table.schema, table.name)}${clustered ? '' : ` (${columnNames(p.columns, 'Columns')})`}`,
                text(p.order) && `ORDER (${columnNames(p.order, 'Order')})`,
                !clustered && text(p.filter) && `WHERE ${text(p.filter)}`,
                set.length > 0 && `WITH (${set.join(', ')})`
            ) + ';';
        }
    },
    I16: {
        scope: 'database',
        build(p) {
            const partition = optionalInteger(p.partition, 'Partition', 1, 15000);
            return lines(
                '-- Online. Merges the small row groups and takes the deleted rows out of the others.',
                yes(p.compressAll) && '-- COMPRESS_ALL_ROW_GROUPS also compresses the open ones, however small: do it at the end of a load.',
                `ALTER INDEX ${indexOf(p)} ON ${tableOf(p)} REORGANIZE${partition === null ? '' : ` PARTITION = ${partition}`}${yes(p.compressAll) ? ' WITH (COMPRESS_ALL_ROW_GROUPS = ON)' : ''};`
            );
        }
    },
    I18: {
        scope: 'database',
        build(p) {
            // The list gives "schema.table | index".
            const [table, index] = required(p.operation, 'Operation').split(' | ');
            if (!index) throw new Error('Operation must be written schema.table | index.');
            const target = `ALTER INDEX ${id(index)} ON ${qualifiedObject(table, 'Table')}`;
            const mode = choice(p.mode, 'Action', ['PAUSE', 'RESUME', 'ABORT'], 'PAUSE');
            if (mode === 'ABORT') return warning('what was done is lost.', `${target} ABORT;`);
            if (mode === 'PAUSE') return `-- Run it in another session. A paused operation keeps its space, and the changes of the table maintain it.\n${target} PAUSE;`;
            const minutes = optionalInteger(p.minutes, 'Stop after', 1, 10080);
            const dop = optionalInteger(p.maxdop, 'MAXDOP', 0, 64);
            const set = [minutes && `MAX_DURATION = ${minutes} MINUTES`, dop !== null && `MAXDOP = ${dop}`].filter(Boolean);
            return `${target} RESUME${set.length ? ` WITH (${set.join(', ')})` : ''};`;
        }
    },
    I19: {
        scope: 'database',
        build(p) {
            const option = choice(p.option, 'Option', ['ALLOW_ROW_LOCKS', 'ALLOW_PAGE_LOCKS', 'OPTIMIZE_FOR_SEQUENTIAL_KEY', 'STATISTICS_NORECOMPUTE', 'IGNORE_DUP_KEY', 'COMPRESSION_DELAY', 'FILLFACTOR', 'NAME'], 'ALLOW_ROW_LOCKS');
            const target = `ALTER INDEX ${indexOf(p)} ON ${tableOf(p)}`;
            if (option === 'NAME') return `-- The code that names the index in a hint must be changed.\nEXEC sys.sp_rename @objname = ${literal(`${tableOf(p)}.${indexOf(p)}`)}, @newname = ${literal(required(p.value, 'Value'))}, @objtype = 'INDEX';`;
            if (option === 'FILLFACTOR') return `-- The fill factor is kept with the index: the next rebuilds use it.\n${target} REBUILD WITH (FILLFACTOR = ${integer(p.value, 'Value', 1, 100)});`;
            if (option === 'COMPRESSION_DELAY') return `${target} SET (COMPRESSION_DELAY = ${integer(p.value, 'Value', 0, 10080)} MINUTES);`;
            return `${target} SET (${option} = ${choice(p.value, 'Value', ['ON', 'OFF'])});`;
        }
    },
    I20: {
        scope: 'database',
        build(p) {
            const table = splitObjectName(p.tableName, 'Table name');
            const full = qualified(table.schema, table.name);
            const mode = choice(p.mode, 'Action', ['CREATE', 'AUTO_UPDATE_OFF', 'AUTO_UPDATE_ON', 'DROP'], 'CREATE');
            if (mode === 'CREATE') {
                const columns = columnNames(p.columns, 'Columns');
                const set = [choice(p.scan, 'Scan', ['FULLSCAN', 'DEFAULT'], 'FULLSCAN') === 'FULLSCAN' && 'FULLSCAN', yes(p.incremental) && 'INCREMENTAL = ON', yes(p.norecompute) && 'NORECOMPUTE'].filter(Boolean);
                return lines(
                    `CREATE STATISTICS ${id(text(p.newStatistic) || `ST_${table.name}_${names(p.columns).map(name => name.replace(/[[\]]/g, '')).join('_')}`.slice(0, 128))} ON ${full} (${columns})`,
                    text(p.filter) && `WHERE ${text(p.filter)}`,
                    set.length > 0 && `WITH ${set.join(', ')}`
                ) + ';';
            }
            const statistic = required(p.statisticName, 'Statistic');
            if (mode === 'DROP') return warning('the statistic of an index goes with its index only.', `DROP STATISTICS ${full}.${id(statistic)};`);
            return `EXEC sys.sp_autostats @tblname = ${literal(full)}, @flagc = '${mode === 'AUTO_UPDATE_ON' ? 'ON' : 'OFF'}', @indname = ${literal(statistic)};`;
        }
    },
    I21: {
        scope: 'database',
        build(p) {
            const mode = choice(p.mode, 'Action', ['START_FULL', 'START_INCREMENTAL', 'START_UPDATE', 'STOP', 'PAUSE', 'RESUME', 'ADD_COLUMN', 'DROP_COLUMN', 'TRACKING', 'CATALOG_REORGANIZE', 'CATALOG_REBUILD', 'CATALOG_DEFAULT', 'CATALOG_DROP'], 'START_FULL');
            if (mode.startsWith('CATALOG')) {
                const catalog = id(required(p.catalog, 'Catalog'));
                if (mode === 'CATALOG_DROP') return warning('its full-text indexes must be dropped first.', `DROP FULLTEXT CATALOG ${catalog};`);
                if (mode === 'CATALOG_DEFAULT') return `ALTER FULLTEXT CATALOG ${catalog} AS DEFAULT;`;
                return mode === 'CATALOG_REBUILD'
                    ? warning('the catalog is empty until its indexes are populated again.', `ALTER FULLTEXT CATALOG ${catalog} REBUILD;`)
                    : `-- Merges the fragments of the indexes.\nALTER FULLTEXT CATALOG ${catalog} REORGANIZE;`;
            }
            const target = `ALTER FULLTEXT INDEX ON ${tableOf(p)}`;
            switch (mode) {
                case 'START_FULL': return `${target} START FULL POPULATION;`;
                case 'START_INCREMENTAL': return `-- Needs a rowversion column in the table; without one the population is full.\n${target} START INCREMENTAL POPULATION;`;
                case 'START_UPDATE': return `-- Applies the changes tracked with CHANGE_TRACKING = MANUAL.\n${target} START UPDATE POPULATION;`;
                case 'ADD_COLUMN': {
                    const language = optionalInteger(p.language, 'Language', 0, 65535);
                    return `${target} ADD (${id(required(p.columnName, 'Column'))}${text(p.typeColumn) ? ` TYPE COLUMN ${id(p.typeColumn)}` : ''}${language === null ? '' : ` LANGUAGE ${language}`});`;
                }
                case 'DROP_COLUMN': return `${target} DROP (${id(required(p.columnName, 'Column'))});`;
                case 'TRACKING': return `${target} SET CHANGE_TRACKING = ${choice(p.tracking, 'Change tracking', ['AUTO', 'MANUAL', 'OFF'], 'AUTO')};`;
                default: return `${target} ${mode} POPULATION;`;
            }
        }
    },
    I22: {
        scope: 'database',
        build(p) {
            const mode = choice(p.mode, 'Action', ['CREATE', 'ADD_WORD', 'DROP_WORD', 'USE', 'USE_SYSTEM', 'USE_NONE', 'DROP'], 'CREATE');
            if (mode === 'USE_SYSTEM') return `ALTER FULLTEXT INDEX ON ${tableOf(p)} SET STOPLIST = SYSTEM;`;
            if (mode === 'USE_NONE') return `-- Every word is indexed, "the" and "of" too.\nALTER FULLTEXT INDEX ON ${tableOf(p)} SET STOPLIST = OFF;`;
            const list = id(required(p.stoplist, 'Stoplist'));
            switch (mode) {
                case 'CREATE': return `-- A copy of the system one, to change.\nCREATE FULLTEXT STOPLIST ${list} FROM SYSTEM STOPLIST;`;
                case 'ADD_WORD': return `ALTER FULLTEXT STOPLIST ${list} ADD ${literal(required(p.word, 'Word'))} LANGUAGE ${integer(p.language || '1033', 'Language', 0, 65535)};`;
                case 'DROP_WORD': return `ALTER FULLTEXT STOPLIST ${list} DROP ${literal(required(p.word, 'Word'))} LANGUAGE ${integer(p.language || '1033', 'Language', 0, 65535)};`;
                case 'USE': return `-- The index is populated again.\nALTER FULLTEXT INDEX ON ${tableOf(p)} SET STOPLIST = ${list};`;
                default: return `DROP FULLTEXT STOPLIST ${list};`;
            }
        }
    },
    I23: {
        scope: 'database',
        build(p) {
            const table = splitObjectName(p.tableName, 'Table name');
            const column = required(p.columnName, 'Column');
            const primary = `PXML_${table.name}_${column}`;
            const kind = choice(p.kind, 'Kind', ['PRIMARY', 'PATH', 'VALUE', 'PROPERTY'], 'PRIMARY');
            const target = `ON ${qualified(table.schema, table.name)} (${id(column)})`;
            if (kind === 'PRIMARY') return `-- The table needs a clustered primary key. The index takes two to five times the size of the XML.\nCREATE PRIMARY XML INDEX ${id(text(p.newIndex) || primary)}\n${target};`;
            return `CREATE XML INDEX ${id(text(p.newIndex) || `IXML_${table.name}_${column}_${kind}`)}\n${target}\nUSING XML INDEX ${id(text(p.primaryIndex) || primary)} FOR ${kind};`;
        }
    },
    I24: {
        scope: 'database',
        build(p) {
            const table = splitObjectName(p.tableName, 'Table name');
            const column = required(p.columnName, 'Column');
            const name = id(text(p.newIndex) || `SPX_${table.name}_${column}`);
            const head = `-- The table needs a clustered primary key.\nCREATE SPATIAL INDEX ${name}\nON ${qualified(table.schema, table.name)} (${id(column)})\n`;
            if (choice(p.kind, 'Type of the column', ['geography', 'geometry'], 'geography') === 'geography') return `${head}USING GEOGRAPHY_AUTO_GRID;`;
            const box = names(p.box);
            if (box.length !== 4 || !box.every(item => /^-?\d+(\.\d+)?$/.test(item))) throw new Error('Bounds are four numbers: xmin, ymin, xmax, ymax.');
            return `${head}USING GEOMETRY_AUTO_GRID WITH (BOUNDING_BOX = (${box.join(', ')}));`;
        }
    },
    I25: {
        scope: 'database',
        build(p) {
            const table = tableOf(p);
            const buckets = () => integer(p.buckets, 'Buckets', 1, 1073741824);
            const mode = choice(p.mode, 'Action', ['ADD_HASH', 'BUCKETS', 'ADD_RANGE', 'DROP'], 'ADD_HASH');
            const note = '-- For a memory-optimized table: the table is rewritten, and cannot be used meanwhile.\n';
            switch (mode) {
                case 'ADD_HASH': return `${note}-- One to two buckets for each distinct value.\nALTER TABLE ${table} ADD INDEX ${id(required(p.newIndex, 'Index'))} HASH (${columnNames(p.columns, 'Columns')}) WITH (BUCKET_COUNT = ${buckets()});`;
                case 'ADD_RANGE': return `${note}ALTER TABLE ${table} ADD INDEX ${id(required(p.newIndex, 'Index'))} NONCLUSTERED (${keyColumns(p.columns)});`;
                case 'BUCKETS': return `${note}ALTER TABLE ${table} ALTER INDEX ${indexOf(p)} REBUILD WITH (BUCKET_COUNT = ${buckets()});`;
                default: return `${note}ALTER TABLE ${table} DROP INDEX ${indexOf(p)};`;
            }
        }
    }
};

// === Reports ================================================================

const reports = {
    I15: {
        scope: 'database',
        sections: [
            { title: 'Columnstore indexes', columns: 'table_name index_name type_desc row_groups rows avg_rows_by_group deleted_pct open_groups size_mb', sql: `SELECT OBJECT_SCHEMA_NAME(i.object_id) + '.' + OBJECT_NAME(i.object_id) AS table_name, i.name AS index_name, i.type_desc, COUNT(*) AS row_groups, SUM(g.total_rows) AS rows,
       AVG(CASE WHEN g.state = 3 THEN g.total_rows END) AS avg_rows_by_group, CAST(100.0 * SUM(g.deleted_rows) / NULLIF(SUM(g.total_rows), 0) AS decimal(9, 1)) AS deleted_pct,
       SUM(CASE WHEN g.state = 1 THEN 1 ELSE 0 END) AS open_groups, CAST(SUM(g.size_in_bytes) / 1048576.0 AS decimal(18, 1)) AS size_mb
FROM sys.indexes i JOIN sys.dm_db_column_store_row_group_physical_stats g ON g.object_id = i.object_id AND g.index_id = i.index_id
GROUP BY i.object_id, i.name, i.type_desc ORDER BY size_mb DESC` },
            { title: 'Why the row groups are small', columns: 'table_name trim_reason_desc row_groups avg_rows', sql: `SELECT OBJECT_SCHEMA_NAME(object_id) + '.' + OBJECT_NAME(object_id) AS table_name, trim_reason_desc, COUNT(*) AS row_groups, AVG(total_rows) AS avg_rows
FROM sys.dm_db_column_store_row_group_physical_stats WHERE state = 3 GROUP BY object_id, trim_reason_desc ORDER BY 1, 3 DESC` }
        ],
        note: sections => (sections[0].rows.length ? 'A full row group holds 1,048,576 rows. Reorganize when many are small, or above 10 to 20 % of deleted rows.' : 'No columnstore index in this database.')
    },
    I17: {
        scope: 'database',
        sections: [{ title: 'Resumable operations', columns: 'table_name index_name state_desc percent_complete started last_pause minutes size_mb', sql: `SELECT OBJECT_SCHEMA_NAME(object_id) + '.' + OBJECT_NAME(object_id) AS table_name, name AS index_name, state_desc, CAST(percent_complete AS decimal(5, 1)) AS percent_complete,
       CONVERT(varchar(19), start_time, 120) AS started, CONVERT(varchar(19), last_pause_time, 120) AS last_pause, total_execution_time AS minutes, CAST(page_count / 128.0 AS decimal(18, 1)) AS size_mb
FROM sys.index_resumable_operations ORDER BY start_time` }],
        note: sections => (sections[0].rows.length ? 'A paused operation keeps its space and slows the writes of the table: resume it or abort it.' : 'No resumable operation is running or paused.')
    }
};

const lists = {
    resumableOperations: databaseList("SELECT OBJECT_SCHEMA_NAME(object_id) + '.' + OBJECT_NAME(object_id) + ' | ' + name AS name, state_desc FROM sys.index_resumable_operations ORDER BY 1", row => `${row.name} (${row.state_desc})`),
    fullTextCatalogs: databaseList('SELECT name FROM sys.fulltext_catalogs ORDER BY name'),
    memoryTables: databaseList("SELECT SCHEMA_NAME(schema_id) + '.' + name AS name FROM sys.tables WHERE is_memory_optimized = 1 ORDER BY 1")
};

module.exports = { scripts, reports, lists };
