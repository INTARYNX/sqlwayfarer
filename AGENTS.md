# AGENTS.md

Working notes for AI agents (and humans) working on this repository.

## What this is

**SQL Wayfarer** — a VS Code extension for SQL Server and Azure SQL: a schema
Explorer, an object inspector (structure, dependency tree, dependency graph,
code, comments), a query editor with execution plans, a data dictionary
exporter, and a write-footprint tracer.

- Extension host code: `extension.js`, `panels/`, `database/`, `storage/`
- Webview (browser side): `webview/` — plain `<script>` tags, **no bundler**
  except CodeMirror (`webview-build/`, bundled by webpack into `dist/webview/`)
- Tests: `test/*.test.js` (mocha TDD style: `suite()` / `test()`), run by
  `@vscode/test-cli` (`vscode-test`), which launches a real VS Code

## Commands

```bash
npm run build      # webpack -> dist/extension.js (+ dist/webview/sqlEditor.js)
npm run lint       # eslint
npm test           # vscode-test (downloads VS Code on first run)
npm run package    # build + vsce package -> .vsix
```

`npm run test:unit` runs the same tests without VS Code (the six that need the
`vscode` module are skipped). `npm run test:e2e` renders the real pages
(`webview/index.html`, `sidebar.html`) in headless Chromium through Playwright
(`test/e2e/`; run `npm run build` first, and `npx playwright install chromium`
once); it skips itself when Playwright is missing.

What the suites guard, beyond the unit tests of each module:

- `test/autocompleteFuzz.test.js`: every caret position of a varied SQL corpus,
  with every setting - no exception, every suggestion insertable, performance.
- `test/indexNeverAuto.test.js`: the dependency index is only built from the
  explicit "Build index" / Force reindex actions (static guard on the call sites).
- `test/webviewProtocol.test.js`: every message has a handler on the other side;
  every page placeholder is filled in by its provider.

`npm test` needs a desktop session (it opens an Electron window). It works
here, but it takes ~1 min on the first run (VS Code download).

## Conventions

- **Comments in English**, in every file.
- Source files: 4-space indentation. **Test files: tab indentation.**
- The webview files share one global scope (classic `<script>` tags), so a
  class declared in `webview/foo.js` is reachable from `webview/main.js`
  without an import. A file that also has to be unit-tested adds the
  `if (typeof module !== 'undefined' && module.exports)` guard at the bottom
  (see `webview/sqlAutocomplete.js`).
- The `CHANGELOG.md` entry and the version bump (`package.json` +
  `version.json`) belong to a **separate "Release X.Y.Z" commit**, not to the
  feature commit.
- **Small commits.** One subject per commit, and a commit that touches ten
  files for ten unrelated reasons is ten commits.
- `database/IndexServices.js` caches one index **per database** under
  `<globalStorageUri>/indexes/<server>/<database>.json` in the extension (VS Code
  removes that folder when the extension is uninstalled); standalone tools and
  tests fall back to `~/.vscode/sqlwayfarer/indexes/<server>/<database>.json`,
  and old files there are migrated on first use. The `<server>` segment is the
  server string of the *connection* (e.g. `localhost`), not `@@SERVERNAME`.
  An account without `VIEW DEFINITION` on the database has a file of its own
  (`<database>~<hash of the login>.json`), so that what it does not see is never
  taken out of the index of the others (`_accountScope`).
  `sqlwayfarer.index.persist` set to `false` keeps the index in memory only.
  Bump `INDEX_FORMAT_VERSION` only when the shape of an index entry changes —
  it invalidates every cached index on every user's machine.
