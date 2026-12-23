import globals from "globals";

export default [{
    ignores: ["dist/**", "webview/codicons/**", ".vscode-test/**", "database/generated/**", ".worktrees/**"],
}, {
    // The extension host: CommonJS (require / module.exports), Node runtime.
    files: ["**/*.js"],
    languageOptions: {
        globals: {
            ...globals.commonjs,
            ...globals.node,
            ...globals.mocha,
        },

        ecmaVersion: 2022,
        sourceType: "commonjs",
    },

    rules: {
        "no-const-assign": "error",
        "no-this-before-super": "error",
        "no-undef": "error",
        "no-unreachable": "error",
        "no-unused-vars": "error",
        "constructor-super": "error",
        "valid-typeof": "error",
    },
}, {
    // The test files are indented with tabs (AGENTS.md).
    files: ["test/**/*.js"],
    rules: {
        indent: ["error", "tab", { SwitchCase: 1 }],
    },
},
{
    // The e2e suites run callbacks inside the browser page (window, document...).
    files: ["test/e2e/**/*.js", "test/tools/auditLayout.js", "test/tools/shotTablesPanel.js"],
    languageOptions: {
        sourceType: "commonjs",
        globals: { ...globals.node, ...globals.mocha, ...globals.browser, appState: "readonly", DependencyVisualizer: "readonly" },
    },
},

{
    // Browser side: classic <script> tags sharing one global scope, plus the
    // VS Code webview API.
    files: ["webview/**/*.js"],
    languageOptions: {
        sourceType: "script",
        globals: {
            ...globals.browser,
            acquireVsCodeApi: "readonly",
            // Declared in one <script> file, used by the others (and vendor libs).
            vscode: "readonly",
            appState: "readonly",
            BUILTIN_SNIPPETS: "readonly",
            FileTree: "readonly",
            OpenTabsMenu: "readonly",
            KeyboardShortcuts: "readonly",
            ObjectDrag: "readonly",
            SqlAutocomplete: "readonly",
            SqlContext: "readonly",
            SqlMatcher: "readonly",
            QueryManager: "readonly",
            TabManager: "readonly",
            SnippetManager: "readonly",
            QueryFileManager: "readonly",
            InstanceTree: "readonly",
            INSTANCE_SERVER_FOLDERS: "readonly",
            INSTANCE_DATABASE_FOLDERS: "readonly",
            INSTANCE_DATABASE_TASKS: "readonly",
            INSTANCE_DATABASE_REPORTS: "readonly",
            INSTANCE_SERVER_REPORTS: "readonly",
            INSTANCE_SCRIPTS: "readonly",
            INSTANCE_TEMPLATES: "readonly",
            INSTANCE_OBJECT_WORDS: "readonly",
            SIDE_PANEL_TABS: "readonly",
            CompareManager: "readonly",
            ManagementManager: "readonly",
            ActivityMonitor: "readonly",
            ServerFileDialog: "readonly",
            MANAGEMENT_ACTIONS: "readonly",
            MANAGEMENT_CURRENT: "readonly",
            MANAGEMENT_SERVER_LISTS: "readonly",
            linksOfRow: "readonly",
            overviewHtml: "readonly",
            overviewHover: "readonly",
            overviewLeave: "readonly",
            managementBadge: "readonly",
            OBJECT_LINKS: "readonly",
            MANAGEMENT_GROUPS: "readonly",
            MANAGEMENT_CATEGORIES: "readonly",
            escapeHtml: "readonly",
            AgentManager: "readonly",
            DataBrowserManager: "readonly",
            TableDesigner: "readonly",
            SCHEDULE_DAYS: "readonly",
            nextRuns: "readonly",
            describeFrequency: "readonly",
            scheduleFromForm: "readonly",
            scheduleText: "readonly",
            scheduleDay: "readonly",
            timelineHtml: "readonly",
            timelineHover: "readonly",
            timelineLeave: "readonly",
            AgentJobEditor: "readonly",
            AGENT_JOB_FORMS: "readonly",
            AGENT_GROUPS: "readonly",
            AGENT_CATEGORIES: "readonly",
            RecentChanges: "readonly",
            DataCompareManager: "readonly",
            LineDiff: "readonly",
            FootprintManager: "readonly",
            SchemaLayout: "readonly",
            IndexStatsView: "readonly",
            TempTableScript: "readonly",
            QueryPlanAnalyzer: "readonly",
            PlanCompare: "readonly",
            SchemaSourceManager: "readonly",
            ConnectionStatus: "readonly",
            swIcon: "readonly",
            swObjectIcon: "readonly",
            SidebarConnections: "readonly",
            CommentsManager: "readonly",
            CodeViewManager: "readonly",
            ObjectsTabManager: "readonly",
            QueryResultsMethods: "readonly",
            QueryFormattingMethods: "readonly",
            QuerySnippetsMethods: "readonly",
            ExplorerManager: "readonly",
            ExplorerObjectListMethods: "readonly",
            ExplorerDetailsMethods: "readonly",
            FilterManager: "readonly",
            DependencyVisualizer: "readonly",
            DatabaseSelectorManager: "readonly",
            DetailsTabManager: "readonly",
            IndexingModalManager: "readonly",
            Viz: "readonly",
            QP: "readonly",
        },
    },

    rules: {
        // Top-level classes/consts are the shared API of the other scripts.
        "no-unused-vars": ["error", { vars: "local" }],
    },
}, {
    // CodeMirror bundle entry point (ES modules, built by webpack).
    files: ["webview-build/**/*.js"],
    languageOptions: {
        sourceType: "module",
        globals: { ...globals.browser },
    },
}];
