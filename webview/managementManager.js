/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// The catalogue (webview/managementCatalog.js) is a global of the page; under Node it is require()'d.
const MANAGEMENT_CATALOG = (typeof module !== 'undefined' && module.exports)
    ? require('./managementCatalog').MANAGEMENT_GROUPS
    : MANAGEMENT_GROUPS;
const MANAGEMENT_CATEGORY_LIST = (typeof module !== 'undefined' && module.exports)
    ? require('./managementCatalog').MANAGEMENT_CATEGORIES
    : MANAGEMENT_CATEGORIES;

const MANAGEMENT_SERVER_KINDS = (typeof module !== 'undefined' && module.exports)
    ? require('./managementActions').MANAGEMENT_SERVER_LISTS
    : MANAGEMENT_SERVER_LISTS;

// Where a row leads and which cells carry a colour: webview/managementLinks.js.
const MANAGEMENT_ROW_LINKS = (typeof module !== 'undefined' && module.exports)
    ? require('./managementLinks')
    : { linksOfRow, managementBadge };

// The drawing of the overview: webview/managementOverview.js.
const MANAGEMENT_OVERVIEW_VIEW = (typeof module !== 'undefined' && module.exports)
    ? require('./managementOverview')
    : { overviewHtml, overviewHover, overviewLeave };

// === Input masks ===========================================================
// What a field may hold while it is typed, the value it sends and what is
// checked when the action is run. The mask of a parameter is declared in the
// catalogue; a number is an 'integer' and a file a 'path'. Pure, so they can be
// unit-tested without a page.

const IDENTIFIER_MAX = 128;
// SERVERPROPERTY('EngineEdition') of Azure SQL Database.
const AZURE_SQL_DATABASE = 5;
const DATETIME_PLACEHOLDER = 'yyyy-mm-dd hh:mm:ss';

function maskOf(def) {
    if (def.mask) return def.mask;
    if (def.type === 'number') return 'integer';
    if (def.file) return 'path';
    return null;
}

function applyMask(mask, value, options) {
    const text = String(value == null ? '' : value);
    switch (mask) {
        case 'integer': {
            const digits = text.replace(/\D/g, '');
            return options && options.negative && /^\s*-/.test(text) ? '-' + digits : digits;
        }
        case 'datetime': {
            // Digits only; the separators come with them: 2026-12-17 09:30:00
            const digits = text.replace(/\D/g, '').slice(0, 14);
            let out = digits.slice(0, 4);
            if (digits.length > 4) out += '-' + digits.slice(4, 6);
            if (digits.length > 6) out += '-' + digits.slice(6, 8);
            if (digits.length > 8) out += ' ' + digits.slice(8, 10);
            if (digits.length > 10) out += ':' + digits.slice(10, 12);
            if (digits.length > 12) out += ':' + digits.slice(12, 14);
            return out;
        }
        case 'identifier':
            return Array.from(text).filter(c => c.charCodeAt(0) > 31 && c.charCodeAt(0) !== 127).join('').slice(0, IDENTIFIER_MAX);
        default:
            return text;
    }
}

// Short controls (a closed list, a number, a date) pair up two to a row; names, objects and
// paths take the whole row, so every column lines up.
// The days in the order of a week, with their value in msdb.
const WEEK_DAYS = [[2, 'Mon'], [4, 'Tue'], [8, 'Wed'], [16, 'Thu'], [32, 'Fri'], [64, 'Sat'], [1, 'Sun']];

