/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === From a problem to its fix ==============================================
// What a row of a report, a finding of the health check or an object of the
// Explorer leads to: an action of the Management tab with its form filled in. A
// report runs at once; a script waits for the user, who checks the form first.

const linkTable = row => `${row.schema_name}.${row.table_name}`;

// One link: `values(row, params)` fills the form in the order given (a field that
// shows others comes first), `when(row)` says whether the row has it, and
// `database(row)` names the database to select before.
function reportLink(action, label, values, options) {
    return Object.assign({ action, label, values: values || (() => ({})) }, options);
}

const inDatabase = { database: row => row.database_name };

// --- Health check: the fix of each check -------------------------------------

const HEALTH_FIXES = {
    offline: [reportLink('B13', 'Bring online…', () => ({ mode: 'ONLINE' }), inDatabase)],
    restoring: [reportLink('B32', 'Finish the restore…', null, inDatabase)],
    damaged: [reportLink('B42', 'Repair…', null, inDatabase)],
    fullBackup: [reportLink('B4', 'Back up…', null, inDatabase)],
    logBackup: [
        reportLink('B6', 'Back up the log…', null, inDatabase),
        reportLink('B2', 'Switch to SIMPLE…', () => ({ option: 'RECOVERY', value: 'SIMPLE' }), inDatabase)
    ],
    checkdb: [reportLink('M4', 'Check now…', null, inDatabase)],
    autoClose: [reportLink('B2', 'Turn off…', () => ({ option: 'AUTO_CLOSE', value: 'OFF' }), inDatabase)],
    autoShrink: [reportLink('B2', 'Turn off…', () => ({ option: 'AUTO_SHRINK', value: 'OFF' }), inDatabase)],
    pageVerify: [reportLink('B2', 'Use CHECKSUM…', () => ({ option: 'PAGE_VERIFY', value: 'CHECKSUM' }), inDatabase)],
    logParts: [reportLink('M13', 'Reduce…', null, inDatabase)],
    memory: [reportLink('S29', 'Set it…', () => ({ setting: 'MEMORY' }))],
    parallelism: [reportLink('S29', 'Set it…', () => ({ setting: 'PARALLELISM' }))]
};

// --- Reports: action id, then section title ----------------------------------

const killLink = column => reportLink('S11', 'Kill…', row => ({ spid: row[column] }), { when: row => Number(row[column]) > 0 });
const indexNames = row => ({ tableName: linkTable(row), indexName: row.index_name });
// Reports whose table is already `schema.table`.
const indexNamesWhole = row => ({ tableName: row.table_name, indexName: row.index_name });
const named = row => !!row.index_name;