- `.vscode/launch.json` and `.vscode/tasks.json` are **tracked** (the rest of
  `.vscode/` is ignored, so each developer's personal settings stay private).
  They are the only way to run the extension from the sources: F5 starts an
  Extension Host on `dist/extension.js`, which is built, not in git. A
  `git clean -xdf` wipes everything *ignored* — a local-only launch.json
  disappeared that way once, and F5 then silently did nothing. The build runs
  as a `preLaunchTask`, so a missing `dist/` is never a blocker.

## Local environment

**A local SQL Server is installed and running** — use it to check behaviour
against a real server instead of guessing. The instance, the account and the
databases of this workstation are written down in `AGENTS.local.md`, which is
ignored by git and never published.

```bash
sqlcmd -S localhost -E -q "SELECT @@SERVERNAME, SUSER_SNAME()"   # Windows auth
```

The databases of a Microsoft sample (`AdventureWorks`) are enough to try most
of the extension.

Two gotchas:

- **Node's `mssql` driver cannot use Windows authentication.** It speaks
  NTLM with an explicit password, not the OS token (`sqlcmd -E` works because
  it uses SSPI). To drive the server from Node, create a temporary SQL login
  (`CREATE LOGIN ... WITH PASSWORD=...`) and drop it afterwards. The
  extension's own saved connections carry a password in the VS Code secret
  storage, which cannot be read from outside VS Code. (The extension itself
  gets integrated authentication from `helper/SqlWayfarerSspi.exe`, see
  `database/SspiPool.js`; run `npm run build:helper` once before F5.)
- **Scratch databases are fine.** Creating a database to test a scenario is
  expected in a local instance; drop it when done (`ALTER DATABASE ... SET
  SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ...`).

### Live tests

A test that needs a real server is **opt-in**: it reads the JSON connection
of the server from the `SQLWAYFARER_TEST_SQL` environment variable and skips
itself when the variable is absent, so `npm test` stays green everywhere.

```bash
# PowerShell
$env:SQLWAYFARER_TEST_SQL = '{"server":"localhost","user":"me","password":"...","database":"master","options":{"trustServerCertificate":true,"encrypt":false}}'
npm test
```

A SQL login is required (see the `mssql` gotcha above). The live suite
creates its own scratch database and drops it in its teardown.

`test/liveManagement.test.js` and `test/liveAgent.test.js` drive every action
of the two tabs: the form is filled in like the page does (`test/support/liveTabs.js`),
the script is really run on objects of their own (`WayfarerMgmt*`,
`WayfarerLive*`), and an action nobody drives fails the suite. The CI runs them
on SQL Server 2017, 2019, 2022 and 2025. What depends on the version or the
edition is written in the catalogue (`minVersion`, `maxVersion`, `editions`,
`notOnAzureSql`, on an action or on one value of a list) and the tab greys it
out or leaves it out: see `unavailableOn` in `webview/managementManager.js`.

The actions of the Management tab live in two places. The first ones are in
`database/managementScripts.js` / `managementReports.js`. The others are in
`database/management/`, one module per subject (scripts, reports, and the lists
their fields offer), described to the page by `webview/managementActions.js`.
A new action goes there: one entry on each side, and one drive in the live suite
of its module (`test/liveManagement<Subject>.test.js`, each on a database of its
own, so they run at the same time). In these suites `tab.run` really runs the
script, and `tab.check` only has it parsed: use `check` for what would change
the server itself (memory, startup, TDE...).

What a form starts from is `action.current`: the fields that name the object
(`MANAGEMENT_CURRENT` in `webview/managementActions.js`, `AGENT_CURRENT` in
`webview/agentCatalog.js`; `'x?'` is optional). The page then asks for the
option kind `current:<actionId>`, read by `database/management/current.js` or
`database/agentCurrent.js`. An action that changes an existing object needs
both, and a drive in the live suite: `tab.writeBack` reads the settings and runs
the script with them, `tab.current` only reads.

The paths of these forms are those of the **server**: Browse goes through
`webview/serverFileDialog.js` (one `managementListFiles` message per folder, read
by `database/serverFiles.js`), not the dialog of VS Code, which only sees the
computer VS Code runs on.

A few screens are more than a form and a table: `action.editor` opens one of its
own (`webview/agentJobEditor.js`, whose script is `database/agentJobEditor.js`),
`action.preview` draws under the form while it is typed (the next dates of a
schedule, `webview/agentSchedule.js`), and `layoutHtml` draws above the tables of a
report (`webview/agentTimeline.js`).

### The instance panel, the bridge from SSMS

`webview/instanceTree.js` is the tree of the side panel, and `webview/instanceNodes.js`
the names, the order and the menus it borrows from the Object Explorer of SSMS. The
wording is SSMS's on purpose; the destination is ours: a "door" (a row with no
children) opens a report or a form of the Management or Agent tab. A new
server-level feature gets a door there, not a second screen. What is listed in the tree itself
(databases, objects, and under them `database/instanceParts.js`) is only read when
it is opened. A new query on a given database always goes through
`QueryFileManager.newQueryOn`.

