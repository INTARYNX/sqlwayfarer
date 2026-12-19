# SQL Wayfarer — developer quickstart

The full working notes (conventions, local SQL Server gotchas, live tests, tools) are in
[AGENTS.md](AGENTS.md). This page is the short version.

## What's in the folder

* `package.json` — the extension manifest: commands, settings, contributions, dependencies.
* `extension.js` — the extension entry point: registers the panels, sidebar provider and
  the `Clear Local Cache` command.
* `panels/` — host-side orchestration, webview panel providers and message handlers.
* `database/` — SQL Server access and analysis (index, dependency, lineage, footprint,
  management/agent reports, migration, compare, data browser).
* `storage/` — saved connections; passwords live in VS Code's `SecretStorage`.
* `webview/` — browser-side plain `<script>` files for the Query, Explorer, Compare,
  Management, Agent and Data Browser tabs, plus the sidebar page.
* `webview-build/` — CodeMirror 6 sources, bundled by webpack into
  `dist/webview/sqlEditor.js` (the only bundled part of the webview).
* `test/` — mocha tests; `test/e2e/` — Playwright tests against the real pages;
  `test/tools/` — standalone tools (legacy database generator, reports audit…).
* `helper/SqlWayfarerSspi.cs` — C# helper for Windows integrated authentication; compiled to
  `helper/SqlWayfarerSspi.exe` with its SHA-256 manifest.

## Get up and running

1. Install dependencies: `npm ci`.
2. Build once: `npm run build` (webpack → `dist/extension.js` and `dist/webview/sqlEditor.js`).
3. On Windows, build the authentication helper once: `npm run build:helper`
   (creates `helper/SqlWayfarerSspi.exe` and `helper/SqlWayfarerSspi.exe.sha256`).
4. Press `F5` to launch the Extension Host on `dist/extension.js`; the build runs as a
   `preLaunchTask`. The `.vscode/launch.json` and `.vscode/tasks.json` files are tracked so
   this works from a fresh clone.
5. Click the SQL Wayfarer compass in the Activity Bar, or run **SQL Wayfarer: Open SQL
   Wayfarer** / **SQL Wayfarer: Open a Saved Connection** from the Command Palette.

## Make changes

* Edit the sources, then rebuild (`npm run build`) or use the watch task; relaunch the
  Extension Host from the debug toolbar or reload the VS Code window.
* Host code changes require a rebuild of `dist/extension.js`; `webview/` scripts are loaded
  directly as files by the extension (except the CodeMirror bundle in `webview-build/`).
* Comments are in English, source files use 4-space indentation and test files use tabs.

## Run tests

* `npm run lint` — ESLint over the repository.
* `npm run test:unit` — mocha tests without VS Code (the tests that need the `vscode`
  module are skipped);
* `npm test` — the full suite inside a real VS Code (downloads VS Code 1.100.0 on first run);
* `npm run build` then `npm run test:e2e` — real webview pages in headless Chromium with
  Playwright (`npx playwright install chromium` once);
* live SQL Server tests are opt-in through `SQLWAYFARER_TEST_SQL`; see AGENTS.md for the
  connection JSON and the temporary SQL login needed on Windows.

## Learn more

* [AGENTS.md](AGENTS.md) — repository conventions, build/test commands, local SQL Server
  notes and live-test setup.
* [README.md](README.md) — what the extension does, for users.
* [CHANGELOG.md](CHANGELOG.md) — release history.