const REPORT_LINKS = {
    S2: {
        Databases: [
            reportLink('B1', 'Properties', null, { database: row => row.name }),
            reportLink('B4', 'Back up…', null, { database: row => row.name, when: row => row.name !== 'tempdb' && row.state_desc === 'ONLINE' })
        ]
    },
    S3: { Files: [reportLink('B27', 'Change…', row => ({ logicalName: row.logical_name, property: 'SIZE' }), inDatabase)] },
    S5: { Configuration: [reportLink('S6', 'Change…', row => ({ option: row.name }))] },
    S7: { Sessions: [killLink('session_id')] },
    S8: { Blocking: [Object.assign(killLink('blocking_session_id'), { label: 'Kill the blocker…' })] },
    S9: {
        'Linked servers': [
            reportLink('S19', 'Test…', row => ({ name: row.name })),
            reportLink('S36', 'Change…', row => ({ name: row.name })),
            reportLink('S20', 'Drop…', row => ({ name: row.name }))
        ]
    },
    S12: { Findings: row => HEALTH_FIXES[row.check] || [] },
    S17: { 'Sessions using tempdb': [killLink('session_id')] },
    S22: { 'Accounts and mail servers': [reportLink('S38', 'Change…', row => ({ account: row.account_name }))] },
    S24: {
        Sessions: [
            reportLink('S27', 'Read', row => ({ session: row.name })),
            reportLink('S26', 'Start…', row => ({ session: row.name, mode: 'START' }), { when: row => row.running !== 'YES' }),
            reportLink('S26', 'Stop…', row => ({ session: row.name, mode: 'STOP' }), { when: row => row.running === 'YES' })
        ]
    },
    S28: {
        Settings: [reportLink('S29', 'Apply…', row => ({
            setting: /memory/i.test(row.setting) ? 'MEMORY' : (/backup/i.test(row.setting) ? 'BACKUP' : 'PARALLELISM')
        }), { when: row => row.change === 'YES' && /memory|parallelism|backup/i.test(row.setting) }),
        reportLink('S30', 'Add files…', null, { when: row => row.change === 'YES' && /tempdb/i.test(row.setting) })]
    },
    S43: { 'Trace flags': [reportLink('S44', 'Turn off…', row => ({ mode: 'OFF', flags: row.trace_flag }))] },
    S45: {
        'Server triggers': [
            reportLink('S46', 'Script', row => ({ trigger: row.name, mode: 'CREATE' })),
            reportLink('S46', 'Disable…', row => ({ trigger: row.name, mode: 'DISABLE' }), { when: row => !row.is_disabled }),
            reportLink('S46', 'Enable…', row => ({ trigger: row.name, mode: 'ENABLE' }), { when: row => !!row.is_disabled })
        ]
    },
    S52: { Endpoints: [reportLink('S53', 'Change…', row => ({ endpoint: row.name }), { when: row => !row.is_admin_endpoint })] },
    HA1: {
        'Availability groups': [reportLink('HA11', 'Fail over…', row => ({ groupName: row.group_name }))],
        Replicas: [reportLink('HA10', 'Change…', row => ({ groupName: row.group_name, replica: row.replica_server_name }))],
        Databases: [reportLink('HA12', 'Resume…', () => ({ mode: 'RESUME' }), Object.assign({ when: row => !!row.is_suspended && !!row.is_local }, inDatabase))]
    },
    HA28: {
        Databases: [
            reportLink('B2', 'Use FULL…', () => ({ option: 'RECOVERY', value: 'FULL' }), Object.assign({ when: row => row.recovery_model !== 'FULL' }, inDatabase)),
            reportLink('B4', 'Back up…', null, Object.assign({ when: row => row.recovery_model === 'FULL' && !row.last_full_backup }, inDatabase))
        ]
    },
    B1: { Files: [reportLink('B27', 'Change…', row => ({ logicalName: row.logical_name, property: 'SIZE' }))] },
    B3: {
        Files: [
            reportLink('B27', 'Change…', row => ({ logicalName: row.logical_name, property: 'SIZE' })),
            reportLink('M9', 'Shrink…', row => ({ logicalName: row.logical_name }))
        ]
    },
    B35: { 'Scoped configurations': [reportLink('B36', 'Change…', row => ({ option: row.name }))] },
    B11: {
        Backups: [
            reportLink('B9', 'Read', row => ({ path: row.media }), { when: row => !!row.media }),
            reportLink('B7', 'Restore…', row => ({ path: row.media }), { when: row => !!row.media && row.backup_type_code === 'D' })
        ]
    },
    B49: {
        Snapshots: [
            reportLink('B51', 'Go back…', row => ({ snapshot: row.snapshot_name, mode: 'REVERT' })),
            reportLink('B51', 'Drop…', row => ({ snapshot: row.snapshot_name, mode: 'DROP' }))
        ]
    },
    B22: {
        'Query Store': [reportLink('B23', 'Change…', null)],
        'Plans of the queries that have several': [
            reportLink('B24', 'Force this plan…', row => ({ mode: 'FORCE', queryId: row.query_id, planId: row.plan_id }), { when: row => !row.is_forced_plan }),
            reportLink('B24', 'Unforce…', row => ({ mode: 'UNFORCE', queryId: row.query_id, planId: row.plan_id }), { when: row => !!row.is_forced_plan })
        ]
    },
    B45: {
        'Waits by query': [reportLink('B43', 'Add a hint…', row => ({ mode: 'SET', queryId: row.query_id }))],
        'Hints in place': [reportLink('B43', 'Clear…', row => ({ mode: 'CLEAR', queryId: row.query_id }))]
    },
    T1: { Indexes: [reportLink('M1', 'Rebuild…', (row, params) => ({ tableName: params.objectName, indexName: row.name }), { when: row => !!row.name })] },
    T9: {
        Tables: [
            reportLink('T1', 'Properties', row => ({ objectName: linkTable(row) })),
            reportLink('I1', 'Indexes', row => ({ tableName: linkTable(row) })),
            reportLink('T11', 'Compression', row => ({ tableName: linkTable(row) }))
        ]
    },
    T10: {
        Statistics: [
            reportLink('M3', 'Update…', (row, params) => ({ tableName: params.objectName, statisticName: row.statistic_name })),
            reportLink('M10', 'Histogram', (row, params) => ({ tableName: params.objectName, statisticName: row.statistic_name }))
        ]
    },
    T11: {
        'Estimated size': [reportLink('T12', 'Compress…', (row, params) => ({
            tableName: params.tableName, indexName: row.index_name || '', compression: Number(row.page_mb) < Number(row.row_mb) ? 'PAGE' : 'ROW'
        }), { when: row => Math.max(Number(row.page_saving_pct) || 0, Number(row.row_saving_pct) || 0) > 0 })]
    },
    T13: { Partitions: [reportLink('T17', 'Empty…', row => ({ tableName: row.table_name, partitions: row.partition_number }), { when: row => Number(row.rows) > 0 })] },
    T18: { 'Temporal tables': [reportLink('T19', 'Retention…', row => ({ mode: 'RETENTION', tableName: row.table_name }))] },
    T22: { 'Constraints the server does not trust': [reportLink('T23', 'Check…', row => ({ mode: 'CHECK', tableName: row.table_name }))] },
    T24: { 'Identity columns': [reportLink('T25', 'Change…', row => ({ tableName: row.table_name }))] },
    V9: { 'Schema-bound views without an index': [reportLink('V10', 'Index…', row => ({ objectName: row.view_name }))] },
    P9: {
        Triggers: [
            reportLink('P11', 'Disable…', row => ({ tableName: linkTable(row), triggerName: row.trigger_name, mode: 'DISABLE' }), { when: row => !row.is_disabled }),
            reportLink('P11', 'Enable…', row => ({ tableName: linkTable(row), triggerName: row.trigger_name, mode: 'ENABLE' }), { when: row => !!row.is_disabled })
        ]
    },
    P12: { 'DDL triggers': [reportLink('P13', 'Change…', row => ({ ddlTrigger: row.trigger_name }))] },
    P15: {
        Procedures: [
            reportLink('P1', 'Properties', row => ({ objectName: row.module_name })),
            reportLink('P14', 'Recompile…', row => ({ objectName: row.module_name }))
        ]
    },
    I1: {
        Indexes: [
            reportLink('M1', 'Rebuild…', indexNames, { when: named }),
            reportLink('I5', 'Script', indexNames, { when: named }),
            reportLink('I19', 'Options…', indexNames, { when: named }),
            reportLink('I6', 'Drop…', indexNames, { when: named })
        ]
    },
    I3: {
        Fragmentation: [
            reportLink('M1', 'Rebuild…', indexNamesWhole, { when: row => named(row) && Number(row.fragmentation_percent) >= 5 }),
            reportLink('M2', 'Reorganize…', indexNamesWhole, { when: row => named(row) && Number(row.fragmentation_percent) >= 5 }),
            reportLink('M22', 'Rebuild the heap…', row => ({ tableName: row.table_name }), { when: row => row.type_desc === 'HEAP' && Number(row.fragmentation_percent) >= 5 })
        ]
    },
    I4: {
        'Missing indexes': [reportLink('I13', 'Create…', row => ({
            tableName: linkTable(row),
            columns: [row.equality_columns, row.inequality_columns].filter(Boolean).join(', '),
            include: row.included_columns || ''
        }))]
    },
    I8: {
        'Indexes never read': [
            reportLink('I7', 'Disable…', row => Object.assign(indexNames(row), { mode: 'DISABLE' })),
            reportLink('I6', 'Drop…', indexNames)
        ]
    },
    I9: { 'Redundant indexes': [reportLink('I6', 'Drop…', indexNames)] },
    I10: { 'Foreign keys without an index': [reportLink('I13', 'Create…', row => ({ tableName: linkTable(row), columns: row.fk_columns }))] },
    I15: { 'Columnstore indexes': [reportLink('I16', 'Reorganize…', indexNamesWhole)] },
    SEC1: {
        Logins: [
            reportLink('SEC16', 'Its users', row => ({ loginName: row.login_name })),
            reportLink('SEC3', 'Enable…', row => ({ loginName: row.login_name, mode: 'ENABLE' }), { when: row => !!row.is_disabled }),
            reportLink('SEC3', 'Disable…', row => ({ loginName: row.login_name, mode: 'DISABLE' }), { when: row => !row.is_disabled }),
            reportLink('SEC4', 'Drop…', row => ({ loginName: row.login_name }))
        ]
    },
    SEC5: {
        Users: [
            reportLink('SEC32', 'Change…', row => ({ userName: row.user_name })),
            reportLink('SEC26', 'Permissions…', row => ({ principal: row.user_name })),
            reportLink('SEC13', 'Drop…', row => ({ kind: 'USER', principalName: row.user_name }))
        ]
    },
    SEC6: { Members: [reportLink('SEC9', 'Remove…', row => ({ mode: 'DROP_MEMBER', roleName: row.role_name, memberName: row.member_name }), { when: row => row.member_name !== 'dbo' })] },
    SEC14: {
        'Orphaned users': [
            reportLink('SEC15', 'Map…', row => ({ mode: 'MAP', userName: row.user_name, loginName: row.login_with_same_name }), { when: row => !!row.login_with_same_name }),
            reportLink('SEC15', 'Create its login…', row => ({ mode: 'CREATE_LOGIN', userName: row.user_name }), { when: row => !row.login_with_same_name && row.type_desc === 'SQL_USER' })
        ]
    },
    SEC18: { 'Transparent data encryption': [reportLink('SEC21', 'Encrypt…', () => ({ mode: 'ENABLE' }), Object.assign({ when: row => !row.is_encrypted && row.database_name !== 'tempdb' }, inDatabase))] },
    SEC27: {
        Audits: [
            reportLink('SEC31', 'Read', row => ({ audit: row.name }), { when: row => row.written_to === 'FILE' }),
            reportLink('SEC30', 'Change…', row => ({ kind: 'AUDIT', name: row.name }))
        ]
    },
    SEC36: { 'Masked columns': [reportLink('SEC38', 'Change…', row => ({ mode: 'ADD', tableName: row.table_name, columnName: row.column_name }))] },
    M12: {
        'Logs of the server': [
            reportLink('B6', 'Back up the log…', null, Object.assign({ when: row => row.log_reuse_wait_desc === 'LOG_BACKUP' }, inDatabase)),
            reportLink('M12', 'Details', null, inDatabase)
        ],
        'Oldest open transaction': [killLink('session_id')]
    },
    M14: { 'Last good CHECKDB': [reportLink('M4', 'Check now…', null, inDatabase)] },
    M16: {
        'Stale statistics': [
            reportLink('M3', 'Update…', row => ({ tableName: linkTable(row), statisticName: row.statistic_name })),
            reportLink('M10', 'Histogram', row => ({ tableName: linkTable(row), statisticName: row.statistic_name }))
        ]
    },
    M18: { 'Transactions that keep the versions': [killLink('session_id')] }
};