Under a table, the menus of Columns, Keys, Constraints, Triggers, Indexes, Statistics and of
what they hold are `PART_LINKS` in `webview/managementLinks.js`; what they depend on (disabled,
columnstore...) comes with the items of `database/instanceParts.js`.
`test/liveInstanceParts.test.js` runs every entry on a real server: a new one is driven at once.

The filter box never replaces the tree: `InstanceTree.rows` gets a `search` and keeps
the rows that match and what holds them. What is open meanwhile is kept apart
(`search.closed`), so that emptying the box gives the tree back. The filter of a folder
(`webview/instanceFilter.js`, the "Filter Settings" of SSMS) applies to both, and a
filtered folder always says how many it hides.

The lists under the Query and Explorer tabs are one component,
`webview/openTabsMenu.js`: a change made for one is made for both.

### The side panel: registered servers and snippets

`webview/sidebar.html`, in the activity bar, is the Registered Servers and the Code Snippets
Manager of SSMS, with their words. Both tabs are one tree, `webview/sidebarTree.js`
(selection, keyboard, menus, rename in place, drag and drop): a tab gives it rows, from a
pure function (`registeredServerRows`, `snippetRows`), and what they do. A change of the
tree is made for both.

- A group is a path (`Production/Europe`, `webview/groupPaths.js`, used by the page and the
  extension); a `/` typed inside a name becomes `∕`. The groups are kept apart from the
  connections, so an empty one stays.
- A Central Management Server is a saved connection marked `isCms`. Its tree is read when it
  is opened and changed through the procedures of msdb (`database/cmsAdmin.js`); its servers
  are opened through a registration on this computer, made the first time.
- No password is ever read from or written to a file (`connectionCsv.js`, `regsrvrImport.js`,
  `regsrvrExport.js`). In a path of a `.regsrvr`, SSMS writes `_` as `__` and `/` as `_/`:
  `test/fixtures/ssms20-export.regsrvr` was written by the library of SSMS 20.

### The keyboard shortcuts

The page handles no shortcut itself (only keys inside a widget: arrows, Enter, Escape).
VS Code gets every key, finds the command in `contributes.keybindings` (or in what the
user made of it), and `panels/KeyboardController.js` sends it to the page that has the
focus (`runShortcut`), where `webview/keyboardShortcuts.js` carries it out. A
`keydown` listener added for a shortcut would run it twice, and the user could not
change its key. A new shortcut is: a command, a keybinding and a palette entry in
`package.json`, an action and a line of the help in `keyboardShortcuts.js`
(`test/keyboardShortcuts.test.js` checks that they agree). Every `when` starts with
`sqlwayfarer.focus`, so that nothing is taken from VS Code elsewhere; the keys of SSMS
add the test of the profile. A tooltip never spells a key: it goes in `SHORTCUT_TITLES`,
which shows the one in use.

### The table designer

`webview/tableDesigner.js` holds a draft and sends the whole of it
(`designerPayload`) at every change; `database/tableDesigner.js` compares it with
the table and writes the script. The script is one transaction in one batch, so:

- what stands in the way of a column (indexes, keys, foreign keys that point to the
  table, checks, defaults, statistics, computed columns) is dropped, and made again
  **as it was**: a new attribute of one of them has to be read by
  `DataBrowserHandlers._readTableDesign`, or it is lost;
- an expression that names a column the script adds or renames goes through
  `sp_executesql` (`late`), because the batch is bound before it runs.

A view or a function bound to the column (`WITH SCHEMABINDING`) is not dropped: an `ALTER` takes its
binding away and gives it back (`database/boundModules.js`), so its permissions, descriptions and
triggers stay; only the indexes and the statistics of a view are made again.

`test/liveTableDesigner.test.js` runs the scripts, random edits included, and reads
the table again: sent back untouched, it must give "no changes".

### DACPAC and BACPAC files

