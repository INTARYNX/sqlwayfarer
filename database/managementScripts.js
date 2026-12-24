'use strict';

const { bracketIdentifier, escapeLiteral } = require('./sqlIdentifier');
const parseObjectName = require('./parseObjectName');
const { buildRename, validateNewName } = require('./instanceActions');
const { LABELS, INFORMATION_TYPES, RANKS, NO_RANK, buildClassificationScript } = require('./dataClassification');

// === SQL builders of the Management tab ====================================
// Every function returns the T-SQL text that is put in a new query tab: nothing
// here is ever executed. Identifiers are bracketed and literals escaped, the
// same way as everywhere else in the extension. Values that come from the
// server (index metadata, database files, definitions) are passed in a context
// object by the handler, so the builders stay pure and unit-testable.

function text(value) {
    return String(value == null ? '' : value).trim();
}

// What is typed one per line, or separated by commas. A name with a comma is in brackets.
function splitList(value) {
    return (String(value == null ? '' : value).match(/(?:\[(?:[^\]]|\]\])*\]|[^\r\n,])+/g) || []).map(item => item.trim()).filter(Boolean);
}

// "[Full name]" -> "Full name".
function bareName(name) {
    const inside = /^\[((?:[^\]]|\]\])*)\]$/.exec(name);
    return inside ? inside[1].replace(/\]\]/g, ']') : name;
}

function required(value, label) {
    const result = text(value);
    if (!result) throw new Error(`${label} is required.`);
    return result;
}

function literal(value) {
    return `N'${escapeLiteral(value)}'`;
}

function databaseName(database) {
    return bracketIdentifier(required(database, 'Database'));
}

function qualified(schema, name) {
    return `${bracketIdentifier(schema)}.${bracketIdentifier(name)}`;
}

function splitObjectName(raw, label = 'Object name') {
    const name = required(raw, label);
    const parsed = parseObjectName(name);
    if (!parsed.objectName) throw new Error(`${label} is required.`);
    return { schema: parsed.schema || 'dbo', name: parsed.objectName };
}

function qualifiedObject(raw, label) {
    const { schema, name } = splitObjectName(raw, label);
    return qualified(schema, name);
}

function integer(value, label, min, max) {
    const raw = text(value);
    if (!/^-?\d+$/.test(raw)) throw new Error(`${label} must be a whole number.`);
    const number = Number(raw);
    if (!Number.isFinite(number) || number < min || number > max) {
        throw new Error(`${label} must be between ${min} and ${max}.`);
    }
    return number;
}

function optionalInteger(value, label, min, max) {
    if (text(value) === '') return null;
    return integer(value, label, min, max);
}

function choice(value, label, allowed, fallback) {
    const raw = text(value).toUpperCase() || fallback;
    const found = allowed.find(item => item === raw || item.toUpperCase() === raw);
    if (found === undefined) throw new Error(`${label} must be one of: ${allowed.join(', ')}.`);
    return found;
}

function warning(message, body) {
    return `-- Warning: ${message}\n${body}`;
}

function pickedChoice(value, label, allowed, fallback) {
    const raw = text(value) || fallback;
    const found = allowed.find(item => item.toLowerCase() === raw.toLowerCase());
    if (!found) throw new Error(`${label} must be one of: ${allowed.join(', ')}.`);
    return found;
}

// A script that acts on a database by name runs from master: a session that sits
// in the database itself cannot drop, detach, rename, take offline or restore over
// it ("Cannot drop database ... because it is currently in use").
function fromMaster(body) {
    return `USE [master];\nGO\n${body}`;
}

// `compression` is false on the editions that cannot write a compressed backup.
function backupScript(keyword, database, params, context, options = {}) {
    const p = params || {};
    const path = required(p.path, 'Backup file');
    const count = optionalInteger(p.files, 'Split over (files)', 1, 64) || 1;
    // D:\Backups\a.bak on three files: a_1of3.bak, a_2of3.bak, a_3of3.bak
    const paths = count === 1 ? [path] : Array.from({ length: count }, (_, i) => path.replace(/(\.[^.\\/]*)?$/, ext => `_${i + 1}of${count}${ext}`));
    const devices = paths.map(item => `DISK = ${literal(item)}`).join(',\n   ');
    const certificate = text(p.certificate);
    // An encrypted backup is always written to a new media set.
    const init = choice(p.existing, 'If the file exists', ['OVERWRITE', 'APPEND'], options.existing || 'OVERWRITE') === 'OVERWRITE' ? 'INIT' : 'NOINIT';
    const media = certificate ? 'FORMAT' : init;
    const encryption = certificate ? `ENCRYPTION (ALGORITHM = AES_256, SERVER CERTIFICATE = ${bracketIdentifier(certificate)})` : null;
    const withList = [options.extra, media, context.compression === false ? null : 'COMPRESSION', encryption, 'CHECKSUM', 'STATS = 10'].filter(Boolean).join(', ');
    let script = `${keyword} ${databaseName(database)} TO ${devices}\nWITH ${withList};`;
    if (choice(p.verify, 'Verify after', ['NO', 'YES'], 'NO') === 'YES') {
        // LOADHISTORY is of no use here; the last backup set of the file is the one just written.
        const position = `(SELECT TOP (1) position FROM msdb.dbo.backupset WHERE database_name = ${literal(required(database, 'Database'))} ORDER BY backup_set_id DESC)`;
        script += `\nGO\nDECLARE @position int = ${position};\nRESTORE VERIFYONLY FROM ${devices}\nWITH FILE = @position, CHECKSUM;`;
    }
    if (certificate) script = `-- The backup cannot be restored without the certificate and its private key: keep a backup of both elsewhere.\n${script}`;
    return certificate && init === 'NOINIT' ? warning('an encrypted backup is written over the file (FORMAT): it cannot be added to it.', script) : script;
}

// REPLACE overwrites a database of the same name: it is only there when asked for.
function restoreWithClause(recovery, replace) {
    const options = [];
    if (replace) options.push('REPLACE');
    options.push(recovery, 'STATS = 10');
    return options.join(', ');
}

function restoreReplace(value) {
    return choice(value, 'Replace', ['NO', 'YES'], 'NO') === 'YES';
}

function replaceWarning(replace, body) {
    return replace ? warning('REPLACE overwrites the existing database of the same name.', body) : body;
}

// A key column is a name, or { name, descending } when the sort direction is known.
function indexColumn(column) {
    if (column && typeof column === 'object') {
        return `${bracketIdentifier(column.name)}${column.descending ? ' DESC' : ''}`;
    }
    return bracketIdentifier(column);
}

function buildCreateIndex(context) {
    const meta = context && context.indexMeta;
    if (!meta) throw new Error('The index metadata is missing.');
    const typeDesc = String(meta.type_desc || '').toUpperCase();
    if (!typeDesc.includes('CLUSTERED') && !typeDesc.includes('NONCLUSTERED')) {
        throw new Error('Only rowstore (clustered or nonclustered) indexes can be scripted here.');
    }
    const typeWord = typeDesc.includes('NONCLUSTERED') ? 'NONCLUSTERED' : 'CLUSTERED';
    const keyColumns = meta.keyColumns || [];
    if (keyColumns.length === 0) throw new Error('The index has no key column.');
    const table = qualified(meta.schema, meta.table);
    let script = `CREATE ${meta.is_unique ? 'UNIQUE ' : ''}${typeWord} INDEX ${bracketIdentifier(meta.name)} ON ${table} (${keyColumns.map(indexColumn).join(', ')})`;
    if (meta.includedColumns && meta.includedColumns.length) {
        script += `\nINCLUDE (${meta.includedColumns.map(bracketIdentifier).join(', ')})`;
    }
    if (meta.has_filter && meta.filter_definition) script += `\nWHERE ${meta.filter_definition}`;
    const options = [];
    if (Number(meta.fill_factor) > 0) options.push(`FILLFACTOR = ${Number(meta.fill_factor)}`);
    if (meta.is_padded) options.push('PAD_INDEX = ON');
    if (meta.ignore_dup_key) options.push('IGNORE_DUP_KEY = ON');
    if (meta.allow_row_locks === false) options.push('ALLOW_ROW_LOCKS = OFF');
    if (meta.allow_page_locks === false) options.push('ALLOW_PAGE_LOCKS = OFF');
    if (meta.no_recompute) options.push('STATISTICS_NORECOMPUTE = ON');
    if (meta.compression && String(meta.compression).toUpperCase() !== 'NONE') {
        options.push(`DATA_COMPRESSION = ${String(meta.compression).toUpperCase()}`);
    }
    if (options.length) script += `\nWITH (${options.join(', ')})`;
    if (meta.fileGroup) script += `\nON ${bracketIdentifier(meta.fileGroup)}`;
    script += ';';
    // A new index is enabled: one that was disabled is disabled again.
    if (meta.is_disabled) script += `\nALTER INDEX ${bracketIdentifier(meta.name)} ON ${table} DISABLE;`;
    const notes = [];
    if (meta.is_primary_key || meta.is_unique_constraint) {
        notes.push('-- Note: this index backs a PRIMARY KEY or UNIQUE constraint; recreate the constraint to keep its definition.');
    }
    if (meta.partitioned) {
        notes.push('-- Note: the index is partitioned; its partition scheme (and any per-partition compression) is not scripted.');
    }
    return notes.length ? `${notes.join('\n')}\n${script}` : script;
}

