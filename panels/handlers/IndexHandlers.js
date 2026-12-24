'use strict';

const vscode = require('vscode');
const debug = require('../../database/debugLog');
const { toMarkdown } = require('../../database/IndexStats');

class IndexHandlers {
    constructor(postMessage, indexService, dependencyService, getCurrentDatabase) {
        this._post = postMessage;
        this._indexService = indexService;
        this._dependencyService = dependencyService;
        this._getCurrentDatabase = getCurrentDatabase;
        // The timer of the "Retry" button: kept, so it can be cancelled when
        // the panel closes (the build would run on a disposed service) and
        // before a new retry replaces it.
        this._retryTimer = null;
        // How long "Retry" waits before starting the build again. A field, so
        // a test does not have to wait two seconds.
        this._retryDelayMs = 2000;
    }

    // Called when the panel itself is closing - stop every in-flight build,
    // not just whichever database happens to be selected right now.
    cancel() {
        this._clearRetryTimer();
        this._indexService.requestCancelAll();
    }

    // Forgets the pending retry: the build it would start must not run on a
    // disposed service, and two queued builds are not what was asked for.
    _clearRetryTimer() {
        if (!this._retryTimer) return;
        clearTimeout(this._retryTimer);
        this._retryTimer = null;
    }

    // Queues the build the "Retry" button asked for. The timer waiting
    // before is dropped: only one retry can be pending.
    _scheduleRetry(database) {
        this._clearRetryTimer();
        this._retryTimer = setTimeout(() => {
            this._retryTimer = null;
            this.handleGetIndex(database);
        }, this._retryDelayMs);
    }

    async handleConfirmForceReindex(database) {
        try {
            const selection = await vscode.window.showWarningMessage(
                `Are you sure you want to force reindex database "${database}"?\n\nThis will clear the existing index and rebuild it from scratch.`,
                { modal: true },
                'Yes, Force Reindex',
                'Cancel'
            );
            if (selection === 'Yes, Force Reindex') {
                this._post({ command: 'forceReindexConfirmed', database });
            }
        } catch (error) {
            console.error('Error showing confirmation dialog:', error);
            this._post({ command: 'error', message: 'Failed to show confirmation dialog' });
        }
    }

    async handleForceReindex(database) {
        try {
            if (!database) {
                this._post({ command: 'error', message: 'No database specified for force reindex' });
                return;
            }

            debug(`Force reindexing database: ${database}`);
            this._post({ command: 'indexingStarted', database, forced: true });

            const progressCallback = (progress) => {
                this._post({ command: 'indexingProgress', database, progress: progress.progress, current: progress.current, total: progress.total, message: progress.message });
            };

            const index = await this._indexService.forceReindex(database, progressCallback);
            this._post({ command: 'indexResult', indexData: index, database });
            this._post({ command: 'indexingCompleted', database, success: true, forced: true, message: 'Force reindex completed successfully' });
            debug(`Force reindex completed for database: ${database}`);

        } catch (error) {
            if (error.code === 'INDEXING_CANCELLED') {
                debug(`Force reindex cancelled for database: ${database}`);
                return;
            }
            console.error('Error force reindexing:', error);
            this._post({ command: 'indexingCompleted', database, success: false, forced: true, message: `Force reindex failed: ${error.message}` });
            this._post({ command: 'error', message: `Failed to force reindex: ${error.message}` });
        }
    }

    // database is the one the visible progress modal actually belongs to (sent
    // by the webview, not resolved from "whatever's currently selected") -
    // the user may have switched databases while a build is still running.
    async handleCancelIndexing(database) {
        try {
            const targetDatabase = database || this._getCurrentDatabase();
            debug(`Canceling indexing operation for ${targetDatabase}`);
            if (targetDatabase) {
                // The index already on disk stays: a build saves only when it is complete.
                this._indexService.requestCancel(targetDatabase);
            }

            this._post({ command: 'indexingCancelled', message: 'Indexing operation cancelled', success: true, database: targetDatabase });
        } catch (error) {
            console.error('Error cancelling indexing:', error);
            this._post({ command: 'indexingCancelled', message: `Error cancelling indexing: ${error.message}`, success: false, database });
        }
    }

    async handleGetIndexStats(database) {
        try {
            const targetDatabase = database || this._getCurrentDatabase();
            if (!targetDatabase) {
                this._post({ command: 'error', message: 'No database selected' });
                return;
            }

            const stats = await this._indexService.getIndexStats(targetDatabase);
            stats.indexingInProgress = this._indexService.isBuildInProgress(targetDatabase);
            this._post({ command: 'indexStatsResult', database: targetDatabase, stats });
        } catch (error) {
            console.error('Error getting index stats:', error);
            this._post({ command: 'error', message: `Failed to get index stats: ${error.message}` });
        }
    }

    // The report of the database: the references the server could not
    // resolve, and the other databases this one points at - with the ones
    // whose index is not built, so the Index window can offer to build it.
    async handleGetIndexReport(database) {
        if (!database) return;
        try {
            const report = await this._dependencyService.getIndexReport(database);
            this._post({ command: 'indexReport', database, report });
        } catch (error) {
            console.warn('Could not read the report of the index:', error.message);
            this._post({ command: 'indexReport', database, report: null });
        }
    }