`database/sqlPackage.js` runs the `SqlPackage` of the computer (never shipped: its license is
not MIT), for `panels/handlers/DacpacHandlers.js` and the DACPAC view of the Compare tab
(`webview/dacpacManager.js`). The arguments go through a private file, never the command line,
which every program can read. In that file `\"` writes a quote *and* closes the quoted text:
that was found by trying, not in a documentation. An existing database is never changed: the
script goes to the editor in SQLCMD mode, which it needs to stop at its first error.

`test/liveDacpac.test.js` drives the real tool: it needs `SQLWAYFARER_TEST_SQLPACKAGE` (its
path) besides `SQLWAYFARER_TEST_SQL`, and is skipped without, so in the CI too.

### The diagram of a plan

`webview/planDiagram.js` draws the ShowPlan XML itself, with the classes, the style sheet
and the icons of `html-query-plan`, whose script needed XSLT (gone from Chromium).
`test/e2e/planDiagram.e2e.js` compares every box and tooltip of real plans with
`test/fixtures/planDiagrams.json`; `UPDATE_PLAN_DIAGRAMS=1` writes it again.

### The Proof tab of the footprint

`database/ExecutionProof.js` really runs a call, in a transaction that is rolled back, with
`SET STATISTICS XML ON` on its own connection: the server sends the plan of every nested
statement (procedures, triggers, dynamic SQL, cascades), which `database/planEvidence.js`
reads. No Extended Events: the event of the actual plans slowed the whole server eight times
(measured), even filtered on one session, and needs a permission. What has no plan:

- `TRUNCATE`: seen through its `Sch-M` lock, read before the rollback;
- the inside of a scalar function that is not inlined: said (`opaque`), never guessed.

Before SQL Server 2022 a plan does not name its module: `ExecutionProof.locator` finds it from the
text of the statement (`test/liveExecutionProof.test.js` runs both ways on any version).

Code can end our transaction and keep changes: a marker row in a temporary table tells
(`kept`), and the connection is thrown away after each run. What a rollback does not undo is
searched in the code before the run (`cautions`) and shown in the confirmation, which is
asked every time. `webview/footprintProof.js` adds up the runs of an object and compares them
with the footprint. `test/e2e/fixtures/proof.json` holds two real answers.

### What cannot be seen is said

The server often answers less instead of failing, and an empty list then reads as "nothing":

- an account without `VIEW DEFINITION` is not shown the objects it has no right on, and without
  `VIEW SERVER STATE` only sees its own session. `database/permissionErrors.js` says which permission
  is missing, in an error (`explainPermission`) or under a report (`leftOut`), and the Explorer has a
  notice. `test/liveLowRights.test.js` runs every report as a `db_datareader`;
- an encrypted module has no code to parse: its entry in the index is `unreadable`, its writes come
  from `is_updated` of the server, and the footprint names it. A `TRUNCATE` or dynamic SQL inside is
  not known;
- a module that uses a synonym names the synonym only: `database/synonyms.js`, both ways.

A query about permissions never does a `USE` on the pool: the connection would stay in the database
and keep it from being restored.

### What the code does not say

The footprint also follows what the server does by itself. Each cause is a flag of `viaTriggerFrom`:

- `cascade`, `history`, `check` (`database/tableEffects.js`): foreign keys, SYSTEM_VERSIONING, the functions
  of a constraint or of a security policy;
- `queue` (`database/serviceBroker.js`): a message sent starts the procedure of the queue, later;
- `ddl` (`database/ddlTriggers.js`): the triggers ON DATABASE. They are in no schema and not in the index;
  the same module writes the "Fires ..." notes at the top of the scripts of the designer.

`database/graphSyntax.js` rewrites MATCH and `$node_id`, at the same length, for a grammar that does not know them.
An index older than `LAST_ANALYSIS_VERSION` stays usable: its modules are only offered for an update.

In the designer, an `ADD ... PREDICATE` goes through `sp_executesql`: the server compares it with the policy as it
was when the batch was compiled. The server carries most changes of a table to its history; SYSTEM_VERSIONING is
only turned off for what it refuses (the key, mostly). `test/liveHardCases.test.js` runs all of this.

