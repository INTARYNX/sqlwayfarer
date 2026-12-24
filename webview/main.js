/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Main message handler
class MessageHandler {
    constructor(connectionStatus, explorerManager, tabManager, commentsManager, detailsTabManager, codeViewManager, objectsTabManager, indexingModalManager, queryManager, queryFileManager) {
        this.connectionStatus = connectionStatus;
        this.explorerManager = explorerManager;
        this.tabManager = tabManager;
        this.commentsManager = commentsManager;
        this.detailsTabManager = detailsTabManager;
        this.codeViewManager = codeViewManager;
        this.objectsTabManager = objectsTabManager;
        this.indexingModalManager = indexingModalManager;
        this.queryManager = queryManager;
        this.queryFileManager = queryFileManager;
        this.databaseSelector = new DatabaseSelectorManager();
    }

    handleMessage(event) {
        const message = event.data;

        switch (message.command) {
            case 'connectionStatus':
                if (message.success) document.getElementById('productionBanner').hidden = !message.production;
                if (message.success && window.schemaSourceManager) window.schemaSourceManager.request();
                if (message.success && window.instanceTree) window.instanceTree.reset();
                if (message.success && window.compareManager) window.compareManager.reset();
                if (message.success && window.recentChanges) window.recentChanges.reset();
                if (message.success && window.dataCompareManager) window.dataCompareManager.reset();
                if (message.success && window.dacpacManager) window.dacpacManager.reset();
                if (message.success && window.footprintProof) window.footprintProof.reset();
                if (message.success && window.recorderManager) window.recorderManager.reset();
                if (message.success && window.managementManager) window.managementManager.reset();
                if (message.success && window.agentManager) window.agentManager.reset();
                if (message.success && window.dataBrowserManager) window.dataBrowserManager.reset();
                if (message.success && window.tableDesigner) window.tableDesigner.reset();
                if (message.success && window.domainManager) window.domainManager.reset();
                if (this.connectionStatus.onConnectionStatus(message)) {
                    // Land directly on Query after every successful connection -
                    // Explorer (and its indexing) is opt-in, see TabManager.
                    this.tabManager.switchTab('query');
                }
                break;

            case 'snippetsImported':
                // Imports are started from the sidebar; a tab only says it when it is told.
                if (this.queryManager) this.queryManager.setStatus(`Snippets imported: ${message.added || 0}${message.overwritten ? `, ${message.overwritten} overwritten` : ''}.`, 'success');
                break;

            case 'schemaSources':
                if (window.schemaSourceManager) window.schemaSourceManager.onSchemaSources(message);
                break;

            case 'schemaSourceChanged':
                if (window.schemaSourceManager) window.schemaSourceManager.onSchemaSourceChanged(message);
                break;

            case 'queryDatabases':
                if (window.schemaSourceManager) window.schemaSourceManager.onQueryDatabases(message);
                break;

            case 'connectionLost':
                this.connectionStatus.onConnectionLost(message.message);
                break;

            case 'connectionRecovered':
                this.connectionStatus.hideBanner();
                break;

            case 'requestCurrentDatabase':
                vscode.postMessage({
                    command: 'setCurrentDatabase',
                    database: appState.currentDatabase || '',
                    // A sync reply: the extension asked, so an empty answer
                    // means "nothing selected here", not "the user cleared
                    // the selection".
                    sync: true
                });
                break;

            // Given back to the extension with the tab, when the window of VS Code is loaded again.
            case 'panelConnection':
                vscode.setState({ ...vscode.getState(), connection: message.name });
                break;

            case 'databasesRefreshed':
                this.explorerManager.onDatabasesRefreshed(message.databases, message.systemDatabases);
                if (window.compareManager) window.compareManager.onDatabasesLoaded();
                break;

            case 'databasesLoaded':
                this.explorerManager.onDatabasesLoaded(message.databases, message.currentDatabase, message.systemDatabases);
                // The Compare tab picks its own database: its selector follows the list.
                if (window.compareManager) window.compareManager.onDatabasesLoaded();
                if (this.queryFileManager) this.queryFileManager.onDatabasesLoaded();
                // Only worth a hint when nothing is selected yet - a
                // connection saved with a database opens on it.
                if (!appState.currentDatabase) this.databaseSelector.showReadyGlow();
                // The tab the panel was on, when the page was rebuilt.
                if (message.activeTab) {
                    this.tabManager.switchTab(message.activeTab);
                }
                if (this.codeViewManager) {
                    this.codeViewManager.onDatabaseChanged();
                }
                // Fires on every (re)connection - a fresh connection may point
                // at a different server, see SqlAutocomplete.onConnected.
                if (this.queryManager) {
                    this.queryManager.onConnected();
                }
                break;

            case 'selectDatabase':
                this.explorerManager.selectDatabase(message.database);
                break;

            case 'objectsLoaded':
                this.connectionStatus.clearError();
                this.explorerManager.onObjectsLoaded(message.objects, message.database);
                break;

            case 'autocompleteSettings':
                if (this.queryManager) {
                    this.queryManager.autocomplete.applySettings(message.settings);
                }
                break;

            case 'resultsSettings':
                QueryManager.csvSeparator = { semicolon: ';', tab: '\t' }[message.csvSeparator] || ',';
                break;

            case 'diagnosticsSettings':
                if (this.queryManager) this.queryManager.setSyntaxEnabled(message.syntax);
                break;

            case 'domainsSettings':
                if (window.domainManager) window.domainManager.setEnabled(message.enabled);
                break;

            case 'domainsList':
                if (window.domainManager) window.domainManager.onList(message);
                break;

            case 'domainChecked':
                if (window.domainManager) window.domainManager.onChecked(message);
                break;

            case 'claudeState':
                if (window.domainManager) window.domainManager.onClaudeState(message);
                break;

            case 'domainMessage':
                if (window.domainManager) window.domainManager.onMessage(message);
                break;

            case 'formatSettings':
                if (this.queryManager) this.queryManager.setFormatSettings(message.settings);
                break;

            case 'keyboardSettings':
                window.keyboardShortcuts.onSettings(message);
                break;

            case 'askKeyboardContext':
                window.keyboardShortcuts.report(true);
                break;

            case 'runShortcut':
                window.keyboardShortcuts.run(message.id);
                break;

            case 'quickPicked':
                window.keyboardShortcuts.onPicked(message);
                break;

            case 'syntaxResult':
                if (this.queryManager) this.queryManager.onSyntaxResult(message);
                break;

            case 'objectParametersLoaded':
                if (this.queryManager) {
                    this.queryManager.autocomplete.onParametersLoaded(message.database, message.objectName, message.parameters);
                }
                break;

            case 'autocompleteObjectsLoaded':
                if (this.queryManager) {
                    this.queryManager.onAutocompleteObjectsLoaded(message);
                }
                break;

            case 'objectsVisibility':
                this.objectsTabManager.onVisibility(message);
                break;

            case 'tableStatsLoaded':
                this.explorerManager.onTableStatsLoaded(message.database, message.stats);
                break;

            case 'foreignKeysLoaded':
                this.explorerManager.onForeignKeysLoaded(message.database, message.foreignKeys);
                break;

            case 'scriptGenerated':
                if (message.preview) {
                    if (this.codeViewManager) this.codeViewManager.onScriptGenerated(message.objectName, message.script);
                } else if (this.queryManager) {
                    this.tabManager.switchTab('query');
                    // A new tab: the query being edited is not overwritten. From the
                    // instance tree, it runs on the database of the object.
                    if (message.database && window.queryFileManager) window.queryFileManager.newQueryOn(message.database, message.script);
                    else if (this.queryManager.openScriptInNewTab) this.queryManager.openScriptInNewTab(message.script);
                    else this.queryManager.setQueryText(message.script);
                }
                break;

            case 'columnUsageResult':
                this.explorerManager.onColumnUsageResult(message.tableName, message.usage, message.partial);
                break;

            case 'tableDetailsLoaded':
                this.explorerManager.onTableDetailsLoaded(
                    message.tableName,
                    message.columns,
                    message.indexes,
                    message.foreignKeys,
                    message.dependencies,
                    message.stats,
                    message.database
                );
                break;

            case 'writeFootprintResult':
                if (window.footprintManager) window.footprintManager.onResult(message);
                break;

            case 'queryGraphResult':
                if (window.footprintManager) window.footprintManager.onQueryGraphResult(message);
                break;

            case 'recorderState':
                if (window.recorderManager) window.recorderManager.onState(message);
                break;

            case 'recorderStarted':
                if (window.recorderManager) window.recorderManager.onStarted(message);
                break;

            case 'recorderEvents':
                if (window.recorderManager) window.recorderManager.onEvents(message);
                break;

            case 'recorderStopped':
                if (window.recorderManager) window.recorderManager.onStopped(message);
                break;

            case 'recorderFailed':
                if (window.recorderManager) window.recorderManager.onFailed(message);
                break;

            case 'proofCall':
                if (window.footprintProof) window.footprintProof.onCall(message);
                break;

            case 'proofProgress':
                if (window.footprintProof) window.footprintProof.onProgress(message);
                break;

            case 'proofResult':
                if (window.footprintProof) window.footprintProof.onResult(message);
                break;

            case 'proofFailed':
                if (window.footprintProof) window.footprintProof.onFailed(message);
                break;

            case 'footprintDocResult':
                if (window.footprintManager) window.footprintManager.onDocResult(message);
                break;

            case 'footprintIndexBuilt':
                if (window.footprintManager) window.footprintManager.onIndexBuilt(message);
                // The Index window offers the same build: its report says
                // which databases are missing their index.
                if (window.objectsTabManager) window.objectsTabManager.onExternalIndexBuilt(message);
                break;

            case 'indexReport':
                if (window.objectsTabManager) window.objectsTabManager.onIndexReport(message);
                break;

            case 'footprintIndexProgress':
                if (window.footprintManager) window.footprintManager.onIndexProgress(message);
                break;

            case 'relatedTablesResult':
                if (window.footprintManager) window.footprintManager.onRelatedTablesResult(message);
                break;

            case 'relationshipsAmongResult':
                if (window.footprintManager) window.footprintManager.onRelationshipsAmongResult(message);
                break;

            case 'schemaCatalogResult':
                if (window.footprintManager) window.footprintManager.onCatalogResult(message);
                break;

            case 'frequentTablesResult':
                if (window.footprintManager) window.footprintManager.onFrequentTablesResult(message);
                break;

            case 'objectDetailsLoaded':
                this.explorerManager.onObjectDetailsLoaded(
                    message.objectName,
                    message.objectType,
                    message.dependencies,
                    message.definition,
                    message.database
                );
                break;

            // Index-related messages
            case 'indexResult':
                if (this.objectsTabManager) {
                    this.objectsTabManager.displayIndex(message.indexData, message.database);
                }
                // handleGetIndex's plain path has no 'indexingCompleted' message of
                // its own - this is the only signal that it's done, so hide (or
                // cancel the still-pending scheduled show of) the progress modal here too.
                if (this.indexingModalManager) {
                    this.indexingModalManager.hide(message.database);
                }
                break;

            case 'indexStatus':
                if (this.objectsTabManager) {
                    this.objectsTabManager.onIndexStatus(message);
                }
                break;

            case 'indexingProgress':
                if (this.objectsTabManager) {
                    this.objectsTabManager.onIndexingProgress(message);
                }
                if (this.indexingModalManager) {
                    this.indexingModalManager.updateProgress(message.progress, message.current, message.total, message.message);
                }
                break;

            case 'indexingCompleted':
                if (this.objectsTabManager) {
                    this.objectsTabManager.onIndexingCompleted(message.database, message.success, message.message);
                }
                if (this.indexingModalManager) {
                    this.indexingModalManager.hide(message.database);
                }
                this.explorerManager.onIndexingSettled(message.database);
                break;

            // Comments Messages
            case 'tableExtendedPropertiesResult':
                this.commentsManager.onTableExtendedPropertiesResult(message.tableName, message.properties);
                break;

            case 'objectExtendedPropertiesResult':
                this.commentsManager.onObjectExtendedPropertiesResult(message.objectName, message.objectType, message.properties);
                break;

            case 'updateDescriptionResult':
                this.commentsManager.onUpdateDescriptionResult(message);
                break;

            case 'deleteDescriptionResult':
                this.commentsManager.onDeleteDescriptionResult(message);
                break;

            case 'error':
                this.handleError(message.message);
                if (message.failed) this.explorerManager.onReadFailed(message.failed, message.message);
                break;

            case 'indexingStarted':
                if (this.objectsTabManager) {
                    this.objectsTabManager.onIndexingStarted(message.database, message.forced);
                }
                if (this.indexingModalManager) {
                    const startMessage = message.forced ? 'Force reindexing started...' : 'Indexing started...';
                    // A build only ever starts from a user action, so show it at once.
                    this.indexingModalManager.show(startMessage, message.database);
                }
                break;

            case 'indexingCancelled':
                if (this.objectsTabManager) {
                    this.objectsTabManager.onIndexingCancelled(message);
                }
                if (this.indexingModalManager) {
                    this.indexingModalManager.hide(message.database);
                }
                // No per-database info on cancellation - unlock unconditionally.
                this.explorerManager.setPanelsLocked(false);
                break;
            case 'forceReindexConfirmed':
                if (this.objectsTabManager) {
                    this.objectsTabManager.onForceReindexConfirmed(message.database);
                }
                break;

            case 'dependencyTreeResult':
                if (this.explorerManager._isAwaitedDetails(message.database, message.objectName)) this.explorerManager.displayDependencyTree(message.dependencyTree);
                break;

            case 'queryResult':
                if (message.movedTo && this.queryFileManager) this.queryFileManager.onSessionDatabase(message.tabId, message.movedTo);
                if (this.queryManager) {
                    this.queryManager.onQueryResult(message);
                }
                break;

            case 'closeQueryTabConfirmed':
                if (window.queryFileManager) window.queryFileManager.onCloseQueryTabConfirmed(message);
                break;

            case 'transactionState':
                if (this.queryManager) {
                    this.queryManager.onTransactionState(message);
                }
                break;

            case 'recentChanges':
                if (window.recentChanges) window.recentChanges.onChanges(message);
                break;

            case 'recentFailed':
                if (window.recentChanges) window.recentChanges.onFailed(message);
                break;

            case 'recentDefinition':
                if (window.recentChanges) window.recentChanges.onDefinition(message);
                break;

            case 'compareSources':
                if (window.compareManager) window.compareManager.onSources(message);
                break;

            case 'compareResult':
                if (window.compareManager) window.compareManager.onResult(message);
                break;

            case 'compareFailed':
                if (window.compareManager) window.compareManager.onFailed(message);
                break;

            case 'compareScript':
                if (window.compareManager) window.compareManager.onScript(message);
                break;

            case 'managementReportResult':
                if (window.managementManager) window.managementManager.onReportResult(message);
                break;

            case 'managementError':
                if (window.managementManager) window.managementManager.onError(message);
                break;

            case 'managementOptionsResult':
                if (window.managementManager) window.managementManager.onOptionsResult(message);
                break;

            case 'agentReportResult':
                if (window.agentManager) window.agentManager.onReportResult(message);
                break;

            case 'agentError':
                if (window.agentManager) window.agentManager.onError(message);
                break;

            case 'agentOptionsResult':
                if (window.agentManager) window.agentManager.onOptionsResult(message);
                break;

            case 'dataBrowserTable':
                if (window.dataBrowserManager) window.dataBrowserManager.onTable(message);
                break;

            case 'dataBrowserPage':
                if (window.dataBrowserManager) window.dataBrowserManager.onPage(message);
                break;

            case 'dataBrowserPreview':
                if (window.dataBrowserManager) window.dataBrowserManager.onPreview(message);
                break;

            case 'dataBrowserScriptOpened':
                if (window.tableDesigner && window.tableDesigner.onScriptOpened(message)) break;
                if (window.dataBrowserManager) window.dataBrowserManager.onScriptOpened(message);
                break;

            case 'dataBrowserError':
                if (/^designer/.test(message.action)) { if (window.tableDesigner) window.tableDesigner.onError(message); break; }
                if (window.dataBrowserManager) window.dataBrowserManager.onError(message);
                break;

            case 'dataBrowserDesignerTable':
                if (window.tableDesigner) window.tableDesigner.onTable(message);
                break;

            case 'dataBrowserDesignerColumns':
                if (window.tableDesigner) window.tableDesigner.onColumns(message);
                break;

            case 'dataBrowserDesignerCollations':
                if (window.tableDesigner) window.tableDesigner.onCollations(message);
                break;

            case 'dataBrowserDesignerPreview':
                if (window.tableDesigner) window.tableDesigner.onPreview(message);
                break;

            case 'dataBrowserImportReady':
                if (window.dataBrowserManager) window.dataBrowserManager.onImportReady(message);
                break;

            case 'dataBrowserImportCancelled':
                if (window.dataBrowserManager) window.dataBrowserManager.onImportCancelled(message);
                break;

            case 'dataBrowserImportPreview':
                if (window.dataBrowserManager) window.dataBrowserManager.onImportPreview(message);
                break;

            case 'managementActivityResult':
                if (window.managementManager) window.managementManager.onActivityResult(message);
                break;

            case 'managementFiles':
                if (window.managementManager) window.managementManager.fileDialog.onFiles(message);
                break;

            case 'managementPickedFile':
                if (window.managementManager) window.managementManager.onPickedFile(message);
                break;

            case 'compareExported':
                if (window.compareManager) window.compareManager.onExported(message);
                break;

            case 'compareTargets':
                if (window.compareManager) window.compareManager.onTargets(message);
                if (window.dataCompareManager) window.dataCompareManager.onTargets(message);
                break;

            case 'compareTargetDatabases':
                if (window.compareManager) window.compareManager.onTargetDatabases(message);
                if (window.dataCompareManager) window.dataCompareManager.onTargetDatabases(message);
                break;

            case 'compareTargetStatus':
                if (window.compareManager) window.compareManager.onTargetStatus(message);
                break;

            case 'compareApplyProgress':
                if (window.compareManager) window.compareManager.onApplyProgress(message);
                break;

            case 'compareApplied':
                if (window.compareManager) window.compareManager.onApplied(message);
                break;

            case 'compareApplyDeclined':
                if (window.compareManager) window.compareManager.onApplyDeclined();
                break;

            case 'compareSnapshotDone':
                if (window.compareManager) window.compareManager.onSnapshotDone(message);
                break;

            case 'dataCompareTables':
                if (window.dataCompareManager) window.dataCompareManager.onTables(message);
                break;

            case 'dataCompareProgress':
                if (window.dataCompareManager) window.dataCompareManager.onProgress(message);
                break;

            case 'dataCompareResult':
                if (window.dataCompareManager) window.dataCompareManager.onResult(message);
                break;

            case 'dataCompareFailed':
                if (window.dataCompareManager) window.dataCompareManager.onFailed(message);
                break;

            case 'dataScript':
                if (window.dataCompareManager) window.dataCompareManager.onScript(message);
                break;

            case 'dataExported':
                if (window.dataCompareManager) window.dataCompareManager.onExported(message);
                break;

            case 'dataApplyProgress':
                if (window.dataCompareManager) window.dataCompareManager.onApplyProgress(message);
                break;

            case 'dataApplied':
                if (window.dataCompareManager) window.dataCompareManager.onApplied(message);
                break;

            case 'dataApplyDeclined':
                if (window.dataCompareManager) window.dataCompareManager.onApplyDeclined();
                break;

            case 'dacpacTool':
                if (window.dacpacManager) window.dacpacManager.onTool(message);
                break;

            case 'dacpacPicked':
                if (window.dacpacManager) window.dacpacManager.onPicked(message);
                break;

            case 'dacpacProgress':
                if (window.dacpacManager) window.dacpacManager.onProgress(message);
                break;

            case 'dacpacResult':
                if (window.dacpacManager) window.dacpacManager.onResult(message);
                break;

            case 'dacpacFailed':
                if (window.dacpacManager) window.dacpacManager.onFailed(message);
                break;

            case 'instanceDatabases':
                if (window.instanceTree) window.instanceTree.onDatabases(message);
                break;

            case 'instanceObjects':
                if (window.instanceTree) window.instanceTree.onObjects(message);
                break;

            case 'instanceObjectsError':
                if (window.instanceTree) window.instanceTree.onObjectsError(message);
                break;

            case 'instanceParts':
                if (window.instanceTree) window.instanceTree.onParts(message);
                break;

            case 'instanceSearched':
                if (window.instanceTree) window.instanceTree.onSearched(message);
                break;

            case 'instanceChanged':
                if (message.elsewhere) this.explorerManager.askDatabases();
                if (window.instanceTree) window.instanceTree.onChanged(message);
                if (window.dataBrowserManager) window.dataBrowserManager.onSchemaChanged(message);
                if (this.queryManager) this.queryManager.autocomplete.onSchemaChanged(message);
                break;

            case 'planResult':
                if (this.queryManager) {
                    this.queryManager.onPlanResult(message);
                }
                break;

            case 'planFileSaved':
                if (this.queryManager) this.queryManager.onPlanFileSaved(message);
                break;

            case 'planFileOpened':
                if (this.queryManager) this.queryManager.onPlanFileOpened(message);
                break;

            case 'queryError':
                if (message.movedTo && this.queryFileManager) this.queryFileManager.onSessionDatabase(message.tabId, message.movedTo);
                if (this.queryManager) {
                    this.queryManager.onQueryError(message);
                }
                break;

            case 'queryHistoryLoaded':
                if (this.queryManager) {
                    this.queryManager.onHistoryLoaded(message.history);
                }
                break;

            // From the side panel: at the caret of the query on screen.
            case 'insertSnippet':
                if (window.tabManager && appState.activeTab !== 'query') window.tabManager.switchTab('query');
                this.queryManager.insertCustomSnippet(message.snippet);
                break;

            case 'snippetsLoaded':
                if (this.queryManager) {
                    this.queryManager.onSnippetsLoaded(message.snippets);
                }
                break;

            case 'snippetNamePrompted':
                if (this.queryManager) {
                    this.queryManager.onSnippetNamePrompted(message.name);
                }
                break;

            case 'sqlFilesListed':
                if (this.queryFileManager) this.queryFileManager.onSqlFilesListed(message);
                break;

            case 'sqlFilesSearched':
                if (this.queryFileManager) this.queryFileManager.onSqlFilesSearched(message);
                break;

            case 'sqlFileOpened':
                if (this.queryFileManager) this.queryFileManager.onSqlFileOpened(message);
                break;

            case 'sqlFileError':
                if (this.queryFileManager) this.queryFileManager.onSqlFileError(message);
                break;

            case 'sqlFileSaved':
                if (this.queryFileManager) this.queryFileManager.onSqlFileSaved(message);
                break;

            case 'sqlFileSavedAs':
                if (this.queryFileManager) this.queryFileManager.onSqlFileSavedAs(message);
                break;

            case 'draftRecoveryLoaded':
                if (this.queryFileManager) this.queryFileManager.onDraftRecoveryLoaded(message);
                break;

            case 'discardConfirmed':
                if (this.queryFileManager) this.queryFileManager.onDiscardConfirmed(message);
                break;

            case 'objectColumnsLoaded':
                if (this.queryManager) {
                    this.queryManager.onObjectColumnsLoaded(message);
                }
                break;

            case 'dataDictionaryExported':
                this.explorerManager.onDictionaryExported();
                break;

            case 'buildStats':
                if (this.objectsTabManager) {
                    this.objectsTabManager.onBuildStats(message);
                }
                break;

            case 'graphExported':
                if (window.footprintManager) window.footprintManager.onGraphExported(message);
                break;

            case 'resultsExported':
                // The answer goes to the tab that asked for the export: the
                // page keeps the exports in order, so the answer belongs to
                // the request that is waiting for it.
                if (window.exportQueue && window.exportQueue.answer(message)) break;
                // No export of ours is waiting (the page was rebuilt while the
                // dialog was open): the tab that asked first still gets it.
                if (window.agentManager && window.agentManager.takeExport()) {
                    window.agentManager.onExported(message);
                } else if (window.managementManager && window.managementManager.takeExport()) {
                    window.managementManager.onExported(message);
                } else if (this.queryManager) {
                    this.queryManager.onCsvExported(message);
                }
                break;

            case 'definitionSearchResult':
                this.explorerManager.filterManager.onDefinitionSearchResult(message);
                break;

            default:
                console.warn(`Unknown command: ${message.command}`);
        }
    }