// MAXSIZE is an int in KB: a file of more than 2 TB does not parse, so the
// size is clamped to the largest value the server accepts.
const MAX_SIZE_KB = 2147483647;

function buildCreateDatabase(database, context) {
    const name = required(database, 'Database');
    const files = (context && context.files) || [];
    if (files.length === 0) throw new Error('No database file was found to script.');
    const fileLine = file => {
        const sizeKb = Math.max(1, Math.round(Number(file.size) * 8));
        const parts = [
            `NAME = ${literal(file.name)}`,
            `FILENAME = ${literal(file.physical_name)}`,
            `SIZE = ${sizeKb}KB`
        ];
        const maxSize = Number(file.max_size);
        if (maxSize === -1) parts.push('MAXSIZE = UNLIMITED');
        else if (maxSize > 0) parts.push(`MAXSIZE = ${Math.min(Math.round(maxSize * 8), MAX_SIZE_KB)}KB`);
        const growth = Number(file.growth);
        if (growth > 0) {
            const percent = Number(file.is_percent_growth) === 1;
            parts.push(`FILEGROWTH = ${percent ? `${growth}%` : `${Math.round(growth * 8)}KB`}`);
        }
        return `    (${parts.join(', ')})`;
    };
    const logs = files.filter(file => String(file.type_desc || '').toUpperCase() === 'LOG');
    const data = files.filter(file => String(file.type_desc || '').toUpperCase() !== 'LOG');
    if (data.length === 0) throw new Error('No data file was found to script.');

    // One clause per filegroup, PRIMARY first.
    const groups = new Map([['PRIMARY', []]]);
    for (const file of data) {
        const group = text(file.filegroup) || 'PRIMARY';
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(file);
    }
    const contains = file => ({ FD: ' CONTAINS FILESTREAM', FX: ' CONTAINS MEMORY_OPTIMIZED_DATA' }[text(file.filegroup_type)] || '');
    const containerLine = file => `    (NAME = ${literal(file.name)}, FILENAME = ${literal(file.physical_name)})`;
    const clauses = [...groups].filter(([, list]) => list.length).map(([group, list]) => {
        const kind = contains(list[0]);
        const head = group === 'PRIMARY' ? 'PRIMARY' : `FILEGROUP ${bracketIdentifier(group)}${kind}${Number(list[0].is_default) === 1 && kind ? ' DEFAULT' : ''}`;
        return `${head}\n${list.map(kind ? containerLine : fileLine).join(',\n')}`;
    });
    let script = '-- Generated from the current files and options; no data is copied.\n';
    script += `CREATE DATABASE ${bracketIdentifier(name)}\nON ${clauses.join(',\n')}`;
    if (logs.length) script += `\nLOG ON\n${logs.map(fileLine).join(',\n')}`;
    const options = (context && context.options) || {};
    if (options.collation_name && /^[A-Za-z0-9_]+$/.test(options.collation_name)) {
        script += `\nCOLLATE ${options.collation_name}`;
    }
    script += ';';
    const after = [];
    const level = Number(options.compatibility_level);
    if (Number.isInteger(level) && level > 0) {
        after.push(`ALTER DATABASE ${bracketIdentifier(name)} SET COMPATIBILITY_LEVEL = ${level};`);
    }
    const recovery = String(options.recovery_model_desc || '').toUpperCase();
    if (['FULL', 'BULK_LOGGED', 'SIMPLE'].includes(recovery)) {
        after.push(`ALTER DATABASE ${bracketIdentifier(name)} SET RECOVERY ${recovery};`);
    }
    const defaultGroup = data.find(file => Number(file.is_default) === 1 && file.filegroup && file.filegroup !== 'PRIMARY' && !contains(file));
    if (defaultGroup) after.push(`ALTER DATABASE ${bracketIdentifier(name)} MODIFY FILEGROUP ${bracketIdentifier(defaultGroup.filegroup)} DEFAULT;`);
    // The options that are not at the value a new database takes.
    for (const [column, usual, clause] of [
        ['is_read_committed_snapshot_on', false, 'READ_COMMITTED_SNAPSHOT ON'],
        ['is_auto_close_on', false, 'AUTO_CLOSE ON'],
        ['is_auto_shrink_on', false, 'AUTO_SHRINK ON'],
        ['is_auto_create_stats_on', true, 'AUTO_CREATE_STATISTICS OFF'],
        ['is_auto_update_stats_on', true, 'AUTO_UPDATE_STATISTICS OFF'],
        ['is_auto_update_stats_async_on', false, 'AUTO_UPDATE_STATISTICS_ASYNC ON'],
        ['is_recursive_triggers_on', false, 'RECURSIVE_TRIGGERS ON'],
        ['is_trustworthy_on', false, 'TRUSTWORTHY ON'],
        ['is_parameterization_forced', false, 'PARAMETERIZATION FORCED'],
        ['is_broker_enabled', false, 'ENABLE_BROKER'],
        ['is_query_store_on', false, 'QUERY_STORE = ON']
    ]) {
        if (options[column] != null && Boolean(options[column]) !== usual) after.push(`ALTER DATABASE ${bracketIdentifier(name)} SET ${clause};`);
    }
    if (Number(options.snapshot_isolation_state) === 1) after.push(`ALTER DATABASE ${bracketIdentifier(name)} SET ALLOW_SNAPSHOT_ISOLATION ON;`);
    if (after.length) script += '\nGO\n' + after.join('\n');
    return script;
}

