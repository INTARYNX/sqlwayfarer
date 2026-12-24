/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Tab manager
// The Explorer and Compare tabs have a list of their own instead.
const SIDE_PANEL_TABS = ['query', 'dataBrowser', 'management', 'agent', 'recorder'];

class TabManager {
    constructor() {
        this.tabButtons = document.querySelectorAll('[data-tab]');
        this.tabContents = document.querySelectorAll('.tab-content');
        this.explorerToolbarActions = document.getElementById('explorerToolbarActions');
        this.queryToolbarActions = document.getElementById('queryToolbarActions');
        this.tabContainer = document.querySelector('.tab-container');
        this.initEventListeners();
        this.updateSidePanelAccess(appState.activeTab);
        this.updateToolbarActions(appState.activeTab);
    }

    initEventListeners() {
        this.tabButtons.forEach(button => {
            // button.dataset, not e.target.dataset - the Query button can contain
            // a child label (active sub-tab name), which would otherwise be the
            // click target and carry no data-tab of its own.
            button.addEventListener('click', () => this.switchTab(button.dataset.tab));
        });
    }

    switchTab(tabName) {
        // Check if user can access tabs that require connection
        if ((tabName === 'explorer' || tabName === 'query' || tabName === 'compare' || tabName === 'management' || tabName === 'agent' || tabName === 'recorder' || tabName === 'dataBrowser' || tabName === 'domains') && !appState.isConnected) {
            this.showStatus('Please connect to a database first before using this feature.', 'error');
            return;
        }

        // The tab of an experiment that was turned off since the panel was left on it.
        if (tabName === 'domains' && !(window.domainManager && window.domainManager.enabled)) tabName = 'query';

        appState.activeTab = tabName;

        // The extension keeps the open tab of every panel, so a tab that was
        // rebuilt comes back on the same one (see SqlWayfarerPanel).
        vscode.postMessage({ command: 'setActiveTab', tab: tabName });

        if (window.keyboardShortcuts) window.keyboardShortcuts.report();

        // Update tab buttons
        this.tabButtons.forEach(button => {
            button.classList.toggle('active', button.dataset.tab === tabName);
        });

        // Update tab content
        this.tabContents.forEach(content => {
            content.classList.toggle('active', content.id === `${tabName}Tab`);
        });

        this.updateSidePanelAccess(tabName);
        this.updateToolbarActions(tabName);

        // The write-footprint / query-graph modal lives inside whichever tab
        // opened it and is hidden/shown by that tab's own display:none, same
        // as its other content - this only fixes up its graphs once shown
        // again (their container had zero size while hidden).
        if (window.footprintManager) window.footprintManager.onAppTabChanged(tabName);

        // Specific actions when changing tabs
        if (tabName === 'explorer') {
            this.onExplorerTabActivated();
        }
        if (tabName === 'compare' && window.compareManager) {
            window.compareManager.onActivated();
        }
        if (tabName === 'management' && window.managementManager) {
            window.managementManager.onActivated();
        }
        if (tabName === 'agent' && window.agentManager) {
            window.agentManager.onActivated();
        }
        if (tabName === 'recorder' && window.recorderManager) {
            window.recorderManager.onActivated();
        }
        if (tabName === 'dataBrowser' && window.dataBrowserManager) {
            window.dataBrowserManager.onActivated();
        }
        if (tabName === 'domains') {
            window.domainManager.onActivated();
        }
    }

    // The side panel stays beside every tab its tree leads to. It is one shared panel
    // (workspace files and instance tree), not a copy per tab.
    updateSidePanelAccess(tabName) {
        if (this.tabContainer) {
            this.tabContainer.classList.toggle('side-panel-allowed', SIDE_PANEL_TABS.includes(tabName));
        }
    }

    // The single top toolbar shows different controls per tab: Dictionary/Full/
    // Objects for Explorer, Run Query/Max rows/History for Query (the database
    // selector itself is always visible).
    updateToolbarActions(tabName) {
        if (this.explorerToolbarActions) {
            this.explorerToolbarActions.style.display = tabName === 'explorer' ? '' : 'none';
        }
        if (this.queryToolbarActions) {
            this.queryToolbarActions.style.display = tabName === 'query' ? '' : 'none';
        }
        this.updateDatabaseSelector(tabName);
    }

    // The Compare tab has a database of its own, chosen in the tab: the
    // selector of the toolbar is greyed out there, so that the comparison
    // never changes with the database of the Explorer or of the queries.
    updateDatabaseSelector(tabName) {
        const select = document.getElementById('databaseSelect');
        if (!select) return;
        const compare = (tabName || appState.activeTab) === 'compare';
        select.disabled = compare || !(appState.databases || []).length;
        select.title = compare
            ? 'The Compare tab has its own database: pick it in the tab.'
            : 'The database the Explorer and the queries work on';
    }

    onExplorerTabActivated() {
        // Reload databases if necessary
        if (!appState.currentDatabase) {
            vscode.postMessage({ command: 'getDatabases' });
            return;
        }
        // Only asks where the dependency index stands (and the Explorer shows a
        // notice with the choice). It is never built here: a big database
        // shouldn't pay the indexing cost just because the Explorer is opened.
        if (window.objectsTabManager) {
            window.objectsTabManager.requestIndex(appState.currentDatabase);
        }
    }

    showStatus(message) {
        if (window.connectionStatus) window.connectionStatus.showStatus(message);
    }
}