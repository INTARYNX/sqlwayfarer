'use strict';

const vscode = require('vscode');
const debug = require('../database/debugLog');
const path = require('path');
const os = require('os');
const fs = require('fs');

const ConnectionManager = require('../database/ConnectionManager');
const { createVsCodeTokenFetcher } = require('../database/entraToken');
const DatabaseService = require('../database/DatabaseService');
const DependencyService = require('../database/DependencyService');
const IndexService = require('../database/IndexServices');
const CommentsService = require('../database/CommentsService');
const DataDictionaryService = require('../database/DataDictionaryService');
const ScriptGeneratorService = require('../database/ScriptGeneratorService');
const WriteFootprintService = require('../database/WriteFootprintService');
const QueryGraphService = require('../database/QueryGraphService');
const RelatedTablesService = require('../database/RelatedTablesService');
const BabelfishSqlParser = require('../database/BabelfishSqlParser');
const QueryRiskAnalyzer = require('../database/QueryRiskAnalyzer');
const { SyntaxChecker } = require('../database/SyntaxChecker');

const { connectionIdentity, connectionTarget } = require('../database/connectionIdentity');
const { readIconSprite } = require('./iconSprite');
const { readAutocompleteSettings } = require('./autocompleteSettings');
const { readFormatSettings } = require('./formatSettings');
const { readSessionOptions } = require('../database/sessionOptions');
const SyntaxHandlers = require('./handlers/SyntaxHandlers');
const { isConnectionLostMessage, readableConnectionMessage } = require('../database/connectionLoss');

// Messages whose text can tell that the connection was lost.
const ERROR_COMMANDS = new Set(['error', 'queryError']);
// Messages that prove the server answered: a lost connection came back.
const ANSWER_COMMANDS = new Set(['queryResult', 'planResult', 'objectsLoaded', 'databasesLoaded']);
const { PanelStateStore } = require('./panelState');
const ConnectionHandlers = require('./handlers/ConnectionHandlers');
const DatabaseHandlers = require('./handlers/DatabaseHandlers');
const CommentsHandlers = require('./handlers/CommentsHandlers');
const IndexHandlers = require('./handlers/IndexHandlers');
const SchemaSourceHandlers = require('./handlers/SchemaSourceHandlers');
const ConnectionRouter = require('../database/ConnectionRouter');
const QueryHandlers = require('./handlers/QueryHandlers');
const InstanceHandlers = require('./handlers/InstanceHandlers');
const CompareHandlers = require('./handlers/CompareHandlers');
const DataCompareHandlers = require('./handlers/DataCompareHandlers');
const DacpacHandlers = require('./handlers/DacpacHandlers');
const { createDacpacUi } = require('./handlers/dacpacUi');
const { findSqlPackage } = require('../database/sqlPackage');
const RecentHandlers = require('./handlers/RecentHandlers');
const QueryFileHandlers = require('./handlers/QueryFileHandlers');
const ExportHandlers = require('./handlers/ExportHandlers');
const ScriptHandlers = require('./handlers/ScriptHandlers');
const ManagementHandlers = require('./handlers/ManagementHandlers');
const { browse } = require('../database/serverFiles');
const AgentHandlers = require('./handlers/AgentHandlers');
const DomainHandlers = require('./handlers/DomainHandlers');
const ClaudeHandlers = require('./handlers/ClaudeHandlers');
const DomainStorage = require('../storage/DomainStorage');
const DataBrowserHandlers = require('./handlers/DataBrowserHandlers');
const { createDataBrowserImportFileUi } = require('./handlers/dataBrowserImportUi');
const createDomainUi = require('./handlers/domainUi');
const FootprintHandlers = require('./handlers/FootprintHandlers');
const ProofHandlers = require('./handlers/ProofHandlers');
const ExecutionProof = require('../database/ExecutionProof');
const RecorderHandlers = require('./handlers/RecorderHandlers');
const Recorder = require('../database/Recorder');
const QueryGraphHandlers = require('./handlers/QueryGraphHandlers');
const SnippetHandlers = require('./handlers/SnippetHandlers');

