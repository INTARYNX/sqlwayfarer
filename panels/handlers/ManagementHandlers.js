'use strict';

const { moduleScript } = require('../../database/sqlHeader');
const { buildManagementScript, splitObjectName } = require('../../database/managementScripts');
const { readSchemaModel } = require('../../database/schemaCatalog');
const { buildDatabaseScript } = require('../../database/databaseScript');
const ManagementReports = require('../../database/managementReports');
const { ActivitySampler } = require('../../database/managementActivity');
const { ENGINE_SQL, describeEngine, writesCompressedBackups } = require('../../database/serverVersion');
const management = require('../../database/management');
const { readers: CURRENT, readCurrent } = require('../../database/management/current');
const { RIGHTS_SQL, leftOut } = require('../../database/permissionErrors');
const { choiceParam } = ManagementReports;

// === Management handler ====================================================
// Reports (database/managementReports.js) are read-only SELECT / DMV queries
// run on the tab's own connection and rendered in the Management tab. Scripts
// are only text: they are posted as scriptGenerated (preview false) and land in
// a new query tab. Nothing here runs a management action or writes to the
// database.
class ManagementHandlers {
    constructor(post, { connectionManager, databaseService, scriptGeneratorService }) {
        this._post = post;
        this._connectionManager = connectionManager;
        this._databaseService = databaseService;
        this._scriptGeneratorService = scriptGeneratorService;
        this._reports = new ManagementReports({ connectionManager, databaseService });
        this._activity = new ActivitySampler(this._reports);
    }

    // One sample of the live Activity monitor: the sampler keeps the previous counters, so the rates
    // are the difference with the last sample. `reset` starts again from nothing.
    async handleActivitySample(reset, requestId) {
        try {
            if (reset) this._activity.reset();
            const sample = await this._activity.sample();
            this._post({ command: 'managementActivityResult', requestId, sample });
        } catch (error) {
            this._post({ command: 'managementActivityResult', requestId, error: error.message });
        }
    }

    async handleReport(action, database, params, requestId) {
        try {
            const report = await this._report(action, database || null, params || {});
            const missing = await this._leftOut(report, database || null);
            if (missing) report.note = [report.note, missing].filter(Boolean).join(' ');
            this._post({
                command: 'managementReportResult',
                action,
                database: database || null,
                requestId,
                report
            });
        } catch (error) {
            this._post({
                command: 'managementReportResult',
                action,
                database: database || null,
                requestId,
                error: error.message
            });
        }
    }

    // What the server left out of the report without a word, for want of a permission.
    async _leftOut(report, database) {
        if (!report || !report.sql || report.layout === 'overview') return '';
        try {
            return leftOut(report.sql, (await this._rows(null, RIGHTS_SQL, { database: database || 'master' }))[0]);
        } catch {
            return '';
        }
    }

    async handleScript(action, database, params) {
        try {
            const result = await this._script(action, database || null, params || {});
            const message = {
                command: 'scriptGenerated',
                objectName: action,
                scriptType: 'management',
                script: result.script,
                preview: false
            };
            if (result.database) message.database = result.database;
            this._post(message);
        } catch (error) {
            this._post({ command: 'managementError', action, message: error.message });
        }
    }

    // === Option lists for parameter controls ===============================
    // Server-fed lists for the selects of the Management tab. Every query is
    // read-only metadata on the tab's connection.

    // Each list is posted as soon as it is read, so a select is filled without waiting
    // for the slowest list of the batch.
    async handleOptions(database, requests, requestId) {
        for (const request of requests || []) {
            let result;
            try {
                result = await this._optionLookup(request.kind, database || null, request.tableName || null);
            } catch (error) {
                result = { error: error.message };
            }
            this._post({ command: 'managementOptionsResult', requestId, database: database || null, results: { [request.key]: result } });
        }
    }

    _optionRows(rows, label) {
        return (rows || []).map(row => {
            const value = row.name === undefined ? row.value : row.name;
            return { value: String(value), label: label ? label(row) : String(value) };
        });
    }