    // Where the index of the database stands (none / ready / stale / building),
    // for the Explorer notice. Reads only - never builds anything.
    async handleGetIndexStatus(database) {
        if (!database) return;
        try {
            const status = await this._indexService.getIndexStatus(database);
            this._post({ command: 'indexStatus', database, ...status });
        } catch (error) {
            console.warn('Could not read the index status:', error.message);
            this._post({ command: 'indexStatus', database, state: 'unknown' });
        }
    }

    // What the recorded builds of the index cost, for the Stats view.
    // Reads only.
    async handleGetBuildStats(database) {
        if (!database) return;
        try {
            const history = await this._indexService.getBuildStats(database);
            this._post({ command: 'buildStats', database, runs: history.runs || [], markdown: toMarkdown((history.runs || [])[0], database) });
        } catch (error) {
            console.warn('Could not read the build statistics:', error.message);
            this._post({ command: 'buildStats', database, runs: [], markdown: '' });
        }
    }

    // The cached index, as it is (possibly stale), for the Index viewer.
    // Reads only - never builds anything.
    async handleLoadIndex(database) {
        if (!database) return;
        try {
            const index = await this._indexService.peekIndex(database);
            this._post({ command: 'indexResult', indexData: index, database });
        } catch (error) {
            console.warn('Could not load the index:', error.message);
            this._post({ command: 'indexResult', indexData: null, database });
        }
    }

    // BUILDS the dependency index - or updates it when only some objects
    // changed. Only ever called from the Explorer's "Build index" / "Update
    // index" buttons: the user decides, because on a big database this reads
    // every definition and takes a while.
    async handleGetIndex(database) {
        if (!database) {
            this._post({ command: 'error', message: 'No database specified for indexing' });
            return;
        }

        // Lets the webview show the real progress modal (debounced there, so a
        // fast cache-hit doesn't flash it open) instead of silently churning -
        // this path previously never announced itself at all.
        this._post({ command: 'indexingStarted', database, forced: false });

        try {
            const progressCallback = (progress) => {
                this._post({ command: 'indexingProgress', database, progress: progress.progress, current: progress.current, total: progress.total, message: progress.message });
            };

            const index = await this._buildIndex(database, progressCallback);
            this._post({ command: 'indexResult', indexData: index, database });
            this._post({ command: 'indexStatus', database, state: 'ready' });
            debug(`Index retrieved for database: ${database}`);

        } catch (error) {
            if (error.code === 'INDEXING_CANCELLED') {
                this._post({ command: 'indexResult', indexData: null, database });
                return;
            }
            console.error('Error getting index:', error);
            this._post({ command: 'indexResult', indexData: null, database });

            const errorMsg = this._getUserFriendlyIndexingError(error);
            vscode.window.showWarningMessage(`Database indexing failed: ${errorMsg}`, 'Retry', 'Ignore')
                .then(selection => {
                    if (selection === 'Retry') {
                        this._scheduleRetry(database);
                    }
                })
                .catch(err => console.error('Failed to show indexing-failed prompt:', err.message));
        }
    }

    // The index of ANOTHER database: the footprint of an object refers to
    // it, and the references to it are resolved in its index. It is built
    // only when the user asks for it - the footprint panel offers the
    // button - and the answer goes back to the footprint, which then runs
    // the analysis again.
    async handleBuildExternalIndex(database) {
        if (!database) {
            this._post({ command: 'footprintIndexBuilt', success: false, message: 'No database to index.' });
            return;
        }
        try {
            const progressCallback = (progress) => {
                this._post({ command: 'footprintIndexProgress', database, progress: progress.progress, current: progress.current, total: progress.total, message: progress.message });
            };
            await this._buildIndex(database, progressCallback);
            this._post({ command: 'footprintIndexBuilt', success: true, database });
        } catch (error) {
            if (error.code === 'INDEXING_CANCELLED') {
                this._post({ command: 'footprintIndexBuilt', success: false, database, message: 'The build was cancelled.' });
                return;
            }
            console.error('The index of the other database failed:', error);
            this._post({ command: 'footprintIndexBuilt', success: false, database, message: error.message });
        }
    }

    // The one place where an index is built: the Explorer's "Build index"
    // and the footprint's "Build the index of X" both go through it, so a
    // build can never happen by accident.
    async _buildIndex(database, progressCallback) {
        return this._indexService.getIndex(database, progressCallback);
    }

    _getUserFriendlyIndexingError(error) {
        const msg = error.message || '';
        const lower = msg.toLowerCase();
        if (lower.includes('timeout') || lower.includes('timed out')) return 'The indexing operation timed out. The database may be too large or the connection is slow.';
        if (lower.includes('permission') || lower.includes('denied')) return 'Permission denied. Ensure the user has VIEW DEFINITION rights.';
        if (lower.includes('connection')) return 'Connection lost during indexing. Please reconnect and try again.';
        return msg;
    }
}

module.exports = IndexHandlers;