function buildManagementScript(action, database, params, context) {
    const p = params || {};
    const c = context || {};
    switch (action) {
        // === Server =========================================================
        case 'S6': {
            const option = required(p.option, 'Option');
            const value = required(p.value, 'Value');
            if (!/^-?\d+$/.test(value)) throw new Error('The value must be a whole number.');
            // Most options are advanced ones: sp_configure does not know them until they are shown.
            const advanced = option.toLowerCase() === 'show advanced options' ? '' : "EXEC sp_configure N'show advanced options', 1;\nRECONFIGURE;\n";
            return warning(
                'changes a server-wide setting.',
                `${advanced}EXEC sp_configure ${literal(option)}, ${value};\nRECONFIGURE;`
            );
        }
        case 'S11': {
            const spid = integer(p.spid, 'SPID', 1, 32767);
            return warning('ends the session and rolls back its open transaction.', `KILL ${spid};`);
        }

        // === Database =======================================================
        case 'B2': {
            const option = required(p.option, 'Option').toUpperCase();
            if (!/^[A-Z_][A-Z0-9_]*$/.test(option)) throw new Error('The database option must be one word (for example RECOVERY or READ_COMMITTED_SNAPSHOT).');
            const value = required(p.value, 'Value').toUpperCase();
            if (!/^[A-Z0-9_]+$/.test(value)) throw new Error('The value must be a word or a number.');
            const termination = { WAIT: '', ROLLBACK_IMMEDIATE: ' WITH ROLLBACK IMMEDIATE', NO_WAIT: ' WITH NO_WAIT' }[choice(p.termination, 'Open transactions', ['WAIT', 'ROLLBACK_IMMEDIATE', 'NO_WAIT'], 'WAIT')];
            // The options whose value is the whole clause, or is written its own way.
            const special = {
                UPDATEABILITY: value, SERVICE_BROKER: value,
                TARGET_RECOVERY_TIME: `TARGET_RECOVERY_TIME = ${value} SECONDS`,
                AUTOMATIC_TUNING: `AUTOMATIC_TUNING (FORCE_LAST_GOOD_PLAN = ${value})`
            }[option];
            const separator = /^(COMPATIBILITY_LEVEL|DELAYED_DURABILITY|ACCELERATED_DATABASE_RECOVERY|OPTIMIZED_LOCKING|MEMORY_OPTIMIZED_ELEVATE_TO_SNAPSHOT)$/.test(option) ? ' = ' : ' ';
            return `-- Common options:
--   SET RECOVERY SIMPLE | FULL | BULK_LOGGED
--   SET COMPATIBILITY_LEVEL = 150
--   SET READ_COMMITTED_SNAPSHOT ON
--   SET READ_ONLY;  SET READ_WRITE;
--   SET AUTO_CLOSE OFF;  SET AUTO_SHRINK OFF;
--   SET PAGE_VERIFY CHECKSUM;  SET TRUSTWORTHY OFF;
${option === 'AUTOMATIC_TUNING' ? '-- The Query Store must be on ("Query Store: enable, disable, clear"): it is by default from SQL Server 2022 only.\n' : ''}${warning('changes a database setting; some options need exclusive access.', `ALTER DATABASE ${databaseName(database)} SET ${special || `${option}${separator}${value}`}${termination};`)}`;
        }
        case 'B4': {
            // COPY_ONLY keeps the backup out of the differential base.
            const copyOnly = choice(p.copyOnly, 'Copy only', ['NO', 'YES'], 'NO') === 'YES';
            return backupScript('BACKUP DATABASE', database, p, c, { extra: copyOnly ? 'COPY_ONLY' : null });
        }
        case 'B5':
            return backupScript('BACKUP DATABASE', database, p, c, { extra: 'DIFFERENTIAL' });
        case 'B6': {
            const tail = choice(p.tail, 'Tail of the log', ['NO', 'YES'], 'NO') === 'YES';
            let body = backupScript('BACKUP LOG', database, p, c, { existing: 'APPEND', extra: tail ? 'NORECOVERY' : null });
            if (tail) body = fromMaster(warning('the database is left in the RESTORING state: nobody can use it until RESTORE DATABASE … WITH RECOVERY.', body));
            return String(c.recoveryModel || '').toUpperCase() === 'SIMPLE'
                ? warning(`${text(database)} uses the SIMPLE recovery model; log backups need FULL or BULK_LOGGED.`, body)
                : body;
        }
        case 'B7': {
            const target = bracketIdentifier(required(p.target, 'Target database'));
            const recovery = choice(p.recovery, 'Recovery option', ['RECOVERY', 'NORECOVERY'], 'RECOVERY');
            const replace = restoreReplace(p.replace);
            return fromMaster(replaceWarning(replace,
                `RESTORE DATABASE ${target} FROM DISK = ${literal(required(p.path, 'Backup file'))}\nWITH ${restoreWithClause(recovery, replace)};`));
        }
        case 'B8': {
            const target = bracketIdentifier(required(p.target, 'Target database'));
            const recovery = choice(p.recovery, 'Recovery option', ['RECOVERY', 'NORECOVERY'], 'RECOVERY');
            const logicalData = required(p.logicalData, 'Data logical name');
            const dataPath = required(p.dataPath, 'Data file path');
            const logicalLog = text(p.logicalLog);
            const logPath = text(p.logPath);
            if (!!logicalLog !== !!logPath) throw new Error('The log logical name and the log file path go together.');
            const moves = [`MOVE ${literal(logicalData)} TO ${literal(dataPath)}`];
            if (logicalLog) moves.push(`MOVE ${literal(logicalLog)} TO ${literal(logPath)}`);
            // The other files the backup holds (read by the handler) go next to the data file: left
            // out, they would be restored over the files of the original database.
            const separator = dataPath.includes('/') && !dataPath.includes('\\') ? '/' : '\\';
            const folder = dataPath.slice(0, dataPath.lastIndexOf(separator) + 1);
            const known = [logicalData, logicalLog].map(name => name.toLowerCase());
            for (const file of c.backupFiles || []) {
                const logical = text(file.name);
                if (!logical || known.includes(logical.toLowerCase())) continue;
                const extension = (/\.[^.\\/]*$/.exec(text(file.path)) || [''])[0];
                moves.push(`MOVE ${literal(logical)} TO ${literal(folder + (text(p.target) + '_' + logical).replace(/[<>:"/\\|?*]/g, '_') + extension)}`);
            }
            const replace = restoreReplace(p.replace);
            const options = restoreWithClause(recovery, replace);
            return fromMaster(replaceWarning(replace,
                `RESTORE DATABASE ${target} FROM DISK = ${literal(required(p.path, 'Backup file'))}\nWITH ${moves.join(',\n     ')},\n     ${options};`));
        }
        case 'B10': {
            const target = bracketIdentifier(required(p.target, 'Target database'));
            const stopAt = required(p.stopAt, 'Point in time');
            const recovery = choice(p.recovery, 'Recovery option', ['RECOVERY', 'NORECOVERY', 'STANDBY'], 'RECOVERY');
            const position = optionalInteger(p.position, 'Backup in the file', 1, 100000) || 1;
            const options = [position > 1 ? `FILE = ${position}` : null, `STOPAT = ${literal(stopAt)}`].filter(Boolean);
            if (recovery === 'STANDBY') options.push(`STANDBY = ${literal(required(p.standbyFile, 'Standby file'))}`);
            else options.push(recovery);
            options.push('STATS = 10');
            return fromMaster(`RESTORE LOG ${target} FROM DISK = ${literal(required(p.path, 'Backup file'))}\nWITH ${options.join(', ')};`);
        }
        case 'B12': {
            const mode = choice(p.mode, 'Access mode', ['SINGLE_USER', 'RESTRICTED_USER', 'MULTI_USER'], 'SINGLE_USER');
            const db = databaseName(database);
            if (mode === 'MULTI_USER') return fromMaster(`ALTER DATABASE ${db} SET MULTI_USER;`);
            return fromMaster(warning(
                'disconnects the current users of the database.',
                `ALTER DATABASE ${db} SET ${mode} WITH ROLLBACK IMMEDIATE;\n-- To restore normal access: ALTER DATABASE ${db} SET MULTI_USER;`
            ));
        }
        case 'B13': {
            const mode = choice(p.mode, 'State', ['OFFLINE', 'ONLINE'], 'OFFLINE');
            const db = databaseName(database);
            if (mode === 'ONLINE') return fromMaster(`ALTER DATABASE ${db} SET ONLINE;`);
            return fromMaster(warning('takes the database offline; its connections are rolled back.', `ALTER DATABASE ${db} SET OFFLINE WITH ROLLBACK IMMEDIATE;`));
        }
        case 'B14': {
            const name = required(database, 'Database');
            const skip = ['TRUE', 'YES', '1'].includes(text(p.skipChecks).toUpperCase());
            const body = skip ? `EXEC sp_detach_db ${literal(name)}, N'true';` : `EXEC sp_detach_db ${literal(name)};`;
            return fromMaster(warning(
                'detaches the database; make sure no session is using it:',
                `--   ALTER DATABASE ${databaseName(name)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n${body}`
            ));
        }
        case 'B15': {
            const name = required(p.databaseName, 'Database name');
            const mdf = literal(required(p.mdfPath, 'MDF file'));
            const others = String(p.otherFiles == null ? '' : p.otherFiles).split(/\r?\n/).map(text).filter(Boolean).map(file => `,\n   (FILENAME = ${literal(file)})`).join('');
            const mode = choice(p.mode, 'Attach mode', ['ATTACH', 'ATTACH_REBUILD_LOG'], 'ATTACH');
            if (mode === 'ATTACH_REBUILD_LOG') {
                return warning('attaches existing files as they are.', `CREATE DATABASE ${bracketIdentifier(name)}\nON (FILENAME = ${mdf})${others}\nFOR ATTACH_REBUILD_LOG;`);
            }
            const ldf = literal(required(p.ldfPath, 'LDF file'));
            return warning('attaches existing files as they are.', `CREATE DATABASE ${bracketIdentifier(name)}\nON (FILENAME = ${mdf}),\n   (FILENAME = ${ldf})${others}\nFOR ATTACH;`);
        }
        case 'B17': {
            const newName = required(p.newName, 'New name');
            if (newName.toLowerCase() === text(database).toLowerCase()) throw new Error('This is already the name.');
            return fromMaster(`ALTER DATABASE ${databaseName(database)} MODIFY NAME = ${bracketIdentifier(newName)};`);
        }
        case 'B18': {
            const login = required(p.login, 'Login');
            return `ALTER AUTHORIZATION ON DATABASE::${databaseName(database)} TO ${bracketIdentifier(login)};`;
        }
        case 'B19': {
            const db = databaseName(database);
            return fromMaster(warning(
                'drops the database and all its data.',
                `ALTER DATABASE ${db} SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\nGO\nDROP DATABASE ${db};`
            ));
        }
        case 'B20':
            return buildCreateDatabase(database, c);
        case 'SEC20': {
            const mode = choice(p.mode, 'Action', ['ADD', 'DROP'], 'ADD');
            const table = splitObjectName(required(p.tableName, 'Table name'), 'Table name');
            const column = required(p.columnName, 'Column name');
            if (mode === 'DROP') return buildClassificationScript({ schema: table.schema, table: table.name, column }, { mode: 'DROP' });
            const label = pickedChoice(p.label, 'Label', LABELS, 'Confidential');
            const informationType = pickedChoice(p.informationType, 'Information type', INFORMATION_TYPES, 'Contact Info');
            const rank = pickedChoice(p.rank, 'Rank', [NO_RANK, ...RANKS], NO_RANK);
            return buildClassificationScript({ schema: table.schema, table: table.name, column, label, informationType, rank });
        }
        case 'B23': {
            const db = databaseName(database);
            const mode = choice(p.mode, 'Action', ['ENABLE', 'READ_ONLY', 'DISABLE', 'CLEAR'], 'ENABLE');
            if (mode === 'READ_ONLY') return `ALTER DATABASE ${db} SET QUERY_STORE (OPERATION_MODE = READ_ONLY);`;
            if (mode === 'DISABLE') return `ALTER DATABASE ${db} SET QUERY_STORE = OFF;`;
            if (mode === 'CLEAR') {
                return warning('removes every query, plan and runtime statistic Query Store holds.', `ALTER DATABASE ${db} SET QUERY_STORE CLEAR;`);
            }
            const capture = choice(p.captureMode, 'Capture mode', ['AUTO', 'ALL', 'NONE', 'CUSTOM'], 'AUTO');
            const maxStorage = optionalInteger(p.maxStorageMb, 'Max storage (MB)', 10, 1048576) || 1000;
            const staleDays = optionalInteger(p.staleDays, 'Keep (days)', 1, 365) || 30;
            return `ALTER DATABASE ${db} SET QUERY_STORE = ON (
    OPERATION_MODE = READ_WRITE,
    QUERY_CAPTURE_MODE = ${capture},
    MAX_STORAGE_SIZE_MB = ${maxStorage},
    CLEANUP_POLICY = (STALE_QUERY_THRESHOLD_DAYS = ${staleDays}),
    SIZE_BASED_CLEANUP_MODE = AUTO,
    INTERVAL_LENGTH_MINUTES = 60,
    WAIT_STATS_CAPTURE_MODE = ON${capture === 'CUSTOM' ? ',\n    QUERY_CAPTURE_POLICY = (STALE_CAPTURE_POLICY_THRESHOLD = 24 HOURS, EXECUTION_COUNT = 30, TOTAL_COMPILE_CPU_TIME_MS = 1000, TOTAL_EXECUTION_CPU_TIME_MS = 100)' : ''}
);`;
        }
        case 'S18': {
            const name = required(p.name, 'Linked server name');
            const dataSource = required(p.dataSource, 'Data source');
            // The list of the form is that of the providers installed on the server.
            const provider = text(p.provider) || 'MSOLEDBSQL';
            if (!/^[\w. -]{1,128}$/.test(provider)) throw new Error('Provider must be the name of an OLE DB provider.');
            const auth = choice(p.auth, 'Login', ['CURRENT', 'SQL'], 'CURRENT');
            const rpcOut = choice(p.rpcOut, 'RPC out', ['NO', 'YES'], 'NO') === 'YES';
            const server = literal(name);
            const lines = [
                `EXEC master.dbo.sp_addlinkedserver @server = ${server}, @srvproduct = N'', @provider = ${literal(provider)}, @datasrc = ${literal(dataSource)};`
            ];
            if (auth === 'SQL') {
                const remoteUser = required(p.remoteUser, 'Remote login');
                lines.push(`-- Replace the password placeholder before running.\nEXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = ${server}, @useself = N'False', @locallogin = NULL, @rmtuser = ${literal(remoteUser)}, @rmtpassword = N'<replace with the password>';`);
            } else {
                lines.push(`-- Each login connects with its own credentials (Windows authentication needs delegation between the servers).\nEXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = ${server}, @useself = N'True';`);
            }
            if (rpcOut) lines.push(`EXEC master.dbo.sp_serveroption @server = ${server}, @optname = N'rpc out', @optvalue = N'true';`);
            lines.push(`-- Then test it: EXEC sp_testlinkedserver ${server};`);
            return lines.join('\n');
        }
        case 'S19': {
            const server = literal(required(p.name, 'Linked server'));
            return `BEGIN TRY\n    EXEC sp_testlinkedserver ${server};\n    SELECT ${server} AS linked_server, N'Connection succeeded' AS result;\nEND TRY\nBEGIN CATCH\n    SELECT ${server} AS linked_server, ERROR_MESSAGE() AS result;\nEND CATCH;`;
        }
        case 'S20': {
            const server = literal(required(p.name, 'Linked server'));
            return warning('drops the linked server and its login mappings.', `EXEC master.dbo.sp_dropserver @server = ${server}, @droplogins = N'droplogins';`);
        }
        case 'I12': {
            const mode = choice(p.mode, 'Action', ['CREATE', 'DROP'], 'CREATE');
            const table = splitObjectName(required(p.tableName, 'Table name'), 'Table name');
            const target = `${bracketIdentifier(table.schema)}.${bracketIdentifier(table.name)}`;
            if (mode === 'DROP') {
                return warning('drops the full-text index and its crawl data; the full-text catalog stays.', `DROP FULLTEXT INDEX ON ${target};`);
            }
            const catalog = required(p.catalogName, 'Catalog name');
            const keyIndex = text(c.keyIndex);
            const columns = (c.columns || []).map(name => bracketIdentifier(name)).join(', ');
            if (!keyIndex || !columns) throw new Error('The full-text key index and columns could not be read from the database.');
            const tracking = choice(p.changeTracking, 'Change tracking', ['AUTO', 'MANUAL', 'OFF'], 'AUTO');
            return [
                `IF NOT EXISTS (SELECT 1 FROM sys.fulltext_catalogs WHERE name = ${literal(catalog)})`,
                `    CREATE FULLTEXT CATALOG ${bracketIdentifier(catalog)};`,
                'GO',
                `IF NOT EXISTS (SELECT 1 FROM sys.fulltext_indexes fi\n    JOIN sys.tables t ON t.object_id = fi.object_id\n    JOIN sys.schemas s ON s.schema_id = t.schema_id\n    WHERE s.name = ${literal(table.schema)} AND t.name = ${literal(table.name)})`,
                `    CREATE FULLTEXT INDEX ON ${target} (${columns})\n        KEY INDEX ${bracketIdentifier(keyIndex)} ON ${bracketIdentifier(catalog)}\n        WITH CHANGE_TRACKING ${tracking};`
            ].join('\n');
        }
        case 'S23': {
            const profile = required(p.profileName, 'Profile name');
            const account = required(p.accountName, 'Account name');
            const email = required(p.emailAddress, 'Email address');
            if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error('Email address must look like name@example.com.');
            const displayName = text(p.displayName) || account;
            const mailServer = required(p.mailServer, 'Mail server');
            const port = optionalInteger(p.port, 'Port', 1, 65535) || 25;
            const username = text(p.username);
            const defaultProfile = choice(p.useDefaultProfile, 'Default profile', ['NO', 'YES'], 'NO') === 'YES';
            const lines = [
                warning('configures Database Mail on the server (msdb); review and run with sysadmin rights.',
                    "EXEC sp_configure 'show advanced options', 1;\nRECONFIGURE;\nEXEC sp_configure 'Database Mail XPs', 1;\nRECONFIGURE;"),
                `EXEC msdb.dbo.sysmail_add_profile_sp @profile_name = ${literal(profile)}, @description = N'SQL Wayfarer';`
            ];
            const accountArgs = [
                `@account_name = ${literal(account)}`,
                `@email_address = ${literal(email)}`,
                `@display_name = ${literal(displayName)}`,
                `@mailserver_name = ${literal(mailServer)}`,
                `@port = ${port}`
            ];
            if (username) {
                accountArgs.push(`@username = ${literal(username)}`);
                accountArgs.push("@password = N'<replace with the password>'");
            }
            lines.push(`EXEC msdb.dbo.sysmail_add_account_sp ${accountArgs.join(', ')};`);
            lines.push(`EXEC msdb.dbo.sysmail_add_profileaccount_sp @profile_name = ${literal(profile)}, @account_name = ${literal(account)}, @sequence_number = 1;`);
            if (defaultProfile) {
                lines.push('-- Make the profile the default one for the public role.');
                lines.push(`EXEC msdb.dbo.sysmail_add_principalprofile_sp @principal_name = N'public', @profile_name = ${literal(profile)}, @is_default = 1;`);
            }
            lines.push('-- Send a test message once you have replaced the password placeholder (if any):');
            lines.push("EXEC msdb.dbo.sp_send_dbmail @profile_name = " + literal(profile) + ", @recipients = N'you@example.com', @subject = N'Database Mail test', @body = N'It works.';");
            return lines.join('\n');
        }
        case 'B26': {
            const db = databaseName(database);
            const kind = choice(p.kind, 'File kind', ['DATA', 'LOG'], 'DATA');
            const name = required(p.logicalName, 'Logical name');
            const path = required(p.path, 'File path');
            const size = optionalInteger(p.sizeMb, 'Size (MB)', 1, 16777216) || 256;
            const maxSize = optionalInteger(p.maxSizeMb, 'Max size (MB)', 1, 16777216);
            const growth = optionalInteger(p.growthMb, 'Growth (MB)', 0, 1048576);
            if (maxSize !== null && maxSize < size) throw new Error('Max size must be at least the size of the file.');
            if (maxSize !== null && (growth === null ? 256 : growth) > maxSize) throw new Error('Growth cannot be greater than the max size.');
            const file = `(NAME = ${literal(name)}, FILENAME = ${literal(path)}, SIZE = ${size}MB, MAXSIZE = ${maxSize === null ? 'UNLIMITED' : `${maxSize}MB`}, FILEGROWTH = ${growth === null ? 256 : growth}MB)`;
            if (kind === 'LOG') return `ALTER DATABASE ${db} ADD LOG FILE ${file};`;
            const group = text(p.fileGroup) || 'PRIMARY';
            return `ALTER DATABASE ${db} ADD FILE ${file}\nTO FILEGROUP ${bracketIdentifier(group)};`;
        }
        case 'B27': {
            const db = databaseName(database);
            const property = choice(p.property, 'Property', ['SIZE', 'MAXSIZE', 'FILEGROWTH', 'NEWNAME'], 'SIZE');
            const file = literal(required(p.logicalName, 'Logical file'));
            const value = required(p.value, 'Value');
            let clause;
            let note = '';
            if (property === 'SIZE') {
                clause = `SIZE = ${integer(value, 'Size (MB)', 1, 16777216)}MB`;
                note = '-- SIZE can only grow the file; to make it smaller use DBCC SHRINKFILE.\n';
            } else if (property === 'MAXSIZE') {
                clause = `MAXSIZE = ${/^UNLIMITED$/i.test(value) ? 'UNLIMITED' : `${integer(value, 'Max size (MB)', 1, 16777216)}MB`}`;
            } else if (property === 'FILEGROWTH') {
                clause = /^\d+%$/.test(value)
                    ? `FILEGROWTH = ${integer(value.slice(0, -1), 'Growth (%)', 1, 100)}%`
                    : `FILEGROWTH = ${integer(value, 'Growth (MB)', 0, 1048576)}MB`;
                if (clause === 'FILEGROWTH = 0MB') note = '-- FILEGROWTH = 0 stops the file from growing: the database fails when it is full.\n';
            } else {
                if (value.length > 128) throw new Error('A logical name is 128 characters at most.');
                clause = `NEWNAME = ${literal(value)}`;
            }
            return `${note}ALTER DATABASE ${db} MODIFY FILE (NAME = ${file}, ${clause});`;
        }
        case 'B28': {
            const db = databaseName(database);
            const name = required(p.logicalName, 'Logical file');
            return warning(
                'a file can only be removed when it is empty: move its data first with DBCC SHRINKFILE (..., EMPTYFILE) (a data file), and the primary data file and the last log file cannot be removed.',
                `-- DBCC SHRINKFILE (${literal(name)}, EMPTYFILE);\nALTER DATABASE ${db} REMOVE FILE ${bracketIdentifier(name)};`
            );
        }
        case 'B24': {
            const mode = choice(p.mode, 'Action', ['FORCE', 'UNFORCE'], 'FORCE');
            const queryId = integer(p.queryId, 'Query id', 1, 2147483647);
            const planId = integer(p.planId, 'Plan id', 1, 2147483647);
            if (mode === 'UNFORCE') return `EXEC sys.sp_query_store_unforce_plan @query_id = ${queryId}, @plan_id = ${planId};`;
            return warning(
                'forcing a plan pins it for this query: it stays even when the data changes. Check the plan before forcing it, and unforce it when it no longer fits.',
                `EXEC sys.sp_query_store_force_plan @query_id = ${queryId}, @plan_id = ${planId};`
            );
        }

        // === Table ==========================================================
        case 'T6': {
            const table = qualifiedObject(p.objectName);
            return warning(
                'template only: fill in the WHERE condition. A DELETE without one removes every row.',
                `DELETE FROM ${table}\nWHERE /* condition */;`
            );
        }
        case 'T7': {
            const table = qualifiedObject(p.objectName);
            return warning(
                'drops the table and all its data.',
                `DROP TABLE IF EXISTS ${table};\n-- Before SQL Server 2016:\n-- IF OBJECT_ID(${literal(table)}, N'U') IS NOT NULL DROP TABLE ${table};`
            );
        }
        case 'T8': {
            const { schema, name } = splitObjectName(p.objectName);
            const newName = required(p.newName, 'New name');
            const problem = validateNewName(newName, name);
            if (problem) throw new Error(problem);
            return `-- Objects that refer to the table keep the old name until they are changed.\n${buildRename('Table', schema, name, newName)}`;
        }

        // === View ===========================================================
        case 'V5': {
            const view = qualifiedObject(p.objectName);
            return warning('drops the view.', `DROP VIEW IF EXISTS ${view};`);
        }
        case 'V6': {
            const view = qualifiedObject(p.objectName);
            return `EXEC sp_refreshview ${literal(view)};`;
        }
        case 'V7': {
            const { schema, name } = splitObjectName(p.objectName);
            const newName = required(p.newName, 'New name');
            const problem = validateNewName(newName, name);
            if (problem) throw new Error(problem);
            return `-- Objects that refer to the view keep the old name until they are changed.\n${buildRename('View', schema, name, newName)}`;
        }

        // === Procedure / function / trigger =================================
        case 'P6': {
            const objectType = choice(c.objectType, 'Object type', ['PROCEDURE', 'FUNCTION'], '');
            const keyword = objectType === 'PROCEDURE' ? 'PROCEDURE' : 'FUNCTION';
            const object = qualifiedObject(p.objectName);
            return warning(`drops the ${keyword.toLowerCase()}.`, `DROP ${keyword} IF EXISTS ${object};`);
        }
        case 'P7': {
            const object = qualifiedObject(p.objectName);
            return `EXEC sp_refreshsqlmodule ${literal(object)};`;
        }
        case 'P8': {
            const type = text(c.objectType);
            if (!['Procedure', 'Function'].includes(type)) throw new Error('The object type must be Procedure or Function.');
            const { schema, name } = splitObjectName(p.objectName);
            const newName = required(p.newName, 'New name');
            const problem = validateNewName(newName, name);
            if (problem) throw new Error(problem);
            return `-- Objects that refer to the ${type.toLowerCase()} keep the old name until they are changed.\n${buildRename(type, schema, name, newName)}`;
        }
        case 'P10': {
            const mode = choice(p.mode, 'Mode', ['CREATE', 'DROP'], 'CREATE');
            const trigger = qualifiedObject(p.objectName, 'Trigger name');
            if (mode === 'DROP') return warning('drops the trigger.', `DROP TRIGGER IF EXISTS ${trigger};`);
            const definition = text(c.definition);
            if (!definition) throw new Error('No definition is available for this trigger (it may be encrypted or missing).');
            return definition;
        }
        case 'P11': {
            const table = splitObjectName(p.tableName, 'Table name');
            const rawTrigger = required(p.triggerName, 'Trigger name');
            const parsed = parseObjectName(rawTrigger);
            if (!parsed.objectName) throw new Error('Trigger name is required.');
            const triggerSchema = rawTrigger.includes('.') ? parsed.schema : table.schema;
            const trigger = qualified(triggerSchema, parsed.objectName);
            const target = qualified(table.schema, table.name);
            const mode = choice(p.mode, 'Mode', ['ENABLE', 'DISABLE'], 'DISABLE');
            const prefix = mode === 'DISABLE' ? '-- Warning: disables the trigger until it is enabled again.\n' : '';
            return `${prefix}${mode} TRIGGER ${trigger} ON ${target};`;
        }

        // === Index ==========================================================
        case 'I5':
            return buildCreateIndex(c);
        case 'I6': {
            const table = splitObjectName(p.tableName, 'Table name');
            const index = required(p.indexName, 'Index name');
            if (c.constraint) {
                return warning(
                    `the index is the one of a ${c.constraint}: the constraint is dropped, and the foreign keys that refer to it must be dropped first.`,
                    `ALTER TABLE ${qualified(table.schema, table.name)} DROP CONSTRAINT ${bracketIdentifier(index)};`
                );
            }
            return warning('drops the index.', `DROP INDEX IF EXISTS ${bracketIdentifier(index)} ON ${qualified(table.schema, table.name)};`);
        }
        case 'I7': {
            const table = splitObjectName(p.tableName, 'Table name');
            const index = required(p.indexName, 'Index name');
            const mode = choice(p.mode, 'Mode', ['DISABLE', 'ENABLE'], 'DISABLE');
            const verb = mode === 'DISABLE' ? 'DISABLE' : 'REBUILD';
            const prefix = mode === 'DISABLE'
                ? '-- Warning: disables the index until it is rebuilt.\n'
                : '-- Rebuilds the disabled index to enable it again.\n';
            return `${prefix}ALTER INDEX ${bracketIdentifier(index)} ON ${qualified(table.schema, table.name)} ${verb};`;
        }

        // === Security =======================================================
        case 'SEC2': {
            const login = bracketIdentifier(required(p.loginName, 'Login name'));
            const auth = choice(p.authType, 'Authentication', ['SQL', 'WINDOWS', 'EXTERNAL', 'CERTIFICATE'], 'SQL');
            const defaultDb = text(p.defaultDatabase);
            if (auth === 'CERTIFICATE') return fromMaster(`-- Nobody connects with it: it holds the permissions of the modules signed with the certificate.\nCREATE LOGIN ${login} FROM CERTIFICATE ${bracketIdentifier(required(p.certificate, 'Certificate'))};`);
            if (auth === 'EXTERNAL') return `-- A user, group or application of Microsoft Entra ID.\nCREATE LOGIN ${login} FROM EXTERNAL PROVIDER${defaultDb ? ` WITH DEFAULT_DATABASE = ${bracketIdentifier(defaultDb)}` : ''};`;
            if (auth === 'WINDOWS') {
                let sql = `CREATE LOGIN ${login} FROM WINDOWS`;
                if (defaultDb) sql += ` WITH DEFAULT_DATABASE = ${bracketIdentifier(defaultDb)}`;
                return sql + ';';
            }
            const mustChange = choice(p.mustChange, 'Must change the password', ['NO', 'YES'], 'NO') === 'YES';
            const options = [`PASSWORD = N'<password>'${mustChange ? ' MUST_CHANGE' : ''}`];
            if (defaultDb) options.push(`DEFAULT_DATABASE = ${bracketIdentifier(defaultDb)}`);
            options.push('CHECK_POLICY = ON', `CHECK_EXPIRATION = ${mustChange ? 'ON' : 'OFF'}`);
            return `-- Replace <password> with the password of your choice: this tool never asks for or stores it.\nCREATE LOGIN ${login} WITH ${options.join(', ')};`;
        }
        case 'SEC3': {
            const login = bracketIdentifier(required(p.loginName, 'Login name'));
            const mode = choice(p.mode, 'Mode', ['ENABLE', 'DISABLE', 'DEFAULT_DATABASE', 'CHECK_POLICY_ON', 'CHECK_POLICY_OFF', 'CHANGE_PASSWORD', 'MUST_CHANGE', 'UNLOCK', 'EXPIRATION_ON', 'EXPIRATION_OFF', 'LANGUAGE', 'RENAME'], 'ENABLE');
            switch (mode) {
                case 'ENABLE': return `ALTER LOGIN ${login} ENABLE;`;
                case 'DISABLE': return `ALTER LOGIN ${login} DISABLE;`;
                case 'DEFAULT_DATABASE':
                    return `ALTER LOGIN ${login} WITH DEFAULT_DATABASE = ${bracketIdentifier(required(p.value, 'Database'))};`;
                case 'CHECK_POLICY_ON': return `ALTER LOGIN ${login} WITH CHECK_POLICY = ON;`;
                case 'CHECK_POLICY_OFF': return `ALTER LOGIN ${login} WITH CHECK_POLICY = OFF;`;
                case 'UNLOCK': return `-- Without its password: the policy is taken off and put back, which unlocks the login.\nALTER LOGIN ${login} WITH CHECK_POLICY = OFF;\nALTER LOGIN ${login} WITH CHECK_POLICY = ON;`;
                case 'EXPIRATION_ON': return `ALTER LOGIN ${login} WITH CHECK_EXPIRATION = ON;`;
                case 'EXPIRATION_OFF': return `ALTER LOGIN ${login} WITH CHECK_EXPIRATION = OFF;`;
                case 'LANGUAGE': return `ALTER LOGIN ${login} WITH DEFAULT_LANGUAGE = ${bracketIdentifier(required(p.language, 'Language'))};`;
                case 'RENAME': return `ALTER LOGIN ${login} WITH NAME = ${bracketIdentifier(required(p.newName, 'New name'))};`;
                case 'MUST_CHANGE': return `-- Replace <new_password>: the user changes it at the next connection.\nALTER LOGIN ${login} WITH PASSWORD = N'<new_password>' MUST_CHANGE, CHECK_POLICY = ON, CHECK_EXPIRATION = ON;`;
                default:
                    return `-- Replace <new_password> with the new password: this tool never asks for or stores it.\nALTER LOGIN ${login} WITH PASSWORD = N'<new_password>';`;
            }
        }
        case 'SEC4': {
            const name = required(p.loginName, 'Login name');
            return warning(
                'drops the login; its users in databases are left unmapped.',
                `IF EXISTS (SELECT 1 FROM sys.server_principals WHERE name = ${literal(name)})\n    DROP LOGIN ${bracketIdentifier(name)};`
            );
        }
        case 'SEC8': {
            const user = bracketIdentifier(required(p.userName, 'User name'));
            const schema = bracketIdentifier(text(p.defaultSchema) || 'dbo');
            switch (choice(p.kind, 'Kind', ['LOGIN', 'CONTAINED', 'WITHOUT_LOGIN', 'EXTERNAL'], 'LOGIN')) {
                case 'CONTAINED': return `-- The database must be contained ("Contained database"). Replace <password>.\nCREATE USER ${user} WITH PASSWORD = N'<password>', DEFAULT_SCHEMA = ${schema};`;
                case 'WITHOUT_LOGIN': return `-- Nobody connects with it: for EXECUTE AS.\nCREATE USER ${user} WITHOUT LOGIN WITH DEFAULT_SCHEMA = ${schema};`;
                case 'EXTERNAL': return `-- A user, group or application of Microsoft Entra ID.\nCREATE USER ${user} FROM EXTERNAL PROVIDER WITH DEFAULT_SCHEMA = ${schema};`;
            }
            const login = bracketIdentifier(required(p.loginName, 'Login name'));
            return `CREATE USER ${user} FOR LOGIN ${login} WITH DEFAULT_SCHEMA = ${schema};`;
        }
        case 'SEC9': {
            const mode = choice(p.mode, 'Mode', ['CREATE_ROLE', 'ADD_MEMBER', 'DROP_MEMBER'], 'CREATE_ROLE');
            const role = bracketIdentifier(required(p.roleName, 'Role name'));
            if (mode === 'CREATE_ROLE') return `CREATE ROLE ${role};`;
            const member = bracketIdentifier(required(p.memberName, 'Member name'));
            return `ALTER ROLE ${role} ${mode === 'ADD_MEMBER' ? 'ADD' : 'DROP'} MEMBER ${member};`;
        }
        case 'SEC10': {
            const state = choice(p.state, 'State', ['GRANT', 'DENY', 'REVOKE'], 'GRANT');
            const permission = required(p.permission, 'Permission').toUpperCase();
            if (!/^[A-Z_][A-Z0-9_ ]*$/.test(permission)) throw new Error('The permission must be a permission name (for example SELECT, INSERT or EXECUTE).');
            const level = choice(p.level, 'On', ['OBJECT', 'COLUMN', 'SCHEMA', 'DATABASE', 'SERVER'], 'OBJECT');
            const target = { OBJECT: () => ` ON ${qualifiedObject(p.target, 'Target object')}`, COLUMN: () => ` ON ${qualifiedObject(p.target, 'Target object')}`, SCHEMA: () => ` ON SCHEMA::${bracketIdentifier(required(p.target, 'Schema'))}`, DATABASE: () => '', SERVER: () => '' }[level]();
            const columns = level === 'COLUMN' ? ` (${splitList(required(p.columns, 'Columns')).map(name => bracketIdentifier(bareName(name))).join(', ')})` : '';
            const principal = bracketIdentifier(required(p.principal, 'Principal'));
            const option = choice(p.grantOption, 'May give it to others', ['NO', 'YES'], 'NO') === 'YES' && state !== 'DENY';
            const sql = `${state} ${option && state === 'REVOKE' ? 'GRANT OPTION FOR ' : ''}${permission}${columns}${target} ${state === 'REVOKE' ? 'FROM' : 'TO'} ${principal}${option ? (state === 'GRANT' ? ' WITH GRANT OPTION' : ' CASCADE') : ''};`;
            return level === 'SERVER' ? fromMaster(sql) : sql;
        }
        case 'SEC12': {
            const mode = choice(p.mode, 'Mode', ['ADD', 'DROP'], 'ADD');
            const role = bracketIdentifier(required(p.roleName, 'Server role'));
            const login = bracketIdentifier(required(p.loginName, 'Login name'));
            return `ALTER SERVER ROLE ${role} ${mode} MEMBER ${login};`;
        }
        case 'SEC13': {
            const kind = choice(p.kind, 'Object kind', ['USER', 'ROLE'], 'USER');
            const principal = bracketIdentifier(required(p.principalName, 'Name'));
            // The server refuses to drop the owner of a schema, or a role that has members.
            const before = (c.schemas || []).map(name => `ALTER AUTHORIZATION ON SCHEMA::${bracketIdentifier(name)} TO [dbo];\n`)
                .concat((c.members || []).map(name => `ALTER ROLE ${principal} DROP MEMBER ${bracketIdentifier(name)};\n`)).join('');
            return warning(`drops the database ${kind.toLowerCase()}.`, `${before}DROP ${kind} IF EXISTS ${principal};`);
        }
        case 'SEC15': {
            const userName = required(p.userName, 'User');
            const user = bracketIdentifier(userName);
            const mode = choice(p.mode, 'Action', ['MAP', 'CREATE_LOGIN'], 'MAP');
            if (mode === 'MAP') {
                return `-- Links the orphaned user to an existing login; its permissions are kept.\nALTER USER ${user} WITH LOGIN = ${bracketIdentifier(required(p.loginName, 'Login'))};`;
            }
            const sid = text(c.sidHex);
            if (!/^0x[0-9A-Fa-f]+$/.test(sid)) throw new Error('The SID of the user is not known.');
            if (['U', 'G'].includes(text(c.userType))) {
                return `-- A Windows login takes the SID of the Windows account, which is the one the user holds.\nCREATE LOGIN ${user} FROM WINDOWS;`;
            }
            return warning(
                'replace the password placeholder before running; the login is created with the SID the user already holds, so no ALTER USER is needed.',
                `CREATE LOGIN ${user} WITH PASSWORD = N'<replace with a strong password>', SID = ${sid}, CHECK_POLICY = ON;`
            );
        }
        case 'SEC17': {
            const user = literal(required(p.userName, 'User'));
            const objectName = text(p.objectName);
            const lines = [
                `-- Effective permissions of the user: EXECUTE AS impersonates it until REVERT (it needs the IMPERSONATE permission).`,
                `EXECUTE AS USER = ${user};`,
                `SELECT entity_name, subentity_name, permission_name FROM fn_my_permissions(NULL, N'DATABASE') ORDER BY permission_name;`
            ];
            if (objectName) {
                const object = qualifiedObject(objectName, 'Object name');
                lines.push(`SELECT entity_name, subentity_name, permission_name FROM fn_my_permissions(${literal(object)}, N'OBJECT') ORDER BY permission_name;`);
            }
            lines.push('REVERT;');
            return lines.join('\n');
        }

        // === Maintenance ====================================================
        case 'M1': {
            const online = choice(p.online, 'Online', ['NO', 'YES'], 'NO') === 'YES';
            const resumable = choice(p.resumable, 'Resumable', ['NO', 'YES'], 'NO') === 'YES';
            const wait = optionalInteger(p.waitMinutes, 'Wait at low priority', 0, 71582);
            const partition = optionalInteger(p.partition, 'Partition', 1, 15000);
            const dop = optionalInteger(p.maxdop, 'MAXDOP', 0, 64);
            if (resumable && !online) throw new Error('A resumable rebuild is ONLINE.');
            if (resumable && !text(p.indexName)) throw new Error('A resumable rebuild is the one of one index: choose it.');
            if (partition !== null && !text(p.tableName)) throw new Error('A partition needs a table name.');
            const waiting = online && wait !== null ? ` (WAIT_AT_LOW_PRIORITY (MAX_DURATION = ${wait} MINUTES, ABORT_AFTER_WAIT = SELF))` : '';
            const set = [`ONLINE = ${online ? 'ON' : 'OFF'}${waiting}`, resumable ? 'RESUMABLE = ON' : 'SORT_IN_TEMPDB = ON', ...(dop === null ? [] : [`MAXDOP = ${dop}`])];
            // A columnstore index is not sorted: the server refuses SORT_IN_TEMPDB for it.
            const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
            const suffixFor = (schema, name, index) => {
                const columnstore = (c.columnstores || []).some(row => same(row.schema_name, schema) && same(row.table_name, name) && (!index || same(row.index_name, index)));
                const options = columnstore ? set.filter(option => !option.startsWith('SORT_IN_TEMPDB')) : set;
                return `REBUILD${partition === null ? '' : ` PARTITION = ${partition}`} WITH (${options.join(', ')})`;
            };
            const allNote = `-- Note: ALTER INDEX ALL ... REBUILD also enables again any disabled index${online ? '' : ', and ONLINE = OFF locks the table during the rebuild'}.\n`;
            const tableRaw = text(p.tableName);
            const indexName = text(p.indexName);
            if (!tableRaw && indexName) throw new Error('An index name needs a table name.');
            if (tableRaw) {
                const table = qualifiedObject(tableRaw, 'Table name');
                const target = indexName ? `ALTER INDEX ${bracketIdentifier(indexName)} ON ${table}` : `ALTER INDEX ALL ON ${table}`;
                const { schema, name } = splitObjectName(tableRaw, 'Table name');
                return `${indexName ? '' : allNote}${target} ${suffixFor(schema, name, indexName)};`;
            }
            const tables = c.tables || [];
            if (!tables.length) throw new Error('No user table was found in the database.');
            return '-- Rebuilds every index of every user table in the database.\n' + allNote +
                tables.map(t => `ALTER INDEX ALL ON ${qualified(t.schema, t.name)} ${suffixFor(t.schema, t.name)};`).join('\nGO\n');
        }
        case 'M2': {
            const table = qualifiedObject(p.tableName, 'Table name');
            const indexName = text(p.indexName);
            const target = indexName ? `ALTER INDEX ${bracketIdentifier(indexName)} ON ${table}` : `ALTER INDEX ALL ON ${table}`;
            return `${target} REORGANIZE;`;
        }
        case 'M3': {
            const mode = choice(p.mode, 'Mode', ['FULLSCAN', 'SAMPLE', 'RESAMPLE'], 'FULLSCAN');
            const persist = mode !== 'RESAMPLE' && choice(p.persist, 'Keep this sample', ['NO', 'YES'], 'NO') === 'YES' ? ', PERSIST_SAMPLE_PERCENT = ON' : '';
            const sample = mode === 'SAMPLE' ? integer(p.samplePercent == null || p.samplePercent === '' ? '50' : p.samplePercent, 'Sample percent', 1, 100) : null;
            const withClause = `${mode === 'SAMPLE' ? `WITH SAMPLE ${sample} PERCENT` : `WITH ${mode}`}${persist}`;
            const tableRaw = text(p.tableName);
            const statistic = text(p.statisticName);
            if (!tableRaw && statistic) throw new Error('A statistic name needs a table name.');
            if (tableRaw) {
                const table = qualifiedObject(tableRaw, 'Table name');
                const stat = statistic ? ` ${bracketIdentifier(statistic)}` : '';
                return `UPDATE STATISTICS ${table}${stat} ${withClause};`;
            }
            const tables = c.tables || [];
            if (!tables.length) throw new Error('No user table was found in the database.');
            return '-- Updates every statistic of every user table in the database.\n' +
                tables.map(t => `UPDATE STATISTICS ${qualified(t.schema, t.name)} ${withClause};`).join('\nGO\n');
        }
        case 'M4':
        {
            const kind = choice(p.check, 'Check', ['FULL', 'PHYSICAL_ONLY', 'DATA_PURITY', 'EXTENDED_LOGICAL_CHECKS', 'NOINDEX', 'ESTIMATEONLY'], 'FULL');
            const dop = optionalInteger(p.maxdop, 'MAXDOP', 0, 64);
            const set = ['NO_INFOMSGS', ...(kind === 'ESTIMATEONLY' ? [] : ['ALL_ERRORMSGS']), ...(['FULL', 'NOINDEX'].includes(kind) ? [] : [kind]), ...(choice(p.tablock, 'Without a snapshot', ['NO', 'YES'], 'NO') === 'YES' ? ['TABLOCK'] : []), ...(dop === null ? [] : [`MAXDOP = ${dop}`])];
            return `${set.includes('TABLOCK') ? '-- Nobody else may use the database meanwhile.\n' : ''}DBCC CHECKDB (${literal(required(database, 'Database'))}${kind === 'NOINDEX' ? ', NOINDEX' : ''}) WITH ${set.join(', ')};`;
        }
        case 'M5': {
            const table = qualifiedObject(p.tableName, 'Table name');
            return `DBCC CHECKTABLE (${literal(table)}) WITH NO_INFOMSGS;`;
        }
        case 'M6':
            return `DBCC UPDATEUSAGE (${literal(required(database, 'Database'))}) WITH COUNT_ROWS, NO_INFOMSGS;`;
        case 'M7':
            if (choice(p.scope, 'Plans of', ['SERVER', 'PLAN'], 'SERVER') === 'PLAN') {
                const handle = required(p.handle, 'Plan handle');
                if (!/^0x[0-9A-F]+$/i.test(handle)) throw new Error('Plan handle must be hexadecimal, 0x...');
                return `DBCC FREEPROCCACHE (${handle}) WITH NO_INFOMSGS;`;
            }
            return warning('clears the plan cache of the whole server; queries will recompile.', 'DBCC FREEPROCCACHE;');
        case 'M8': {
            const target = optionalInteger(p.targetPercent, 'Target percent', 0, 100);
            const db = literal(required(database, 'Database'));
            return warning(
                'shrinking causes index fragmentation; rebuild or reorganize afterwards.',
                choice(p.mode, 'Mode', ['SHRINK', 'TRUNCATEONLY', 'NOTRUNCATE'], 'SHRINK') === 'SHRINK'
                    ? (target === null ? `DBCC SHRINKDATABASE (${db});` : `DBCC SHRINKDATABASE (${db}, ${target});`)
                    : (p.mode === 'TRUNCATEONLY' ? `DBCC SHRINKDATABASE (${db}, TRUNCATEONLY);` : `DBCC SHRINKDATABASE (${db}, ${target === null ? 0 : target}, NOTRUNCATE);`)
            );
        }
        case 'M9': {
            const logical = literal(required(p.logicalName, 'Logical file name'));
            const target = optionalInteger(p.targetSizeMb, 'Target size', 0, 2147483647);
            const mode = choice(p.mode, 'Mode', ['SIZE', 'TRUNCATEONLY', 'EMPTYFILE', 'STEPS'], 'SIZE');
            if (mode === 'TRUNCATEONLY') return `-- Gives back the free space at the end of the file; no page is moved.\nDBCC SHRINKFILE (${logical}, TRUNCATEONLY);`;
            if (mode === 'EMPTYFILE') return `-- Moves the pages to the other files of the filegroup; the file can then be removed.\nDBCC SHRINKFILE (${logical}, EMPTYFILE);`;
            if (mode === 'STEPS') {
                const step = integer(p.stepMb || '1024', 'Step', 1, 1048576);
                if (target === null) throw new Error('Target MB is required.');
                return warning(
                    'shrinking causes index fragmentation; rebuild or reorganize afterwards.',
                    `-- By steps of ${step} MB: what is done stays done if it is stopped.\nDECLARE @size int = (SELECT size / 128 FROM sys.database_files WHERE name = ${logical});\nWHILE @size > ${target}\nBEGIN\n    SET @size = CASE WHEN @size - ${step} < ${target} THEN ${target} ELSE @size - ${step} END;\n    DBCC SHRINKFILE (${logical}, @size) WITH NO_INFOMSGS;\nEND;`
                );
            }
            return warning(
                'shrinking causes index fragmentation; rebuild or reorganize afterwards.',
                target === null ? `DBCC SHRINKFILE (${logical});` : `DBCC SHRINKFILE (${logical}, ${target});`
            );
        }
        default:
            throw new Error(`No script generator for action '${action}'.`);
    }
}

module.exports = {
    splitList,
    bareName,
    text,
    required,
    integer,
    optionalInteger,
    choice,
    warning,
    fromMaster,
    databaseName,
    indexColumn,
    buildManagementScript,
    buildCreateIndex,
    buildCreateDatabase,
    splitObjectName,
    qualifiedObject,
    qualified,
    literal
};