    handleError(message) {
        console.error('SQL Wayfarer Error:', message);
        this.connectionStatus.showStatus(message);
    }
}

// === Exports ==============================================================
// The answer of a save dialog says nothing about the tab that asked for it:
// it carries the format and the path only. The page therefore keeps the
// exports in order - one at a time - and hands each answer to the request
// that is waiting for it.
class ExportQueue {
    constructor() {
        this.current = null;
        this.waiting = [];
    }

    // What the tab asks for (send) and what it does with the answer (deliver).
    ask(deliver, send) {
        const entry = { deliver, send };
        if (this.current) {
            this.waiting.push(entry);
            return;
        }
        this.start(entry);
    }

    start(entry) {
        this.current = entry;
        entry.send();
    }

    // The answer of the export in flight goes to the request that is waiting
    // for it, and the next request goes out. False when no export of ours is
    // waiting (the page was rebuilt while the dialog was open).
    answer(message) {
        const entry = this.current;
        this.current = null;
        try {
            if (entry) entry.deliver(message);
        } finally {
            const next = this.waiting.shift();
            if (next) this.start(next);
        }
        return !!entry;
    }
}

// Application initialization
document.addEventListener('DOMContentLoaded', function () {
    // Tells the extension this page was just built, so it can restore what
    // this tab was showing (selected database, open tab) instead of
    // starting from scratch.
    vscode.postMessage({ command: 'panelReady' });

    const tabManager = new TabManager();
    const connectionStatus = new ConnectionStatus();
    const explorerManager = new ExplorerManager();
    const commentsManager = new CommentsManager();
    const codeViewManager = new CodeViewManager();
    const detailsTabManager = new DetailsTabManager();
    const objectsTabManager = new ObjectsTabManager();
    const indexingModalManager = window.indexingModalManager = new IndexingModalManager();
    const queryManager = new QueryManager();
    const queryFileManager = new QueryFileManager(queryManager);
    queryManager.openScriptInNewTab = text => queryFileManager.addDraftTabWithContent(text);
    const footprintManager = new FootprintManager();
    const footprintProof = new FootprintProof();
    const schemaSourceManager = new SchemaSourceManager();
    const instanceTree = new InstanceTree();
    const compareManager = new CompareManager();
    const recentChanges = new RecentChanges();
    const dataCompareManager = new DataCompareManager();
    const dacpacManager = new DacpacManager();
    const managementManager = new ManagementManager();
    const agentManager = new AgentManager();
    const recorderManager = new RecorderManager();
    const exportQueue = new ExportQueue();
    const dataBrowserManager = new DataBrowserManager();
    const tableDesigner = new TableDesigner();
    const domainManager = new DomainManager(queryManager.input);

    const messageHandler = new MessageHandler(
        connectionStatus,
        explorerManager,
        tabManager,
        commentsManager,
        detailsTabManager,
        codeViewManager,
        objectsTabManager,
        indexingModalManager,
        queryManager,
        queryFileManager
    );

    // Make managers available globally
    window.explorerManager = explorerManager;
    window.commentsManager = commentsManager;
    window.codeViewManager = codeViewManager;
    window.detailsTabManager = detailsTabManager;
    window.objectsTabManager = objectsTabManager;
    window.queryManager = queryManager;
    window.schemaSourceManager = schemaSourceManager;
    window.queryFileManager = queryFileManager;
    window.instanceTree = instanceTree;
    window.compareManager = compareManager;
    window.recentChanges = recentChanges;
    window.dataCompareManager = dataCompareManager;
    window.dacpacManager = dacpacManager;
    window.managementManager = managementManager;
    window.agentManager = agentManager;
    window.recorderManager = recorderManager;
    window.exportQueue = exportQueue;
    window.dataBrowserManager = dataBrowserManager;
    window.tableDesigner = tableDesigner;
    window.domainManager = domainManager;
    window.tabManager = tabManager;
    window.connectionStatus = connectionStatus;
    window.footprintManager = footprintManager;
    window.footprintProof = footprintProof;
    window.keyboardShortcuts = new KeyboardShortcuts();
    queryFileManager.restorePanel();

    window.addEventListener('message', (event) => messageHandler.handleMessage(event));

});