// The links of a row: [{ action, label, values, database }].
function linksOfRow(action, section, row, params) {
    const known = REPORT_LINKS[action] && REPORT_LINKS[action][section];
    const list = typeof known === 'function' ? known(row) : (known || []);
    return list.filter(item => !item.when || item.when(row)).map(item => ({
        action: item.action,
        label: item.label,
        values: item.values(row, params || {}),
        database: item.database ? item.database(row) : null
    }));
}

// --- Explorer: the actions of an object --------------------------------------
// `short`: shown in the menu itself; the others are behind "Manage…".

const objectLink = (action, label, values, short) => ({ action, label, values, short: !!short });
const byObject = name => ({ objectName: name });
const byTable = name => ({ tableName: name });
const onObject = name => ({ level: 'OBJECT', target: name });

const OBJECT_LINKS = {
    Table: [
        objectLink('T1', 'Properties', byObject, true),
        objectLink('I3', 'Index fragmentation', byTable, true),
        objectLink('I13', 'New index…', byTable, true),
        objectLink('I1', 'Indexes', byTable),
        objectLink('M1', 'Rebuild indexes…', byTable),
        objectLink('T10', 'Statistics', byObject),
        objectLink('M3', 'Update statistics…', byTable),
        objectLink('T11', 'Compression estimate', byTable),
        objectLink('T12', 'Compress…', byTable),
        objectLink('T13', 'Partitions', byTable),
        objectLink('P9', 'Triggers', byTable),
        objectLink('M5', 'Check the table (DBCC)…', byTable),
        objectLink('T19', 'Keep its history (temporal)…', name => ({ mode: 'ENABLE', tableName: name })),
        objectLink('SEC10', 'Permissions…', onObject),
        objectLink('T8', 'Rename…', byObject),
        objectLink('T21', 'Move to another schema…', byObject)
    ],
    View: [
        objectLink('V1', 'Properties', byObject, true),
        objectLink('V6', 'Refresh…', byObject),
        objectLink('V10', 'Index the view…', byObject),
        objectLink('V11', 'Script CREATE OR ALTER', byObject),
        objectLink('SEC10', 'Permissions…', onObject),
        objectLink('V7', 'Rename…', byObject),
        objectLink('T21', 'Move to another schema…', byObject)
    ],
    Procedure: [
        objectLink('P1', 'Properties', byObject, true),
        objectLink('P2', 'Script EXEC', byObject),
        objectLink('P24', 'Script CREATE OR ALTER', byObject),
        objectLink('P14', 'Recompile, or clear its plans…', byObject),
        objectLink('P7', 'Refresh…', byObject),
        objectLink('P21', 'Sign with a certificate…', byObject),
        objectLink('SEC10', 'Permissions…', name => ({ level: 'OBJECT', permission: 'EXECUTE', target: name })),
        objectLink('P8', 'Rename…', byObject),
        objectLink('T21', 'Move to another schema…', byObject)
    ],
    Function: [
        objectLink('P1', 'Properties', byObject, true),
        objectLink('P3', 'Script SELECT call', byObject),
        objectLink('P24', 'Script CREATE OR ALTER', byObject),
        objectLink('P7', 'Refresh…', byObject),
        objectLink('SEC10', 'Permissions…', onObject),
        objectLink('P8', 'Rename…', byObject),
        objectLink('T21', 'Move to another schema…', byObject)
    ],
    Trigger: [
        objectLink('P10', 'Create or drop…', byObject)
    ],
    Database: [
        objectLink('B1', 'Properties', () => ({}), true),
        objectLink('B4', 'Back up…', () => ({}), true),
        objectLink('B3', 'Disk usage', () => ({})),
        objectLink('T9', 'Table sizes', () => ({})),
        objectLink('B11', 'Backup history', () => ({})),
        objectLink('B25', 'Restore paths', () => ({})),
        objectLink('B7', 'Restore…', () => ({})),
        objectLink('B2', 'Options…', () => ({})),
        objectLink('M4', 'Check (DBCC CHECKDB)…', () => ({})),
        objectLink('I3', 'Index fragmentation', () => ({})),
        objectLink('I4', 'Missing indexes', () => ({})),
        objectLink('I8', 'Unused indexes', () => ({})),
        objectLink('B22', 'Query Store', () => ({})),
        objectLink('SEC5', 'Users', () => ({})),
        objectLink('B17', 'Rename…', () => ({})),
        objectLink('B19', 'Drop…', () => ({}))
    ]
};

