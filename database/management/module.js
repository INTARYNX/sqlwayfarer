'use strict';

const { id, literal, text, required, choice, warning, yes, lines, splitObjectName, qualifiedObject, qualified, keyColumns, databaseList } = require('./kit');
const { parseHeader } = require('../sqlHeader');

// === The views, procedures, functions, triggers and assemblies ==============

const EVERY_MODULE = `SELECT OBJECT_SCHEMA_NAME(o.object_id) AS schema_name, o.name FROM sys.objects o JOIN sys.sql_modules m ON m.object_id = o.object_id
WHERE o.is_ms_shipped = 0 AND m.is_schema_bound = 0 AND o.type IN `;

const definitionOf = async (reader, database, p) => ({ definition: (await reader.rows(database, 'SELECT definition FROM sys.sql_modules WHERE object_id = OBJECT_ID(@name)', { name: qualifiedObject(p.objectName, 'Object') }))[0]?.definition });

function createOrAlter(definition) {
    const header = parseHeader(definition || '');
    if (!header) throw new Error('The definition cannot be read: the object is encrypted, or was dropped.');
    return `${definition.slice(0, header.start)}CREATE OR ALTER${definition.slice(header.end)}`;
}

// One bad module must not stop the others: they are refreshed one by one, and the errors listed.
function refreshAll(procedure, rows) {
    if (!rows.length) return '-- Nothing to refresh: every module of this kind is schema-bound, or there is none.';
    return `-- A module that names an object that is not there any more raises an error; the next ones are refreshed all the same.\n${rows.map(row => `EXEC sys.${procedure} ${literal(qualified(row.schema_name, row.name))};`).join('\nGO\n')}`;
}