### The Recorder tab

`database/Recorder.js` creates an event session for one recording, always filtered, and drops it at
the end, when the tab is closed and when VS Code closes (`deactivate`). What a crash leaves is offered
for removal in the tab. What was measured, and must stay so:

- the server cuts the XML of a ring buffer at 4 MB without a word: the buffer is small (700 KB) and
  read again at once while a lot comes in. `event_sequence` tells what is new, and what was lost;
- never the event of the plans (see above). The statements are an option;
- the statements go to a session of their own: thousands of them would push the errors of the calls out of the
  buffer. Each session counts its own events (`lost(0)` the calls, `lost(1)` the statements);
- a procedure that fails half way ends as "OK": its errors are events of their own, given to the
  call of the same session that ends next (`CallReader`). A statement that fails has no end.

`database/callText.js` finds the query again in what a driver sends (`sp_executesql`, `sp_prepexec`,
`sp_execute` and its handle) and the key its other calls share. `webview/recorderTable.js` only draws
the rows on screen. `test/liveRecorder.test.js` runs its application in another process, because the
recorder leaves out what comes from its own.

### Business domains (experimental)

Off unless `sqlwayfarer.experimental.domains` is on. A domain is a JSON file
(`database/businessDomain.js`: format, reading, check against the database) that
says what is known of a subject: tables, links, rules with their proof, queries.
`webview/domainHints.js` finds in a query what the rules are `about`, and `on` says
which action makes them matter; when the table of a column is not certain, nothing is
underlined. `webview/domainManager.js` is the tooltip and the Domains tab. Domains are
about code and metadata: no row of a user table is ever read, and a query of a domain is
only described by the server. With `schemaOnly` it is a small schema: tables and links alone,
each deduced link with the code that proves it. `examples/` ships with the extension.

Claude Code writes them through `claude/bridge.js`, an MCP server on stdio that it starts
with the Node of VS Code (a local HTTP port is out of reach behind a company proxy:
tried). The bridge is copied to the storage folder, so it is one file without
dependency, and passes each call through a local pipe to `panels/ClaudeLink.js`, which
decides: a database the user allowed, minus the objects they hid. `database/claudeReader.js`
only queries the catalog; `test/liveClaude.test.js` checks that no row comes out. A new
tool is an entry of `TOOLS` in the bridge and a case in `ClaudeLink._call`.

### A database of the size of a real legacy one

`test/tools/generateLegacyDatabase.js` creates `WayfarerLegacy` on a scratch
server (700 tables, ~1600 procedures, 200 views, 150 triggers, 180 functions;
deterministic) and `test/tools/measureLegacyDatabase.js` times the index build,
the Explorer, the autocompletion and the update of the index after one
procedure changed. Both read the connection from `SQLWAYFARER_TEST_SQL`. They
are tools, not tests: `npm test` does not run them.

### The README and its pictures

Nothing in `README.md` between `<!-- auto:name -->` and `<!-- /auto -->` is written by
hand: `npm run readme` (`scripts/readme/facts.js`) fills it in from the catalogues,
`package.json`, the shortcuts and the CI matrix, and `test/readme.test.js` fails when it
is out of date. A report or a shortcut added means running it again.

`npm run readme:images` takes the pictures again (about a minute; add names to take only
those: `npm run readme:images -- plan query`). It needs `npm run build` before, a local
SQL Server, `sqlcmd` and `ffmpeg`. It opens a real VS Code with a profile of its own, on
two scratch databases (`WayfarerShop*`, `scripts/readme/demo.sql`) and a login that sees
no other database; all of it is dropped at the end. The name of the machine and of the
account are replaced on the screen, and a picture that would still show one is refused.
A new picture is an entry of `scripts/readme/scenes.js` and its mark in the README.

`npm run readme:images -- banner` draws `images/banner.png` alone, on a canvas
(`scripts/readme/banner.js`), without a server: its graph is read from `demo.sql`.

### Reference data for cross-database work

`AdventureWorks` is a good cross-database target: a view created in another
database can select from `AdventureWorks.Person.Person`, which is exactly the
scenario the Explorer has to resolve (the DMV then reports the dependency as
`AdventureWorks.Person.Person`).
