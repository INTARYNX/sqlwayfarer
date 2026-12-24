/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The landmarks of the instance tree =====================================
// The names, the order and the menus people know from the Object Explorer of
// SSMS, each leading to where SQL Wayfarer does the same thing. A "door" is a
// row with no children: it opens a report or a form of the Management tab
// (`action`) or of the Agent tab (`agent`). `menu` is its right click.

const treeDoor = (id, label, icon, target, menu) => Object.assign({ id, label, icon, menu: menu || [] }, target);
const treeAction = (action, values) => ({ action, values });
const treeAgent = (agent, values) => ({ agent, values });
const treeEntry = (label, target) => Object.assign({ label }, target);

const INSTANCE_SERVER_FOLDERS = [
    {
        id: 'security', label: 'Security', children: [
            treeDoor('logins', 'Logins', 'account', treeAction('SEC1'), [treeEntry('New Login…', treeAction('SEC2')), treeEntry('Transfer the logins…', treeAction('SEC25'))]),
            treeDoor('serverRoles', 'Server Roles', 'organization', treeAction('SEC11'), [treeEntry('New Server Role…', treeAction('SEC33'))]),
            treeDoor('credentials', 'Credentials and Certificates', 'key', treeAction('SEC22')),
            treeDoor('audits', 'Audits', 'checklist', treeAction('SEC27'), [treeEntry('New Audit…', treeAction('SEC28'))])
        ]
    },
    {
        id: 'serverObjects', label: 'Server Objects', children: [
            treeDoor('linkedServers', 'Linked Servers', 'link', treeAction('S9'), [treeEntry('New Linked Server…', treeAction('S18'))]),
            treeDoor('serverTriggers', 'Triggers', 'zap', treeAction('S45')),
            treeDoor('endpoints', 'Endpoints and Backup Devices', 'broadcast', treeAction('S52'))
        ]
    },
    { id: 'replication', label: 'Replication', children: [treeDoor('publications', 'Publications and Subscriptions', 'references', treeAction('HA21'))] },
    {
        id: 'alwaysOn', label: 'Always On High Availability', children: [
            treeDoor('availabilityGroups', 'Availability Groups', 'server-process', treeAction('HA1'), [treeEntry('New Availability Group…', treeAction('HA6')), treeEntry('Is this server ready?', treeAction('HA28'))]),
            treeDoor('logShipping', 'Log Shipping', 'archive', treeAction('HA2')),
            treeDoor('mirroring', 'Database Mirroring', 'mirror', treeAction('HA25'))
        ]
    },
    {
        id: 'management', label: 'Management', children: [
            treeDoor('activityMonitor', 'Activity Monitor', 'pulse', treeAction('S21')),
            treeDoor('healthCheck', 'Health Check', 'heart', treeAction('S12')),
            treeDoor('errorLogs', 'SQL Server Logs', 'output', treeAction('S13')),
            treeDoor('extendedEvents', 'Extended Events', 'watch', treeAction('S24'), [treeEntry('New Session…', treeAction('S25'))]),
            treeDoor('databaseMail', 'Database Mail', 'mail', treeAction('S22')),
            treeDoor('resourceGovernor', 'Resource Governor', 'dashboard', treeAction('S31'))
        ]
    },
    {
        id: 'agent', label: 'SQL Server Agent', children: [
            treeDoor('jobs', 'Jobs', 'tasklist', treeAgent('JOB1'), [treeEntry('New Job…', treeAgent('JOB22', { jobName: '' }))]),
            treeDoor('jobActivity', 'Job Activity Monitor', 'pulse', treeAgent('JAM1')),
            treeDoor('jobTimeline', 'Timeline', 'graph-line', treeAgent('JAM3')),
            treeDoor('schedules', 'Schedules', 'calendar', treeAgent('SCH1'), [treeEntry('New Schedule…', treeAgent('SCH2'))]),
            treeDoor('alerts', 'Alerts', 'bell', treeAgent('AL1'), [treeEntry('New Alert…', treeAgent('AL3'))]),
            treeDoor('operators', 'Operators', 'person', treeAgent('OP1'), [treeEntry('New Operator…', treeAgent('OP3'))]),
            treeDoor('proxies', 'Proxies', 'shield', treeAgent('PRX1'), [treeEntry('New Proxy…', treeAgent('PRX3'))]),
            treeDoor('agentLogs', 'Error Logs', 'output', treeAgent('LOG2'))
        ]
    },
    treeDoor('xeventProfiler', 'XEvent Profiler', 'record', { recorder: true })
];