const scripts = {
    V8: {
        scope: 'database',
        context: async (reader, database) => ({ rows: await reader.rows(database, `${EVERY_MODULE}('V') ORDER BY 1, 2`) }),
        build: (_p, _database, c) => refreshAll('sp_refreshview', c.rows || [])
    },
    V10: {
        scope: 'database',
        context: async (reader, database, p) => ({ bound: (await reader.rows(database, 'SELECT is_schema_bound FROM sys.sql_modules WHERE object_id = OBJECT_ID(@name)', { name: qualifiedObject(p.objectName, 'View') }))[0]?.is_schema_bound }),
        build(p, _database, c) {
            const view = splitObjectName(p.objectName, 'View');
            return lines(
                c.bound === false && '-- Warning: the view must first be altered WITH SCHEMABINDING.',
                '-- The rows of the view are then stored, and written with the ones of its tables. A GROUP BY needs COUNT_BIG(*).',
                'SET NUMERIC_ROUNDABORT OFF;\nSET ANSI_NULLS, ANSI_PADDING, ANSI_WARNINGS, ARITHABORT, CONCAT_NULL_YIELDS_NULL, QUOTED_IDENTIFIER ON;\nGO',
                `CREATE UNIQUE CLUSTERED INDEX ${id(text(p.indexName) || `IXC_${view.name}`)} ON ${qualified(view.schema, view.name)} (${keyColumns(p.columns)})${yes(p.compress) ? ' WITH (DATA_COMPRESSION = PAGE)' : ''};`,
                '-- Outside the Enterprise edition, the queries use it only WITH (NOEXPAND).'
            );
        }
    },
    V11: { scope: 'database', context: definitionOf, build: (_p, _database, c) => createOrAlter(c.definition) },
    P24: { scope: 'database', context: definitionOf, build: (_p, _database, c) => createOrAlter(c.definition) },
    P13: {
        scope: 'database',
        context: async (reader, database, p) => ({ definition: (await reader.rows(database, 'SELECT m.definition FROM sys.triggers t JOIN sys.sql_modules m ON m.object_id = t.object_id WHERE t.parent_class = 0 AND t.name = @name', { name: text(p.ddlTrigger) }))[0]?.definition }),
        build(p, _database, c) {
            const name = id(required(p.ddlTrigger, 'Trigger'));
            switch (choice(p.mode, 'Action', ['SCRIPT', 'ENABLE', 'DISABLE', 'DROP'], 'SCRIPT')) {
                case 'SCRIPT': return createOrAlter(c.definition);
                case 'ENABLE': return `ENABLE TRIGGER ${name} ON DATABASE;`;
                case 'DISABLE': return `DISABLE TRIGGER ${name} ON DATABASE;`;
                default: return warning('drops the trigger.', `DROP TRIGGER IF EXISTS ${name} ON DATABASE;`);
            }
        }
    },
    P14: {
        scope: 'database',
        build(p) {
            const name = literal(qualifiedObject(p.objectName, 'Object'));
            if (choice(p.mode, 'Action', ['RECOMPILE', 'CLEAR_PLAN'], 'RECOMPILE') === 'RECOMPILE') return `-- Its plan is made again at the next execution. On a table: the plans of everything that uses it.\nEXEC sys.sp_recompile @objname = ${name};`;
            return `-- Removes only the plans of this module from the cache.
DECLARE @remove nvarchar(max) = (
    SELECT STRING_AGG(CAST(N'DBCC FREEPROCCACHE (' + CONVERT(nvarchar(200), s.plan_handle, 1) + N') WITH NO_INFOMSGS;' AS nvarchar(max)), N' ')
    FROM (SELECT DISTINCT plan_handle FROM sys.dm_exec_cached_plans CROSS APPLY sys.dm_exec_sql_text(plan_handle) t
          WHERE t.dbid = DB_ID() AND t.objectid = OBJECT_ID(${name})) s);
IF @remove IS NULL PRINT 'No plan in the cache.' ELSE EXEC (@remove);`;
        }
    },
    P16: {
        scope: 'database',
        context: async (reader, database) => ({ rows: await reader.rows(database, `${EVERY_MODULE}('P', 'FN', 'IF', 'TF', 'V', 'TR') ORDER BY CASE o.type WHEN 'V' THEN 0 WHEN 'FN' THEN 1 WHEN 'IF' THEN 1 WHEN 'TF' THEN 1 ELSE 2 END, 1, 2`) }),
        build: (_p, _database, c) => refreshAll('sp_refreshsqlmodule', c.rows || [])
    },
    P17: {
        scope: 'database',
        context: async (reader, database, p) => ({ rows: text(p.tableName) ? [] : await reader.rows(database, "SELECT DISTINCT OBJECT_SCHEMA_NAME(parent_id) AS schema_name, OBJECT_NAME(parent_id) AS name FROM sys.triggers WHERE is_ms_shipped = 0 AND parent_class = 1 ORDER BY 1, 2") }),
        build(p, _database, c) {
            const verb = choice(p.mode, 'Action', ['DISABLE', 'ENABLE'], 'DISABLE');
            const tables = text(p.tableName) ? [qualifiedObject(p.tableName, 'Table name')] : (c.rows || []).map(row => qualified(row.schema_name, row.name));
            if (!tables.length) return '-- No table or view has a trigger.';
            const sql = tables.map(table => `${verb} TRIGGER ALL ON ${table};`).join('\n');
            return verb === 'DISABLE' ? warning('what the triggers check or write is not done until they are enabled again.', sql) : `-- Also enables the ones that were disabled on purpose.\n${sql}`;
        }
    },
    P19: {
        scope: 'database',
        build(p) {
            const mode = choice(p.mode, 'Action', ['CREATE', 'ENABLE', 'DISABLE', 'DROP', 'ENABLE_ALL', 'DISABLE_ALL', 'DROP_ALL'], 'CREATE');
            if (mode !== 'CREATE') return `EXEC sys.sp_control_plan_guide @operation = N'${mode.replace('_', ' ')}'${mode.endsWith('_ALL') ? '' : `, @name = ${literal(required(p.planGuide, 'Plan guide'))}`};`;
            const kind = choice(p.kind, 'Kind', ['SQL', 'OBJECT', 'TEMPLATE'], 'SQL');
            const statement = `@name = ${literal(required(p.guideName, 'Name'))}, @stmt = ${literal(required(p.statement, 'Statement'))}`;
            const module = kind === 'OBJECT' ? literal(qualifiedObject(p.moduleName, 'Module')) : 'NULL';
            const parameters = kind !== 'OBJECT' && text(p.parameters) ? literal(p.parameters) : 'NULL';
            if (kind === 'TEMPLATE' && parameters === 'NULL') throw new Error('Parameters is required: a template forces the parameterization of the statement.');
            const hints = kind === 'TEMPLATE' && !text(p.hints) ? 'OPTION (PARAMETERIZATION FORCED)' : required(p.hints, 'Hints');
            return `-- The statement must be the one of the application, character by character. A hint of the Query Store is simpler from SQL Server 2022.\nEXEC sys.sp_create_plan_guide ${statement},\n    @type = N'${kind}', @module_or_batch = ${module}, @params = ${parameters},\n    @hints = ${literal(/^OPTION\b/i.test(hints) ? hints : `OPTION (${hints})`)};`;
        }
    },
    P20: {
        scope: 'database',
        build(p) {
            const table = splitObjectName(p.tableName, 'Table name');
            return `-- Only the first and the last trigger of an event are known; the ones between run in any order.\nEXEC sys.sp_settriggerorder @triggername = ${literal(qualified(table.schema, required(p.triggerName, 'Trigger')))}, @order = '${choice(p.order, 'Order', ['First', 'Last', 'None'], 'First')}', @stmttype = '${choice(p.event, 'Event', ['INSERT', 'UPDATE', 'DELETE'], 'INSERT')}';`;
        }
    },
    P21: {
        scope: 'database',
        build(p, database) {
            const module = qualifiedObject(p.objectName, 'Module');
            const name = required(p.certificate, 'Certificate');
            const mode = choice(p.mode, 'Action', ['SIGN', 'SIGN_AGAIN', 'REMOVE'], 'SIGN');
            const sign = `ADD SIGNATURE TO ${module} BY CERTIFICATE ${id(name)} WITH PASSWORD = '<password>';`;
            if (mode === 'REMOVE') return `DROP SIGNATURE FROM ${module} BY CERTIFICATE ${id(name)};`;
            if (mode === 'SIGN_AGAIN') return `-- ALTER removes the signature of a module: sign it again after each change.\n${sign}`;
            const grant = required(p.permission, 'Permission').toUpperCase();
            if (!/^[A-Z][A-Z ]*$/.test(grant)) throw new Error('Permission must be a permission name, for example VIEW SERVER STATE.');
            const head = [
                '-- The module gets the permission, not the ones who run it. Replace <password>.',
                `CREATE CERTIFICATE ${id(name)} ENCRYPTION BY PASSWORD = '<password>' WITH SUBJECT = ${literal(`Signs modules of ${database}`)}, EXPIRY_DATE = '20991231';\nGO`,
                `${sign}\nGO`
            ];
            if (choice(p.level, 'Permission on', ['SERVER', 'DATABASE'], 'SERVER') === 'DATABASE') return lines(head, `CREATE USER ${id(`${name}_user`)} FROM CERTIFICATE ${id(name)};\nGRANT ${grant} TO ${id(`${name}_user`)};`);
            return lines(
                head,
                '-- The public key goes in master, where a login is made of it. Nobody can connect with this login.',
                `DECLARE @key nvarchar(max) = CONVERT(nvarchar(max), CERTENCODED(CERT_ID(${literal(id(name))})), 1);`,
                `DECLARE @sql nvarchar(max) = N'CREATE CERTIFICATE ${id(name).replace(/'/g, "''")} FROM BINARY = ' + @key;\nEXEC master.sys.sp_executesql @sql;\nGO`,
                `USE [master];\nGO\nCREATE LOGIN ${id(`${name}_login`)} FROM CERTIFICATE ${id(name)};\nGRANT ${grant} TO ${id(`${name}_login`)};`,
                '-- For another database, use AUTHENTICATE SERVER as well as the permission.'
            );
        }
    },
    P23: {
        scope: 'database',
        build(p) {
            const mode = choice(p.mode, 'Action', ['CREATE', 'REPLACE', 'PERMISSION_SET', 'TRUST', 'DROP'], 'CREATE');
            const set = () => choice(p.permissionSet, 'Permission set', ['SAFE', 'EXTERNAL_ACCESS', 'UNSAFE'], 'SAFE');
            const file = () => literal(required(p.path, 'File'));
            const trust = () => lines(
                '-- "clr strict security" refuses an assembly that is neither signed nor trusted.',
                `DECLARE @hash varbinary(64) = (SELECT HASHBYTES('SHA2_512', BulkColumn) FROM OPENROWSET(BULK ${file()}, SINGLE_BLOB) AS f);`,
                `IF NOT EXISTS (SELECT 1 FROM sys.trusted_assemblies WHERE [hash] = @hash)\n    EXEC sys.sp_add_trusted_assembly @hash = @hash, @description = ${literal(nameOf(p.path))};`
            );
            if (mode === 'TRUST') return trust();
            const name = id(required(mode === 'CREATE' ? p.assemblyName : p.assembly, 'Assembly'));
            switch (mode) {
                case 'CREATE': return lines("-- The option 'clr enabled' of the server must be on.", trust(), 'GO', `CREATE ASSEMBLY ${name} FROM ${file()} WITH PERMISSION_SET = ${set()};`);
                case 'REPLACE': return lines(trust(), 'GO', `ALTER ASSEMBLY ${name} FROM ${file()};`);
                case 'PERMISSION_SET': return `ALTER ASSEMBLY ${name} WITH PERMISSION_SET = ${set()};`;
                default: return warning('the procedures, functions and types made of it must be dropped first.', `DROP ASSEMBLY ${name};`);
            }
        }
    }
};

