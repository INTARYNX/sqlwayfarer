/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Details Tab Manager
class DetailsTabManager {
    constructor() {
        this.initEventListeners();
    }

    initEventListeners() {
        const detailsTabButtons = document.querySelectorAll('.details-tab-button');
        detailsTabButtons.forEach(button => {
            button.addEventListener('click', (e) => {
                const tabName = e.target.dataset.detailsTab;
                this.switchDetailsTab(tabName);
            });
        });
    }

    switchDetailsTab(tabName) {
        appState.activeDetailsTab = tabName;

        // Update button states
        document.querySelectorAll('.details-tab-button').forEach(button => {
            button.classList.toggle('active', button.dataset.detailsTab === tabName);
        });

        // Update tab content
        document.querySelectorAll('.details-tab-content').forEach(content => {
            content.classList.toggle('active', content.id === `${tabName}DetailsTab`);
        });

        // Load content for the active tab if needed
        if (appState.selectedObject && appState.currentDatabase) {
            // The object on screen can be of another database than the selected one (a link followed).
            const database = window.explorerManager._detailsDatabase();
            const objectNameForBackend = window.explorerManager._getQualifiedName(appState.selectedObject);

            switch (tabName) {
                case 'comments':
                    // The qualified name, like the code and the tree: the host
                    // reads the schema from it, and without it the comments of
                    // another schema's object would be shown (and edited).
                    window.commentsManager.loadCommentsForObject(
                        database,
                        objectNameForBackend,
                        appState.selectedObject.object_type
                    );
                    break;

                case 'code':
                    window.codeViewManager.loadCodeForObject(
                        database,
                        objectNameForBackend,
                        appState.selectedObject.object_type,
                        appState.selectedObject.definition
                    );
                    break;

                case 'tree':
                    vscode.postMessage({
                        command: 'getDependencyTree',
                        database,
                        objectName: objectNameForBackend,
                        maxDepth: 3
                    });
                    break;

                case 'graph':
                    // NEW: Load dependency graph
                    vscode.postMessage({
                        command: 'getObjectDetails',
                        database,
                        objectName: objectNameForBackend,
                        objectType: appState.selectedObject.object_type
                    });
                    break;
            }
        }
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = DetailsTabManager;
}