// --- Cells that say how bad it is --------------------------------------------

const TONES = {
    severity: { high: 'bad', medium: 'warn', low: 'muted' },
    state_desc: { online: 'good', offline: 'bad', suspect: 'bad', emergency: 'bad', recovery_pending: 'bad', restoring: 'warn', recovering: 'warn', error: 'bad' },
    synchronization_health_desc: { healthy: 'good', partially_healthy: 'warn', not_healthy: 'bad' },
    sent_status: { failed: 'bad', retrying: 'warn' },
    change: { yes: 'warn' },
    action: { rebuild: 'warn' }
};

// { tone, label } of a cell that is worth a colour, or null.
function managementBadge(column, value, row) {
    const text = value === null || value === undefined ? '' : String(value).trim();
    const number = Number(text);
    if (column === 'volume_free_pct' && text) return number < 5 ? { tone: 'bad', label: text } : (number < 15 ? { tone: 'warn', label: text } : null);
    if (column === 'fragmentation_percent' && text && Number(row && row.page_count) >= 1000) {
        return number >= 30 ? { tone: 'bad', label: text } : (number >= 5 ? { tone: 'warn', label: text } : null);
    }
    const tone = Object.prototype.hasOwnProperty.call(TONES, column) ? TONES[column][text.toLowerCase()] : null;
    return tone ? { tone, label: text } : null;
}