const nameOf = path => String(path).split(/[\\/]/).pop();

// === Reports ================================================================

// The three views have the same columns, but the reads of a function.
function statistics(view, more) {
    return `SELECT TOP (200) OBJECT_SCHEMA_NAME(s.object_id, s.database_id) + '.' + OBJECT_NAME(s.object_id, s.database_id) AS module_name, s.execution_count,
       CAST(s.total_worker_time / 1000.0 AS decimal(18, 1)) AS total_cpu_ms, CAST(s.total_worker_time / 1000.0 / s.execution_count AS decimal(18, 2)) AS avg_cpu_ms,
       CAST(s.total_elapsed_time / 1000.0 / s.execution_count AS decimal(18, 2)) AS avg_elapsed_ms, CAST(s.max_elapsed_time / 1000.0 AS decimal(18, 1)) AS max_elapsed_ms,
       s.total_logical_reads / s.execution_count AS avg_reads, CONVERT(varchar(19), s.cached_time, 120) AS cached_since, CONVERT(varchar(19), s.last_execution_time, 120) AS last_execution
FROM ${view} s WHERE s.database_id = DB_ID()${more || ''} ORDER BY s.total_worker_time DESC`;
}

const STATISTIC_COLUMNS = 'module_name execution_count total_cpu_ms avg_cpu_ms avg_elapsed_ms max_elapsed_ms avg_reads cached_since last_execution';