class SqlWayfarerPanel {
    // connectionStorage: the extension-wide one (the connections are managed
    // from the sidebar). connectionName: the saved connection this tab is
    // opened for - a tab never changes connection. keyboard: the shortcuts, shared
    // by every tab (see KeyboardController).
    constructor(panel, extensionUri, context, panelRegistry, connectionStorage, connectionName, keyboard = null, claudeLink = null) {
        this._panel = panel;
        this._extensionUri = extensionUri;
        this._context = context;
        this._disposables = [];
        this._currentSelectedDatabase = null;
        // Which tab of the panel (query / explorer) is open.
        // Mirrors the webview, and is restored with the database when the
        // page is rebuilt - see PanelStateStore.
        this._activeTab = null;
        // Tab to restore on the next database list, set when the page was
        // just rebuilt (see _restorePanelState).
        this._pendingTabRestore = null;
        // True between the webview reporting a fresh page and the next
        // connection: only then is the open tab worth restoring.
        this._pageFresh = false;
        // Set when the panel is disposed, so the async initialization can
        // bail out instead of touching a disposed webview.
        this._disposed = false;
        // Set once a connect succeeds (see ConnectionHandlers) - null while
        // disconnected. Used to refuse a second tab on the same server+login
        // (PanelRegistry.findByConnectionIdentity) and to scope this panel's
        // query history / draft recovery to "whichever connection is active".
        this.connectionIdentity = null;
        // Human-readable form of the above (saved connection name, or the
        // server address for an unsaved ad-hoc connection) - shown in the
        // VS Code tab title so several open tabs can be told apart.
        this.connectionLabel = connectionName;
        // Name of the saved connection this tab was opened for (see
        // PanelRegistry.findByConnectionName).
        this.connectionName = connectionName;
        // Known from the start, not once connected: a second click on a
        // connection of the same server + login, while this tab is still
        // connecting, must find this tab instead of opening a doomed second
        // one (see ConnectionLauncher.open).
        const saved = connectionStorage.getConnection(connectionName);
        this.connectionIdentity = saved ? connectionIdentity(saved) : null;
        // The target the connection reaches, normalized: it is what tells two
        // spellings of the same server apart from two servers.
        this.connectionTarget = saved ? connectionTarget(saved) : null;
        // True while a connection attempt is running, so a double click on
        // Retry does not start two.
        this._connecting = false;
        // Set when an error says the connection is gone, until the server
        // answers again (or the tab reconnects): the webview is told once.
        this._connectionLost = false;
        this._keyboard = keyboard;
        this._claudeLink = claudeLink;
        this._panelRegistry = panelRegistry;
        this._panelRegistry.register(this);
        this._panelRegistry.noteFront(this);
        // Asked of the page before it was there (a new query, a snippet): sent once connected.
        this._pageRequests = [];
        this._pageReady = false;

        this._connectionStorage = connectionStorage;
        this._connectionManager = new ConnectionManager(
            this._connectionStorage,
            createVsCodeTokenFetcher(vscode),
            path.join(this._extensionUri.fsPath, 'helper', 'SqlWayfarerSspi.exe')
        );
        this._panelState = new PanelStateStore(context.workspaceState);
        // The schema (Explorer, index, autocompletion, comments, dictionary,
        // footprint) is read through a router: it follows the run connection
        // unless the user plugs the schema on another saved connection, say a
        // development copy while the queries run on production.
        this._schemaRouter = new ConnectionRouter(this._connectionManager);
        this._databaseService = new DatabaseService(this._schemaRouter);
        this._targetDatabaseService = new DatabaseService(this._connectionManager);
        // The statements of a definition, for the Proof tab (one module at a time).
        const statementParser = new BabelfishSqlParser();
        statementParser.setEnabled(true);
        this._indexService = new IndexService(this._schemaRouter, this._databaseService, {
            // The extension's own storage folder: VS Code removes it when the
            // extension is uninstalled (the old ~/.vscode path stayed forever).
            indexDir: path.join(context.globalStorageUri.fsPath, 'indexes'),
            isPersistEnabled: () => vscode.workspace.getConfiguration('sqlwayfarer.index').get('persist', true) === true
        });
        this._dependencyService = new DependencyService();
        this._commentsService = new CommentsService(this._schemaRouter);
        this._dataDictionaryService = new DataDictionaryService(this._schemaRouter, this._indexService);
        this._writeFootprintService = new WriteFootprintService(this._schemaRouter, this._indexService, this._databaseService);
        this._queryGraphService = new QueryGraphService(this._schemaRouter, this._indexService, this._databaseService);
        this._relatedTablesService = new RelatedTablesService(this._indexService, this._databaseService);

        const post = msg => this.post(msg);
        // The questions of the extension, in a dialog of VS Code (a page cannot open one). `askHere` is
        // for what is done on the connection of this tab: it says when it is a production one.
        const ask = async (message, detail, action) => (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
        const askHere = (message, detail, action) => ask(this._isProduction() ? `PRODUCTION: ${message}` : message, detail, action);
        // The Explorer can read another connection than the one of the tab.
        const schemaIsProduction = () => {
            const source = this._schemaSource.activeName && this._connectionStorage.getConnection(this._schemaSource.activeName);
            return source ? !!source.production : this._isProduction();
        };
        const getDb = () => this._currentSelectedDatabase;
        const getConnectionIdentity = () => this.connectionIdentity;
        const broadcast = msg => this._panelRegistry.broadcast(msg);
        // Handed to ConnectionHandlers so it can refuse connecting to a
        // server+login another open tab already has, and reveal that tab
        // instead - see PanelRegistry.findByConnectionIdentity.
        const panelController = {
            findDuplicate: identity => this._panelRegistry.findByConnectionIdentity(identity, this,
                // A production connection has a tab of its own: see ConnectionLauncher.
                other => typeof other._isProduction !== 'function' || other._isProduction() === this._isProduction()),
            reveal: panel => panel.reveal(),
            // Shown as a VS Code notification: the refused tab's own status
            // line is easy to miss, and the focus has just moved to the
            // other tab.
            notify: message => vscode.window.showInformationMessage(message),
            onConnectionChanged: (identity, label, target) => this._onConnectionChanged(identity, label, target)
        };

        this._conn = new ConnectionHandlers(post, this._connectionManager, this._connectionStorage, panelController);
        this._db = new DatabaseHandlers(post, this._databaseService, this._dependencyService, this._indexService, getDb);
        this._comments = new CommentsHandlers(post, this._commentsService, { confirm: ask, isProduction: schemaIsProduction, getServerName: () => this._schemaRouter.getServerName() });
        this._idx = new IndexHandlers(post, this._indexService, this._dependencyService, getDb);
        this._query = new QueryHandlers(post, this._connectionManager, context.globalState, new QueryRiskAnalyzer(), getConnectionIdentity, () => this._isProduction(), context.workspaceState, () => readSessionOptions(vscode.workspace.getConfiguration('sqlwayfarer.query')));
        this._queryFiles = new QueryFileHandlers(post, context.globalState, getConnectionIdentity, context.workspaceState, path.join(context.globalStorageUri.fsPath, 'drafts'));
        this._export = new ExportHandlers(post, this._dataDictionaryService);
        this._script = new ScriptHandlers(post, new ScriptGeneratorService(this._schemaRouter, this._databaseService));
        // The instance tree is always the connection the queries run on - never a schema source -
        // since what it deletes or renames is done there.
        this._instanceScript = new ScriptHandlers(post, new ScriptGeneratorService(this._connectionManager, this._targetDatabaseService));
        // The Management tab works on the connection the queries run on: reports are read-only,
        // scripts are only text written to a new query tab (never run from here).
        this._management = new ManagementHandlers(post, {
            connectionManager: this._connectionManager,
            databaseService: this._targetDatabaseService,
            scriptGeneratorService: new ScriptGeneratorService(this._connectionManager, this._targetDatabaseService)
        });
        // Read-only Agent reports on msdb / master, and Agent scripts written to a new query tab.
        this._agent = new AgentHandlers(post, {
            connectionManager: this._connectionManager,
            databaseService: this._targetDatabaseService
        });
        // The Data Browser tab reads and edits the rows of one table: the edits
        // become a SQL script that is only generated, never run from here.
        this._dataBrowser = new DataBrowserHandlers(post, {
            connectionManager: this._connectionManager,
            importFileUi: createDataBrowserImportFileUi(vscode)
        });
        // Business domains (experimental, see sqlwayfarer.experimental.domains): files of the
        // extension, checked against the schema the Explorer reads.
        const domainUi = createDomainUi(vscode);
        this._domains = new DomainHandlers(post, {
            storage: new DomainStorage(path.join(context.globalStorageUri.fsPath, 'domains')),
            connectionManager: this._schemaRouter,
            examplePath: path.join(this._extensionUri.fsPath, 'examples', 'adventureworks-sales.domain.json'),
            ui: domainUi
        });
        // What Claude Code may read of them, shared by every tab (see ClaudeLink).
        this._claude = claudeLink ? new ClaudeHandlers(post, { link: claudeLink, connectionManager: this._schemaRouter, ui: domainUi }) : null;
        this._recent = new RecentHandlers(post, { connectionManager: this._connectionManager });
        this._compare = new CompareHandlers(post, {
            connectionManager: this._connectionManager,
            connectionStorage: this._connectionStorage,
            getOwnName: () => this.connectionName,
            createManager: () => new ConnectionManager(
                this._connectionStorage,
                createVsCodeTokenFetcher(vscode),
                path.join(this._extensionUri.fsPath, 'helper', 'SqlWayfarerSspi.exe')
            ),
            confirm: ask,
            saveFile: async (defaultName) => {
                const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
                const uri = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.file(path.join(folder ? folder.uri.fsPath : os.homedir(), defaultName)),
                    filters: { Zip: ['zip'] }
                });
                return uri ? uri.fsPath : null;
            }
        });
        this._dataCompare = new DataCompareHandlers(post, {
            connectionManager: this._connectionManager,
            schemaCompare: this._compare,
            confirm: ask,
            saveFile: async (defaultName) => {
                const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
                const uri = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.file(path.join(folder ? folder.uri.fsPath : os.homedir(), defaultName)),
                    filters: { Zip: ['zip'] }
                });
                return uri ? uri.fsPath : null;
            }
        });
        // DACPAC and BACPAC files, through the SqlPackage of the computer.
        this._dacpac = new DacpacHandlers(post, {
            connectionManager: this._connectionManager,
            ui: createDacpacUi(vscode),
            findTool: () => findSqlPackage({ configured: vscode.workspace.getConfiguration('sqlwayfarer').get('sqlPackage.path', '').trim() }),
            onDatabaseCreated: () => {
                this._db.handleGetDatabases().catch(() => {});
                this._instance.handleGetInstanceDatabases().catch(() => {});
            }
        });
        this._instance = new InstanceHandlers(post, {
            databaseService: this._targetDatabaseService,
            connectionManager: this._connectionManager,
            query: this._query,
            ask: async (prompt, value, validateInput) => vscode.window.showInputBox({ prompt, value, validateInput }),
            confirm: askHere
        });
        this._footprint = new FootprintHandlers(post, this._writeFootprintService, this._dataDictionaryService, getDb, this._relatedTablesService, this._databaseService);
        this._queryGraph = new QueryGraphHandlers(post, this._queryGraphService, getDb);
        this._snippets = new SnippetHandlers(post, context.globalState, broadcast);
        // The footprint, checked by a run: on the connection the object is read from.
        this._proof = new ProofHandlers(post, {
            proof: new ExecutionProof(this._schemaRouter, statementParser),
            scriptGenerator: new ScriptGeneratorService(this._schemaRouter, this._databaseService),
            confirm: ask,
            getServerName: () => this._schemaRouter.getServerName(),
            isProduction: schemaIsProduction
        });
        // What an application sends: always on the connection of this tab.
        this._recorder = new RecorderHandlers(post, {
            recorder: new Recorder(this._connectionManager),
            confirm: ask,
            getServerName: () => this._connectionManager.getServerName(),
            isProduction: () => this._isProduction()
        });
        this._schemaSource = new SchemaSourceHandlers(post, {
            router: this._schemaRouter,
            createManager: () => new ConnectionManager(
                this._connectionStorage,
                createVsCodeTokenFetcher(vscode),
                path.join(this._extensionUri.fsPath, 'helper', 'SqlWayfarerSspi.exe')
            ),
            connectionStorage: this._connectionStorage,
            targetDatabaseService: this._targetDatabaseService,
            getOwnName: () => this.connectionName,
            onChanged: (name, restoring) => this._onSchemaSourceChanged(name, restoring)
        });

        // Syntax check of the query editor (off unless sqlwayfarer.diagnostics.syntax is set):
        // SQL Server parses the text on a connection of its own.
        this._syntax = new SyntaxHandlers(post, new SyntaxChecker({
            createManager: () => new ConnectionManager(
                this._connectionStorage,
                createVsCodeTokenFetcher(vscode),
                path.join(this._extensionUri.fsPath, 'helper', 'SqlWayfarerSspi.exe')
            ),
            getConnectionName: () => this.connectionName
        }), () => vscode.workspace.getConfiguration('sqlwayfarer.diagnostics').get('syntax', false) === true);

        // The page goes up straight away - the webview shows a loading
        // overlay until it is ready (see index.html), so there is no blank
        // screen and no second page load to swap in.
        this._setupEventHandlers();
        this._update();

        this._initialize();
        // The sidebar shows which connections have a tab.
        this._panelRegistry.notifyOpenConnectionsChanged();
    }

    // One call = one new tab, each with its own independent connection -
    // unlike the single-panel-reused-forever design this replaced, there is
    // no "reveal the existing one" shortcut here; PanelRegistry is what lets
    // these multiple instances still coordinate (shared snippets, no two
    // tabs on the same connection) without being a singleton themselves.
    // A tab VS Code kept through a reload of the window: it is given back empty, with what the page
    // had put aside (the name of its connection, see 'panelConnection').
    static restore(panel, extensionUri, context, panelRegistry, connectionStorage, connectionName, keyboard, claudeLink) {
        panel.webview.options = { enableScripts: true, localResourceRoots: [extensionUri] };
        panel.iconPath = vscode.Uri.joinPath(extensionUri, 'icon.png');
        return new SqlWayfarerPanel(panel, extensionUri, context, panelRegistry, connectionStorage, connectionName, keyboard, claudeLink);
    }

    static createOrShow(extensionUri, context, panelRegistry, connectionStorage, connectionName, keyboard, claudeLink) {
        const column = vscode.window.activeTextEditor ? vscode.window.activeTextEditor.viewColumn : undefined;

        const panel = vscode.window.createWebviewPanel(
            'sqlwayfarer-sqlwayfarer',
            'SQL Wayfarer',
            column || vscode.ViewColumn.One,
            // enableFindWidget: native Ctrl+F over all rendered content
            // (code definitions, query results, object lists).
            // retainContextWhenHidden: without it, VS Code tears the webview
            // down every time the tab is hidden and rebuilds it on the way
            // back - re-parsing ~3 MB of vendored scripts and re-running
            // every request, with a black screen in between. Keeping the
            // context also preserves the tab's state (selected database,
            // open queries, filters), which was lost on every switch.
            { enableScripts: true, localResourceRoots: [extensionUri], enableFindWidget: true, retainContextWhenHidden: true }
        );

        // The extension's own icon on the editor tab, instead of the generic webview one.
        // icon.png is part of the package (.vscodeignore keeps it).
        panel.iconPath = vscode.Uri.joinPath(extensionUri, 'icon.png');

        return new SqlWayfarerPanel(panel, extensionUri, context, panelRegistry, connectionStorage, connectionName, keyboard, claudeLink);
    }

    // What Claude Code can reach through this tab: the connection the schema is read from.
    claudeSource() {
        if (this._disposed || !this._schemaRouter.isConnected()) return null;
        return {
            server: this._schemaRouter.getServerName(),
            run: async (database, sql, params) => (await this._schemaRouter.executeQueryInDatabase(database, sql, params)).recordset || []
        };
    }

    // A domain Claude has just written: chosen in the Domains tab, which is not brought to the front.
    showDomain(domain) {
        return this._domains.handleList({ database: domain.database, id: domain.id });
    }

    refreshClaude() {
        if (this._claude) this._claude.refresh();
    }

    isActive() { return !this._disposed && this._panel.active; }

    // A list of VS Code for the page: { id, placeHolder, items: [{ label, description, value }] }.
    async _quickPick({ id, placeHolder, items }) {
        const picked = await vscode.window.showQuickPick(items || [], { placeHolder, matchOnDescription: true });
        this.post({ command: 'quickPicked', id, value: picked ? picked.value : null });
    }

    // One folder of the server, for the file dialog of the page (webview/serverFileDialog.js).
    async _listServerFiles(message) {
        let answer;
        try {
            answer = await browse((database, sql, params) => this._management.rows(database, sql, params), message);
        } catch (error) {
            answer = { folder: '', parent: null, entries: [], problem: `The files of the server could not be read: ${error.message}` };
        }
        this.post({ command: 'managementFiles', ...answer, requestId: message.requestId });
    }

    // "This computer..." of the file dialog: the native one. The chosen path goes back to the
    // field, still editable.
    async _pickManagementFile(message) {
        const answer = path => this.post({
            command: 'managementPickedFile',
            requestId: message.requestId,
            action: message.action,
            param: message.param,
            path
        });
        const defaultUri = message.defaultPath ? vscode.Uri.file(message.defaultPath) : undefined;
        const filters = message.filters && typeof message.filters === 'object' ? message.filters : undefined;
        const options = {
            ...(message.title ? { title: message.title } : {}),
            ...(defaultUri ? { defaultUri } : {}),
            ...(filters ? { filters } : {})
        };
        let uri = null;
        try {
            if (message.mode === 'save') {
                uri = await vscode.window.showSaveDialog({ ...options, saveLabel: 'Use this path' });
            } else if (message.mode === 'folder') {
                uri = await vscode.window.showOpenDialog({ ...options, canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Use this folder' });
            } else {
                uri = await vscode.window.showOpenDialog({ ...options, canSelectFiles: true, canSelectFolders: false, canSelectMany: false });
            }
        } catch (error) {
            vscode.window.showErrorMessage(`The file dialog could not be opened: ${error.message}`);
        }
        answer(uri ? uri.fsPath : null);
    }

    post(message) {
        // A connection attempt or a query can end after the tab was closed.
        if (this._disposed) return;
        // The webview rebuilds the database list from scratch when it gets
        // this message, which wipes the selected database - so the panel's
        // own state travels with it and the webview puts the selection back.
        if (message.command === 'databasesLoaded') {
            message.currentDatabase = this._currentSelectedDatabase;
            message.activeTab = this._pendingTabRestore;
            this._pendingTabRestore = null;
            // Connected: Claude Code can reach this tab.
            if (this._claudeLink) this._claudeLink.refresh();
        }
        if (ERROR_COMMANDS.has(message.command)) message.message = readableConnectionMessage(message.message);
        this._panel.webview.postMessage(message);
        this._watchConnection(message);
    }

    // The tab learns that the connection died from the errors that come back
    // (a query, the object list...), and that it lives again from the answers.
    _watchConnection(message) {
        if (!this._connectionLost && ERROR_COMMANDS.has(message.command) && isConnectionLostMessage(message.message)) {
            this._connectionLost = true;
            this._panel.webview.postMessage({ command: 'connectionLost', message: 'The connection to the server was lost.' });
        } else if (this._connectionLost && ANSWER_COMMANDS.has(message.command)) {
            this._connectionLost = false;
            this._panel.webview.postMessage({ command: 'connectionRecovered' });
        }
    }

    reveal() {
        this._panel.reveal();
    }

    _askPage(message) {
        if (this._pageReady) this.post(message);
        else this._pageRequests.push(message);
    }

    // A new query in this tab, from the side panel.
    newQuery() {
        this.reveal();
        this._askPage({ command: 'runShortcut', id: 'query.new' });
    }

    // Puts a snippet at the caret of the query, from the side panel.
    insertSnippet(snippet) {
        this.reveal();
        this._askPage({ command: 'insertSnippet', snippet });
    }

    // Another saved connection of the same server + login was opened: this
    // tab serves both, so it moves to that connection's database.
    selectDatabase(database) {
        if (!database) return;
        // Set before anything is sent: a tab still connecting picks it up
        // with its list of databases.
        this._currentSelectedDatabase = database;
        this._persistPanelState({ database });
        this.post({ command: 'selectDatabase', database });
    }

    // Read from the saved connection each time, so marking it (or not) from
    // the sidebar counts for the next query without reconnecting.
    _isProduction() {
        const saved = this._connectionStorage.getConnection(this.connectionName);
        return !!(saved && saved.production);
    }

    // The saved connection of this tab was renamed (from the sidebar).
    // The page keeps the name, for the tab that VS Code gives back after a reload of the window.
    _nameConnection() {
        this.post({ command: 'panelConnection', name: this.connectionName });
    }

    renameConnection(newName) {
        this.connectionName = newName;
        this.connectionLabel = newName;
        this._updateTitle();
        this._nameConnection();
    }

    // Called after a successful connect. What the panel remembers (selected
    // database, open tab) belongs to one connection: when this tab connects
    // to another server, what was in memory belonged to the previous one -
    // save it under its own identity and start the new connection clean.
    _onConnectionChanged(identity, label, target) {
        if (this.connectionIdentity !== identity) {
            this._persistPanelState({ database: this._currentSelectedDatabase, tab: this._activeTab });
            this.connectionIdentity = identity;
            this._currentSelectedDatabase = null;
            this._activeTab = null;
        }
        this.connectionTarget = target || identity;
        this._restorePanelState();
        this.connectionLabel = label || null;
        this._updateTitle();
        this._queryFiles.maybeOfferRecoveryForCurrentIdentity();
    }

    // Restores what this connection was showing. The database is data, not
    // a UI mode: reconnecting to a server puts you back on the database you
    // were working in. The open tab is only restored when the page was just
    // rebuilt (the user came back to the tab) - a connection the user just
    // opened still starts on Query, as before.
    _restorePanelState() {
        const state = this._panelState.get(this.connectionIdentity);
        if (!this._currentSelectedDatabase && state && state.database) {
            this._currentSelectedDatabase = state.database;
        }
        if (this._pageFresh) {
            this._pageFresh = false;
            // 'configuration' was the connection form, which no longer exists.
            this._activeTab = (state && state.tab !== 'configuration' && state.tab) || null;
            this._pendingTabRestore = this._activeTab;
        }
    }

    // Saves part of the panel state for the current connection. Only the
    // given fields are written: the webview tells us about the database and
    // the tab separately, and one must not wipe the other.
    _persistPanelState(patch) {
        if (!this.connectionIdentity) return;
        this._panelState.set(this.connectionIdentity, patch).catch(error => {
            console.warn('Could not persist the panel state:', error.message);
        });
    }

    async _initialize() {
        try {
            this._dependencyService.setIndexService(this._indexService);
            this._dependencyService.setConnectionManager(this._schemaRouter);
            // Needed to resolve the type of objects living in another database
            // (cross-database dependencies in the Explorer graph).
            this._dependencyService.setDatabaseService(this._databaseService);
            debug('IndexService connected to DependencyService');
            debug('SqlWayfarerPanel initialized successfully');
        } catch (error) {
            console.error('Error initializing SqlWayfarerPanel:', error);
            vscode.window.showErrorMessage(`Failed to initialize SQL Wayfarer: ${error.message}`);
        }
    }

    // Connects this tab to its saved connection - once the page is up, and
    // again on Retry. A page rebuilt while the connection is still alive just
    // gets the status again.
    async _connect() {
        if (this._connecting || this._disposed) return;
        this._connecting = true;
        try {
            await this._connectNow();
        } finally {
            this._connecting = false;
        }
    }

    // The connection itself, without the guard: _reconnect() holds it while
    // it resets the tab, then calls this.
    async _connectNow() {
        try {
            if (this._connectionManager.isConnected()) {
                this._restorePanelState();
                this.post({ command: 'connectionStatus', success: true, message: 'Connected successfully!', production: this._isProduction() });
                await this._restoreSchemaSource();
                await this._db.handleGetDatabases();
                return;
            }
            // A connection saved with a database opens on it.
            const saved = this._connectionStorage.getConnection(this.connectionName);
            if (saved && saved.database) this._currentSelectedDatabase = saved.database;
            const ok = await this._conn.handleConnectWithSaved(this.connectionName);
            if (ok) {
                await this._restoreSchemaSource();
                await this._db.handleGetDatabases();
            }
        } finally {
            // The pending tab restore is consumed by the list of the databases.
            // When that list fails, it must not stay pending for the rest of the
            // session: the panel would then ignore every tab change, and the tab
            // the user opens would never be remembered.
            this._pendingTabRestore = null;
        }
    }

    // The schema source this tab had (kept with its panel state) is connected again.
    async _restoreSchemaSource() {
        const state = this._panelState.get(this.connectionIdentity);
        if (state && state.schemaSource) await this._schemaSource.restore(state.schemaSource);
    }

    // The schema now comes from another connection (or is back on the run one):
    // what was selected and indexed belonged to the previous source.
    _onSchemaSourceChanged(name, restoring = false) {
        this._indexService.requestCancelAll();
        if (restoring) return; // the stored database is kept, the caller lists the databases
        this._currentSelectedDatabase = null;
        this._persistPanelState({ database: null, schemaSource: name });
        this._db.handleGetDatabases();
    }

    async _reconnect() {
        if (this._connecting || this._disposed) return;
        this._connecting = true;
        try {
            this._connectionLost = false;
            try { await this._connectionManager.dispose(); } catch (error) { console.warn('Error closing the lost connection:', error); }
            await this._schemaSource.reset();
            await this._syntax.reset();
            await this._query.resetSession();
            await this._compare.reset();
            this._dataCompare.reset();
            this._dacpac.handleCancel();
            this._proof.handleCancel();
            this._recorder.handleStop('error');
            this._dataBrowser.reset();
            await this._connectNow();
        } finally {
            this._connecting = false;
        }
    }

    // The query editor's autocompletion follows the sqlwayfarer.autocomplete.* settings, live.
    _postAutocompleteSettings() {
        this.post({ command: 'autocompleteSettings', settings: readAutocompleteSettings(vscode.workspace.getConfiguration('sqlwayfarer.autocomplete')) });
    }

    // The query editor's formatter follows the sqlwayfarer.format.* settings, live.
    _postFormatSettings() {
        this.post({ command: 'formatSettings', settings: readFormatSettings(vscode.workspace.getConfiguration('sqlwayfarer.format')) });
    }

    _postResultsSettings() {
        this.post({ command: 'resultsSettings', csvSeparator: vscode.workspace.getConfiguration('sqlwayfarer.results').get('csvSeparator', 'comma') });
    }

    _postDomainsSettings() {
        this.post({ command: 'domainsSettings', enabled: vscode.workspace.getConfiguration('sqlwayfarer.experimental').get('domains', false) === true });
    }

    _postDiagnosticsSettings() {
        const syntax = vscode.workspace.getConfiguration('sqlwayfarer.diagnostics').get('syntax', false) === true;
        // Off: the connection of the check is closed, not kept for nothing.
        if (!syntax) this._syntax.reset().catch(() => {});
        this.post({ command: 'diagnosticsSettings', syntax });
    }

    _setupEventHandlers() {
        this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
        this._panel.onDidChangeViewState(() => {
            if (this._panel.active) this._panelRegistry.noteFront(this);
            if (this._claudeLink && this._panel.active) this._claudeLink.refresh();
            if (!this._keyboard) return;
            // Back on screen, the page says itself where the focus is.
            if (this._panel.active) this.post({ command: 'askKeyboardContext' });
            else this._keyboard.onPanelInactive(this);
        }, null, this._disposables);
        this._disposables.push(vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('sqlwayfarer.autocomplete')) this._postAutocompleteSettings();
            if (event.affectsConfiguration('sqlwayfarer.diagnostics')) this._postDiagnosticsSettings();
            if (event.affectsConfiguration('sqlwayfarer.format')) this._postFormatSettings();
            if (event.affectsConfiguration('sqlwayfarer.results')) this._postResultsSettings();
            if (event.affectsConfiguration('sqlwayfarer.experimental')) this._postDomainsSettings();
        }));
        this._panel.webview.onDidReceiveMessage(
            async message => {
                try {
                    await this._handleMessage(message);
                } catch (error) {
                    console.error('Error handling message:', error);
                    this._panel.webview.postMessage({ command: 'error', message: `Error processing request: ${error.message}` });
                }
            },
            null,
            this._disposables
        );
    }

    async _handleMessage(message) {
        const { db: d, comments: cm, idx: ix, query: q, queryFiles: qf } = {
            db: this._db, comments: this._comments, idx: this._idx, query: this._query, queryFiles: this._queryFiles
        };

        switch (message.command) {
            // Connection
            // The "Retry" of a tab whose connection failed.
            case 'retryConnection':             await this._connect(); break;
            // The "Reconnect" of a connection that was lost: a new connection to
            // the same server, the tab itself (queries, selected database) stays.
            case 'reconnect':                   await this._reconnect(); break;

            // Where the schema is read from (see SchemaSourceHandlers)
            case 'getSchemaSources':            this._schemaSource.handleGetSchemaSources(); break;
            case 'selectSchemaSource':          await this._schemaSource.handleSelectSchemaSource(message.name); break;
            case 'getQueryDatabases':           await this._schemaSource.handleGetQueryDatabases(); break;

            // Database
            case 'setCurrentDatabase':
                // A sync reply (the extension asked which database is
                // selected) must not wipe what we remember: a page that was
                // just rebuilt starts with no selection and would answer
                // "none", which would throw away the restored database.
                if (message.sync && !message.database) break;
                this._currentSelectedDatabase = message.database || null;
                this._persistPanelState({ database: this._currentSelectedDatabase });
                break;
            // Which tab of the panel is open - kept so a rebuilt page comes
            // back on the same tab.
            case 'setActiveTab':
                // While a restore is pending, the webview is about to be
                // moved to the restored tab: its intermediate tab (the
                // automatic switch to Query on connect) must not overwrite
                // what we are about to restore.
                if (this._pendingTabRestore) break;
                this._activeTab = message.tab || null;
                this._persistPanelState({ tab: this._activeTab });
                break;
            // The webview page was just built: the panel can restore what
            // this tab was showing instead of starting from scratch.
            case 'panelReady':
                this._pageFresh = true;
                this._pageReady = false;
                this._nameConnection();
                await this._connect();
                this._pageReady = true;
                this._pageRequests.splice(0).forEach(request => this.post(request));
                break;
            case 'getDatabases':                await d.handleGetDatabases(); break;
            case 'refreshDatabases':            await d.handleRefreshDatabases(); break;
            // The dependency index is never built on its own: only on the
            // user's request ('getIndex' below, from the Explorer notice).
            case 'getObjects':                  await d.handleGetObjects(message.database); break;
            case 'getTableDetails':             await d.handleGetTableDetails(message.database, message.table); break;
            case 'getColumnUsage':              await d.handleGetColumnUsage(message.database, message.table); break;
            case 'getObjectDetails':            await d.handleGetObjectDetails(message.database, message.objectName, message.objectType); break;
            case 'getObjectDetailsAuto':         await d.handleGetObjectDetailsAuto(message.database, message.objectName); break;
            case 'searchObjects':               await d.handleSearchObjects(message.database, message.searchPattern, message.objectTypes); break;
            case 'getTableRowCount':            await d.handleGetTableRowCount(message.database, message.tableName); break;
            case 'getTableSampleData':          await d.handleGetTableSampleData(message.database, message.tableName, message.limit); break;
            case 'getObjectColumns':            await d.handleGetObjectColumns(message.database, message.objectName); break;
            case 'getObjectParameters':          await d.handleGetObjectParameters(message.database, message.objectName); break;
            case 'getAutocompleteSettings':      this._postAutocompleteSettings(); this._postDiagnosticsSettings(); this._postFormatSettings(); this._postResultsSettings(); this._postDomainsSettings(); break;
            // Keyboard shortcuts (see KeyboardController)
            case 'getKeyboardSettings':         if (this._keyboard) await this._keyboard.onPageReady(this); break;
            case 'keyboardContext':             if (this._keyboard) await this._keyboard.onPageContext(this, message); break;
            case 'openKeybindings':             if (this._keyboard) await this._keyboard.openKeybindings(); break;
            case 'openQueryShortcuts':          if (this._keyboard) await this._keyboard.openQueryShortcuts(); break;
            case 'setKeyboardProfile':          if (this._keyboard) await this._keyboard.setProfile(message.profile); break;
            case 'quickPick':                   await this._quickPick(message); break;
            case 'getFormatSettings':            this._postFormatSettings(); break;
            case 'endTransaction':               await this._query.handleEndTransaction(message.action, message.tabId); break;
            case 'confirmCloseQueryTab':         await this._query.handleConfirmCloseTab(message.tabId); break;
            case 'closeQueryTab':                await this._query.handleCloseTab(message.tabId); break;
            case 'getRecentChanges':             await this._recent.handleGetRecent(message.database, message.minutes, message.snapshot); break;
            case 'getRecentDefinition':          await this._recent.handleGetDefinition(message.database, message.schema, message.name); break;
            case 'getCompareSources':            await this._compare.handleGetSources(message.database); break;
            case 'runCompare':                   await this._compare.handleCompare(message.database, message.reference); break;
            case 'buildCompareScript':           this._compare.handleBuildScript(message.ids, message.allowDestructive, message.legacy); break;
            case 'exportCompareZip':             this._compare.handleExportZip(message.ids, message.allowDestructive, message.legacy); break;
            case 'takeSnapshot':                 await this._compare.handleTakeSnapshot(message.database); break;
            case 'dropSnapshot':                 await this._compare.handleDropSnapshot(message.database, message.name); break;
            case 'getCompareTargets':            this._compare.handleGetTargets(); break;
            case 'getCompareTargetDatabases':    await this._compare.handleGetTargetDatabases(message.connection); break;
            case 'getCompareTargetStatus':       await this._compare.handleTargetStatus(message.ids, message.allowDestructive, message.legacy, message.connection, message.database); break;
            case 'applyCompare':                 await this._compare.handleApply(message.ids, message.allowDestructive, message.legacy, message.connection, message.database); break;
            case 'cancelApplyCompare':           this._compare.handleCancelApply(); break;
            case 'getDataCompareTables':         await this._dataCompare.handleGetDataTables(message.database, message.reference); break;
            case 'runDataCompare':               await this._dataCompare.handleCompareData(message.database, message.reference, message.tables); break;
            case 'buildDataScript':              this._dataCompare.handleBuildScript(message.ids, message.includeDeletes); break;
            case 'exportDataZip':                await this._dataCompare.handleExportZip(message.ids, message.includeDeletes); break;
            case 'applyDataCompare':             await this._dataCompare.handleApply(message.ids, message.includeDeletes, message.connection, message.database); break;
            case 'cancelApplyDataCompare':        this._dataCompare.handleCancelApply(); break;
            case 'getSqlPackage':                this._dacpac.handleGetTool(); break;
            case 'installSqlPackage':            await this._dacpac.handleInstall(); break;
            case 'pickDacpac':                   await this._dacpac.handlePickDacpac(); break;
            case 'compareDacpac':                await this._dacpac.handleCompare(message.database, message.path, message.dropExtra, message.allowDataLoss); break;
            case 'cancelDacpac':                 this._dacpac.handleCancel(); break;
            case 'extractDacpac':                await this._dacpac.handleExtract(message.database); break;
            case 'exportBacpac':                 await this._dacpac.handleExport(message.database); break;
            case 'importBacpac':                 await this._dacpac.handleImport(); break;
            case 'getInstanceDatabases':         await this._instance.handleGetInstanceDatabases(); break;
            case 'getInstanceObjects':           await this._instance.handleGetInstanceObjects(message.database); break;
            case 'getInstanceParts':             await this._instance.handleGetInstanceParts(message.database, message.schema, message.name, message.objectType); break;
            case 'searchInstanceObjects':        await this._instance.handleSearchInstanceObjects(message.query, message.regex, message.inCode, message.id); break;
            case 'renameInstanceObject':         await this._instance.handleRename(message.database, message.schema, message.name, message.objectType); break;
            case 'dropInstanceObject':           await this._instance.handleDrop(message.database, message.schema, message.name, message.objectType); break;
            case 'generateInstanceScript':       await this._instanceScript.handleGenerateScript(message.database, message.objectName, message.objectType, message.scriptType, false, true); break;
            case 'checkSyntax':                  await this._syntax.handleCheckSyntax(message.requestId, message.text, message.asked === true); break;
            case 'getAutocompleteObjects':       await d.handleGetAutocompleteObjects(message.database); break;
            case 'getForeignKeys':               await d.handleGetForeignKeys(message.database); break;
            case 'searchDefinitions':           await d.handleSearchDefinitions(message.database, message.searchText); break;
            case 'getDependencyTree':           await d.handleGetDependencyTree(message.database, message.objectName, message.maxDepth); break;
            case 'getImpactAnalysis':           await d.handleGetImpactAnalysis(message.database, message.objectName); break;

            // Comments (extended properties)
            case 'getTableExtendedProperties':  await cm.handleGetTableExtendedProperties(message.database, message.tableName); break;
            case 'getObjectExtendedProperties': await cm.handleGetObjectExtendedProperties(message.database, message.objectName, message.objectType); break;
            case 'updateTableDescription':      await cm.handleUpdateTableDescription(message.database, message.tableName, message.description); break;
            case 'updateColumnDescription':     await cm.handleUpdateColumnDescription(message.database, message.tableName, message.columnName, message.description); break;
            case 'updateObjectDescription':     await cm.handleUpdateObjectDescription(message.database, message.objectName, message.objectType, message.description); break;
            case 'deleteTableDescription':      await cm.handleDeleteTableDescription(message.database, message.tableName); break;
            case 'deleteColumnDescription':     await cm.handleDeleteColumnDescription(message.database, message.tableName, message.columnName); break;

            // Indexing
            case 'forceReindex':                await ix.handleForceReindex(message.database); break;
            case 'cancelIndexing':              await ix.handleCancelIndexing(message.database); break;
            case 'getIndexStats':               await ix.handleGetIndexStats(message.database); break;
            case 'getIndexStatus':              await ix.handleGetIndexStatus(message.database); break;
            case 'getBuildStats':               await ix.handleGetBuildStats(message.database); break;
            case 'getIndexReport':              await ix.handleGetIndexReport(message.database); break;
            case 'loadIndex':                   await ix.handleLoadIndex(message.database); break;
            case 'getIndex':                    await ix.handleGetIndex(message.database); break;
            case 'confirmForceReindex':         await ix.handleConfirmForceReindex(message.database); break;

            // Query tool
            case 'executeQuery':                await q.handleExecuteQuery(message.database, message.query, message.maxRows, false, message.tabId, { sqlcmdMode: message.sqlcmdMode, filePath: message.filePath }); break;
            case 'getEstimatedPlan':            await q.handleGetEstimatedPlan(message.database, message.query, message.tabId, { sqlcmdMode: message.sqlcmdMode, filePath: message.filePath }); break;
            case 'getActualPlan':               await q.handleGetActualPlan(message.database, message.query, message.maxRows, message.tabId, { sqlcmdMode: message.sqlcmdMode, filePath: message.filePath }); break;
            case 'cancelQuery':                 q.handleCancelQuery(message.tabId); break;
            case 'getQueryHistory':             await q.handleGetQueryHistory(); break;
            case 'clearQueryHistory':           await q.handleClearQueryHistory(); break;

            // Query tool - file-backed tabs
            case 'listSqlFiles':                await qf.handleListSqlFiles(); break;
            case 'openSqlFile':                  await qf.handleOpenSqlFile(message.path, message.line); break;
            case 'searchSqlFiles':               await qf.handleSearchSqlFiles(message.query, message.regex, message.id); break;
            case 'saveSqlFile':                  await qf.handleSaveSqlFile(message.path, message.content, message.encoding, message.eol, message.version); break;
            case 'saveSqlFileAs':                await qf.handleSaveSqlFileAs(message.content, message.suggestedName, message.encoding, message.eol); break;
            case 'getDraftRecovery':            await qf.handleGetDraftRecovery(); break;
            case 'saveDraftRecovery':           qf.handleSaveDraftRecovery(message.drafts, message.recovered === true); break;
            case 'confirmDiscardChanges':       await qf.handleConfirmDiscardChanges(message.name); break;

            // SQL snippets
            case 'getSnippets':                 await this._snippets.handleGetSnippets(); break;
            case 'addSnippet':                  await this._snippets.handleAddSnippet(message.name, message.sql); break;
            case 'updateSnippet':               await this._snippets.handleUpdateSnippet(message.oldName, message.newName, message.sql); break;
            case 'deleteSnippet':               await this._snippets.handleDeleteSnippet(message.name); break;
            case 'promptSnippetName':           await this._snippets.handlePromptSnippetName(); break;
            case 'promptDeleteSnippet':         await this._snippets.handlePromptDeleteSnippet(); break;

            // Script generator
            case 'generateScript':              await this._script.handleGenerateScript(message.database, message.objectName, message.objectType, message.scriptType, message.preview); break;

            // Management tab: read-only reports and scripts written to a new query
            case 'managementReport':            await this._management.handleReport(message.action, message.database, message.params, message.requestId); break;
            case 'managementScript':            await this._management.handleScript(message.action, message.database, message.params); break;
            case 'managementOptions':           await this._management.handleOptions(message.database, message.requests, message.requestId); break;
            case 'managementListFiles':         await this._listServerFiles(message); break;
            case 'managementPickFile':          await this._pickManagementFile(message); break;
            case 'managementActivitySample':    await this._management.handleActivitySample(message.reset, message.requestId); break;

            // Agent tab: read-only reports and scripts written to a new query
            case 'agentReport':                 await this._agent.handleReport(message.action, message.database, message.params, message.requestId); break;
            case 'agentScript':                 await this._agent.handleScript(message.action, message.database, message.params); break;
            case 'agentOptions':                await this._agent.handleOptions(message.database, message.requests, message.requestId); break;

            // Data Browser tab: browse, search and edit rows; the generated SQL is previewed before it runs
            case 'dataBrowserOpen':             await this._dataBrowser.handleOpen(message.database, message.schema, message.name, message.requestId); break;
            case 'dataBrowserPage':             await this._dataBrowser.handlePage(message.database, message.schema, message.name, { search: message.search, offset: message.offset, limit: message.limit, resetCache: message.resetCache, reloadStructure: message.reloadStructure }, message.requestId); break;
            case 'dataBrowserPreview':          await this._dataBrowser.handlePreview(message.database, message.schema, message.name, message.changes, message.requestId); break;
            case 'dataBrowserOpenQuery':        await this._dataBrowser.handleOpenQuery(message.database, message.schema, message.name, message.changes, message.requestId); break;

            // Data Browser table designer: new/alter table, index and foreign key scripts are generated only, never run
            case 'dataBrowserDesignerOpen':      await this._dataBrowser.handleDesignerLoad(message.database, message.schema, message.name, message.requestId); break;
            case 'dataBrowserDesignerColumns':   await this._dataBrowser.handleDesignerColumns(message.database, message.schema, message.name, message.requestId); break;
            case 'dataBrowserDesignerCollations': await this._dataBrowser.handleDesignerCollations(message.database, message.requestId); break;
            case 'dataBrowserDesignerScript':    await this._dataBrowser.handleDesignerScript(message.database, message.mode, message.design, message.requestId); break;
            case 'dataBrowserDesignerOpenQuery': await this._dataBrowser.handleDesignerOpenQuery(message.database, message.mode, message.design, message.requestId); break;

            // Data Browser CSV/TXT import (dialog, mapping, INSERT script generated only)
            case 'dataBrowserImportPick':        await this._dataBrowser.handleImportPick(message.database, message.schema, message.name, message.requestId); break;
            case 'dataBrowserImportOptions':     await this._dataBrowser.handleImportOptions(message.database, message.schema, message.name, { delimiter: message.delimiter, hasHeader: message.hasHeader }, message.requestId); break;
            case 'dataBrowserImportScript':      await this._dataBrowser.handleImportScript(message.database, message.schema, message.name, message.mapping, message.requestId); break;
            case 'dataBrowserImportOpenQuery':   await this._dataBrowser.handleImportOpenQuery(message.database, message.schema, message.name, message.requestId); break;

            // Write footprint (tables read/written by an object, trigger cascades included)
            case 'getWriteFootprint':           await this._footprint.handleGetWriteFootprint(message.database, message.objectName); break;
            case 'getProofCall':                await this._proof.handleGetCall(message.database, message.objectName, message.type); break;
            case 'runProof':                    await this._proof.handleRun(message.database, message.objectName, message.call); break;
            case 'getRecorderState':            await this._recorder.handleGetState(); break;
            case 'startRecording':              await this._recorder.handleStart(message.filters, message.statements); break;
            case 'stopRecording':               this._recorder.handleStop(); break;
            case 'removeRecording':             await this._recorder.handleRemove(message.name); break;
            case 'cancelProof':                 this._proof.handleCancel(); break;
            case 'getFootprintDoc':             await this._footprint.handleGetFootprintDoc(message.database, message.tableNames); break;
            case 'getRelatedTables':             await this._footprint.handleGetRelatedTables(message.database, message.tableNames, message.depth); break;
            case 'getRelationshipsAmong':        await this._footprint.handleGetRelationshipsAmong(message.database, message.tableNames, message.requestId); break;
            case 'getSchemaCatalog':            await this._footprint.handleGetSchemaCatalog(message.database); break;
            case 'getFrequentTables':            await this._footprint.handleGetFrequentTables(message.database); break;
            case 'buildExternalIndex':            await this._idx.handleBuildExternalIndex(message.database); break;

            // Query graph (tables read by the editor's SQL, and how they join)
            case 'getQueryGraph':                await this._queryGraph.handleGetQueryGraph(message.database, message.sql); break;

            // Business domains
            case 'getDomains':                  await this._domains.handleList(); break;
            case 'openDomainFile':              await this._domains.handleOpenFile(); break;
            case 'setDomainRuleStatus':         await this._domains.handleRuleStatus(message.database, message.id, message.index, message.title, message.status); break;
            case 'exportDomain':                await this._domains.handleExport(message.database, message.id); break;
            case 'deleteDomain':                await this._domains.handleDelete(message.database, message.id); break;
            case 'checkDomain':                 await this._domains.handleCheck(message.database, message.id, message.target); break;

            case 'getClaudeState':              if (this._claude) this._claude.handleState(message.database); break;
            case 'installClaude':               if (this._claude) await this._claude.handleInstall(message.installed === true); break;
            case 'setClaudeAccess':             if (this._claude) await this._claude.handleAccess(message.database, message.allowed === true, message.exclude); break;
            case 'askClaude':                   if (this._claude) await this._claude.handleAsk(message.database, message.subject, message.how, message.tables); break;
            case 'copyClaudeCommand':           if (this._claude) await this._claude.handleCopyCommand(); break;

            // Export
            case 'exportDataDictionary':        await this._export.handleExportDataDictionary(message.database, message.full); break;
            case 'exportCsv':                   await this._export.handleExportCsv(message.csv, message.defaultName, message.tabId); break;
            case 'exportJson':                  await this._export.handleExportJson(message.json, message.defaultName, message.tabId); break;
            case 'exportResultFile':            await this._export.handleExportResultFile(message.content, message.defaultName, message.format, message.extension, message.bom, message.tabId); break;
            case 'exportGraphImage':            await this._export.handleExportGraph(message.data, message.defaultName, message.format, message.encoding); break;
            case 'savePlanFile':                await this._export.handleSavePlan(message.planXmls, message.defaultName, message.tabId); break;
            case 'openPlanFile':                await q.handleOpenPlanFile(message.tabId, message.purpose); break;

            default:
                console.warn(`Unknown command: ${message.command}`);
        }
    }

    _update() {
        this._updateTitle();
        this._panel.webview.html = this._getHtmlForWebview();
    }

    _updateTitle() {
        this._panel.title = this.connectionLabel ? `SQL Wayfarer — ${this.connectionLabel}` : 'SQL Wayfarer';
    }

    _getHtmlForWebview() {
        const w = this._panel.webview;
        const u = (...p) => w.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, ...p)).toString();

        const htmlPath = path.join(this._extensionUri.fsPath, 'webview', 'index.html');
        let html = fs.readFileSync(htmlPath, 'utf8');

        html = html.replace('{{ICON_SPRITE}}', () => readIconSprite(this._extensionUri.fsPath));
        html = html.replace(/\{\{CSP_SOURCE\}\}/g, w.cspSource);
        html = html.replace('{{CODICON_STYLES_URI}}',       u('webview', 'codicons', 'codicon.css'));
        html = html.replace('{{STYLES_URI}}',               u('webview', 'styles.css'));
        html = html.replace('{{COMMENTS_STYLES_URI}}',      u('webview', 'comments.css'));
        html = html.replace('{{CODE_VIEW_STYLES_URI}}',     u('webview', 'codeView.css'));
        html = html.replace('{{QUERY_PLAN_STYLES_URI}}',    u('dist', 'webview', 'vendor', 'html-query-plan', 'qp.css'));
        html = html.replace('{{APP_STATE_URI}}',          u('webview', 'appState.js'));
        html = html.replace('{{ICONS_URI}}',                u('webview', 'icons.js'));
        html = html.replace('{{TAB_MANAGER_URI}}',          u('webview', 'tabManager.js'));
        html = html.replace('{{CONNECTION_STATUS_URI}}',    u('webview', 'connectionStatus.js'));
        html = html.replace('{{COMMENTS_MANAGER_URI}}',     u('webview', 'commentsManager.js'));
        html = html.replace('{{CODE_VIEW_MANAGER_URI}}',    u('webview', 'codeViewManager.js'));
        html = html.replace('{{BUILTIN_SNIPPETS_URI}}',      u('webview', 'builtinSnippets.js'));
        html = html.replace('{{SQL_MATCHER_URI}}',          u('webview', 'sqlMatcher.js'));
        html = html.replace('{{SQL_CONTEXT_URI}}',          u('webview', 'sqlContext.js'));
        html = html.replace('{{SQL_AUTOCOMPLETE_URI}}',     u('webview', 'sqlAutocomplete.js'));
        html = html.replace('{{SQL_EDITOR_URI}}',           u('dist', 'webview', 'sqlEditor.js'));
        html = html.replace('{{TEMP_TABLE_SCRIPT_URI}}',    u('webview', 'tempTableScript.js'));
        html = html.replace('{{QUERY_PLAN_ANALYZER_URI}}', u('webview', 'queryPlanAnalyzer.js'));
        html = html.replace('{{PLAN_COMPARE_URI}}', u('webview', 'planCompare.js'));
        html = html.replace('{{QUERY_RESULTS_GRID_URI}}', u('webview', 'queryResultsGrid.js'));
        html = html.replace('{{QUERY_FORMATTING_URI}}', u('webview', 'queryFormatting.js'));
        html = html.replace('{{QUERY_SNIPPETS_HISTORY_URI}}', u('webview', 'querySnippetsHistory.js'));
        html = html.replace('{{QUERY_MANAGER_URI}}',        u('webview', 'queryManager.js'));
        html = html.replace('{{KEYBOARD_SHORTCUTS_URI}}',   u('webview', 'keyboardShortcuts.js'));
        html = html.replace('{{OPEN_TABS_MENU_URI}}',       u('webview', 'openTabsMenu.js'));
        html = html.replace('{{FILE_TREE_URI}}',            u('webview', 'fileTree.js'));
        html = html.replace('{{OBJECT_DRAG_URI}}',          u('webview', 'objectDrag.js'));
        html = html.replace('{{QUERY_FILE_MANAGER_URI}}',   u('webview', 'queryFileManager.js'));
        html = html.replace('{{INSTANCE_NODES_URI}}',       u('webview', 'instanceNodes.js'));
        html = html.replace('{{DOMAINS_STYLES_URI}}',       u('webview', 'domains.css'));
        html = html.replace('{{DOMAIN_HINTS_URI}}',         u('webview', 'domainHints.js'));
        html = html.replace('{{DOMAIN_CANVAS_URI}}',        u('webview', 'domainCanvas.js'));
        html = html.replace('{{DOMAIN_MANAGER_URI}}',       u('webview', 'domainManager.js'));
        html = html.replace('{{INSTANCE_FILTER_URI}}',      u('webview', 'instanceFilter.js'));
        html = html.replace('{{INSTANCE_TREE_URI}}',        u('webview', 'instanceTree.js'));
        html = html.replace('{{LINE_DIFF_URI}}',            u('webview', 'lineDiff.js'));
        html = html.replace('{{COMPARE_MANAGER_URI}}',      u('webview', 'compareManager.js'));
        html = html.replace('{{RECENT_CHANGES_URI}}',       u('webview', 'recentChanges.js'));
        html = html.replace('{{DATA_COMPARE_MANAGER_URI}}',  u('webview', 'dataCompareManager.js'));
        html = html.replace('{{DACPAC_MANAGER_URI}}',        u('webview', 'dacpacManager.js'));
        html = html.replace('{{MANAGEMENT_ACTIONS_URI}}',     u('webview', 'managementActions.js'));
        html = html.replace('{{MANAGEMENT_LINKS_URI}}',       u('webview', 'managementLinks.js'));
        html = html.replace('{{MANAGEMENT_OVERVIEW_URI}}',    u('webview', 'managementOverview.js'));
        html = html.replace('{{MANAGEMENT_CATALOG_URI}}',     u('webview', 'managementCatalog.js'));
        html = html.replace('{{SERVER_FILE_DIALOG_URI}}',     u('webview', 'serverFileDialog.js'));
        html = html.replace('{{MANAGEMENT_MONITOR_URI}}',     u('webview', 'managementMonitor.js'));
        html = html.replace('{{MANAGEMENT_MANAGER_URI}}',     u('webview', 'managementManager.js'));
        html = html.replace('{{AGENT_CATALOG_URI}}',          u('webview', 'agentCatalog.js'));
        html = html.replace('{{AGENT_SCHEDULE_URI}}',         u('webview', 'agentSchedule.js'));
        html = html.replace('{{AGENT_TIMELINE_URI}}',         u('webview', 'agentTimeline.js'));
        html = html.replace('{{AGENT_JOB_EDITOR_URI}}',       u('webview', 'agentJobEditor.js'));
        html = html.replace('{{AGENT_MANAGER_URI}}',          u('webview', 'agentManager.js'));
        html = html.replace('{{TABLE_DESIGNER_URI}}',         u('webview', 'tableDesigner.js'));
        html = html.replace('{{DATA_BROWSER_MANAGER_URI}}',   u('webview', 'dataBrowserManager.js'));
        html = html.replace('{{GRAPH_EXPORT_URI}}',       u('webview', 'graphExport.js'));
        html = html.replace('{{RECORDER_TABLE_URI}}',       u('webview', 'recorderTable.js'));
        html = html.replace('{{RECORDER_MANAGER_URI}}',     u('webview', 'recorderManager.js'));
        html = html.replace('{{FOOTPRINT_PROOF_URI}}',      u('webview', 'footprintProof.js'));
        html = html.replace('{{FOOTPRINT_MANAGER_URI}}',    u('webview', 'footprintManager.js'));
        html = html.replace('{{SCHEMA_LAYOUT_URI}}',        u('webview', 'schemaLayout.js'));
        html = html.replace('{{INDEX_STATS_VIEW_URI}}',     u('webview', 'indexStatsView.js'));
        html = html.replace('{{SCHEMA_SOURCE_MANAGER_URI}}', u('webview', 'schemaSourceManager.js'));
        html = html.replace('{{POPUP_MENU_URI}}', u('webview', 'popupMenu.js'));
        html = html.replace('{{EXPLORER_OBJECT_LIST_URI}}', u('webview', 'explorerObjectList.js'));
        html = html.replace('{{EXPLORER_DETAILS_URI}}', u('webview', 'explorerDetails.js'));
        html = html.replace('{{EXPLORER_MANAGER_URI}}', u('webview', 'explorerManager.js'));
        html = html.replace('{{OBJECTS_TAB_MANAGER_URI}}', u('webview', 'objectsTabManager.js'));
        html = html.replace('{{INDEXING_MODAL_MANAGER_URI}}', u('webview', 'indexingModalManager.js'));
        html = html.replace('{{DETAILS_TAB_MANAGER_URI}}', u('webview', 'detailsTabManager.js'));
        html = html.replace('{{DATABASE_SELECTOR_MANAGER_URI}}', u('webview', 'databaseSelectorManager.js'));
        html = html.replace('{{DEPENDENCY_VISUALIZER_URI}}', u('webview', 'dependencyVisualizer.js'));
        html = html.replace('{{FILTER_MANAGER_URI}}', u('webview', 'filterManager.js'));
        html = html.replace('{{VIZ_URI}}',                   u('dist', 'webview', 'vendor', 'viz.js'));
        html = html.replace('{{VIZ_RENDER_URI}}',            u('dist', 'webview', 'vendor', 'viz.full.render.js'));
        html = html.replace('{{ELK_URI}}',                   u('dist', 'webview', 'vendor', 'elk.bundled.js'));
        html = html.replace('{{GRAPH_LIBS_URI}}',           u('dist', 'webview', 'graphLibs.js'));
        html = html.replace('{{PLAN_DIAGRAM_URI}}',         u('webview', 'planDiagram.js'));
        html = html.replace('{{MAIN_SCRIPT_URI}}',          u('webview', 'main.js'));

        return html;
    }

    // A transaction a script left open is never ended silently: the user
    // chooses, and dismissing the question rolls it back (what the server does
    // anyway when the connection goes away). The question is modal: a
    // notification left unanswered would keep the locks for as long as it sits
    // in the notification center.
    async _closeQuerySession() {
        let action = 'rollback';
        try {
            if (await this._query.openTransactions() > 0) {
                const answer = await vscode.window.showWarningMessage(
                    `A transaction is still open on ${this._connectionManager.getServerName ? this._connectionManager.getServerName() : 'the server'}.`,
                    { modal: true, detail: 'It is rolled back unless you commit it. With several query tabs, the choice applies to all of them.' },
                    'Commit', 'Roll back'
                );
                if (answer === 'Commit') action = 'commit';
            }
        } catch (error) {
            console.warn('Error checking the open transaction:', error);
        }
        try { await this._query.closeSession(action); } catch (error) { console.warn('Error closing the query session:', error); }
    }

    // VS Code is closing: the unsaved queries are let go for the next window, and the only thing that
    // would stay on the server is removed.
    endRecording() {
        this._queryFiles.dispose();
        return this._recorder.dispose();
    }

    async dispose() {
        this._disposed = true;
        // First, and at once: VS Code may be closing.
        this._queryFiles.dispose();
        if (this._keyboard) this._keyboard.onPanelClosed(this);
        this._panelRegistry.unregister(this);
        if (this._claudeLink) this._claudeLink.refresh();
        this._panelRegistry.notifyOpenConnectionsChanged();
        this._panel.dispose();

        this._idx.cancel();
        this._schemaSource.dispose().catch(() => {});
        this._syntax.reset().catch(() => {});
        this._compare.dispose().catch(() => {});
        this._dataCompare.dispose().catch(() => {});
        this._dacpac.dispose();
        this._proof.dispose();
        // NB: do NOT clear the index here. It is a persistent, checksum-validated
        // on-disk cache keyed by server+database — deleting it when the panel
        // closes forces a full rebuild on every reopen (crippling on large
        // databases). Staleness is handled by the schema checksum on next open.

        if (this._indexService) {
            try { await this._indexService.dispose(); } catch (error) { console.warn('Error disposing index service:', error); }
        }

        // Before the connection closes: its event session would stay on the server.
        try { await this._recorder.dispose(); } catch (error) { console.warn('Error ending the recording:', error); }

        // After the other cleanups, which must not wait for the user's answer.
        await this._closeQuerySession();

        if (this._connectionManager) {
            try { await this._connectionManager.dispose(); } catch (error) { console.warn('Error disposing connection manager:', error); }
        }

        while (this._disposables.length) {
            const x = this._disposables.pop();
            if (x) {
                try { x.dispose(); } catch (error) { console.warn('Error disposing resource:', error); }
            }
        }
    }
}

module.exports = SqlWayfarerPanel;