// --- Instance tree: what is under a table ------------------------------------
// By folder (database/instanceParts.js), the menu of the folder and the one of what it holds,
// with the words of SSMS. `values(table, item)` fills the form in, `when(item)` says whether the
// item has it, `apart` starts a new part of the menu.

const partLink = (action, label, values, options) => Object.assign({ action, label, values }, options);
const apart = { apart: true };
const ofTable = values => table => Object.assign({ tableName: table }, values);
const ofIndex = values => (table, item) => Object.assign({ tableName: table, indexName: item.name }, values);
const ofStatistic = (table, item) => ({ tableName: table, statisticName: item.name });
// A field that takes a list of columns.
const listed = name => (/^[\p{L}_][\p{L}\p{N}_@$#]*$/u.test(name) ? name : `[${name.replace(/]/g, ']]')}]`);
const isRowIndex = item => /^(clustered|nonclustered)$/.test(item.kind);
const isColumnstore = item => /columnstore/.test(item.kind);
const isEnabled = item => !item.disabled;

const CHECK_LINK = partLink('T23', 'Check and Enable the Constraints of the Table…', ofTable({ mode: 'CHECK' }), { when: item => item.unchecked });

const PART_LINKS = {
    columns: {
        folder: [],
        item: [
            partLink('I13', 'New Index on This Column…', (table, item) => ({ tableName: table, columns: listed(item.name) })),
            partLink('T25', 'Check or Reseed the Identity…', ofTable(), { when: item => item.identity }),
            partLink('SEC38', 'Mask Its Data…', (table, item) => ({ mode: 'ADD', tableName: table, columnName: item.name }), { apart: true, when: item => !item.computed && !item.masked }),
            partLink('SEC38', 'Remove Its Mask…', (table, item) => ({ mode: 'DROP', tableName: table, columnName: item.name }), { apart: true, when: item => item.masked }),
            partLink('SEC20', 'Classify Its Data…', (table, item) => ({ mode: 'ADD', tableName: table, columnName: item.name }), { when: item => !item.computed }),
            partLink('SEC10', 'Permissions…', (table, item) => ({ level: 'COLUMN', target: table, columns: listed(item.name) }))
        ]
    },
    keys: {
        folder: [
            partLink('I10', 'Foreign Keys without an Index', () => ({})),
            partLink('T22', 'Disabled or Not Trusted', () => ({}))
        ],
        item: [
            partLink('M1', 'Rebuild…', ofIndex(), { when: isRowIndex }),
            partLink('M2', 'Reorganize…', ofIndex(), { when: isRowIndex }),
            partLink('T12', 'Compress…', ofIndex(), { when: isRowIndex }),
            CHECK_LINK,
            partLink('I6', 'Delete…', ofIndex(), { apart: true, when: item => !!item.kind })
        ]
    },
    constraints: {
        folder: [
            partLink('T23', 'Check and Enable All…', ofTable({ mode: 'CHECK' }), apart),
            partLink('T23', 'Suspend All…', ofTable({ mode: 'NOCHECK' })),
            partLink('T22', 'Disabled or Not Trusted', () => ({}))
        ],
        item: [CHECK_LINK]
    },
    triggers: {
        folder: [
            partLink('P9', 'Details', ofTable()),
            partLink('P17', 'Enable All…', ofTable({ mode: 'ENABLE' }), apart),
            partLink('P17', 'Disable All…', ofTable({ mode: 'DISABLE' })),
            partLink('P20', 'Order…', ofTable())
        ],
        item: [
            partLink('P10', 'Script Trigger as CREATE', (_table, item) => ({ objectName: item.qualified, mode: 'CREATE' })),
            partLink('P11', 'Enable…', (table, item) => ({ tableName: table, triggerName: item.name, mode: 'ENABLE' }), { apart: true, when: item => item.disabled }),
            partLink('P11', 'Disable…', (table, item) => ({ tableName: table, triggerName: item.name, mode: 'DISABLE' }), { apart: true, when: isEnabled }),
            partLink('P20', 'Order…', (table, item) => ({ tableName: table, triggerName: item.name })),
            partLink('P10', 'Delete…', (_table, item) => ({ objectName: item.qualified, mode: 'DROP' }), apart)
        ]
    },
    indexes: {
        folder: [
            partLink('I13', 'New Index…', ofTable()),
            partLink('I14', 'New Columnstore Index…', ofTable()),
            partLink('I1', 'Details', ofTable(), apart),
            partLink('I3', 'Fragmentation', ofTable()),
            partLink('M1', 'Rebuild All…', ofTable(), apart),
            partLink('M2', 'Reorganize All…', ofTable())
        ],
        item: [
            partLink('I5', 'Script Index as CREATE', ofIndex(), { when: isRowIndex }),
            partLink('M1', 'Rebuild…', ofIndex(), apart),
            partLink('M2', 'Reorganize…', ofIndex(), { when: item => isEnabled(item) && !isColumnstore(item) }),
            partLink('I16', 'Reorganize…', ofIndex(), { when: item => isEnabled(item) && isColumnstore(item) }),
            partLink('I7', 'Enable…', ofIndex({ mode: 'ENABLE' }), { when: item => item.disabled }),
            partLink('I7', 'Disable…', ofIndex({ mode: 'DISABLE' }), { when: isEnabled }),
            partLink('T12', 'Compress…', ofIndex(), { when: item => isRowIndex(item) && isEnabled(item) }),
            partLink('I19', 'Options…', ofIndex(), { when: item => isRowIndex(item) && isEnabled(item) }),
            partLink('I19', 'Rename…', ofIndex({ option: 'NAME' }), apart),
            partLink('I6', 'Delete…', ofIndex())
        ]
    },
    statistics: {
        folder: [
            partLink('I20', 'New Statistics…', ofTable({ mode: 'CREATE' })),
            partLink('M3', 'Update All…', ofTable(), apart),
            partLink('M16', 'Stale Statistics', () => ({}))
        ],
        item: [
            partLink('M10', 'Histogram', ofStatistic),
            partLink('M3', 'Update…', ofStatistic, { when: item => !item.ofColumnstore }),
            partLink('I20', 'Stop Its Automatic Updates…', (table, item) => Object.assign({ mode: 'AUTO_UPDATE_OFF' }, ofStatistic(table, item)), { when: item => !item.noRecompute && !item.ofColumnstore }),
            partLink('I20', 'Update It Automatically…', (table, item) => Object.assign({ mode: 'AUTO_UPDATE_ON' }, ofStatistic(table, item)), { when: item => item.noRecompute && !item.ofColumnstore }),
            // The one of an index goes with it.
            partLink('I20', 'Delete…', (table, item) => Object.assign({ mode: 'DROP' }, ofStatistic(table, item)), { apart: true, when: item => !item.ofIndex })
        ]
    }
};

// The forms of these actions list the tables, not the views: under a view, only what takes a trigger.
const VIEW_PART_ACTIONS = ['P10'];

// [{ action, label, values, apart }] of a folder (no item), or of what is in it.
function linksOfPart(objectType, part, table, item) {
    const known = PART_LINKS[part];
    if (!known || (objectType !== 'Table' && objectType !== 'View')) return [];
    return (item ? known.item : known.folder)
        .filter(link => (objectType === 'Table' || VIEW_PART_ACTIONS.includes(link.action)) && (!item || !link.when || link.when(item)))
        .map(link => ({ action: link.action, label: link.label, values: link.values(table, item), apart: !!link.apart }));
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { REPORT_LINKS, HEALTH_FIXES, OBJECT_LINKS, PART_LINKS, linksOfPart, linksOfRow, managementBadge };
}