const reports = {
    V9: {
        scope: 'database',
        sections: [{ title: 'Indexed views', columns: 'view_name index_name type_desc rows used_mb user_reads user_updates', sql: `SELECT OBJECT_SCHEMA_NAME(v.object_id) + '.' + v.name AS view_name, i.name AS index_name, i.type_desc,
       SUM(p.row_count) AS rows, CAST(SUM(p.used_page_count) / 128.0 AS decimal(18, 1)) AS used_mb, MAX(u.user_seeks + u.user_scans + u.user_lookups) AS user_reads, MAX(u.user_updates) AS user_updates
FROM sys.views v JOIN sys.indexes i ON i.object_id = v.object_id JOIN sys.dm_db_partition_stats p ON p.object_id = i.object_id AND p.index_id = i.index_id
LEFT JOIN sys.dm_db_index_usage_stats u ON u.database_id = DB_ID() AND u.object_id = i.object_id AND u.index_id = i.index_id
GROUP BY v.object_id, v.name, i.name, i.type_desc, i.index_id ORDER BY 1, i.index_id` },
        { title: 'Schema-bound views without an index', columns: 'view_name', sql: "SELECT OBJECT_SCHEMA_NAME(v.object_id) + '.' + v.name AS view_name FROM sys.views v JOIN sys.sql_modules m ON m.object_id = v.object_id WHERE m.is_schema_bound = 1 AND NOT EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = v.object_id) ORDER BY 1" }],
        note: sections => (sections[0].rows.length ? null : 'No indexed view in this database.')
    },
    P15: {
        scope: 'database',
        sections: [
            { title: 'Procedures', columns: STATISTIC_COLUMNS, sql: statistics('sys.dm_exec_procedure_stats') },
            { title: 'Scalar functions', columns: STATISTIC_COLUMNS, sql: statistics('sys.dm_exec_function_stats') },
            { title: 'Triggers', columns: STATISTIC_COLUMNS, sql: statistics('sys.dm_exec_trigger_stats') }
        ],
        note: 'Since the plan is in the cache: a module recompiled or not run lately is not here.'
    },
    P18: {
        scope: 'database',
        sections: [
            { title: 'Plan guides', columns: 'name scope_type is_disabled module_name hints problem query_text', sql: `SELECT g.name, g.scope_type_desc AS scope_type, g.is_disabled, OBJECT_SCHEMA_NAME(g.scope_object_id) + '.' + OBJECT_NAME(g.scope_object_id) AS module_name, g.hints,
       v.message AS problem, LEFT(g.query_text, 1000) AS query_text
FROM sys.plan_guides g OUTER APPLY sys.fn_validate_plan_guide(g.plan_guide_id) v ORDER BY g.name` }
        ]
    },
    P22: {
        scope: 'database',
        sections: [
            { title: 'Assemblies', columns: 'name permission_set_desc created modified files clr_name', sql: `SELECT a.name, a.permission_set_desc, CONVERT(varchar(19), a.create_date, 120) AS created, CONVERT(varchar(19), a.modify_date, 120) AS modified,
       (SELECT STRING_AGG(f.name, ', ') FROM sys.assembly_files f WHERE f.assembly_id = a.assembly_id) AS files, a.clr_name FROM sys.assemblies a WHERE a.is_user_defined = 1 ORDER BY a.name` },
            { title: 'What is made of them', columns: 'assembly_name object_name type_desc clr_method', sql: `SELECT a.name AS assembly_name, OBJECT_SCHEMA_NAME(m.object_id) + '.' + OBJECT_NAME(m.object_id) AS object_name, o.type_desc, m.assembly_class + '.' + m.assembly_method AS clr_method
FROM sys.assembly_modules m JOIN sys.assemblies a ON a.assembly_id = m.assembly_id JOIN sys.objects o ON o.object_id = m.object_id ORDER BY 1, 2` },
            { title: 'Server options', columns: 'name value_in_use', sql: "SELECT name, CAST(value_in_use AS int) AS value_in_use FROM sys.configurations WHERE name LIKE 'clr %' ORDER BY name", optional: true }
        ]
    }
};

const lists = {
    programModules: databaseList("SELECT SCHEMA_NAME(o.schema_id) + '.' + o.name AS name FROM sys.objects o JOIN sys.sql_modules m ON m.object_id = o.object_id WHERE o.is_ms_shipped = 0 AND o.type <> 'V' ORDER BY 1"),
    ddlTriggers: databaseList('SELECT name FROM sys.triggers WHERE parent_class = 0 AND is_ms_shipped = 0 ORDER BY name'),
    planGuides: databaseList('SELECT name FROM sys.plan_guides ORDER BY name'),
    assemblies: databaseList('SELECT name FROM sys.assemblies WHERE is_user_defined = 1 ORDER BY name')
};

module.exports = { scripts, reports, lists };