function todayText() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} 00:00:00`;
}

function isWideParam(def) {
    if (def.file || def.source || def.type === 'textarea' || def.type === 'days') return true;
    if (def.type === 'select') return false;
    const mask = maskOf(def);
    return mask !== 'integer' && mask !== 'datetime';
}

// The value sent for a masked field: a date and time goes as ISO 8601 (yyyy-mm-ddThh:mm:ss), which
// SQL Server reads the same whatever the language or the date format of the login.
function maskedValue(mask, value) {
    const text = String(value == null ? '' : value).trim();
    if (mask === 'datetime' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) return text.replace(' ', 'T');
    return text;
}

function validateMasked(mask, label, raw) {
    if (!raw) return null;
    if (mask === 'datetime') {
        const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(raw);
        if (!match) return label + ' must be a date and time: ' + DATETIME_PLACEHOLDER + '.';
        const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
        const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
        // 1753 is the first year of the SQL Server datetime type.
        const valid = year >= 1753 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1
            && date.getUTCDate() === day && hour < 24 && minute < 60 && second < 60;
        if (!valid) return label + ' is not a valid date and time.';
    }
    if (mask === 'path') {
        // A drive (D:\), a network share (\\server) or a Linux root (/).
        if (!/^([A-Za-z]:[\\/]|\\\\|\/)/.test(raw)) return label + ' must be a full path, such as D:\\Backups\\file.bak.';
        if (/[<>"|?*]/.test(raw)) return label + ' contains a character a file name cannot hold.';
    }
    return null;
}

// How the catalogue is read: by object (the groups of the catalogue), by category
// (what the action is for) or by type (report / script). Each answers groups of action ids.
function groupActions(mode, catalog, categories) {
    const actions = catalog.flatMap(group => group.actions);
    if (mode === 'category') {
        return categories
            .map(category => ({ id: category.id, label: category.label, actions: actions.filter(action => action.category === category.id).map(action => action.id) }))
            .filter(group => group.actions.length > 0);
    }
    if (mode === 'type') {
        return [
            { id: 'report', label: 'Reports', actions: actions.filter(action => action.kind === 'report').map(action => action.id) },
            { id: 'live', label: 'Live', actions: actions.filter(action => action.kind === 'live').map(action => action.id) },
            { id: 'script', label: 'Scripts', actions: actions.filter(action => action.kind === 'script').map(action => action.id) }
        ].filter(group => group.actions.length > 0);
    }
    return catalog.map(group => ({ id: group.id, label: group.label, actions: group.actions.map(action => action.id) }));
}

// === Parameter resolution and validation ===================================
// Variants and "when" conditions depend on another parameter of the same
// action (mode, option, recovery...). These helpers are pure so they can be
// unit-tested without a page.

function resolveParam(param, values) {
    let def = Object.assign({}, param);
    if (param.variants && param.variants.by) {
        const current = values && values[param.variants.by] != null ? String(values[param.variants.by]) : '';
        const cases = param.variants.cases || {};
        if (Object.prototype.hasOwnProperty.call(cases, current)) def = Object.assign(def, cases[current]);
    }
    let visible = true;
    if (param.when) {
        const current = values && values[param.when.param] != null ? String(values[param.when.param]) : '';
        const equals = Array.isArray(param.when.equals) ? param.when.equals.map(String) : [String(param.when.equals)];
        visible = equals.includes(current);
    }
    return { def, visible };
}

// === Version of the server ==================================================
// What an action, a parameter or a value of a list needs of the server: the catalogue
// writes `minVersion` / `maxVersion` (major versions: 15 is SQL Server 2019), `notOnAzureSql`
// or `editions` (engine editions). A server that has not answered yet, and Azure SQL whose
// version number says nothing, have every feature.

const VERSION_NAMES = { 12: '2014', 13: '2016', 14: '2017', 15: '2019', 16: '2022', 17: '2025' };

// Why the server cannot do it, or null when it can.
function unavailableOn(needs, engine) {
    const server = engine || {};
    if (needs.notOnAzureSql && server.engineEdition === AZURE_SQL_DATABASE) return 'Not available on Azure SQL Database.';
    if (needs.editions && server.engineEdition != null && !needs.editions.includes(server.engineEdition)) {
        return `Not available in the ${String(server.edition || 'current').replace(/ \(.*$/, '').replace(/ Edition$/, '')} edition.`;
    }
    if (server.version == null) return null;
    if (needs.minVersion && server.version < needs.minVersion) return `Needs SQL Server ${VERSION_NAMES[needs.minVersion] || needs.minVersion} or later.`;
    if (needs.maxVersion && server.version > needs.maxVersion) return `Not available after SQL Server ${VERSION_NAMES[needs.maxVersion] || needs.maxVersion}.`;
    return null;
}

// The options of a closed list the server knows.
function optionsFor(options, engine) {
    return (options || []).filter(option => !(option && typeof option === 'object') || !unavailableOn(option, engine));
}

// "SQL Server 2022 · Developer", what the lists of the tab are made for.
function engineLabel(engine) {
    const server = engine || {};
    if (server.engineEdition == null) return '';
    if (server.engineEdition === AZURE_SQL_DATABASE) return 'Azure SQL Database';
    if (server.engineEdition === 8) return 'Azure SQL Managed Instance';
    const edition = String(server.edition || '').replace(/ \(.*$/, '').replace(/ Edition$/, '');
    return 'SQL Server' + (server.version ? ' ' + (VERSION_NAMES[server.version] || server.version) : '') + (edition ? ' · ' + edition : '');
}

function validateParams(action, params) {
    const values = params || {};
    for (const param of action.params || []) {
        const resolved = resolveParam(param, values);
        if (!resolved.visible) continue;
        const def = resolved.def;
        const raw = String(values[param.name] == null ? '' : values[param.name]).trim();
        if (def.required && !raw) {
            return { message: def.label + ' is required.', names: [param.name] };
        }
        const maskProblem = validateMasked(maskOf(def), def.label, raw);
        if (maskProblem) return { message: maskProblem, names: [param.name] };
        if (raw && def.file && def.file.mode !== 'folder' && /[\\/]$/.test(raw)) {
            return { message: def.label + ' must name a file, not only its folder.', names: [param.name] };
        }
        if (raw && def.type === 'number') {
            if (!/^-?\d+$/.test(raw)) {
                return { message: def.label + ' must be a whole number.', names: [param.name] };
            }
            const number = Number(raw);
            if (def.min !== undefined && def.max !== undefined && (number < def.min || number > def.max)) {
                return { message: def.label + ' must be between ' + def.min + ' and ' + def.max + '.', names: [param.name] };
            }
            if (def.min !== undefined && number < def.min) {
                return { message: def.label + ' must be at least ' + def.min + '.', names: [param.name] };
            }
            if (def.max !== undefined && number > def.max) {
                return { message: def.label + ' must be at most ' + def.max + '.', names: [param.name] };
            }
        }
    }
    if (action.id === 'B8') {
        const logicalLog = String(values.logicalLog == null ? '' : values.logicalLog).trim();
        const logPath = String(values.logPath == null ? '' : values.logPath).trim();
        if (!!logicalLog !== !!logPath) {
            return {
                message: 'The log logical name and the log file path go together.',
                names: [logicalLog ? 'logPath' : 'logicalLog']
            };
        }
    }
    if (action.id === 'B26') {
        const number = name => (String(values[name] == null ? '' : values[name]).trim() === '' ? null : Number(values[name]));
        const max = number('maxSizeMb');
        if (max !== null && max < (number('sizeMb') || 256)) return { message: 'Max size must be at least the size of the file.', names: ['maxSizeMb'] };
        if (max !== null && (number('growthMb') === null ? 256 : number('growthMb')) > max) return { message: 'Growth cannot be greater than the max size.', names: ['growthMb'] };
    }
    return null;
}

// A database name can hold characters a file name cannot.
function fileNamePart(text) {
    return text.replace(/[<>:"/\\|?*]/g, '_');
}

function resolveFileName(template, values, database) {
    return String(template || '').replace(/\{(\w+)\}/g, function (match, token) {
        const raw = values && values[token] != null ? String(values[token]).trim() : '';
        if (raw) return fileNamePart(raw);
        if (token === 'database') return fileNamePart(database || 'database');
        // The minute the path is proposed: two log backups do not take the same file.
        if (token === 'timestamp') return new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().replace(/\D/g, '').slice(0, 14);
        if (token === 'target') return fileNamePart(database || 'database') + '_copy';
        return token;
    });
}

function buildDefaultPath(file, values, paths, database) {
    if (!file) return '';
    const dirName = file.defaultDir || 'backup';
    const dir = paths && paths[dirName] ? String(paths[dirName]) : '';
    const name = file.defaultName ? resolveFileName(file.defaultName, values, database) : '';
    if (!dir && !name) return '';
    if (!dir) return name;
    if (!name) return dir;
    return withSeparator(dir) + name;
}

// A folder of the server with its separator: SQL Server on Linux uses /.
function withSeparator(dir) {
    if (/[\\/]$/.test(dir)) return dir;
    return dir + (dir.startsWith('/') ? '/' : '\\');
}

// The path a file field holds before the user types one: the folder of the server, and the
// file name once what it is made of is known. '' when there is nothing sensible to propose.
function proposePath(def, values, paths, database) {
    const file = def.file;
    const dir = file && paths && paths[file.defaultDir || 'backup'];
    if (!dir) return '';
    const given = name => String(values && values[name] != null ? values[name] : '').trim();
    if (file.needs && !given(file.needs)) return '';
    if (file.mode === 'folder') return String(dir);
    // The file to read is not known: its folder is, and only its name is left to add.
    if (!file.defaultName) return def.required ? withSeparator(String(dir)) : '';
    if (file.defaultName.includes('{target}') && !given('target')) return '';
    if (file.defaultName.includes('{database}') && !database) return '';
    return buildDefaultPath(file, values, paths, database);
}

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function headerLabel(column) {
    return String(column).replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
}

// === Report grid helpers ====================================================
// Sorting and filtering of the rows of a report section, kept pure so they can be tested.

const NUMBER_TEXT = /^-?\d+(\.\d+)?$/;

function cellText(value) {
    if (value === null || value === undefined) return '';
    return String(value);
}

// Numbers (and numbers a bigint column answers as text) compare as numbers, the rest as
// text with embedded numbers read as numbers; an empty cell is the last whatever the direction.
function compareCells(a, b) {
    const left = cellText(a);
    const right = cellText(b);
    if (NUMBER_TEXT.test(left) && NUMBER_TEXT.test(right)) return Number(left) - Number(right);
    return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
}

// `sort` is { column, direction: 'asc' | 'desc' } or null; the input array is left alone.
function sortRows(rows, sort) {
    if (!sort || !sort.column) return rows.slice();
    const factor = sort.direction === 'desc' ? -1 : 1;
    return rows.map((row, index) => ({ row, index })).sort((x, y) => {
        const a = x.row[sort.column];
        const b = y.row[sort.column];
        const emptyA = cellText(a) === '';
        const emptyB = cellText(b) === '';
        if (emptyA || emptyB) return emptyA === emptyB ? x.index - y.index : (emptyA ? 1 : -1);
        return factor * compareCells(a, b) || x.index - y.index;
    }).map(entry => entry.row);
}

// The rows with some cell that contains the text (case-insensitive).
function filterRows(rows, columns, text) {
    const needle = String(text || '').trim().toLowerCase();
    if (!needle) return rows.slice();
    return rows.filter(row => columns.some(column => cellText(row[column]).toLowerCase().includes(needle)));
}

// The next direction when a header is clicked: ascending, descending, then the order of the report.
function nextSort(sort, column) {
    if (!sort || sort.column !== column) return { column, direction: 'asc' };
    return sort.direction === 'asc' ? { column, direction: 'desc' } : null;
}

// Option lists that do not depend on the selected database: one cache entry serves every database.
const SERVER_LEVEL_LISTS = new Set(['databases', 'serverOptions', 'paths', 'logins', 'linkedServers', 'serverRoles', 'objectPermissions', 'schemaPermissions', 'databasePermissions', 'serverPermissions', 'oledbProviders', 'engine', 'serverCertificates']);
for (const kind of MANAGEMENT_SERVER_KINDS) SERVER_LEVEL_LISTS.add(kind);
// A list read from the server stays valid this long; after that it is read again when its action is on screen.
const OPTION_TTL_MS = 5 * 60 * 1000;
// The current settings of a form are read again sooner: a script may just have changed them.
const CURRENT_TTL_MS = 5 * 1000;

// === Management tab manager =================================================
class ManagementManager {
    // Options let another tab (Agent) reuse this manager with its own catalogue,
    // elements and messages; without them it is the Management tab as before.
    constructor(options) {
        const opts = options || {};
        const ids = Object.assign({
            filter: 'managementFilter',
            database: 'managementDatabase',
            engine: 'managementEngine',
            catalog: 'managementCatalog',
            title: 'managementReportTitle',
            note: 'managementReportNote',
            body: 'managementReportBody',
            openQuery: 'managementOpenQueryBtn',
            openCompare: 'managementOpenCompareBtn',
            useLogical: 'managementUseLogicalBtn',
            monitor: 'managementMonitor',
            refresh: 'managementRefreshBtn',
            time: 'managementReportTime',
            back: 'managementBackBtn',
            autoRefresh: 'managementAutoRefresh',
            kindFilter: 'managementKindFilter'
        }, opts.ids || {});
        this.catalog = opts.catalog || MANAGEMENT_CATALOG;
        this.categories = opts.categories || MANAGEMENT_CATEGORY_LIST;
        this.commands = Object.assign({
            options: 'managementOptions',
            report: 'managementReport',
            script: 'managementScript'
        }, opts.commands || {});
        const byId = id => (id ? document.getElementById(id) : null);
        const catalog = byId(ids.catalog);
        // The grouping buttons live in the tab that holds the catalogue: the
        // Management and Agent tabs share this manager, each with its own buttons.
        const root = opts.root || (catalog && typeof catalog.closest === 'function' ? catalog.closest('.tab-content') : null) || document;
        this.el = {
            filter: byId(ids.filter),
            database: byId(ids.database),
            engine: byId(ids.engine),
            catalog: catalog,
            title: byId(ids.title),
            note: byId(ids.note),
            body: byId(ids.body),
            openQuery: byId(ids.openQuery),
            openCompare: byId(ids.openCompare),
            useLogical: byId(ids.useLogical),
            monitor: byId(ids.monitor),
            refresh: byId(ids.refresh),
            time: byId(ids.time),
            back: byId(ids.back),
            autoRefresh: byId(ids.autoRefresh),
            groupButtons: Array.from(root.querySelectorAll('.mgmt-segment-btn')),
            kindFilter: byId(ids.kindFilter)
        };
        this.actions = new Map();
        this.groups = [];
        this.rows = new Map();
        this.activeAction = null;
        this.report = null;
        this.reportDatabase = null;
        // The action whose rows are on screen, and the request that asked for them ({ action,
        // params, database }): a script run since then does not change what a refresh reads.
        this.reportAction = null;
        this.shown = null;
        this.silentRequest = false;
        // The database the report on screen was asked for: an answer for
        // another one is not ours.
        this.requestedDatabase = null;
        this.requestId = 0;
        // Sort and filter of each section of the report on screen, kept while it is refreshed.
        this.view = new Map();
        this.viewAction = null;
        this.pendingExport = false;
        this.reportInFlight = false;
        this.autoRefreshTimer = null;
        this.filter = '';
        // How the catalogue is read: 'object', 'category' or 'type'; and which kinds of action it shows.
        this.groupMode = 'object';
        this.kindFilter = 'all';
        this.optionCache = new Map();
        this.pendingOptions = new Set();
        this.acceptedOptionRequests = new Set();
        this.optionsRequestId = 0;
        this.optionsDatabase = undefined;
        this.paths = null;
        this.fileRequestId = 0;
        this.fileDialog = new ServerFileDialog();
        // The server: { engineEdition, version, edition }, null until it has answered.
        this.engine = null;
        // The accordion: the group that is open and the action that is unfolded.
        this.openedGroup = null;
        this.expandedAction = null;

        // The report the tab opens on, instead of an empty pane.
        this.overview = opts.overview || 'S0';
        this.shownAction = null;
        this.overviewAsked = false;
        if (this.el.back) this.el.back.addEventListener('click', () => this.run(this.overview));

        this.monitor = this.el.monitor ? new ActivityMonitor(this) : null;
        this.buildCatalog();
        this.el.filter.addEventListener('input', () => {
            this.filter = this.el.filter.value.trim().toLowerCase();
            this.applyFilter();
        });
        for (const button of this.el.groupButtons) {
            button.addEventListener('click', () => this.setGroupMode(button.dataset.group));
        }
        if (this.el.kindFilter) {
            this.el.kindFilter.addEventListener('change', () => {
                this.kindFilter = this.el.kindFilter.value;
                this.applyFilter();
            });
        }
        this.el.catalog.addEventListener('click', event => {
            const browse = event.target.closest('.mgmt-browse-btn');
            if (browse) {
                this.pickFile(browse.dataset.action, browse.dataset.browseParam);
                return;
            }
            const button = event.target.closest('.mgmt-run-btn');
            if (button) {
                this.run(button.dataset.action);
                return;
            }
            const title = event.target.closest('.mgmt-group-title');
            if (title) {
                // The accordion decides what opens, not the native toggle.
                event.preventDefault();
                this.toggleGroup(title.parentElement);
                return;
            }
            // A folded action unfolds from anywhere on it; an unfolded one folds from its head only.
            const row = event.target.closest('.mgmt-action');
            if (row && (!row.classList.contains('expanded') || event.target.closest('.mgmt-action-head'))) {
                this.toggleAction(row.dataset.action);
            }
        });
        this.el.catalog.addEventListener('input', event => this.onParamChanged(event));
        this.el.catalog.addEventListener('change', event => this.onParamChanged(event));
        // The browser goes back to the start of a path when its field is left: the file is at its end.
        this.el.catalog.addEventListener('focusout', event => {
            const field = event.target.closest('input[data-mask="path"]');
            if (field) setTimeout(() => this.showPathEnd(field), 0);
        });
        this.el.catalog.addEventListener('keydown', event => {
            const head = event.target.closest('.mgmt-action-head');
            if (head && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault();
                this.toggleAction(head.closest('.mgmt-action').dataset.action);
                return;
            }
            if (event.key !== 'Enter') return;
            const input = event.target.closest('input[data-param], select[data-param]');
            if (!input) return;
            const row = input.closest('.mgmt-action');
            if (row) this.run(row.dataset.action);
        });
        this.el.body.addEventListener('click', event => {
            const link = event.target.closest('.mgmt-link, .overview-tile');
            if (!link) return;
            if (link.dataset.kill !== undefined) {
                this.killScript(link.dataset.kill);
                return;
            }
            if (link.dataset.sql !== undefined) {
                this.openSessionQuery(link.dataset.sql);
                return;
            }
            if (link.dataset.rowLink !== undefined) {
                const target = JSON.parse(link.dataset.rowLink);
                if (target.tab === 'agent') this.openInAgent(target);
                else this.openAction(target.action, target.values, target.database);
                return;
            }
            if (link.dataset.script !== undefined) {
                this.openScriptLink(link.dataset.script);
                return;
            }
            if (!link.dataset.database) return;
            if (window.explorerManager && typeof window.explorerManager.selectDatabase === 'function') {
                window.explorerManager.selectDatabase(link.dataset.database);
                this.setNote(`Selected database ${link.dataset.database}.`, 'success');
            }
        });
        this.el.body.addEventListener('click', event => this.onSectionClick(event));
        this.el.body.addEventListener('input', event => this.onSectionFilter(event));
        this.el.body.addEventListener('mousemove', event => MANAGEMENT_OVERVIEW_VIEW.overviewHover(event));
        this.el.body.addEventListener('mouseout', event => MANAGEMENT_OVERVIEW_VIEW.overviewLeave(event));
        this.el.body.addEventListener('keydown', event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            if (!event.target.closest('th.mgmt-sortable')) return;
            event.preventDefault();
            this.onSectionClick(event);
        });
        if (this.el.refresh) this.el.refresh.addEventListener('click', () => this.refreshReport());
        if (this.el.autoRefresh) this.el.autoRefresh.addEventListener('change', () => {
            this.setAutoRefresh(Number(this.el.autoRefresh.value));
            if (this.autoRefreshTimer) this.refreshReport({ automatic: true });
        });
        // Back on the VS Code tab: an auto refresh does not wait for its next turn.
        if (typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', () => {
                if (!this.isOnScreen()) return;
                if (this.monitor) this.monitor.tick();
                if (this.autoRefreshTimer) this.refreshReport({ automatic: true });
            });
        }
        if (this.el.openQuery) this.el.openQuery.addEventListener('click', () => this.openInQuery());
        if (this.el.openCompare) this.el.openCompare.addEventListener('click', () => this.openInCompare());
        if (this.el.useLogical) this.el.useLogical.addEventListener('click', () => this.useLogicalNames());
        this.updateDatabaseLabel();
    }

    // === Catalog ============================================================

    buildCatalog() {
        for (const group of this.catalog) {
            for (const action of group.actions) this.createActionRow(action, group);
        }
        this.renderGroups();
    }

    // What the button of an action does, shown as its tooltip while the action is available.
    runTitle(action) {
        return {
            report: 'Run this read-only query and show its rows here',
            live: 'Sample the server every few seconds and show the activity here, in real time (read-only)',
            script: 'Write the T-SQL script in a new query tab - it is not run from here'
        }[action.kind] || '';
    }

    createActionRow(action, group) {
        const category = this.categories.find(item => item.id === action.category);
        const row = document.createElement('div');
        row.className = 'mgmt-action';
        row.dataset.action = action.id;
        row.dataset.kind = action.kind;
        row.dataset.search = `${group.label} ${category ? category.label : ''} ${action.kind} ${action.id} ${action.label} ${action.description || ''}`.toLowerCase();
        const kindLabel = { report: 'Report', live: 'Live', script: 'Script' }[action.kind] || 'Script';
        row.innerHTML = `
            <div class="mgmt-action-head" role="button" tabindex="0" aria-expanded="false">
                <span class="mgmt-code">${escapeHtml(action.id)}</span>
                <span class="mgmt-label">${escapeHtml(action.label)}</span>
                <span class="mgmt-kind mgmt-kind-${action.kind}">${kindLabel}</span>
            </div>
            <div class="mgmt-action-desc">${escapeHtml(action.description || '')}</div>
            <div class="mgmt-origin">${escapeHtml(group.label)}${category ? ' · ' + escapeHtml(category.label) : ''}</div>
            <div class="mgmt-action-unavailable" hidden></div>`;
        this.actions.set(action.id, { ...action, group: group.label });
        this.rows.set(action.id, row);
        const form = document.createElement('div');
        form.className = 'mgmt-params';
        row.appendChild(form);
        for (const param of action.params || []) {
            this.createParamWrapper(action, param, form);
        }
        if (action.preview) {
            const preview = document.createElement('div');
            preview.className = 'mgmt-preview';
            preview.setAttribute('role', 'status');
            form.appendChild(preview);
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mgmt-run-btn';
        button.dataset.action = action.id;
        button.textContent = action.editor ? 'Open' : { report: 'Run report', live: 'Start', script: 'Script' }[action.kind] || 'Script';
        button.title = this.runTitle(action);
        form.appendChild(button);
        const error = document.createElement('div');
        error.className = 'mgmt-action-error';
        error.hidden = true;
        error.setAttribute('role', 'alert');
        row.appendChild(error);
    }

    // The rows are made once; each reading of the catalogue (see groupActions) files them
    // under its own groups. Moving a row keeps its fields, its errors and its observer.
    renderGroups() {
        this.el.catalog.textContent = '';
        this.el.catalog.dataset.mode = this.groupMode;
        this.groups = [];
        for (const grouping of groupActions(this.groupMode, this.catalog, this.categories)) {
            if (!grouping.actions.length) continue;
            const details = document.createElement('details');
            details.className = 'mgmt-group';
            details.dataset.group = grouping.id;
            const summary = document.createElement('summary');
            summary.className = 'mgmt-group-title';
            const title = document.createElement('span');
            title.textContent = grouping.label;
            const count = document.createElement('span');
            count.className = 'mgmt-group-count';
            count.textContent = String(grouping.actions.length);
            summary.appendChild(title);
            summary.appendChild(count);
            details.appendChild(summary);
            const list = document.createElement('div');
            list.className = 'mgmt-group-actions';
            for (const id of grouping.actions) list.appendChild(this.rows.get(id));
            details.appendChild(list);
            this.el.catalog.appendChild(details);
            this.groups.push({ definition: grouping, element: details, count });
        }
        const holder = this.groups.find(group => group.definition.actions.includes(this.expandedAction));
        this.openedGroup = holder ? holder.definition.id : null;
        this.applyFilter();
    }

    setGroupMode(mode) {
        if (!['object', 'category', 'type'].includes(mode) || mode === this.groupMode) return;
        this.groupMode = mode;
        for (const button of this.el.groupButtons) {
            const active = button.dataset.group === mode;
            button.classList.toggle('active', active);
            button.setAttribute('aria-pressed', active ? 'true' : 'false');
        }
        this.renderGroups();
    }

    // === Accordion ==========================================================
    // One group open and one action unfolded at a time. A filter is the exception
    // for the groups: every group with a match is open, so no result stays hidden.

    openGroup(groupId) {
        this.openedGroup = groupId;
        for (const group of this.groups) {
            const opened = group.definition.id === groupId;
            group.element.open = this.filter ? opened || group.element.open : opened;
        }
    }

    toggleGroup(element) {
        if (this.filter) {
            element.open = !element.open;
            return;
        }
        const opening = !element.open;
        this.openGroup(opening ? element.dataset.group : null);
        // Closing the group above can push the one just opened out of sight.
        if (opening) element.scrollIntoView({ block: 'nearest' });
    }

    // Unfolds the form of one action, or folds the one that is open (null). A catalogue of
    // ~90 actions has ~25 option lists and a database has thousands of objects: the lists of
    // an action are only read when it is unfolded.
    setExpanded(actionId) {
        const mark = (id, expanded) => {
            const row = this.rows.get(id);
            if (!row) return;
            row.classList.toggle('expanded', expanded);
            const head = row.querySelector('.mgmt-action-head');
            if (head) head.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        };
        if (this.expandedAction && this.expandedAction !== actionId) mark(this.expandedAction, false);
        this.expandedAction = actionId;
        if (!actionId) return;
        mark(actionId, true);
        // What the server holds may have changed since the form was last open.
        for (const [key, entry] of this.optionCache) if (key.startsWith(`current:${actionId}|`)) entry.at = 0;
        // A list that could not be read is asked again when its action is opened.
        for (const entry of this.optionCache.values()) if (entry.error) entry.at = 0;
        this.ensureActionOptions(actionId);
        this.prefillPaths(actionId);
        this.prefillCurrent(actionId);
        this.formChanged(actionId);
    }

    toggleAction(actionId) {
        if (this.expandedAction === actionId) {
            this.setExpanded(null);
            return;
        }
        this.reveal(actionId);
    }

    // === Forms filled in from elsewhere =====================================

    // Puts a value in the form of an action, the way the user would have left it.
    setParam(actionId, name, value) {
        const row = this.rows.get(actionId);
        const field = row ? row.querySelector('[data-param="' + name + '"]') : null;
        if (!field) return;
        const given = value === null || value === undefined ? '' : String(value);
        // A list the server has not answered yet only holds its placeholder.
        if (field.tagName === 'SELECT' && !Array.from(field.options).some(option => option.value === given)) {
            const option = document.createElement('option');
            option.value = given;
            option.textContent = given;
            field.appendChild(option);
        }
        this.setField(field, given);
        this.clearActionError(actionId);
        this.applyConditions(actionId);
        this.refreshDependentOptions(actionId, name);
    }

    // Fills in the form of an action and shows it on the left, whatever the list was filtered by.
    fillAction(actionId, values) {
        if (!this.rows.has(actionId)) return false;
        if (this.filter || this.kindFilter !== 'all') {
            this.filter = '';
            this.kindFilter = 'all';
            this.el.filter.value = '';
            if (this.el.kindFilter) this.el.kindFilter.value = 'all';
            this.applyFilter();
        }
        this.reveal(actionId);
        for (const name of Object.keys(values || {})) this.setParam(actionId, name, values[name]);
        return true;
    }

    // Opens an action from a row or an object: a report runs, a script waits with its form
    // filled in, for the user to check it. `database` is selected first.
    openAction(actionId, values, database) {
        const action = this.actions.get(actionId);
        if (!action) return;
        if (database && !this.sameDatabase(database, appState.currentDatabase || null)) {
            if (window.explorerManager) window.explorerManager.selectDatabase(database);
            if (!this.sameDatabase(database, appState.currentDatabase || null)) {
                this.setNote(`${database} is not in the database list of the toolbar: select it there first.`, 'error');
                return;
            }
        }
        // The tab opens on what is asked, not on its overview.
        this.overviewAsked = true;
        if (window.tabManager && !this.isOnScreen()) window.tabManager.switchTab('management');
        this.fillAction(actionId, values);
        const row = this.rows.get(actionId);
        if (action.kind !== 'script') {
            this.run(actionId);
            return;
        }
        const blocked = this.blockedReason(action);
        if (blocked) {
            this.showActionError(actionId, blocked);
            return;
        }
        row.classList.add('flash');
        setTimeout(() => row.classList.remove('flash'), 1200);
        const button = row.querySelector('.mgmt-run-btn');
        if (button) button.focus();
        this.setNote(`${action.label} is filled in on the left${database ? ` for ${database}` : ''}: check it, then write its script.`, 'success');
    }

    // A job of the overview belongs to the Agent tab.
    openInAgent(target) {
        if (!window.agentManager || !window.tabManager) return;
        window.agentManager.overviewAsked = true;
        window.tabManager.switchTab('agent');
        window.agentManager.openAction(target.action, target.values);
    }

    // The links of a row of the report on screen.
    rowLinks(part, row) {
        return MANAGEMENT_ROW_LINKS.linksOfRow(this.reportAction, part.title, row, this.shown ? this.shown.params : {})
            .filter(link => this.actions.has(link.action) && !this.blockedReason(this.actions.get(link.action)));
    }

    rowLinksHtml(links) {
        return `<td class="mgmt-row-links">${links.map(link => `<button type="button" class="mgmt-link" data-row-link="${escapeHtml(JSON.stringify(link))}" title="${escapeHtml(this.actions.get(link.action).label)}">${escapeHtml(link.label)}</button>`).join('')}</td>`;
    }

    // Shows one action: its group open, its form unfolded, scrolled into view.
    reveal(actionId) {
        const row = this.rows.get(actionId);
        if (!row) return;
        const holder = this.groups.find(group => group.element.contains(row));
        if (holder) this.openGroup(holder.definition.id);
        this.setExpanded(actionId);
        row.scrollIntoView({ block: 'nearest' });
    }

    // === Parameter controls ================================================

    createParamWrapper(action, param, form) {
        const wrapper = document.createElement('div');
        wrapper.className = 'mgmt-param';
        wrapper.dataset.paramWrapper = param.name;
        const label = document.createElement('span');
        label.className = 'mgmt-param-label';
        wrapper.appendChild(label);
        const host = document.createElement('div');
        host.className = 'mgmt-control';
        wrapper.appendChild(host);
        form.appendChild(wrapper);
        this.renderParamControl(action, param, wrapper);
        return wrapper;
    }

    // The parameter as it is on screen: its variant, and only the values this server knows.
    resolve(param, values) {
        const resolved = resolveParam(param, values);
        if (resolved.def.options) resolved.def.options = optionsFor(resolved.def.options, this.engine);
        return resolved;
    }

    get engineEdition() {
        return this.engine ? this.engine.engineEdition : null;
    }

    currentValues(actionId) {
        const row = this.rows.get(actionId);
        const values = {};
        if (!row) return values;
        for (const field of row.querySelectorAll('[data-param]')) {
            values[field.dataset.param] = field.value;
        }
        return values;
    }

    controlSignature(def) {
        return JSON.stringify({
            type: def.type || 'text',
            source: def.source || null,
            dependsOn: def.dependsOn || null,
            options: def.options || null,
            file: def.file || null,
            mask: maskOf(def),
            min: def.min === undefined ? null : def.min,
            max: def.max === undefined ? null : def.max,
            step: def.step === undefined ? null : def.step,
            rows: def.rows === undefined ? null : def.rows,
            value: def.value === undefined ? null : def.value,
            emptyLabel: def.emptyLabel || null,
            required: !!def.required
        });
    }

    staticOptions(def) {
        const list = def.options || [];
        return list.map(option => {
            if (option && typeof option === 'object') {
                return { value: String(option.value), label: option.label == null ? String(option.value) : String(option.label) };
            }
            return { value: String(option), label: String(option) };
        });
    }

    renderParamControl(action, param, wrapper) {
        const values = this.currentValues(action.id);
        const resolved = this.resolve(param, values);
        const def = resolved.def;
        const visible = resolved.visible;
        const label = wrapper.querySelector('.mgmt-param-label');
        const host = wrapper.querySelector('.mgmt-control');
        if (!host || !label) return;
        wrapper.hidden = !visible;
        wrapper.classList.toggle('wide', isWideParam(def));
        if (!visible) {
            host.innerHTML = '';
            wrapper.dataset.signature = '';
            label.textContent = def.label;
            return;
        }
        label.textContent = def.label + (def.required ? ' *' : '');
        const signature = this.controlSignature(def);
        const existing = host.querySelector('[data-param]');
        if (existing && wrapper.dataset.signature === signature) return;
        // A path that was only proposed does not outlive the field it was proposed for.
        const proposed = existing && existing.dataset.auto !== undefined && existing.dataset.auto === existing.value
            || existing && wrapper.dataset.current !== undefined;
        // Nor does the value of a closed list outlive what it was a value of: AUTO_SHRINK does not
        // start at ON because READ_COMMITTED_SNAPSHOT was at ON.
        const variant = param.variants ? String(values[param.variants.by] || '') : '';
        const ofAnother = existing && wrapper.dataset.variant !== variant
            && (def.type === 'select' && !def.source || def.type === 'days' || !!host.querySelector('.mgmt-days'));
        const previous = existing && !proposed && !ofAnother ? existing.value : '';
        wrapper.dataset.variant = variant;
        delete wrapper.dataset.current;
        host.innerHTML = '';
        let field;
        if (def.file) {
            const group = document.createElement('div');
            group.className = 'mgmt-file-field';
            field = document.createElement('input');
            field.type = 'text';
            field.spellcheck = false;
            field.dataset.mask = 'path';
            if (def.placeholder) field.placeholder = def.placeholder;
            field.value = previous !== '' ? previous : (def.value == null ? '' : String(def.value));
            field.dataset.param = param.name;
            const browse = document.createElement('button');
            browse.type = 'button';
            browse.className = 'mgmt-browse-btn';
            browse.dataset.action = action.id;
            browse.dataset.browseParam = param.name;
            browse.textContent = 'Browse...';
            browse.title = (def.file.mode === 'save' ? 'Choose where to save' : (def.file.mode === 'folder' ? 'Choose a folder' : 'Choose a file'))
                + ' on the server';
            group.appendChild(field);
            group.appendChild(browse);
            host.appendChild(group);
        } else if (def.type === 'select') {
            field = document.createElement('select');
            field.dataset.param = param.name;
            if (def.source) {
                field.dataset.source = def.source;
                if (def.dependsOn) field.dataset.dependsOn = def.dependsOn;
                field.dataset.desired = previous !== '' ? previous : (def.value == null ? '' : String(def.value));
                host.appendChild(field);
                this.populateSelect(action.id, param.name);
            } else {
                const options = this.staticOptions(def);
                for (const option of options) {
                    const opt = document.createElement('option');
                    opt.value = option.value;
                    opt.textContent = option.label;
                    field.appendChild(opt);
                }
                let desired = previous;
                if (!options.some(item => item.value === desired)) {
                    desired = def.value != null && options.some(item => item.value === String(def.value))
                        ? String(def.value)
                        : (options[0] ? options[0].value : '');
                }
                field.value = desired;
                host.appendChild(field);
            }
        } else if (def.type === 'days') {
            field = this.createDaysField(param.name, def, host);
            this.setDays(field, previous !== '' ? previous : def.value);
        } else if (def.type === 'textarea') {
            // Multi-line text (a job step command, a performance condition, a message body).
            field = document.createElement('textarea');
            field.rows = def.rows || 3;
            field.spellcheck = false;
            field.value = previous !== '' ? previous : (def.value == null ? '' : String(def.value));
            field.dataset.param = param.name;
            host.appendChild(field);
        } else {
            // Every free field is a text field: the browser's own number and date pickers
            // (spinners, a locale's dd.mm.yyyy) do not line up with the rest. The mask keeps
            // what is typed to what the parameter can hold.
            field = document.createElement('input');
            field.type = 'text';
            field.spellcheck = false;
            field.autocomplete = 'off';
            this.configureMask(field, def);
            if (def.placeholder) field.placeholder = def.placeholder;
            field.value = previous !== '' ? previous : (def.value == null ? '' : String(def.value));
            if (def.today && !field.value) field.value = todayText();
            field.dataset.param = param.name;
            host.appendChild(field);
        }
        if (field) {
            field.setAttribute('aria-label', def.label);
            if (def.required) field.setAttribute('aria-required', 'true');
            else field.removeAttribute('aria-required');
        }
        wrapper.dataset.signature = signature;
    }

    // Days of the week to check. The field behind them holds their sum, as msdb writes it: Sunday 1 ... Saturday 64.
    createDaysField(name, def, host) {
        const field = document.createElement('input');
        field.type = 'hidden';
        field.dataset.param = name;
        host.appendChild(field);
        const days = document.createElement('div');
        days.className = 'mgmt-days';
        days.setAttribute('role', 'group');
        days.setAttribute('aria-label', def.label);
        days.innerHTML = WEEK_DAYS.map(([value, day]) => `<label><input type="checkbox" data-day="${value}"><span>${day}</span></label>`).join('');
        host.appendChild(days);
        return field;
    }

    setDays(field, value) {
        field.value = value == null ? '' : String(value);
        for (const box of field.parentElement.querySelectorAll('[data-day]')) box.checked = (Number(field.value) & Number(box.dataset.day)) !== 0;
    }

    // The attributes a mask puts on its field; the typing itself goes through maskField.
    configureMask(field, def) {
        const mask = maskOf(def);
        if (!mask) return;
        field.dataset.mask = mask;
        if (mask === 'integer') {
            field.inputMode = 'numeric';
            if (def.min !== undefined) field.dataset.min = String(def.min);
            if (def.max !== undefined) field.dataset.max = String(def.max);
            if (def.min !== undefined && def.min < 0) field.dataset.negative = 'true';
            if (def.min !== undefined && def.max !== undefined) field.title = 'A whole number from ' + def.min + ' to ' + def.max;
        } else if (mask === 'datetime') {
            field.inputMode = 'numeric';
            field.maxLength = DATETIME_PLACEHOLDER.length;
            field.placeholder = DATETIME_PLACEHOLDER;
            field.title = 'Digits only: the separators are added (' + DATETIME_PLACEHOLDER + ')';
        } else if (mask === 'identifier') {
            field.maxLength = IDENTIFIER_MAX;
        }
    }

    // Keeps a masked field to its mask as it is typed or pasted. The caret goes to the end:
    // what the mask changes (a separator added, a character dropped) is always at the end.
    maskField(field) {
        const masked = applyMask(field.dataset.mask, field.value, { negative: field.dataset.negative === 'true' });
        if (masked === field.value) return;
        field.value = masked;
        if (typeof field.setSelectionRange === 'function') field.setSelectionRange(masked.length, masked.length);
    }

    // Puts the folder of the server (and the file name) in the file fields the user has not
    // touched, and keeps them in step with the database and the target.
    prefillPaths(actionId) {
        const row = this.rows.get(actionId);
        const action = this.actions.get(actionId);
        if (!row || !action || !this.paths) return;
        const values = this.currentValues(actionId);
        for (const param of action.params || []) {
            const def = this.resolve(param, values).def;
            if (!def.file) continue;
            const wrapper = row.querySelector('[data-param-wrapper="' + param.name + '"]');
            const field = wrapper && !wrapper.hidden ? wrapper.querySelector('[data-param]') : null;
            if (!field || field.dataset.typed || (field.value !== '' && field.value !== field.dataset.auto)) continue;
            const path = proposePath(def, values, this.paths, appState.currentDatabase || null);
            field.value = path;
            field.dataset.auto = path;
            this.showPathEnd(field);
        }
    }

    // === Current settings ===================================================
    // A form that changes something starts from what the server holds for it. The fields that
    // name it are in `action.current`; the answer comes with the lists (kind 'current:<action>').

    // The request of the settings the form names, or null while it does not name them.
    currentRequest(actionId, values) {
        const action = this.actions.get(actionId);
        const row = this.rows.get(actionId);
        if (!action || !action.current || !row || this.blockedReason(action)) return null;
        const given = {};
        for (const key of action.current) {
            const name = key.replace('?', '');
            const wrapper = row.querySelector('[data-param-wrapper="' + name + '"]');
            const value = wrapper && !wrapper.hidden ? String(values[name] == null ? '' : values[name]).trim() : '';
            if (!value && !key.endsWith('?')) return null;
            given[name] = value;
        }
        const kind = 'current:' + actionId;
        const context = JSON.stringify(given);
        return { key: this.optionKey(kind, appState.currentDatabase || null, context), kind, tableName: context, maxAge: CURRENT_TTL_MS };
    }

    // Fills in the fields the user has not touched, and the ones left from another object.
    prefillCurrent(actionId) {
        const row = this.rows.get(actionId);
        const action = this.actions.get(actionId);
        if (!row || !action || !action.current) return;
        const named = new Set(action.current.map(key => key.replace('?', '')));
        // A field that is filled in may show others (the type of an alert, of a schedule).
        for (let pass = 0; pass < 4; pass++) {
            const request = this.currentRequest(actionId, this.currentValues(actionId));
            if (!request) return;
            if (row.dataset.currentKey !== request.key) {
                // Another object: what was typed for the previous one goes with it.
                if (row.dataset.currentKey !== undefined) {
                    for (const field of row.querySelectorAll('[data-param]')) if (!named.has(field.dataset.param)) field.dataset.stale = 'true';
                }
                row.dataset.currentKey = request.key;
            }
            const entry = this.optionCache.get(request.key);
            if (!entry || !entry.values) return;
            let changed = false;
            for (const param of action.params || []) {
                if (named.has(param.name) || !(param.name in entry.values)) continue;
                const wrapper = row.querySelector('[data-param-wrapper="' + param.name + '"]');
                const field = wrapper && !wrapper.hidden ? wrapper.querySelector('[data-param]') : null;
                if (!field || (field.dataset.typed && !field.dataset.stale)) continue;
                if (this.setCurrent(field, wrapper, this.resolve(param, this.currentValues(actionId)).def, entry.values[param.name])) changed = true;
            }
            if (!changed) return;
            for (const param of action.params || []) this.renderParamControl(action, param, row.querySelector('[data-param-wrapper="' + param.name + '"]'));
        }
    }

    // Puts a value of the server in a field. Answers whether the field changed.
    setCurrent(field, wrapper, def, value) {
        const before = field.value;
        delete field.dataset.typed;
        delete field.dataset.stale;
        delete field.dataset.auto;
        field.dataset.desired = value;
        if (field.tagName === 'SELECT') {
            const known = Array.from(field.options).some(option => option.value === value);
            // A number the list does not propose is still a value the server takes.
            if (!known && !def.source && /^\d+$/.test(value)) {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = value;
                field.appendChild(option);
            } else if (!known) return false; // the list is not read yet, or does not know it
        }
        if (def.type === 'days') this.setDays(field, value);
        else field.value = value;
        wrapper.dataset.current = value;
        wrapper.title = 'The current value on the server';
        if (field.dataset.mask === 'path') this.showPathEnd(field);
        return field.value !== before;
    }

    // A path is longer than its field: its end, the file name, is what is read.
    showPathEnd(field) {
        field.title = field.value;
        if (field !== document.activeElement) field.scrollLeft = field.scrollWidth;
    }

    // A value the user, or a report, gave to a field: it is not a proposal any more.
    setField(field, value) {
        if (field.type === 'hidden') this.setDays(field, value);
        else field.value = value;
        field.dataset.desired = value;
        field.dataset.typed = 'true';
        delete field.dataset.auto;
        if (field.dataset.mask === 'path') this.showPathEnd(field);
    }

    optionKey(kind, database, tableName) {
        return kind + '|' + (SERVER_LEVEL_LISTS.has(kind) ? '' : (database || '')) + '|' + (tableName || '');
    }

    // The tooltip of a select whose dependency is not chosen yet.
    dependsOnHint(def) {
        return def.dependsOn === 'tableName' ? 'Choose a table first.' : 'Choose ' + def.dependsOn + ' first.';
    }

    fillSelect(select, options, def, prior, loadingLabel) {
        const first = loadingLabel || def.emptyLabel || ('Choose ' + def.label.toLowerCase() + '...');
        const items = [{ value: '', label: first, disabled: !!def.required }].concat(options.map(option => ({
            value: String(option.value),
            label: option.label == null ? String(option.value) : String(option.label),
            disabled: false
        })));
        // A list read again is most often the same: it is left alone, so that it does not close
        // under the mouse of the user who has just opened it.
        const current = Array.from(select.options || []);
        const same = current.length === items.length && items.every((item, index) => {
            const option = current[index];
            return option.value === item.value && option.textContent === item.label && !!option.disabled === item.disabled;
        });
        if (!same) {
            select.innerHTML = '';
            for (const item of items) {
                const opt = document.createElement('option');
                opt.value = item.value;
                opt.textContent = item.label;
                if (item.disabled) opt.disabled = true;
                select.appendChild(opt);
            }
        }
        const available = new Set(options.map(option => String(option.value)));
        let desired = prior && available.has(String(prior)) ? String(prior) : '';
        if (!desired && def.value != null && available.has(String(def.value))) desired = String(def.value);
        if (!desired && def.defaultToFirst && options.length) desired = String(options[0].value);
        select.value = desired;
        if (desired && select.dataset) select.dataset.desired = desired;
    }

    populateSelect(actionId, paramName) {
        const row = this.rows.get(actionId);
        const action = this.actions.get(actionId);
        if (!row || !action) return;
        const param = (action.params || []).find(item => item.name === paramName);
        const wrapper = row.querySelector('[data-param-wrapper="' + paramName + '"]');
        if (!param || !wrapper || wrapper.hidden) return;
        const values = this.currentValues(actionId);
        const def = this.resolve(param, values).def;
        if (!def.source) return;
        const select = wrapper.querySelector('select[data-param]');
        if (!select) return;
        const database = appState.currentDatabase || null;
        const context = def.dependsOn ? String(values[def.dependsOn] == null ? '' : values[def.dependsOn]).trim() : '';
        const prior = select.value || select.dataset.desired || '';
        if (def.dependsOn && !context) {
            select.dataset.desired = prior;
            this.fillSelect(select, [], def, prior, null);
            select.disabled = true;
            select.title = this.dependsOnHint(def);
            return;
        }
        const key = this.optionKey(def.source, database, context);
        const entry = this.optionCache.get(key);
        if (entry && entry.error) {
            select.innerHTML = '';
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = entry.error;
            select.appendChild(placeholder);
            select.value = '';
            select.disabled = true;
            select.title = entry.error;
            select.dataset.desired = prior;
            return;
        }
        const options = entry && entry.options ? entry.options : [];
        this.fillSelect(select, options, def, prior, entry ? null : 'Loading...');
        select.disabled = false;
        select.title = '';
        if (def.defaultToCurrentDatabase && !select.value && database && options.some(option => String(option.value) === String(database))) {
            select.value = database;
            select.dataset.desired = database;
        }
    }

    // `typing`: a text field is being typed in. The server is asked once it is left.
    applyConditions(actionId, typing) {
        const row = this.rows.get(actionId);
        const action = this.actions.get(actionId);
        if (!row || !action) return;
        for (const param of action.params || []) {
            const wrapper = row.querySelector('[data-param-wrapper="' + param.name + '"]');
            if (wrapper) this.renderParamControl(action, param, wrapper);
        }
        this.ensureActionOptions(actionId, typing);
        this.prefillPaths(actionId);
        this.prefillCurrent(actionId);
        this.formChanged(actionId);
    }

    // The fields of a form are not what they were: what a tab shows with them follows.
    formChanged() {}

    ensureActionOptions(actionId, typing) {
        const row = this.rows.get(actionId);
        const action = this.actions.get(actionId);
        if (!row || !action) return;
        const database = appState.currentDatabase || null;
        const values = this.currentValues(actionId);
        const requests = [];
        for (const param of action.params || []) {
            const wrapper = row.querySelector('[data-param-wrapper="' + param.name + '"]');
            if (!wrapper || wrapper.hidden) continue;
            const def = this.resolve(param, values).def;
            if (def.source) {
                const context = def.dependsOn ? String(values[def.dependsOn] == null ? '' : values[def.dependsOn]).trim() : '';
                if (def.dependsOn && !context) continue;
                requests.push({ key: this.optionKey(def.source, database, context), kind: def.source, tableName: def.dependsOn ? context : null });
            }
            if (def.file) {
                requests.push({ key: this.optionKey('paths', database, ''), kind: 'paths', tableName: null });
            }
        }
        const current = typing ? null : this.currentRequest(actionId, values);
        if (current) requests.push(current);
        this.requestOptions(requests);
    }

    requestOptions(requests) {
        const batch = [];
        const seen = new Set();
        const now = Date.now();
        for (const request of requests || []) {
            if (!request || !request.kind || !request.key) continue;
            const cached = this.optionCache.get(request.key);
            const upToDate = cached && now - (cached.at || 0) < (request.maxAge || OPTION_TTL_MS);
            if (seen.has(request.key) || upToDate || this.pendingOptions.has(request.key)) continue;
            seen.add(request.key);
            this.pendingOptions.add(request.key);
            batch.push({ key: request.key, kind: request.kind, tableName: request.tableName || null });
        }
        if (!batch.length) return;
        this.optionsRequestId += 1;
        const requestId = this.optionsRequestId;
        this.acceptedOptionRequests.add(requestId);
        vscode.postMessage({
            command: this.commands.options,
            database: appState.currentDatabase || null,
            requests: batch,
            requestId: requestId
        });
    }

    // A new connection: every list is forgotten and read again for the actions on screen.
    refreshOptions() {
        this.optionCache.clear();
        this.pendingOptions.clear();
        this.acceptedOptionRequests.clear();
        this.paths = null;
        this.engine = null;
        this.optionsDatabase = undefined;
        this.applyEngine();
        this.ensureOptions();
    }

    // Why the connected server cannot run an action, or null when it can: its version, its
    // edition, or Azure SQL Database, which has no backups, attach / detach or sp_configure.
    blockedReason(action) {
        return unavailableOn(action, this.engine);
    }

    // Actions the connected engine cannot run are greyed out, with the reason written under them.
    applyEngine() {
        if (this.el.engine) this.el.engine.textContent = engineLabel(this.engine);
        for (const [actionId, action] of this.actions) {
            const row = this.rows.get(actionId);
            if (!row) continue;
            // A closed list only offers what this server knows.
            for (const param of action.params || []) {
                const wrapper = row.querySelector('[data-param-wrapper="' + param.name + '"]');
                if (wrapper && (param.options || param.variants)) this.renderParamControl(action, param, wrapper);
            }
            const reason = this.blockedReason(action);
            const blocked = !!reason;
            row.classList.toggle('unavailable', blocked);
            const notice = row.querySelector('.mgmt-action-unavailable');
            if (notice) {
                notice.hidden = !blocked;
                notice.textContent = reason || '';
            }
            const button = row.querySelector('.mgmt-run-btn');
            if (button) {
                button.disabled = blocked;
                button.title = blocked ? reason : this.runTitle(action);
            }
        }
    }

    refreshAllOptionFields() {
        for (const [actionId, row] of this.rows) {
            const action = this.actions.get(actionId);
            if (!action) continue;
            const values = this.currentValues(actionId);
            for (const param of action.params || []) {
                const wrapper = row.querySelector('[data-param-wrapper="' + param.name + '"]');
                if (!wrapper || wrapper.hidden) continue;
                const def = this.resolve(param, values).def;
                if (!def.source) continue;
                if (!wrapper.querySelector('select[data-param]')) continue;
                this.populateSelect(actionId, param.name);
            }
        }
    }

    refreshDependentOptions(actionId, changedParam) {
        const row = this.rows.get(actionId);
        const action = this.actions.get(actionId);
        if (!row || !action) return;
        const database = appState.currentDatabase || null;
        const values = this.currentValues(actionId);
        const requests = [];
        for (const param of action.params || []) {
            const wrapper = row.querySelector('[data-param-wrapper="' + param.name + '"]');
            if (!wrapper || wrapper.hidden) continue;
            const def = this.resolve(param, values).def;
            if (!def.source || def.dependsOn !== changedParam) continue;
            const select = wrapper.querySelector('select[data-param]');
            if (select) {
                select.innerHTML = '';
                select.value = '';
                select.dataset.desired = '';
            }
            const context = String(values[changedParam] == null ? '' : values[changedParam]).trim();
            if (context) requests.push({ key: this.optionKey(def.source, database, context), kind: def.source, tableName: context });
            this.populateSelect(actionId, param.name);
        }
        this.requestOptions(requests);
    }

    onParamChanged(event) {
        let field = event.target && event.target.closest ? event.target.closest('[data-param]') : null;
        const days = !field && event.target && event.target.closest ? event.target.closest('.mgmt-days') : null;
        if (days) {
            field = days.parentElement.querySelector('[data-param]');
            const sum = Array.from(days.querySelectorAll('[data-day]')).reduce((total, box) => total + (box.checked ? Number(box.dataset.day) : 0), 0);
            field.value = sum ? String(sum) : '';
        }
        if (!field) return;
        const row = field.closest('.mgmt-action');
        if (!row) return;
        const actionId = row.dataset.action;
        const paramName = field.dataset.param;
        if (event.type === 'input' && field.dataset.mask) this.maskField(field);
        field.dataset.desired = field.value;
        if (event.type === 'input') {
            field.dataset.typed = 'true';
            delete field.dataset.auto;
            delete field.dataset.stale;
            const wrapper = field.closest('.mgmt-param');
            if (wrapper) {
                delete wrapper.dataset.current;
                wrapper.removeAttribute('title');
            }
            if (field.dataset.mask === 'path') field.title = field.value;
        }
        this.clearActionError(actionId);
        this.applyConditions(actionId, event.type === 'input' && field.tagName !== 'SELECT');
        if (event.type === 'change') this.refreshDependentOptions(actionId, paramName);
    }

    showActionError(actionId, problem) {
        const row = this.rows.get(actionId);
        if (!row) return;
        // An error is never left inside a folded action.
        if (this.expandedAction !== actionId && this.el.catalog.contains(row)) this.reveal(actionId);
        const message = typeof problem === 'string' ? problem : problem.message;
        const names = typeof problem === 'string' ? [] : (problem.names || []);
        const error = row.querySelector('.mgmt-action-error');
        if (error) {
            error.textContent = message;
            error.hidden = false;
        }
        row.querySelectorAll('[data-param]').forEach(field => {
            field.classList.remove('invalid');
            field.removeAttribute('aria-invalid');
        });
        row.querySelectorAll('.mgmt-param').forEach(wrapper => wrapper.classList.remove('invalid'));
        let focusField = null;
        for (const name of names) {
            const wrapper = row.querySelector('[data-param-wrapper="' + name + '"]');
            const field = wrapper ? wrapper.querySelector('[data-param]') : null;
            if (wrapper) wrapper.classList.add('invalid');
            if (field) {
                field.classList.add('invalid');
                field.setAttribute('aria-invalid', 'true');
                if (!focusField) focusField = field;
            }
        }
        if (focusField && typeof focusField.focus === 'function') focusField.focus();
    }

    clearActionError(actionId) {
        const row = this.rows.get(actionId);
        if (!row) return;
        const error = row.querySelector('.mgmt-action-error');
        if (error) {
            error.hidden = true;
            error.textContent = '';
        }
        row.querySelectorAll('.invalid').forEach(element => element.classList.remove('invalid'));
        row.querySelectorAll('[aria-invalid="true"]').forEach(element => element.removeAttribute('aria-invalid'));
    }

    pickFile(actionId, paramName) {
        const row = this.rows.get(actionId);
        const action = this.actions.get(actionId);
        if (!row || !action) return;
        const param = (action.params || []).find(item => item.name === paramName);
        const wrapper = row.querySelector('[data-param-wrapper="' + paramName + '"]');
        if (!param || !wrapper || wrapper.hidden) return;
        const values = this.currentValues(actionId);
        const def = this.resolve(param, values).def;
        if (!def.file) return;
        const database = appState.currentDatabase || null;
        const cached = this.optionCache.get(this.optionKey('paths', database, ''));
        const paths = this.paths || (cached && cached.paths) || null;
        const typed = String(values[paramName] == null ? '' : values[paramName]).trim();
        const defaultPath = typed || buildDefaultPath(def.file, values, paths, database);
        const mode = def.file.mode === 'save' || def.file.mode === 'folder' ? def.file.mode : 'open';
        const title = (mode === 'save' ? 'Save ' : 'Choose ') + def.label.toLowerCase();
        const filters = def.file.filters || null;
        this.fileDialog.open({
            mode,
            title: title + ' on the server',
            path: defaultPath || '',
            filters,
            places: paths ? [{ label: 'Backup', path: paths.backup }, { label: 'Data', path: paths.data }, { label: 'Log', path: paths.log }] : [],
            onPick: path => this.onPickedFile({ action: actionId, param: paramName, path }),
            onLocal: () => {
                this.fileRequestId += 1;
                vscode.postMessage({ command: 'managementPickFile', requestId: this.fileRequestId, action: actionId, param: paramName, mode, title, defaultPath: defaultPath || null, filters });
            }
        });
    }

    onPickedFile(message) {
        if (!message || !message.action || !message.param) return;
        const row = this.rows.get(message.action);
        if (!row) return;
        if (typeof message.path !== 'string' || !message.path) return;
        const field = row.querySelector('[data-param="' + message.param + '"]');
        if (!field) return;
        this.setField(field, message.path);
        this.clearActionError(message.action);
        if (typeof field.focus === 'function') field.focus();
    }

    onOptionsResult(message) {
        if (!message || !this.acceptedOptionRequests.has(message.requestId)) return;
        const results = message.results || {};
        for (const key of Object.keys(results)) {
            const result = results[key];
            this.optionCache.set(key, Object.assign({}, result || { options: [] }, { at: Date.now() }));
            this.pendingOptions.delete(key);
            if (result && result.paths) this.paths = result.paths;
            if (result && result.engineEdition !== undefined) {
                this.engine = { engineEdition: result.engineEdition, version: result.version == null ? null : result.version, edition: result.edition || null };
                this.applyEngine();
            }
        }
        this.refreshAllOptionFields();
        if (this.expandedAction) {
            this.prefillPaths(this.expandedAction);
            this.prefillCurrent(this.expandedAction);
            this.formChanged(this.expandedAction);
        }
    }

    applyFilter() {
        for (const group of this.groups) {
            let visible = 0;
            for (const row of group.element.querySelectorAll('.mgmt-action')) {
                const kindMatch = this.kindFilter === 'all' || row.dataset.kind === this.kindFilter;
                const textMatch = !this.filter || row.dataset.search.includes(this.filter);
                const match = kindMatch && textMatch;
                row.hidden = !match;
                if (match) visible += 1;
            }
            group.count.textContent = String(visible);
            group.element.hidden = visible === 0;
            group.element.open = this.filter ? visible > 0 : group.definition.id === this.openedGroup;
        }
    }

    collectParams(actionId) {
        const row = this.rows.get(actionId);
        const params = {};
        const definition = this.actions.get(actionId);
        if (!row || !definition) return params;
        const values = this.currentValues(actionId);
        for (const param of definition.params || []) {
            const wrapper = row.querySelector('[data-param-wrapper="' + param.name + '"]');
            const field = wrapper ? wrapper.querySelector('[data-param]') : null;
            const visible = !wrapper || !wrapper.hidden;
            params[param.name] = visible && field ? maskedValue(maskOf(this.resolve(param, values).def), field.value) : '';
        }
        return params;
    }

    // The validation of an action before it runs; another tab can add its own rules.
    validateAction(action, params) {
        return validateParams(action, params);
    }

    // The tab is the one the user looks at.
    isOnScreen() {
        return !document.hidden && this.el.body.offsetParent !== null;
    }

    // Reads the report on screen again, keeping the grid as it is: with the parameters now in its form
    // for the Refresh button, with those it was read with when the tab does it by itself (a form that
    // is being filled in must not fail it, nor take the focus).
    refreshReport(options) {
        const action = this.shown ? this.actions.get(this.shown.action) : null;
        if (!action || this.reportInFlight) return;
        if (!(options && options.automatic)) {
            this.run(action.id, { silent: true });
            return;
        }
        if (this.isOfAnotherDatabase()) return;
        this.requestReport(action, this.shown.params, true);
    }

    // The rows on screen were read in another database than the selected one.
    isOfAnotherDatabase() {
        const action = this.shown ? this.actions.get(this.shown.action) : null;
        return !!action && !action.serverLevel && !this.sameDatabase(this.shown.database, appState.currentDatabase || null);
    }

    // The selected database changed: its report is read, unless it is about an object of the
    // database that was left, or long to read. True when the report on screen is another database's.
    followDatabase() {
        if (!this.isOfAnotherDatabase()) return false;
        if (!this.isOnScreen()) return true;
        const { action: id, params, database } = this.shown;
        const action = this.actions.get(id);
        const current = appState.currentDatabase || null;
        const ofAnObject = (action.params || []).some(param => param.source && !SERVER_LEVEL_LISTS.has(param.source) && params[param.name]);
        if (current && !ofAnObject && !action.heavy) this.requestReport(action, params, false);
        else if (!this.reportInFlight) this.setNote(`These rows are those of ${database || 'no database'}${current ? `: run the report again for ${current}.` : '.'}`, '');
        return true;
    }

    // Every `seconds` seconds (0 = never) the report on screen is read again while the tab is shown.
    setAutoRefresh(seconds) {
        if (this.autoRefreshTimer) clearInterval(this.autoRefreshTimer);
        this.autoRefreshTimer = null;
        if (!(seconds > 0)) return;
        this.autoRefreshTimer = setInterval(() => {
            if (this.isOnScreen()) this.refreshReport({ automatic: true });
        }, seconds * 1000);
    }

    run(actionId, options) {
        const silent = !!(options && options.silent);
        const action = this.actions.get(actionId);
        if (!action) return;
        this.activeAction = actionId;
        for (const [id, row] of this.rows) row.classList.toggle('active', id === actionId);
        const blocked = this.blockedReason(action);
        if (blocked) {
            this.showActionError(actionId, blocked);
            return;
        }
        const params = this.collectParams(actionId);
        const problem = this.validateAction(action, params);
        if (problem) {
            this.showActionError(actionId, problem);
            return;
        }
        this.clearActionError(actionId);
        if (action.editor) {
            this.openEditor(action, params);
            return;
        }
        if (action.kind === 'live') {
            if (this.monitor) this.monitor.start(action);
            return;
        }
        if (action.kind === 'report') {
            if (this.monitor) this.monitor.stop();
            this.requestReport(action, params, silent);
            return;
        }
        this.setNote(`Writing the script of ${action.id} — ${action.label} in a new query tab…`, '');
        vscode.postMessage({
            command: this.commands.script,
            action: actionId,
            database: appState.currentDatabase || null,
            params
        });
    }

    // An action with a screen of its own, instead of a report.
    openEditor() {}

    // That screen takes the place of the report: no answer still on its way replaces it.
    showPane(actionId, element) {
        const action = this.actions.get(actionId);
        this.requestId += 1;
        this.setInFlight(false);
        this.report = null;
        this.shown = null;
        this.shownAction = actionId;
        this.updateBack();
        this.el.title.textContent = `${action.id} — ${action.label}`;
        this.resetReportActions();
        if (this.el.autoRefresh) this.el.autoRefresh.closest('label').hidden = true;
        this.setNote('');
        this.el.body.replaceChildren(element);
    }

    // A form outside the catalogue, with the fields, the lists and the checks of the others.
    createForm(action) {
        this.createActionRow(action, { label: '' });
        const row = this.rows.get(action.id);
        row.querySelectorAll('.mgmt-action-head, .mgmt-action-desc, .mgmt-origin, .mgmt-run-btn').forEach(element => element.remove());
        row.classList.add('mgmt-form', 'expanded');
        return row;
    }

    // Asks for a report. A silent request keeps the rows on screen until the new ones are there.
    requestReport(action, params, silent) {
        this.requestId += 1;
        this.setInFlight(true);
        this.silentRequest = silent && !!this.report;
        this.requestedDatabase = appState.currentDatabase || null;
        this.shown = { action: action.id, params, database: this.requestedDatabase };
        if (!this.silentRequest) {
            this.report = null;
            this.reportAction = action.id;
            this.el.title.textContent = `${action.id} — ${action.label}`;
            this.el.body.innerHTML = '<p class="management-empty">Running the read-only report…</p>';
            this.resetReportActions();
            this.setNote('');
        }
        vscode.postMessage({
            command: this.commands.report,
            action: action.id,
            database: this.requestedDatabase,
            params,
            requestId: this.requestId
        });
    }

    setInFlight(running) {
        this.reportInFlight = running;
        if (this.el.refresh) this.el.refresh.classList.toggle('refreshing', running);
    }

    // When the rows on screen were read: what shows that the auto refresh works.
    showReadTime(shown) {
        if (this.el.time) this.el.time.textContent = shown ? 'Read at ' + new Date().toTimeString().slice(0, 8) : '';
    }

    // === Answers ============================================================

    // Two databases are the same when they are the same name, or when both
    // are empty (no database is selected).
    sameDatabase(a, b) {
        const left = a == null ? null : String(a);
        const right = b == null ? null : String(b);
        return left === right;
    }

    // The answer of a report: true when it was shown, false when it was
    // dropped (another request, or a database that is not the one on screen).
    onReportResult(message) {
        if (message.requestId !== undefined && message.requestId !== this.requestId) return false;
        this.setInFlight(false);
        const asked = this.actions.get(message.action);
        // The report on screen must be the report of the database on screen:
        // the selection changed while it was running, so the answer is stale
        // and is not shown.
        const current = appState.currentDatabase || null;
        if (!(asked && asked.serverLevel) && current != null && this.requestedDatabase != null && !this.sameDatabase(current, this.requestedDatabase)) {
            this.report = null;
            this.showReadTime(false);
            this.setNote('The database changed while the report was running: it was not shown.', '');
            this.el.body.innerHTML = '<p class="management-empty">The report was not run on the selected database.</p>';
            return false;
        }
        // The answer names another database than the one that was asked for:
        // it is not the answer of this request. An answer that names no
        // database (the Agent tab) is taken as it is.
        if (message.database != null && this.requestedDatabase != null && !this.sameDatabase(message.database, this.requestedDatabase)) return false;
        // A refresh that fails leaves the rows it could not replace, and says so.
        if (message.error && this.silentRequest && this.report) {
            this.setNote(`The refresh failed, these are the rows read before it: ${message.error}`, 'error');
            return true;
        }
        if (message.action !== this.viewAction) {
            this.view = new Map();
            this.viewAction = message.action;
        }
        this.shownAction = message.action;
        this.updateBack();
        const action = asked;
        const label = action ? `${action.id} — ${action.label}` : message.action;
        this.reportAction = message.action;
        this.el.title.textContent = label;
        this.resetReportActions();
        if (message.error) {
            this.report = null;
            // Refresh is the way to try again.
            if (this.el.refresh) this.el.refresh.hidden = false;
            this.setNote(message.error, 'error');
            this.el.body.innerHTML = `<p class="management-error">${escapeHtml(message.error)}</p>`;
            return true;
        }
        this.report = message.report || null;
        this.reportDatabase = message.database || null;
        this.renderReport();
        this.showReadTime(true);
        return true;
    }

    // The error of a script: it is said on its form, and the report on screen stays.
    onError(message) {
        const action = this.actions.get(message.action);
        const label = action ? `${action.id} — ${action.label}` : message.action;
        // Said once: in place of the report when there is none, else above it and in the form.
        const inPlace = this.activeAction === message.action && !this.report && !this.reportInFlight;
        this.setNote(inPlace ? '' : `${label}: ${message.message}`, inPlace ? '' : 'error');
        if (action && !inPlace) this.showActionError(message.action, message.message);
        if (inPlace) {
            this.el.title.textContent = label;
            this.el.body.innerHTML = `<p class="management-error">${escapeHtml(message.message)}</p>`;
            this.resetReportActions();
        }
    }

    resetReportActions() {
        if (this.el.openQuery) this.el.openQuery.hidden = true;
        if (this.el.openCompare) this.el.openCompare.hidden = true;
        if (this.el.useLogical) this.el.useLogical.hidden = true;
        if (this.el.refresh) this.el.refresh.hidden = true;
        if (this.el.autoRefresh) this.el.autoRefresh.closest('label').hidden = false;
        this.logicalFiles = null;
        this.showReadTime(false);
    }

    renderReport() {
        const report = this.report;
        if (!report) return;
        this.setNote(report.note || '', '');
        const sections = report.sections || [];
        if (report.layout === 'overview') {
            this.el.body.innerHTML = MANAGEMENT_OVERVIEW_VIEW.overviewHtml(report);
        } else if (sections.length === 0) {
            this.el.body.innerHTML = '<p class="management-empty">The report returned nothing.</p>';
        } else {
            // A refresh replaces the grid: the filter the user is typing in keeps its focus and caret.
            const focused = document.activeElement && document.activeElement.closest ? document.activeElement.closest('.mgmt-section-filter') : null;
            const focusedSection = focused ? this.sectionOf(focused) : null;
            const caret = focused ? focused.selectionStart : 0;
            // So do the places the user had scrolled to.
            const wraps = () => Array.from(this.el.body.querySelectorAll('.mgmt-table-wrap'));
            const top = this.el.body.scrollTop;
            const lefts = wraps().map(wrap => wrap.scrollLeft);
            this.el.body.innerHTML = this.layoutHtml(report) + sections.map((part, index) => this.sectionHtml(part, index)).join('');
            sections.forEach((part, index) => this.updateSection(index));
            wraps().forEach((wrap, index) => { if (lefts[index]) wrap.scrollLeft = lefts[index]; });
            if (top) this.el.body.scrollTop = top;
            if (focusedSection) {
                const again = this.el.body.querySelector(`.mgmt-section[data-section="${focusedSection.index}"] .mgmt-section-filter`);
                if (again) {
                    again.focus();
                    again.setSelectionRange(caret, caret);
                }
            }
        }

        if (this.el.openQuery) this.el.openQuery.hidden = !report.sql;
        if (this.el.openCompare) this.el.openCompare.hidden = !report.compareLink;
        if (this.el.refresh) this.el.refresh.hidden = !!report.live;
        if (this.reportAction === 'B9' && this.el.useLogical) {
            const files = sections.find(part => part.title === 'Files');
            const logical = files ? (files.rows || []).filter(row => row.logical_name) : [];
            if (logical.length) {
                this.logicalFiles = logical;
                this.el.useLogical.hidden = false;
            }
        }
    }

    // What a tab draws above the grids of a report that has a layout of its own.
    layoutHtml() {
        return '';
    }

    // === The grid of a report section =======================================
    // A section can be sorted (click a header), filtered, copied and saved as CSV: what is
    // copied or saved is what is shown, in the order shown.

    sectionState(part) {
        const key = part.title || '';
        if (!this.view.has(key)) this.view.set(key, { sort: null, filter: '' });
        return this.view.get(key);
    }

    sectionHtml(part, index) {
        const columns = part.columns || [];
        const rows = part.rows || [];
        const state = this.sectionState(part);
        const tools = rows.length === 0 ? '' : `<div class="mgmt-section-tools">
            <input type="search" class="mgmt-section-filter" placeholder="Filter rows" aria-label="Filter the rows of ${escapeHtml(part.title || 'this section')}" value="${escapeHtml(state.filter)}">
            <button type="button" class="mgmt-btn mgmt-section-copy" title="Copy the rows shown, tab separated"><i class="codicon codicon-copy"></i> Copy</button>
            <button type="button" class="mgmt-btn mgmt-section-csv" title="Save the rows shown as a CSV file"><i class="codicon codicon-save"></i> CSV</button>
        </div>`;
        const head = columns.map(column => `<th class="mgmt-sortable" data-column="${escapeHtml(column)}" tabindex="0" role="columnheader" aria-sort="none" title="Click to sort">${escapeHtml(headerLabel(column))}<span class="mgmt-sort-mark" aria-hidden="true"></span></th>`).join('');
        return `<div class="mgmt-section" data-section="${index}">
            <div class="mgmt-section-head"><div class="mgmt-section-title">${escapeHtml(part.title || '')} <span class="mgmt-section-count"></span></div>${tools}</div>
            <div class="mgmt-table-wrap"><table class="mgmt-table"><thead><tr>${head}</tr></thead><tbody></tbody></table></div>
        </div>`;
    }

    // The rows of a section as they are shown: filtered, then sorted.
    visibleRows(part) {
        const state = this.sectionState(part);
        return sortRows(filterRows(part.rows || [], part.columns || [], state.filter), state.sort);
    }

    // A third argument carries the whole row of the section, for a tab whose cells depend on its other columns.
    cellHtml(column, value, row) {
        const textValue = cellText(value);
        const links = this.report && this.report.rowLink;
        const link = links && links.kind === 'selectDatabase' && links.column === column;
        if (links && links.kind === 'session' && links.column === column && textValue !== '') {
            const hasQuery = Object.prototype.hasOwnProperty.call(links.queries || {}, textValue);
            return `<td class="mgmt-session-cell">${escapeHtml(textValue)} <button type="button" class="mgmt-link" data-kill="${escapeHtml(textValue)}" title="Write the KILL script of this session in a new query tab">Kill…</button>${hasQuery ? ` <button type="button" class="mgmt-link" data-sql="${escapeHtml(textValue)}" title="Open the text of its query in a new query tab">SQL</button>` : ''}</td>`;
        }
        const scriptLink = links && links.kind === 'openScript' && links.column === column
            && Object.prototype.hasOwnProperty.call(links.scripts || {}, textValue);
        if (link) {
            return `<td><button type="button" class="mgmt-link" data-database="${escapeHtml(textValue)}" title="Select this database in the toolbar">${escapeHtml(textValue)}</button></td>`;
        }
        if (scriptLink) {
            return `<td><button type="button" class="mgmt-link" data-script="${escapeHtml(textValue)}" title="Open the T-SQL script of this path in a new query tab">${escapeHtml(textValue)}</button></td>`;
        }
        const badge = MANAGEMENT_ROW_LINKS.managementBadge(column, value, row);
        if (badge) return `<td><span class="agent-badge agent-badge-${badge.tone}">${escapeHtml(badge.label)}</span></td>`;
        return `<td>${escapeHtml(textValue)}</td>`;
    }

    // Fills the rows, the count and the sort marks of one section.
    updateSection(index) {
        const part = ((this.report && this.report.sections) || [])[index];
        const element = this.el.body.querySelector(`.mgmt-section[data-section="${index}"]`);
        if (!part || !element) return;
        const columns = part.columns || [];
        const total = (part.rows || []).length;
        const rows = this.visibleRows(part);
        const state = this.sectionState(part);
        // What a row leads to is a last column that stays in sight; it is not part of what is copied or saved.
        const links = rows.map(row => this.rowLinks(part, row));
        const linked = links.some(list => list.length > 0);
        const html = rows.map((row, at) => `<tr>${columns.map(column => this.cellHtml(column, row[column], row)).join('')}${linked ? this.rowLinksHtml(links[at]) : ''}</tr>`);
        const head = element.querySelector('thead tr');
        const corner = head.querySelector('.mgmt-row-links');
        if (linked && !corner) head.insertAdjacentHTML('beforeend', '<th class="mgmt-row-links" aria-label="Actions"></th>');
        if (!linked && corner) corner.remove();
        if (rows.length === 0) {
            html.push(`<tr><td class="mgmt-empty-cell" colspan="${Math.max(1, columns.length)}">${total === 0 ? 'No rows.' : 'No row matches the filter.'}</td></tr>`);
        }
        element.querySelector('tbody').innerHTML = html.join('');
        const shown = state.filter ? `${rows.length} of ${total} rows` : `${total} row${total === 1 ? '' : 's'}`;
        element.querySelector('.mgmt-section-count').textContent = `(${part.truncated ? `first ${total} of ${part.total} rows` : shown})`;
        for (const header of element.querySelectorAll('th.mgmt-sortable')) {
            const sorted = state.sort && state.sort.column === header.dataset.column;
            header.setAttribute('aria-sort', sorted ? (state.sort.direction === 'desc' ? 'descending' : 'ascending') : 'none');
        }
    }

    sectionOf(element) {
        const holder = element.closest('.mgmt-section');
        if (!holder || !this.report) return null;
        const index = Number(holder.dataset.section);
        const part = (this.report.sections || [])[index];
        return part ? { index, part } : null;
    }

    onSectionClick(event) {
        const header = event.target.closest('th.mgmt-sortable');
        const copy = event.target.closest('.mgmt-section-copy');
        const csv = event.target.closest('.mgmt-section-csv');
        const target = header || copy || csv;
        if (!target) return;
        const found = this.sectionOf(target);
        if (!found) return;
        if (header) {
            const state = this.sectionState(found.part);
            state.sort = nextSort(state.sort, header.dataset.column);
            this.updateSection(found.index);
        } else if (copy) {
            this.copySection(found.part);
        } else {
            this.exportSection(found.part);
        }
    }

    onSectionFilter(event) {
        const input = event.target.closest('.mgmt-section-filter');
        if (!input) return;
        const found = this.sectionOf(input);
        if (!found) return;
        this.sectionState(found.part).filter = input.value;
        this.updateSection(found.index);
    }

    sectionSet(part) {
        return { columns: part.columns || [], rows: this.visibleRows(part) };
    }

    copySection(part) {
        const set = this.sectionSet(part);
        navigator.clipboard.writeText(QueryManager.toDelimited(set, '\t')).then(
            () => this.setNote(`Copied ${set.rows.length} row${set.rows.length === 1 ? '' : 's'} of ${part.title} to the clipboard.`, 'success'),
            () => this.setNote('Copy to the clipboard failed.', 'error')
        );
    }

    exportSection(part) {
        const set = this.sectionSet(part);
        const slug = `${this.reportAction || 'report'}-${String(part.title || 'rows').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
        this.pendingExport = true;
        const request = { command: 'exportCsv', csv: QueryManager.toDelimited(set, QueryManager.csvSeparator), defaultName: `${slug}.csv` };
        // The answer is said in this tab: the page keeps the exports in order,
        // so the answer belongs to the request that is waiting for it.
        const deliver = answer => { this.pendingExport = false; this.onExported(answer); };
        if (typeof window !== 'undefined' && window.exportQueue) {
            window.exportQueue.ask(deliver, () => vscode.postMessage(request));
            return;
        }
        vscode.postMessage(request);
    }

    // The answer to exportCsv is routed here when the export came from this tab.
    takeExport() {
        const mine = this.pendingExport;
        this.pendingExport = false;
        return mine;
    }

    onExported(message) {
        if (message.success) this.setNote(`CSV saved to ${message.path}`, 'success');
        else if (message.cancelled) this.setNote('CSV export cancelled.', '');
        else this.setNote(`CSV export failed: ${message.message}`, 'error');
    }

    setNote(text, type) {
        this.el.note.textContent = text || '';
        this.el.note.className = 'management-report-note' + (type ? ` ${type}` : '');
    }

    // === Actions on a report ================================================

    openInQuery() {
        if (!this.report || !this.report.sql) return;
        const database = this.reportDatabase;
        if (window.tabManager) window.tabManager.switchTab('query');
        const runsOn = window.queryManager && typeof window.queryManager.targetDatabase === 'function'
            ? window.queryManager.targetDatabase()
            : appState.currentDatabase;
        const useLine = database && database !== runsOn ? `USE [${database.replace(/]/g, ']]')}]\nGO\n\n` : '';
        this.openText(useLine + this.report.sql);
    }

    // === Live reports ======================================================

    // The pane is handed to the live action: its title, an empty grid, no auto refresh.
    beginLive(action) {
        this.activeAction = action.id;
        this.shownAction = action.id;
        this.updateBack();
        this.reportAction = action.id;
        // An answer still on its way is not shown over the live report.
        this.requestId += 1;
        this.setInFlight(false);
        this.shown = null;
        this.report = null;
        this.reportDatabase = null;
        this.view = new Map();
        this.viewAction = action.id;
        if (this.el.autoRefresh) this.el.autoRefresh.value = '0';
        this.setAutoRefresh(0);
        this.resetReportActions();
        // The monitor samples by itself: the Auto refresh of the reports has no place here.
        if (this.el.autoRefresh) this.el.autoRefresh.closest('label').hidden = true;
        this.el.title.textContent = `${action.id} — ${action.label}`;
        this.setNote('');
        this.el.body.innerHTML = '<p class="management-empty">Waiting for the first sample…</p>';
    }

    showLiveReport(report) {
        this.report = report;
        this.renderReport();
    }

    onActivityResult(message) {
        if (this.monitor) this.monitor.onResult(message);
    }

    killScript(spid) {
        this.setNote(`Writing the KILL script of session ${spid} in a new query tab…`, '');
        vscode.postMessage({ command: this.commands.script, action: 'S11', database: appState.currentDatabase || null, params: { spid: String(spid) } });
    }

    openSessionQuery(spid) {
        const links = this.report && this.report.rowLink;
        const text = links && links.kind === 'session' && links.queries ? links.queries[spid] : null;
        if (typeof text === 'string' && text) this.openText(text);
    }

    // A row of a report that carries its own script (B21: one restore path per row).
    openScriptLink(key) {
        const links = this.report && this.report.rowLink;
        const script = links && links.kind === 'openScript' && links.scripts ? links.scripts[key] : null;
        if (typeof script !== 'string' || !script) return;
        this.openText(script);
        this.setNote(`The script of ${key} is open in a new query tab: read it before running it.`, 'success');
    }

    openText(text) {
        if (window.tabManager) window.tabManager.switchTab('query');
        if (window.queryManager && window.queryManager.openScriptInNewTab) window.queryManager.openScriptInNewTab(text);
        else if (window.queryManager) window.queryManager.setQueryText(text);
    }

    openInCompare() {
        const database = this.reportDatabase || appState.currentDatabase;
        if (window.tabManager) window.tabManager.switchTab('compare');
        if (!window.compareManager) return;
        const select = window.compareManager.el && window.compareManager.el.source;
        if (select && database && [...select.options].some(option => option.value === database)) {
            select.value = database;
            select.dispatchEvent(new Event('change'));
        }
        if (typeof window.compareManager.setMode === 'function') window.compareManager.setMode('recent');
    }

    useLogicalNames() {
        if (!this.logicalFiles || !this.logicalFiles.length) return;
        const pick = type => this.logicalFiles.find(file => String(file.type || '').toUpperCase() === type);
        const data = pick('D') || this.logicalFiles[0];
        const log = pick('L') || this.logicalFiles.find(file => file !== data);
        const row = this.rows.get('B8');
        if (!row) return;
        if (this.filter) {
            this.filter = '';
            this.el.filter.value = '';
            this.applyFilter();
        }
        this.reveal('B8');
        const dataField = row.querySelector('[data-param="logicalData"]');
        const logField = row.querySelector('[data-param="logicalLog"]');
        const pathField = row.querySelector('[data-param="path"]');
        const backup = this.shown && this.shown.params ? this.shown.params.path : '';
        if (pathField && backup) this.setField(pathField, backup);
        if (dataField && data) this.setField(dataField, data.logical_name);
        if (logField && log) this.setField(logField, log.logical_name);
        this.clearActionError('B8');
        this.applyConditions('B8');
        row.classList.add('flash');
        setTimeout(() => row.classList.remove('flash'), 1200);
        this.setNote(`Backup file and logical names copied to B8 (MOVE restore): ${data ? data.logical_name : ''}${log ? `, ${log.logical_name}` : ''}.`, 'success');
    }

    // === Lifecycle ==========================================================

    // Back on the tab, most often after a script was run in a query tab: the lists and the
    // rows on screen are read again, except the reports that are long to read.
    onActivated() {
        this.updateDatabaseLabel();
        const first = !this.activeAction && !this.overviewAsked;
        for (const entry of this.optionCache.values()) entry.at = 0;
        this.ensureOptions();
        if (this.monitor) this.monitor.tick();
        if (first) {
            this.overviewAsked = true;
            this.run(this.overview);
            return;
        }
        if (this.followDatabase()) return;
        const action = this.shown ? this.actions.get(this.shown.action) : null;
        if (action && !action.heavy) this.refreshReport({ automatic: true });
    }

    // The way back to the overview is shown while another report fills the pane.
    updateBack() {
        if (this.el.back) this.el.back.hidden = !this.shownAction || this.shownAction === this.overview;
    }

    onDatabaseChanged() {
        this.updateDatabaseLabel();
        this.ensureOptions();
        this.followDatabase();
    }

    // Reads the lists of the unfolded action (see setExpanded) for the selected database.
    ensureOptions() {
        const database = appState.currentDatabase || null;
        const changed = this.optionsDatabase !== database;
        this.optionsDatabase = database;
        this.requestOptions([{ key: this.optionKey('engine', null, ''), kind: 'engine', tableName: null }]);
        if (changed) {
            this.refreshAllOptionFields();
            for (const actionId of this.rows.keys()) this.prefillPaths(actionId);
        }
        if (this.expandedAction) this.ensureActionOptions(this.expandedAction);
    }

    updateDatabaseLabel() {
        if (!this.el.database) return;
        const database = appState.currentDatabase || '';
        this.el.database.textContent = database ? `Database: ${database}` : 'No database selected';
        this.el.database.classList.toggle('missing', !database);
    }

    reset() {
        // A new connection: the answers of the previous one are not ours, nor its live samples.
        if (this.monitor) this.monitor.stop();
        this.requestId += 1;
        this.setInFlight(false);
        this.shown = null;
        this.reportAction = null;
        this.report = null;
        this.reportDatabase = null;
        this.requestedDatabase = null;
        this.activeAction = null;
        this.overviewAsked = false;
        this.shownAction = null;
        this.updateBack();
        for (const [actionId, row] of this.rows) {
            row.classList.remove('active');
            this.clearActionError(actionId);
        }
        if (this.el.title) this.el.title.textContent = 'Report';
        if (this.el.body) this.el.body.innerHTML = '<p class="management-empty">Pick an action on the left: a report shows its rows here, a script opens in a new query tab.</p>';
        if (this.el.note) this.setNote('');
        this.resetReportActions();
        this.updateDatabaseLabel();
        this.refreshOptions();
    }
}

// The Agent tab reuses the base validation before applying its own rules.
ManagementManager.validateParams = validateParams;

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        ManagementManager, MANAGEMENT_GROUPS: MANAGEMENT_CATALOG, MANAGEMENT_CATEGORIES: MANAGEMENT_CATEGORY_LIST,
        validateParams, resolveParam, buildDefaultPath, proposePath, unavailableOn, optionsFor, engineLabel, maskOf, applyMask, maskedValue, validateMasked, isWideParam, groupActions,
        compareCells, sortRows, filterRows, nextSort, escapeHtml, cellText
    };
}