// Under a database: `group` is a folder of objects, listed in the tree itself.
const INSTANCE_DATABASE_FOLDERS = [
    { group: 'Table', label: 'Tables' },
    { group: 'View', label: 'Views' },
    {
        id: 'programmability', label: 'Programmability', children: [
            { group: 'Procedure', label: 'Stored Procedures' },
            { group: 'Function', label: 'Functions' },
            treeDoor('databaseTriggers', 'Database Triggers', 'zap', treeAction('P12')),
            treeDoor('types', 'Types, Sequences and Synonyms', 'symbol-class', treeAction('T26'), [treeEntry('New Type…', treeAction('T29'))]),
            treeDoor('assemblies', 'Assemblies', 'package', treeAction('P22'))
        ]
    },
    treeDoor('queryStore', 'Query Store', 'history', treeAction('B22'), [treeEntry('Enable, disable, clear…', treeAction('B23'))]),
    {
        id: 'storage', label: 'Storage', children: [
            treeDoor('files', 'Files', 'file', treeAction('B3'), [treeEntry('Add a file…', treeAction('B26'))]),
            treeDoor('filegroups', 'Filegroups', 'files', treeAction('B33'))
        ]
    },
    {
        id: 'dbSecurity', label: 'Security', children: [
            treeDoor('users', 'Users', 'account', treeAction('SEC5'), [treeEntry('New User…', treeAction('SEC8')), treeEntry('Orphaned users', treeAction('SEC14'))]),
            treeDoor('roles', 'Roles', 'organization', treeAction('SEC6'), [treeEntry('New Database Role…', treeAction('SEC9'))]),
            treeDoor('permissions', 'Permissions', 'lock', treeAction('SEC7'))
        ]
    }
];

// --- Right click: what stands behind "Tasks" and "Reports" ------------------

const INSTANCE_DATABASE_TASKS = [
    treeEntry('Back Up…', treeAction('B4')),
    treeEntry('Restore…', treeAction('B7')),
    treeEntry('Shrink…', treeAction('M8')),
    treeEntry('Check integrity (DBCC CHECKDB)…', treeAction('M4')),
    treeEntry('Generate Scripts…', treeAction('B29')),
    treeEntry('Detach…', treeAction('B14')),
    treeEntry('Take Offline / Bring Online…', treeAction('B13')),
    treeEntry('Options…', treeAction('B2'))
];

const INSTANCE_DATABASE_REPORTS = [
    treeEntry('Disk Usage', treeAction('B3')),
    treeEntry('Disk Usage by Table', treeAction('T9')),
    treeEntry('Backup History', treeAction('B11')),
    treeEntry('Schema Changes', treeAction('B16')),
    treeEntry('Index Fragmentation', treeAction('I3')),
    treeEntry('Missing Indexes', treeAction('I4')),
    treeEntry('Unused Indexes', treeAction('I8'))
];

const INSTANCE_SERVER_REPORTS = [
    treeEntry('Overview', treeAction('S0')),
    treeEntry('Top Queries', treeAction('S4')),
    treeEntry('Sessions', treeAction('S7')),
    treeEntry('Blocking and Waits', treeAction('S8')),
    treeEntry('Disk Usage', treeAction('S3')),
    treeEntry('Memory', treeAction('S16'))
];

// The "Script ... as" submenu of each type of object.
const INSTANCE_SCRIPTS = {
    Table: [['create', 'CREATE To'], ['drop', 'DROP To'], ['select', 'SELECT To'], ['insert', 'INSERT To'], ['update', 'UPDATE To'], ['delete', 'DELETE To']],
    View: [['create', 'CREATE To'], ['alter', 'ALTER To'], ['drop', 'DROP To'], ['dropcreate', 'DROP And CREATE To'], ['select', 'SELECT To']],
    Procedure: [['create', 'CREATE To'], ['alter', 'ALTER To'], ['drop', 'DROP To'], ['dropcreate', 'DROP And CREATE To'], ['exec', 'EXECUTE To']],
    Function: [['create', 'CREATE To'], ['alter', 'ALTER To'], ['drop', 'DROP To'], ['dropcreate', 'DROP And CREATE To'], ['select', 'SELECT To']]
};

// What "New View…" and the like open in a query tab.
const INSTANCE_TEMPLATES = {
    View: { label: 'New View…', sql: 'CREATE VIEW dbo.NewView\nAS\nSELECT\n    1 AS Id;\n' },
    Procedure: { label: 'New Stored Procedure…', sql: 'CREATE PROCEDURE dbo.NewProcedure\n    @Id int\nAS\nBEGIN\n    SET NOCOUNT ON;\n\n    SELECT @Id AS Id;\nEND;\n' },
    Function: { label: 'New Function…', sql: 'CREATE FUNCTION dbo.NewFunction (@Id int)\nRETURNS TABLE\nAS\nRETURN\n(\n    SELECT @Id AS Id\n);\n' }
};

const INSTANCE_OBJECT_WORDS = { Table: 'Table', View: 'View', Procedure: 'Stored Procedure', Function: 'Function' };

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        INSTANCE_SERVER_FOLDERS, INSTANCE_DATABASE_FOLDERS, INSTANCE_DATABASE_TASKS, INSTANCE_DATABASE_REPORTS,
        INSTANCE_SERVER_REPORTS, INSTANCE_SCRIPTS, INSTANCE_TEMPLATES, INSTANCE_OBJECT_WORDS
    };
}