    async _optionLookup(kind, database, tableName) {
        const requireDb = () => this._requireDatabase(database);
        const tableParts = () => {
            const raw = String(tableName == null ? '' : tableName).trim();
            if (!raw) throw new Error('Select a table first.');
            return splitObjectName(raw, 'Table name');
        };
        // The current settings of what the form names: { values }, for its untouched fields.
        if (kind.startsWith('current:')) return readCurrent(CURRENT, this._reader(), kind.slice(8), database, tableName);
        if (management.lists[kind]) {
            const list = management.lists[kind];
            return list.read(this._reader(), list.scope === 'server' ? null : requireDb(), tableName);
        }
        switch (kind) {
            case 'databases': {
                const rows = await this._rows(null, `
                    SELECT name FROM sys.databases
                    ORDER BY CASE WHEN database_id <= 4 THEN 0 ELSE 1 END, name`);
                return { options: this._optionRows(rows) };
            }
            case 'serverOptions': {
                const rows = await this._rows(null, `
                    SELECT name, CAST(value_in_use AS nvarchar(64)) AS current_value
                    FROM sys.configurations ORDER BY name`);
                return { options: this._optionRows(rows, row => `${row.name} (current: ${row.current_value})`) };
            }
            case 'paths': {
                const rows = await this._rows(null, `
                    SELECT CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS nvarchar(260)) AS backup_path,
                           CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(260)) AS data_path,
                           CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS nvarchar(260)) AS log_path`);
                const row = rows[0] || {};
                return { paths: { backup: row.backup_path || await this._registryBackupPath(), data: row.data_path || null, log: row.log_path || null } };
            }
            case 'engine': {
                // The tab greys out what this version, this edition or Azure SQL does not have.
                return this._engine();
            }
            case 'oledbProviders': {
                let names = [];
                try {
                    names = (await this._rows(null, 'EXEC master.dbo.xp_enum_oledb_providers')).map(row => String(row['Provider Name'] || '')).filter(Boolean);
                } catch {
                    // Not allowed, or not there (Linux): the providers setup installs.
                }
                const { version } = await this._engine();
                // SQL Server 2017 comes with the Native Client, and on Linux takes nothing else.
                const native = version !== null && version < 15;
                if (!names.length) names = native ? ['SQLNCLI11', 'MSDASQL'] : ['MSOLEDBSQL', 'MSOLEDBSQL19', 'MSDASQL'];
                const forSqlServer = names.filter(name => /^(MSOLEDBSQL|SQLNCLI)/i.test(name)).sort();
                if (native) forSqlServer.reverse();
                return { options: this._optionRows([...forSqlServer, ...names.filter(name => !forSqlServer.includes(name)).sort()].map(name => ({ name }))) };
            }
            case 'serverCertificates': {
                const rows = await this._rows(null, `
                    SELECT name FROM master.sys.certificates
                    WHERE name NOT LIKE '##%' AND pvt_key_encryption_type <> 'NA'
                    ORDER BY name`);
                return { options: this._optionRows(rows) };
            }
            case 'linkedServers': {
                const rows = await this._rows(null, 'SELECT name FROM sys.servers WHERE is_linked = 1 ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            case 'logins': {
                const rows = await this._rows(null, `
                    SELECT name FROM sys.server_principals
                    WHERE type IN ('S', 'U', 'G') AND name NOT LIKE '##%'
                    ORDER BY name`);
                return { options: this._optionRows(rows) };
            }
            case 'serverRoles': {
                const rows = await this._rows(null, `
                    SELECT name FROM sys.server_principals
                    WHERE type = 'R' AND name <> 'public' AND name NOT LIKE '##%'
                    ORDER BY name`);
                return { options: this._optionRows(rows) };
            }
            case 'objectPermissions':
            case 'schemaPermissions':
            case 'databasePermissions':
            case 'serverPermissions': {
                const rows = await this._rows(null, `
                    SELECT DISTINCT permission_name AS name
                    FROM sys.fn_builtin_permissions(DEFAULT)
                    WHERE class_desc = @level
                    ORDER BY permission_name`, { level: kind.replace('Permissions', '').toUpperCase() });
                return { options: this._optionRows(rows) };
            }
            case 'tables': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT SCHEMA_NAME(schema_id) + '.' + name AS name
                    FROM sys.tables WHERE is_ms_shipped = 0
                    ORDER BY SCHEMA_NAME(schema_id), name`);
                return { options: this._optionRows(rows) };
            }
            case 'views': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT SCHEMA_NAME(schema_id) + '.' + name AS name
                    FROM sys.views WHERE is_ms_shipped = 0
                    ORDER BY SCHEMA_NAME(schema_id), name`);
                return { options: this._optionRows(rows) };
            }
            case 'procedures': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT SCHEMA_NAME(schema_id) + '.' + name AS name
                    FROM sys.procedures WHERE is_ms_shipped = 0
                    ORDER BY SCHEMA_NAME(schema_id), name`);
                return { options: this._optionRows(rows) };
            }
            case 'functions': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT SCHEMA_NAME(o.schema_id) + '.' + o.name AS name
                    FROM sys.objects o
                    WHERE o.is_ms_shipped = 0 AND o.type IN ('FN', 'IF', 'TF', 'FS', 'FT')
                    ORDER BY SCHEMA_NAME(o.schema_id), o.name`);
                return { options: this._optionRows(rows) };
            }
            case 'modules': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT SCHEMA_NAME(o.schema_id) + '.' + o.name AS name,
                           CASE WHEN o.type IN ('P', 'PC') THEN 'procedure' ELSE 'function' END AS kind
                    FROM sys.objects o
                    WHERE o.is_ms_shipped = 0 AND o.type IN ('P', 'PC', 'FN', 'IF', 'TF', 'FS', 'FT')
                    ORDER BY 1`);
                return { options: this._optionRows(rows, row => `${row.name} (${row.kind})`) };
            }
            case 'triggers': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT SCHEMA_NAME(o.schema_id) + '.' + tr.name AS name
                    FROM sys.triggers tr
                    JOIN sys.objects o ON o.object_id = tr.object_id
                    WHERE tr.is_ms_shipped = 0 AND tr.parent_class_desc = 'OBJECT_OR_COLUMN'
                    ORDER BY 1`);
                return { options: this._optionRows(rows) };
            }
            case 'schemas': {
                const db = requireDb();
                const rows = await this._rows(db, 'SELECT name FROM sys.schemas ORDER BY name');
                return { options: this._optionRows(rows) };
            }
            case 'databaseFiles': {
                const db = requireDb();
                const rows = await this._rows(db, 'SELECT name FROM sys.database_files ORDER BY file_id');
                return { options: this._optionRows(rows) };
            }
            case 'objects': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT DISTINCT SCHEMA_NAME(o.schema_id) + '.' + o.name AS name
                    FROM sys.objects o
                    WHERE o.is_ms_shipped = 0 AND o.type IN ('U', 'V', 'P', 'PC', 'FN', 'IF', 'TF')
                    ORDER BY 1`);
                return { options: this._optionRows(rows) };
            }
            case 'databaseRoles': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT name FROM sys.database_principals
                    WHERE type = 'R' AND name <> 'public'
                    ORDER BY name`);
                return { options: this._optionRows(rows) };
            }
            case 'userDefinedRoles': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT name FROM sys.database_principals
                    WHERE type = 'R' AND is_fixed_role = 0 AND name <> 'public'
                    ORDER BY name`);
                return { options: this._optionRows(rows) };
            }
            case 'databaseUsers': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT name FROM sys.database_principals
                    WHERE type IN ('S', 'U', 'G')
                      AND name NOT IN ('dbo', 'guest', 'INFORMATION_SCHEMA', 'sys')
                    ORDER BY name`);
                return { options: this._optionRows(rows) };
            }
            case 'databasePrincipals': {
                const db = requireDb();
                const rows = await this._rows(db, `
                    SELECT name FROM sys.database_principals
                    WHERE type IN ('S', 'U', 'G', 'R')
                      AND name NOT IN ('INFORMATION_SCHEMA', 'sys')
                    ORDER BY name`);
                return { options: this._optionRows(rows) };
            }
            case 'indexes': {
                const db = requireDb();
                const table = tableParts();
                const rows = await this._rows(db, `
                    SELECT i.name AS name
                    FROM sys.indexes i
                    JOIN sys.tables t ON t.object_id = i.object_id
                    JOIN sys.schemas s ON s.schema_id = t.schema_id
                    WHERE s.name = @schema AND t.name = @table
                      AND i.type > 0 AND i.name IS NOT NULL
                    ORDER BY i.name`, { schema: table.schema, table: table.name });
                return { options: this._optionRows(rows) };
            }
            case 'statistics': {
                const db = requireDb();
                const table = tableParts();
                const rows = await this._rows(db, `
                    SELECT st.name AS name
                    FROM sys.stats st
                    JOIN sys.tables t ON t.object_id = st.object_id
                    JOIN sys.schemas s ON s.schema_id = t.schema_id
                    WHERE s.name = @schema AND t.name = @table
                    ORDER BY st.name`, { schema: table.schema, table: table.name });
                return { options: this._optionRows(rows) };
            }
            case 'tableTriggers': {
                const db = requireDb();
                const table = tableParts();
                const rows = await this._rows(db, `
                    SELECT tr.name AS name
                    FROM sys.triggers tr
                    JOIN sys.objects o ON o.object_id = tr.parent_id
                    JOIN sys.schemas s ON s.schema_id = o.schema_id
                    WHERE tr.is_ms_shipped = 0 AND s.name = @schema AND o.name = @table
                    ORDER BY tr.name`, { schema: table.schema, table: table.name });
                return { options: this._optionRows(rows) };
            }
            default:
                throw new Error(`Unknown option list '${kind}'.`);
        }
    }

    // Before SQL Server 2019 the backup folder is not a server property, only a registry value.
    async _registryBackupPath() {
        try {
            const rows = await this._rows(null, `
                EXEC master.dbo.xp_instance_regread N'HKEY_LOCAL_MACHINE',
                    N'Software\\Microsoft\\MSSQLServer\\MSSQLServer', N'BackupDirectory'`);
            return (rows[0] && rows[0].Data) || null;
        } catch {
            return null;
        }
    }

    // For the file dialog of the page, which reads the folders of the server.
    rows(database, sql, params) {
        return this._rows(database, sql, params);
    }

    // What the scripts of database/management read the server with.
    _reader() {
        return {
            rows: (database, sql, params) => this._rows(database, sql, params),
            engine: () => this._engine(),
            definition: (database, objectName) => this._databaseService.getObjectDefinition(database, objectName)
        };
    }

    async _engine() {
        return describeEngine((await this._rows(null, ENGINE_SQL))[0]);
    }

    // Without a path there is no script to write: the server is not asked.
    async _compressedBackup(params) {
        return !String(params.path || '').trim() || writesCompressedBackups(await this._engine());
    }

    _requireDatabase(database) {
        return this._reports.requireDatabase(database);
    }

    _rows(database, sql, params) {
        return this._reports.rows(database, sql, params);
    }

    // The files a backup holds. A backup the server cannot read now (another machine's path) leaves
    // the script with the files of the form.
    async _backupFiles(path) {
        try {
            const rows = await this._rows(null, 'RESTORE FILELISTONLY FROM DISK = @path', { path: String(path || '') });
            return rows.map(row => ({ name: row.LogicalName, path: row.PhysicalName }));
        } catch {
            return [];
        }
    }

    async _tables(database) {
        const rows = await this._rows(database, `
            SELECT SCHEMA_NAME(schema_id) AS schema_name, name AS table_name
            FROM sys.tables WHERE is_ms_shipped = 0
            ORDER BY SCHEMA_NAME(schema_id), name`);
        return rows.map(row => ({ schema: row.schema_name, name: row.table_name }));
    }

    async _objectType(database, objectName) {
        const { schema, name } = splitObjectName(objectName);
        const qualifiedName = `${schema}.${name}`;
        const types = await this._databaseService.getObjectTypes(database, [qualifiedName]);
        const type = types[qualifiedName.toLowerCase()];
        if (!type) throw new Error(`Object ${qualifiedName} was not found in ${database}.`);
        return type;
    }

    async _existingScript(database, objectName, objectType, scriptType) {
        if (!this._scriptGeneratorService) throw new Error('The script generator is not available.');
        return this._scriptGeneratorService.generateScript(database, objectName, objectType, scriptType);
    }

    // === Scripts ============================================================

    async _script(action, database, params) {
        const p = params || {};
        const requiredObject = label => {
            const raw = String(p.objectName == null ? '' : p.objectName).trim();
            if (!raw) throw new Error(`${label} is required.`);
            return raw;
        };

        const extra = management.scripts[action];
        if (extra) {
            const db = extra.scope === 'server' ? database : this._requireDatabase(database);
            const context = extra.context ? await extra.context(this._reader(), db, p) : {};
            return { script: extra.build(p, db, context), database: extra.scope === 'database' ? db : null };
        }

        // Existing "Script as" actions: the generator service already does them.
        switch (action) {
            case 'T2': return { script: await this._existingScript(this._requireDatabase(database), requiredObject('Table name'), 'Table', 'create'), database };
            case 'T3': return { script: await this._existingScript(this._requireDatabase(database), requiredObject('Table name'), 'Table', 'select'), database };
            case 'T4': return { script: await this._existingScript(this._requireDatabase(database), requiredObject('Table name'), 'Table', 'insert'), database };
            case 'T5': return { script: await this._existingScript(this._requireDatabase(database), requiredObject('Table name'), 'Table', 'update'), database };
            case 'V2': return { script: await this._existingScript(this._requireDatabase(database), requiredObject('View name'), 'View', 'select'), database };
            case 'V3': return { script: await this._existingScript(this._requireDatabase(database), requiredObject('View name'), 'View', 'create'), database };
            case 'V4': return { script: await this._existingScript(this._requireDatabase(database), requiredObject('View name'), 'View', 'dropcreate'), database };
            case 'P2': return { script: await this._existingScript(this._requireDatabase(database), requiredObject('Procedure name'), 'Procedure', 'exec'), database };
            case 'P3': return { script: await this._existingScript(this._requireDatabase(database), requiredObject('Function name'), 'Function', 'select'), database };
            case 'P4':
            case 'P5': {
                const db = this._requireDatabase(database);
                const objectName = requiredObject('Procedure or function name');
                const type = await this._objectType(db, objectName);
                if (!['Procedure', 'Function'].includes(type)) throw new Error('Only a procedure or a function can be scripted here.');
                return { script: await this._existingScript(db, objectName, type, action === 'P4' ? 'create' : 'dropcreate'), database: db };
            }
            case 'P6':
            case 'P8': {
                const db = this._requireDatabase(database);
                const objectName = requiredObject('Procedure or function name');
                const type = await this._objectType(db, objectName);
                if (!['Procedure', 'Function'].includes(type)) throw new Error('Only a procedure or a function can be scripted here.');
                return { script: buildManagementScript(action, db, p, { objectType: type }), database: db };
            }
            case 'P10': {
                const db = this._requireDatabase(database);
                const objectName = requiredObject('Trigger name');
                const mode = choiceParam(p.mode, 'Mode', ['CREATE', 'DROP'], 'CREATE');
                let definition = null;
                if (mode === 'CREATE') {
                    const module = await this._databaseService.getObjectModule(db, objectName);
                    definition = module && moduleScript(module);
                    if (!definition) throw new Error(`No definition is available for ${objectName} (it may be encrypted or missing).`);
                }
                return { script: buildManagementScript('P10', db, p, { definition }), database: db };
            }
            case 'B4':
            case 'B5': {
                const db = this._requireDatabase(database);
                return { script: buildManagementScript(action, db, p, { compression: await this._compressedBackup(p) }), database: null };
            }
            case 'B6': {
                const db = this._requireDatabase(database);
                const rows = await this._rows(null, 'SELECT recovery_model_desc FROM sys.databases WHERE name = @database', { database: db });
                const recoveryModel = rows[0] ? rows[0].recovery_model_desc : null;
                return { script: buildManagementScript('B6', db, p, { recoveryModel, compression: await this._compressedBackup(p) }), database: null };
            }
            case 'B20': {
                const db = this._requireDatabase(database);
                const files = await this._rows(db, `
                    SELECT f.name, f.physical_name, f.type_desc, f.size, f.max_size, f.growth, f.is_percent_growth,
                           ds.name AS filegroup, ds.type AS filegroup_type, ds.is_default
                    FROM sys.database_files f
                    LEFT JOIN sys.data_spaces ds ON ds.data_space_id = f.data_space_id
                    ORDER BY f.file_id`);
                const optionsRows = await this._rows(db, `
                    SELECT collation_name, compatibility_level, recovery_model_desc, is_read_committed_snapshot_on, snapshot_isolation_state,
                           is_auto_close_on, is_auto_shrink_on, is_auto_create_stats_on, is_auto_update_stats_on, is_auto_update_stats_async_on,
                           is_recursive_triggers_on, is_trustworthy_on, is_parameterization_forced, is_broker_enabled, is_query_store_on
                    FROM sys.databases WHERE name = DB_NAME()`);
                return { script: buildManagementScript('B20', db, p, { files, options: optionsRows[0] || {} }), database: null };
            }
            case 'B8': return { script: buildManagementScript('B8', null, p, { backupFiles: await this._backupFiles(p.path) }), database: null };
            case 'I6': {
                const db = this._requireDatabase(database);
                const table = splitObjectName(p.tableName, 'Table name');
                const rows = await this._rows(db, `
                    SELECT CASE WHEN i.is_primary_key = 1 THEN 'primary key' ELSE 'unique constraint' END AS constraint_kind
                    FROM sys.indexes i
                    JOIN sys.tables t ON t.object_id = i.object_id
                    JOIN sys.schemas s ON s.schema_id = t.schema_id
                    WHERE s.name = @schema AND t.name = @table AND i.name = @index
                      AND (i.is_primary_key = 1 OR i.is_unique_constraint = 1)`, { schema: table.schema, table: table.name, index: String(p.indexName || '') });
                return { script: buildManagementScript('I6', db, p, { constraint: rows[0] && rows[0].constraint_kind }), database: db };
            }
            case 'SEC13': {
                const db = this._requireDatabase(database);
                const name = { name: String(p.principalName || '') };
                const schemas = await this._rows(db, 'SELECT s.name AS schema_name FROM sys.schemas s WHERE s.principal_id = DATABASE_PRINCIPAL_ID(@name) ORDER BY s.name', name);
                const members = p.kind === 'ROLE'
                    ? await this._rows(db, 'SELECT USER_NAME(member_principal_id) AS member_name FROM sys.database_role_members WHERE role_principal_id = DATABASE_PRINCIPAL_ID(@name) ORDER BY 1', name)
                    : [];
                return {
                    script: buildManagementScript('SEC13', db, p, {
                        schemas: schemas.map(row => row.schema_name).filter(Boolean),
                        members: members.map(row => row.member_name).filter(Boolean)
                    }),
                    database: db
                };
            }
            case 'I12': {
                const db = this._requireDatabase(database);
                const mode = choiceParam(p.mode, 'Action', ['CREATE', 'DROP'], 'CREATE');
                const tableRaw = String(p.tableName == null ? '' : p.tableName).trim();
                if (!tableRaw) throw new Error('Table name is required.');
                const table = splitObjectName(tableRaw, 'Table name');
                const context = {};
                if (mode === 'CREATE') {
                    const lookup = { schema: table.schema, table: table.name };
                    const keys = await this._rows(db, `
                        SELECT TOP (1) i.name AS key_index
                        FROM sys.indexes i
                        JOIN sys.tables t ON t.object_id = i.object_id
                        JOIN sys.schemas s ON s.schema_id = t.schema_id
                        WHERE s.name = @schema AND t.name = @table AND i.type > 0 AND i.name IS NOT NULL
                          AND (i.is_primary_key = 1 OR i.is_unique_constraint = 1 OR (i.is_unique = 1 AND i.has_filter = 0))
                        ORDER BY CASE WHEN i.is_primary_key = 1 THEN 0 WHEN i.is_unique_constraint = 1 THEN 1 ELSE 2 END, i.index_id`, lookup);
                    if (!keys.length) throw new Error(`No primary key or unique index was found on ${table.schema}.${table.name} to use as the full-text key.`);
                    context.keyIndex = keys[0].key_index;
                    const columns = await this._rows(db, `
                        SELECT c.name AS column_name, ty.name AS type_name
                        FROM sys.columns c
                        JOIN sys.tables t ON t.object_id = c.object_id
                        JOIN sys.schemas s ON s.schema_id = t.schema_id
                        JOIN sys.types ty ON ty.user_type_id = c.user_type_id
                        WHERE s.name = @schema AND t.name = @table AND c.is_computed = 0
                          AND ty.name IN ('char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext', 'xml', 'image')
                        ORDER BY c.column_id`, lookup);
                    context.columns = columns.map(row => row.column_name);
                    if (context.columns.length === 0) throw new Error(`No text column was found on ${table.schema}.${table.name}.`);
                }
                return { script: buildManagementScript('I12', db, p, context), database: db };
            }
            case 'B29': {
                const db = this._requireDatabase(database);
                const model = await readSchemaModel(this._connectionManager, db);
                return { script: buildDatabaseScript(model, { now: new Date() }), database: db };
            }
            case 'I5': {
                const db = this._requireDatabase(database);
                const tableRaw = String(p.tableName == null ? '' : p.tableName).trim();
                const indexName = String(p.indexName == null ? '' : p.indexName).trim();
                if (!tableRaw) throw new Error('Table name is required.');
                if (!indexName) throw new Error('Index name is required.');
                const table = splitObjectName(tableRaw, 'Table name');
                const lookup = { schema: table.schema, table: table.name, index: indexName };
                const metaRows = await this._rows(db, `
                    SELECT i.name AS index_name, i.type_desc, i.is_unique, i.is_primary_key, i.is_unique_constraint,
                           i.has_filter, i.filter_definition, i.fill_factor, i.is_padded, i.ignore_dup_key,
                           i.allow_row_locks, i.allow_page_locks, i.is_disabled,
                           (SELECT st.no_recompute FROM sys.stats st WHERE st.object_id = i.object_id AND st.stats_id = i.index_id) AS no_recompute,
                           ds.name AS data_space, ds.type AS data_space_type, ds.is_default AS data_space_is_default,
                           (SELECT MIN(p.data_compression_desc) FROM sys.partitions p WHERE p.object_id = i.object_id AND p.index_id = i.index_id) AS compression_min,
                           (SELECT MAX(p.data_compression_desc) FROM sys.partitions p WHERE p.object_id = i.object_id AND p.index_id = i.index_id) AS compression_max,
                           (SELECT COUNT(*) FROM sys.partitions p WHERE p.object_id = i.object_id AND p.index_id = i.index_id) AS partition_count
                    FROM sys.indexes i
                    JOIN sys.tables t ON t.object_id = i.object_id
                    JOIN sys.schemas s ON s.schema_id = t.schema_id
                    LEFT JOIN sys.data_spaces ds ON ds.data_space_id = i.data_space_id
                    WHERE s.name = @schema AND t.name = @table AND i.name = @index AND i.type > 0`, lookup);
                if (!metaRows.length) throw new Error(`Index ${indexName} was not found on ${table.schema}.${table.name}.`);
                const columnRows = await this._rows(db, `
                    SELECT c.name AS column_name, ic.is_included_column, ic.is_descending_key, ic.key_ordinal, ic.index_column_id
                    FROM sys.indexes i
                    JOIN sys.tables t ON t.object_id = i.object_id
                    JOIN sys.schemas s ON s.schema_id = t.schema_id
                    JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                    JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                    WHERE s.name = @schema AND t.name = @table AND i.name = @index
                    ORDER BY ic.is_included_column, ic.key_ordinal, ic.index_column_id`, lookup);
                const meta = metaRows[0];
                // A partition scheme is not scripted; a plain filegroup is, unless it is the default one.
                const partitioned = String(meta.data_space_type || '').trim() === 'PS' || Number(meta.partition_count) > 1;
                const onFileGroup = String(meta.data_space_type || '').trim() === 'FG' && Number(meta.data_space_is_default) !== 1;
                const compressionVaries = meta.compression_min != null && meta.compression_min !== meta.compression_max;
                const indexMeta = {
                    schema: table.schema,
                    table: table.name,
                    name: indexName,
                    type_desc: meta.type_desc,
                    is_unique: Number(meta.is_unique) === 1,
                    is_primary_key: Number(meta.is_primary_key) === 1,
                    is_unique_constraint: Number(meta.is_unique_constraint) === 1,
                    has_filter: Number(meta.has_filter) === 1,
                    filter_definition: meta.filter_definition,
                    fill_factor: meta.fill_factor,
                    is_padded: Number(meta.is_padded) === 1,
                    is_disabled: Number(meta.is_disabled) === 1,
                    no_recompute: Number(meta.no_recompute) === 1,
                    ignore_dup_key: Number(meta.ignore_dup_key) === 1,
                    allow_row_locks: meta.allow_row_locks === undefined ? true : Number(meta.allow_row_locks) === 1,
                    allow_page_locks: meta.allow_page_locks === undefined ? true : Number(meta.allow_page_locks) === 1,
                    compression: compressionVaries ? null : (meta.compression_min || null),
                    fileGroup: onFileGroup ? meta.data_space : null,
                    partitioned: partitioned || compressionVaries,
                    keyColumns: columnRows
                        .filter(row => Number(row.is_included_column) === 0)
                        .map(row => ({ name: row.column_name, descending: Number(row.is_descending_key) === 1 })),
                    includedColumns: columnRows.filter(row => Number(row.is_included_column) === 1).map(row => row.column_name)
                };
                return { script: buildManagementScript('I5', db, p, { indexMeta }), database: db };
            }
            case 'SEC15': {
                const db = this._requireDatabase(database);
                const userName = String(p.userName == null ? '' : p.userName).trim();
                const context = {};
                if (choiceParam(p.mode, 'Action', ['MAP', 'CREATE_LOGIN'], 'MAP') === 'CREATE_LOGIN') {
                    if (!userName) throw new Error('User is required.');
                    const rows = await this._rows(db, 'SELECT CONVERT(varchar(200), sid, 1) AS sid_hex, type FROM sys.database_principals WHERE name = @user AND type IN (\'S\', \'U\', \'G\')', { user: userName });
                    if (!rows.length) throw new Error(`The user ${userName} was not found in ${db}.`);
                    context.sidHex = rows[0].sid_hex;
                    context.userType = String(rows[0].type).trim();
                }
                return { script: buildManagementScript('SEC15', db, p, context), database: db };
            }
            case 'M1':
            case 'M3': {
                const db = this._requireDatabase(database);
                const tableRaw = String(p.tableName == null ? '' : p.tableName).trim();
                const context = {};
                if (!tableRaw) context.tables = await this._tables(db);
                if (action === 'M1') {
                    context.columnstores = await this._rows(db, `
                        SELECT SCHEMA_NAME(t.schema_id) AS schema_name, t.name AS table_name, i.name AS index_name
                        FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id
                        WHERE i.type IN (5, 6)`);
                }
                return { script: buildManagementScript(action, db, p, context), database: db };
            }
            default:
                break;
        }

        // Server-level scripts: no database context needed.
        if (['S6', 'S11', 'S18', 'S19', 'S20', 'S23', 'SEC2', 'SEC3', 'SEC4', 'SEC12'].includes(action)) {
            return { script: buildManagementScript(action, database, p), database: null };
        }

        // Restores and attach name their own target; they need no selected database nor USE.
        if (['B7', 'B10', 'B15'].includes(action)) {
            return { script: buildManagementScript(action, database, p), database: null };
        }

        // Database scripts name the database explicitly and must not USE it.
        if (['B2', 'B12', 'B13', 'B14', 'B17', 'B18', 'B19', 'B23', 'B26', 'B27'].includes(action)) {
            const db = this._requireDatabase(database);
            return { script: buildManagementScript(action, db, p), database: null };
        }

        // DBCC CHECKDB / UPDATEUSAGE / SHRINKDATABASE name the database themselves.
        if (['M4', 'M6', 'M8'].includes(action)) {
            const db = this._requireDatabase(database);
            return { script: buildManagementScript(action, db, p), database: null };
        }

        // DBCC FREEPROCCACHE is server-wide.
        if (action === 'M7') {
            return { script: buildManagementScript(action, database, p), database: null };
        }

        // Everything else is database-scoped: the script runs in the selected database (B28 too: its
        // DBCC SHRINKFILE only knows the files of the current database).
        const db = this._requireDatabase(database);
        return { script: buildManagementScript(action, db, p), database: db };
    }

    // === Reports ============================================================

    async _report(action, database, params) {
        return this._reports.run(action, database, params);
    }
}

module.exports = ManagementHandlers;
