# Change Log

All notable changes to the SQL Wayfarer extension are documented in this file.

The format is based on [Keep a Changelog](http://keepachangelog.com/).

## [0.99.44] - 2026-12-25

Tried in depth on an old application: 383 tables, 1,000 modules, compatibility level 100.

### Added

- **A setting for the time a query may take** (`sqlwayfarer.query.timeout`). A query is no longer stopped after 300 seconds.
- **The index can be built in the background.** Only the Explorer waits for it.
- **The SQL Wayfarer tab comes back after VS Code reloads its window**, and connects again.
- **A database created, restored or dropped meanwhile** is seen in the selector.

### Changed

- **A production connection always has its own tab**, and a change made at once says PRODUCTION in its confirmation.
- **The schema of a footprint starts with its tables.** Tick Functions to draw the functions too.
- **An account that does not see the whole database has an index of its own.** It no longer replaces the one of the others.
- **Passwords are left out of the query history and of what Claude reads**, whatever their column is called.

### Fixed

- **Compare, schema:** a type change that cuts or rounds values is marked destructive, a sequence keeps its counter, a renamed object keeps its name, and the script runs in one transaction and gives back what stood in the way of a change.
- **Compare, data:** every difference is seen, and the script writes the exact values.
- **The editor and the files:** Ctrl+Z and Ctrl+Y undo what the editor did. Drafts of two windows no longer erase each other. A Windows-1252 file keeps its accents, and a file changed by another program is not replaced without asking.
- **The Data tab** keeps the line breaks and the decimals of a cell, and only writes over what was read. A CSV with decimal commas and dates such as 31.12.2026 can be imported.
- **Results** are shown, copied and exported with the values the server has.
- **Connections** keep the language of their login, never wait for a lock without end, and say why they failed. A transaction lost with its connection is said.
- **The Explorer works at the compatibility level 100**, and the index follows the code of an old application: hints without `WITH`, updates through a function, `EXEC` without a schema.
- **Generated scripts run:** INSERT, EXECUTE, ALTER with the SET options of the module, and a CREATE TABLE that loses nothing.
- **The table designer** says what a change loses, and renames computed, ROWGUIDCOL and XML-indexed key columns.
- **Restore plans** use every file of a backup, and never mix two branches of a database.
- **The next run of a weekly or monthly schedule** whose window goes past midnight is the one the Agent plans.
- **Recorder:** the statements no longer push out the errors of the calls.
- **Every theme can be read**, High Contrast included, and a small window keeps its tabs and its results.

## [0.99.43] - 2026-12-24

### Added

- **DACPAC and BACPAC files.** The Compare tab extracts, exports, imports and compares them, with the SqlPackage installed on your computer. An existing database is never changed: you get a script to read and run.
- **The Proof tab of the Table footprint.** It really runs a call, in a transaction that is rolled back, and shows which tables were touched, next to what the code said. What a rollback does not undo is shown before you confirm.
- **The Recorder tab.** It records what an application sends to the server, with a filtered session, and puts the calls together, in order. A call opens in a query or in the Proof tab.
- **The Table footprint and "Referenced by" follow what the code does not say:** synonyms, Service Broker queues, foreign key cascades, history tables, the functions of constraints and security policies, sequences, and the triggers of the database (`ON DATABASE`).
- **The table designer says which triggers of the database its script fires**, and what they write.
- **What your account is not allowed to see is said.** Without `VIEW DEFINITION` or `VIEW SERVER STATE`, SQL Server often answers less instead of failing: the Explorer, the reports and the errors now name the missing permission.

### Changed

- **A write in one branch of an `IF`, or in a loop, is marked as not happening on every run**, through the procedures called there too.
- **Dynamic SQL built from constants is read.** When it depends on a parameter or on data, the footprint names the procedure.
- **An index built by an earlier version still works.** Update it to get the new analysis.

### Fixed

- **The table designer keeps what is bound to a column that changes:** views and functions with `SCHEMABINDING`, security policies, XML indexes, the history of a temporal table, the permissions on a computed column, and types of another schema. What SQL Server cannot do is refused with the reason, before the script.
- **Writes through a common table expression, a `PIVOT`, a `SWITCH`, a `BULK INSERT`, an XML `modify()` or a graph `MATCH`** are given to the right table.

## [0.99.42] - 2026-12-24

### Added

- **The side panel is laid out like the Registered Servers and the Code Snippets Manager of SSMS.**
  - Servers and snippets are two trees, with groups inside groups, right-click menus, renaming in place, and drag and drop.
  - A Central Management Server is opened in the tree. Its groups and servers can be added, renamed, moved and deleted, if your account may change them.
  - Servers are imported from a CSV file, and exported to CSV or to a file that SSMS imports. No password is read from a file or written to one.
  - The code snippets of SSMS (`.snippet`) can be imported.
- **The folders under a table have the menus of SSMS.** Right-click Columns, Keys, Constraints, Triggers or Indexes, or one of the things they hold, to create, rename, rebuild, disable, compress or delete. The Management form opens already filled in, and writes a script that you run.
- **A Statistics folder** under tables and views, with the date of the last update.

### Changed

- **A new README**, with pictures of the extension, and a link to a comparison with SSMS and the MSSQL extension.

### Fixed

- **A columnstore index can be rebuilt** from the Management tab. The server refused the script.
- **One disabled index no longer makes the fragmentation report fail.**
- **A column whose name holds a comma** can be typed in the forms, between brackets.
- **The groups of a file exported by SSMS** keep their name when it holds a slash or an underscore.
- **The next dates of an Agent schedule** no longer include a run at the very end of its time window, which the Agent leaves out.

## [0.99.41] - 2026-12-23

### Added

- **Business domains, an experiment that is off by default** (`sqlwayfarer.experimental.domains`).
  - A domain is a file that says what is known of a subject: its tables, their links, the traps to avoid with the code that proves them, and ready-made queries. It can be exported and shared.
  - The Domains tab draws its map, and the query editor underlines what a domain warns about. An example on AdventureWorks is included.
  - Claude Code can write a domain, or a small schema of the tables you choose. It only reaches the databases you allow, minus the objects you hide, and reads their structure and their code, never the rows. What it reads is sent to Anthropic; until you connect it, nothing is sent.

### Changed

- **The diagram of a large execution plan opens faster.**

### Fixed

- **The diagram of an execution plan keeps working in the coming versions of VS Code.** It relied on XSLT, which Chromium is removing.

## [0.99.40] - 2026-12-23

### Changed

- **Table footprint stands beside the name of the object** in the Explorer, instead of being at the end of its actions.
- **The Call block leaves the Explorer.** The script to run a procedure or a function is still in the "..." menu.
- **The Query tab keeps one width**, whatever the name of the query, the tab on screen and the size of the window. In a narrow window the actions go to a second line.

### Fixed

- **"Cannot resolve the collation conflict" when opening an object** of a database whose collation is not the one of the server. The same error is fixed in a few reports and forms of the Management tab.

## [0.99.39] - 2026-12-23

### Added

- **The keyboard shortcuts of SSMS.** F5 or Ctrl+E runs, Ctrl+L and Ctrl+M give the plans, Ctrl+N opens a new query, Ctrl+R hides the results, Ctrl+K Ctrl+C comments, F8 goes to the Instance panel. They only apply while a SQL Wayfarer tab has the focus.
  - Any key can be changed in the Keyboard Shortcuts of VS Code. `sqlwayfarer.keyboard.profile` goes back to the keys of VS Code.
  - Alt+F1 runs `sp_help` on the selected object, and Ctrl+3 to Ctrl+0 run the queries you choose (`sqlwayfarer.keyboard.queryShortcuts`).
  - The keyboard icon under the results lists the keys in use.
- **A filter on each folder of the Instance panel** (name, schema, dates), like the Filter Settings of SSMS. A filtered folder says how many objects it hides.

### Changed

- **The filter box of the Instance panel keeps the tree and your place in it.** It shows what matches where it is, and emptying it gives the tree back as it was.
- **The Query tab stands out in the toolbar.** Compare, Management, Agent and Data are icons of the same kind beside it.
- **The Explorer tab is redesigned.**
  - The list shows twice as many objects, and the types are buttons with their counts.
  - The name of the object, its size and its actions stay in view on every tab.
  - The columns show the primary and foreign keys, and the objects named in the foreign keys, the dependencies and the tree are links.
  - The dependency tree folds.

### Fixed

- **Opening the Graph of a table no longer erases its columns in Structure.**

## [0.99.38] - 2026-12-23

### Added

- **The Instance panel is laid out like the Object Explorer of SSMS**: the server, its databases, Tables, Views, Programmability, Security, Always On, Management and SQL Server Agent. A table opens on its columns, keys, constraints, triggers and indexes, a procedure on its parameters.
- **New Query** is at the top of the panel, with the name of the database it opens on, and in every right click.
- **The right clicks of SSMS**: Select Top 1000 Rows, Edit Rows, Design, Modify, Execute Stored Procedure, Script Table as, Tasks, Reports, Properties. Logins, Jobs, Activity Monitor and the like open the matching report or form of the Management and Agent tabs.
- **`ALTER`, `DROP` and `DELETE` scripts** of an object, next to the others.

### Changed

- **The panel shows on the first opening, on the instance**, then comes back the way you left it. It also stays beside the Management and Agent tabs.
- **The lists under the Query and Explorer tabs** include the one on screen and show an extract of the text, the folder of the file or the type of the object. A long list has a filter, the keyboard and the middle click work in it, and one button closes what is unchanged.
- **A script made from the Instance panel opens on the database of its object**, without a `USE` line.
- **The name of the open query keeps its room in the toolbar**: under 1500 pixels, Management, Agent and Data are icons.

## [0.99.37] - 2026-12-23

### Added

- **From the problem to the fix.** The rows of the reports lead to the action that deals with them, already filled in. In the Explorer, a right click on an object offers its Management actions.
- **The Management tab opens on a dashboard of the server**: each figure leads to its report or to its fix.
- **A timeline of the Agent jobs**: what ran, what is running and what runs next.
- **A job editor**: the steps, the schedules and the properties of a job on one screen, and one script for all the changes.
- **Schedules are written with the days of the week**, and show their next dates as you fill in the form.
- **A new table designer.** The script is written beside the form as you edit; nothing is run.
  - Columns: computed columns, descriptions, collation, first value and step of an identity, sparse, data mask.
  - Keys and indexes: order and direction of the columns, `INCLUDE`, filter, clustered, unique constraints, columnstore, fill factor, compression. An index that exists is changed in place.
  - It also opens from the Explorer: right click on a table, or the "Design" button of its structure.

### Fixed

- **The table designer no longer reorders a primary key by itself.** A key of several columns took the order of the column list as soon as anything else changed. **Check the primary keys of the tables you changed with it.**
- **A column can change its type or its name when something depends on it**: defaults, checks, computed columns, statistics, filtered indexes and the foreign keys of other tables are dropped, then created again as they were. When it is not possible, the designer says why before you run anything.
- **A schedule without an end date keeps its daily end time** when it is changed.
- **Copying a job that does not start at its first step works.**
- **A database that never had a log backup** no longer shows a date for it, and the audits report reads databases of another collation.

## [0.99.36] - 2026-12-23

### Fixed

- **The table designer gives an index back exactly as it was.** Changing the type of an indexed column drops its indexes and creates them again: they came back without their `INCLUDE` columns, `DESC`, filter, compression, fill factor, filegroup or partitions. **If you ran such a script with an earlier version, check the indexes of that table.** The keys, the foreign keys that were disabled or not trusted, and the descriptions come back too.
- **Changing the type of a column no longer removes its data mask, its collation or `SPARSE`.** SQL Server drops what the statement does not repeat. **Check the masked columns whose type you changed with the designer.**
- **A longer `varchar`, `nvarchar` or `varbinary` leaves its indexes in place**: nothing is rebuilt.
- **"Wait statistics" is readable on SQL Server 2019 and later.** A background thread that only waits (`PVS_PREALLOCATE`) could take 99 % of the report. More waits are explained.
- **"Index fragmentation" shows the fragmentation**: the percentage and the pages are the first columns, and the indexes that are big enough for it to matter come first.
- **A job that never ran has no duration**, instead of 00:00:00.

## [0.99.35] - 2026-12-23

### Changed

- **Browse opens a real file explorer of the server**, in the page: the folders and files with their date and size, sorted by column and searched, a path that can be typed, and beside them the server's own folders, its drives and its last backups. Double-click or Enter opens, Backspace goes up. It replaces the list that went through one folder at a time.
- **It is also there to save**: the name of a new backup or database file is chosen in the folders of the server, no longer on your computer. "This computer..." still opens the dialog of your system.

## [0.99.34] - 2026-12-23

### Added

- **174 more actions in the Management tab: 300 in all**, 97 read-only reports, 202 scripts and the live monitor. As before, a script is written to a query tab, and nothing runs from the Management tab.
  - **High availability:** what a server still needs before Always On, its activation (PowerShell or Linux: no T-SQL can do it), and the whole setup in one script, each step with the replica it runs on; the endpoint, the creation of an availability group, its replicas, databases, listener and read-only routing, joining, failover, suspend and resume, the failover readiness, log shipping, and replication.
  - **Server:** memory and tempdb, Resource Governor, Extended Events, Database Mail, linked server options, trace flags.
  - **Database:** creation, filegroups, snapshots, change data capture, backups to a URL or S3, restore of damaged pages.
  - **Tables and views:** compression and its estimate, partitions, temporal tables, constraints, sequences.
  - **Procedures and indexes:** plan guides, signed modules, columnstore and filtered indexes, resumable operations, full-text.
  - **Security:** TDE, certificates, audits, row-level security, masking, and the transfer of logins with their SID and password. That last script holds the password hashes: keep it private.
  - **Maintenance:** log file fragmentation (VLF), stale statistics only, suspect pages, progress of the running operations, partial checks, heaps.
- **More options on the scripts that were there.** A backup can be split over several files, encrypted, copy-only and verified. A permission can be given on columns, a schema, the database or the server. Rebuilds can be online, resumable or on one partition, and `CHECKDB`, the shrinks, the logins and the users have their usual variants.

- **The forms start from the current settings.** Name a file, a login, an audit, an availability group, an Agent job or a server option, and the fields hold what the server has, marked "current". What you type is kept, until you choose another object.
- **Browse shows the disks of the server** when it looks for an existing file or a folder, not those of your computer. A restore also proposes the last backups. When the account may not list the disks, your own computer is still there.

### Fixed

- **Browse starts from the path that is typed**, and the end of a long path, the file name, stays in view.
- **A log backup no longer overwrites the previous one.** The script used `INIT`: run twice on the same file, it erased the first log backup and broke the restore chain. It is now added to the file, and the proposed name holds the date and time. If you kept a script written by an earlier version, replace `INIT` with `NOINIT`.
- **"Restore with file moves" moves every file of the backup**, not only the data and log files you name.
- **"Script CREATE DATABASE" keeps the filegroups and the options**, and "Attach" takes the secondary files.
- **Dropping the index of a primary key or a unique constraint** drops the constraint, instead of a script the server refused.
- **Dropping a user that owns a schema, or a role that has members**, works: the schemas go to `dbo` and the members are taken out first.

## [0.99.33] - 2026-12-23

### Added

- **The Management and Agent tabs know your server.** They say which version and edition they are connected to, and offer what it has: an action it cannot run is greyed out with the reason, and a list only holds the values it accepts - the compatibility levels up to its own, `ACCELERATED_DATABASE_RECOVERY` from SQL Server 2019, `OPTIMIZED_LOCKING` from 2025, the online rebuild where the edition allows it, the OLE DB providers that are installed. A backup asks for `COMPRESSION` only where the edition can write it, and the Agent tab says when an Express edition has no Agent.
- **The paths are filled in.** The backup, data and log folders of the server are read and proposed with a file name - `Demo_full.bak`, `Demo_copy.mdf` - and they follow the database and the target until you type your own. This works before SQL Server 2019 too, where the backup folder is only in the registry.
- **A report says when it was read.**

### Changed

- **Every action of the two tabs is run on SQL Server 2017, 2019, 2022 and 2025 before a release.** The form is filled in the way you would, and the script is really executed.
- **The reports stay up to date.** Coming back to the tab reads the report and the lists again, and a report of the database follows the database of the toolbar. The ones that take long are left to you.
- **"Use in MOVE restore" copies the backup file too**, with the logical names.

### Fixed

- **The auto refresh no longer stops by itself.** It stopped as soon as a script was written, or when a parameter was being typed. It reads at once when it is chosen, goes on after a failure, and keeps the rows on screen when a read fails.
- **The activity monitor survives a sample that fails.** It gives up after three in a row, or when a permission is missing.
- **A job created by the Agent tab runs.** The job, or the copy of a job, had no target server: SQL Server Agent never started it.
- **A job starts at the step you choose.** The script gave the number of the step where the server wants its name.
- **The job activity says which jobs are running.**
- **The script of a server option runs as it is.** The advanced options are shown first, and the names with parentheses, such as `max server memory (MB)`, are accepted.
- **`PAGE_VERIFY` proposes `TORN_PAGE_DETECTION`**, the name the server knows.
- **A file is added with a growth and a max size that go together**, and the script that removes a file runs in its database.
- **Attaching a database asks for its log file**, or rebuilds it: the script without one was refused.
- **A value does not go from one database option to the next.** `AUTO_SHRINK` could start at `ON` because the option before it was.
- **The encryption report works on SQL Server 2017.**

## [0.99.32] - 2026-12-18

### Added

- **A Management tab that reads the instance and writes the scripts you would have written.** The reports of an instance were scattered: a query here, a script there, a screenshot to remember. There is a tab for them now, in nine groups - server, high availability, database, table, view, procedure, index, security, maintenance - and 126 actions in all: 52 read-only reports, a live activity monitor and 73 scripts. A report is a query the tab runs and shows; a script is the T-SQL you asked for, written to a new query tab, where you read it before you run it. Nothing is ever run from the tab itself.
- **The reports of the Management tab can be sorted, filtered, copied and exported.** The grid of a report is a grid: the columns are sorted, the rows are filtered, a selection is copied, and the whole thing goes to a CSV.
- **An Agent tab for SQL Server Agent.** Jobs, steps, schedules, the activity monitor, the operators, the alerts, the proxies, the credentials, the error logs, the multi-server administration: 20 reports and 50 scripts, in the same shape as the Management tab.
- **A Data Browser that edits the rows without touching the table.** The rows of a table or a view are read, searched on the server, and edited; the changes are staged in the pane and the SQL is written for you - the `DELETE` without `WHERE`, the `UPDATE` that touches one row, the `INSERT` that takes the defaults of the columns. Nothing is written until you run the script yourself.
- **A table designer that writes SQL only.** A new table, or an existing one: columns, keys, indexes, foreign keys and CHECK constraints, with the script at the end. The dependencies of a column that changes are dropped before the change and created again after it, in a transaction.
- **A CSV or a TXT file imported into a table.** The columns of the file are mapped to the columns of the table, and the `INSERT` script is generated.
- **The restore planner: the chains a folder of backups allows.** Point it at a folder: it reads the headers of the files and tells you which chains they allow - full, then differential, then the log backups without a gap - and writes the `RESTORE` script of the chain you pick.
- **An opt-in SQLCMD mode in the Query tab.** `:setvar`, `$(var)`, `:r` to include a file of the script or of a workspace folder, and `:on error` to stop at the first batch that fails. Off by default, the directives go to the server untouched.
- **The result grid freezes and hides columns, counts what is selected and opens the cell.** The columns of a wide result are frozen on the left and the ones you do not need are hidden; a selection is added up (sum, average, count); the cell under the cursor opens in a little viewer.
- **Two execution plans compared side by side.** The plan of a query and the plan of another one, next to each other, with what changed between them.
- **The execution plans can be saved and opened.** A `.sqlplan` file is written to disk and read back, the way SSMS does it.
- **The diagrams export as SVG or PNG.** The dependency graph, the query graph and the schema, as a vector or as a picture.
- **The comparison knows the synonyms, the sequences and the user types.** They were compared as names only; they are compared as objects now, and a type that a column still uses is left out of the script with the columns that hold it.
- **The table designer writes the CHECK constraints.** They are read, they are kept, and they are created again with the table.
- **The query is formatted, the session is set up, and the connection can be a string.** The formatter is the one of SSMS (keyword case, tabs, lines between the queries); the session takes the isolation level and the statistics options; a connection can be written as a connection string instead of being filled field by field.
- **The whole database can be scripted.** Every schema, type, table, key, index, constraint, module, synonym and sequence, as re-entrant T-SQL.
- **The Management tab reads the data classification, the Database Mail, the full-text indexes, the availability groups and the log shipping.** With the script that goes with each of them.

### Fixed

- **The top bar no longer overlaps with wider fonts.** The bar was one line, but the actions of the right covered the tabs when the font of the system was wider than the one of Windows (the fonts of Linux): the tabs give way first, and the name of the query is cut with an ellipsis.
- **Each query tab has its own session.** The session of a tab was the session of the panel: two tabs shared the same transaction, and a `BEGIN TRAN` of one tab was committed by another.
- **Reconnecting no longer hangs while a query holds a connection.** The connection waited for the query that held it, and the wait had no end.
- **A restored history entry comes back on its database.** The history was restored in the database of the tab that was open, and not in the one it was run on.
- **The catalogue reads the type of a sequence.** The column did not exist: the sequences were never listed, and the report of the catalogue was empty.
- **The job history purge passes its date as a variable.** `EXEC` takes a constant or a variable, and the date was neither: the script failed on the spot.
- **The orphan users report compares the names in the collation of the database.** The server and the database can have different collations, and the comparison of the two failed on every user whose name was not in the collation of the server.
- **The create database script bounds the size of the files.** A size of more than 2 TB is not an `int`, and the server refused the script.
- **The classification writes the rank as an identifier.** `RANK = 'HIGH'` was a string, and the server wants the name itself.
- **A connection without a certificate policy takes the defaults of the form.** A connection string that said nothing about the certificate was read as if it said nothing about the encryption either: it now starts encrypted, with the certificate trusted, the way the form does.
- **The Azure hosts are validated, not trusted.** Their certificate is signed by a public authority, and the connection now checks it.
- **The SQLCMD mode follows the batch it stands in.** `:on error exit` written after the statements of a batch applied to the batch that follows, and to the one after that: it applies to the batch that begins after it, wherever it is written.
- **`:r` reads only the files of the script and of the workspace.** A script could pull in any file of the disk; it now reads the folder of the script that names it, and the folders of the workspace, and nothing else. A file of more than 5 MB is refused.
- **A plan file is measured before it is read.** A file of several gigabytes filled the memory of the extension host before the limit was checked; it is refused at 64 MB.
- **The target of a synonym is bracketed.** A name with a space or a reserved word was written as it was read, and the server refused it.
- **The designer drops and recreates what depends on a column that changes.** An index, a foreign key or a primary key that uses the column was in the way of the `ALTER COLUMN`, and the script stopped in the middle: they are dropped before the change and created again after it.
- **The data browser keeps the fraction a date and time type can hold.** A `datetime` with more than three decimals was refused by the server, and a `smalldatetime` kept a fraction it does not have.
- **The data browser neutralizes the name in the comment of the script.** A name may hold a line break, which ended the comment and turned the rest of the name into a statement.
- **The restore plan says when the chain of the logs breaks.** A full backup and no log backup that connects to it: the plan said nothing about the log backups that cannot be applied.
- **The PNG export scales itself to the size of the diagram.** The limit of the picture was never applied, and a big diagram came back empty; it is scaled to fit now, and a diagram too big to be drawn says so.
- **An export answer reaches the tab that asked for it.** Two tabs exporting at the same time: the answer of one was shown in the other, with its note.
- **A report answer of another database is dropped.** The answer of a report that ran before the database was changed was written on the screen, and served to the actions of the report.
- **The selection shows on the frozen columns.** The frozen columns have a background of their own, and it covered the selection.
- **The toolbar no longer covers the tabs.** The actions of the right were drawn over the tabs when the bar was full: the click on the Management tab went to an icon instead.

## [0.99.31] - 2026-12-16

### Added

- **The tables of the Schema tab are in three lists.** The panel on the left of the Schema tab listed every table of the database in one list, searched by name alone. It has three lists now: the tables the schema draws, where a click centers and zooms the graph on the table; the tables the code of the database uses most, ranked by the number of objects that reference them - a proposal only, they are never added to the schema on their own; and the other tables of the database. Every list is searched by table name or by column name, and the column that matched is named. The tables and their columns are read from the catalog of the database in one query, and the ranking is mined from the dependency index the Schema tab already reads.

### Fixed

- **The zoom lands on the table that was added.** A table added from the list was drawn, and the pane showed the whole graph again: the focus of the pane was handed to a plain array, and Cytoscape reads an array as "no element in particular" and fits everything. The focus is a collection now, and the pane goes straight to the table instead of showing the whole graph first. The same defect made the "Add adjacent tables (+1 level)" action of a table show the whole graph instead of the table that was acted on.
- **The panel says when it has nothing to show.** The Schema tab opened on an object the index does not know showed three empty tabs and a "Loading..." that never ended: the tabs are hidden now, and a message says why there is nothing to show. The tables panel of the Schema tab does the same when the database holds no table at all.
- **The popup leaves the left panel of the Query tab resizable.** The maximized popup started at the edge of the Files / Instance panel and covered its drag bar, which is 4px wide and sits right after the panel: the popup starts after the bar now, and the panel can be resized while the popup is open.
- **The icons of the tables panel say what the table is.** A table that is on the schema was marked with a target, which announces a sighting rather than a state; it is a check mark now, and the pinned one is the table of the query itself.
- **The legend of the Schema tab no longer announces a kind of table that no longer exists.** "Used together" was the signal of the tables other objects touch alongside the query's own: the Expand action follows the foreign keys only since, so no table was of that kind any more, and the legend kept it.

## [0.99.30] - 2026-12-14

### Fixed

- **Selecting an object no longer keeps the CPU busy.** The list of the objects that reference a table says what each of them does to it (SELECT, INSERT, UPDATE, DELETE), and that comes from the parse of their definitions. Every selection read and parsed all of them again on the parser threads: a click on a table referenced by hundreds of objects used up the processor for seconds, each time, as if the database were being indexed. The parse of an object is kept in memory now - per server, database and object - while the object is unchanged, so selecting the same table again costs nothing, and only the objects that changed are parsed again. The first selection of a session on such a table still parses them once.

## [0.99.29] - 2026-12-13

### Fixed

- **A schema named `constructor` or `__proto__` no longer breaks the Explorer, the autocompletion, the filters and the tables.** Those names are members of `Object.prototype`, and the webview kept its lists in plain objects: the objects of such a schema were not listed at all, the autocompletion threw as soon as the caret was typed after `constructor.`, and a script that opened with `USE [constructor];` took the autocompletion down. The lists are held in `Map` and in objects without a prototype now, and a name that looks like a JavaScript property is a name like any other.
- **The "Top 10" tables are no longer sent to the server with three parts.** A table whose name holds a dot was cut again on the dots, and the server received `schema.table.extra`. The schema and the name are bracketed separately now.
- **The dependency tree no longer stops at the first node whose name differs from the canonical key.** The names were resolved without taking the case into account, and a reference that carries no schema was resolved as a table of the base of the connection: the tree was cut short, and a reference the server could not bind was announced as a table that no longer exists. Only a reference named with its schema, that no object of the database carries, is a hole now.
- **The index of a database is no longer built by the build of another server.** The register of the builds was indexed by the name of the database alone: two servers that hold a database of the same name shared one file, and the index of one was written over the index of the other. The register and the cache file are keyed by the server and the database now, and a cache file that belongs to another database is not read.
- **The writes that go through a CTE reach the tables of the CTE.** The write was attributed to the CTE itself, which is not a table: the footprint of a procedure that writes through a common table expression named no table at all. The writes are attributed to the tables of the body of the CTE now, the aliases are stacked by level of query - an alias reused in a sub-query no longer sends the write to the outer table - and the kind of write of a `MERGE` comes from its tree instead of a search in the text.
- **The comparison that is displayed is the comparison of the selected database.** A late answer, an answer of another database or an answer of another object was written on the screen and then served to Script, Apply and Export: the script that was generated was not the script that was shown. Every late answer is compared with what is really on the screen now.
- **The Comments tab reads and writes the object that is selected, with its schema.** The schema was lost on the way, and the tab asked about - and wrote to - another object of the database. A tab that is saved says "saved" for the content that was sent, not for the content the editor holds at the moment of the answer.
- **The risk analyser no longer lets a `DROP` through when an identifier holds an apostrophe.** The identifier was read up to the apostrophe, and the rest of the statement was not analysed at all.
- **`CREATE SCHEMA` writes the `]` of a name that holds one.** A schema named `a]b` produced a script the server refused.
- **An `ALTER COLUMN` that changes the type of a key column is no longer called "safe".** The script was refused by the server in the middle, and the extension had said the change was safe. A primary key, an index or a foreign key that uses the column is dropped before the `ALTER` and created again after it, so the script does not stop in the middle.
- **The schema of an object is read the way the server reads it.** A name between brackets or between double quotes was cut on the dots, and a table of another schema was taken for a table of the database. The extension passes the schemas of the database it knows, and the name is cut where the server cuts it.
- **The migration script orders the modules by what they read.** A view that reads a table-valued function was created before the function existed, and the script failed in the middle: the modules are ordered by genre, and a module that reads a module of another genre is moved after it.
- **A table of more than 200 000 rows is said "not compared", not compared to zero.** The hash of such a table was read row by row, and the table was announced as identical to an empty one.
- **The hash follows the collation of the column.** Two values that differ only by their case were announced as modified.
- **The exported script starts with `USE [database];`.** Opened in SSMS, it applied to the database of the window. The script that the extension applies itself does not change database: it applies where the user asked for it.
- **A CSV cell that starts with `=`, `+`, `-` or `@` is written with a leading apostrophe.** A spreadsheet read it as a formula, and executed it.
- **A batch that repeats `GO 0` is not executed.** The server executed it, and `sqlcmd` does not: a script written for the command line now behaves the same in the extension.
- **A connection whose session state is unknown is put back in order before it goes back to the pool.** The `ON` and the `OFF` of the plan mode are inside the `try`, a connection that closed in the middle of a pool is recognised as a lost connection, and the reset of the context of the pool is bounded in time: the extension could hand a connection in an unknown state to the next user of the pool.
- **The errors that arrive after the connection are written on the banner.** The banner had been removed from the page, and the error was lost with it.
- **The panel, the tabs and the sidebar keep their state.** Two tabs no longer lose an entry of the queue of the panel state, the three readings of an object are done in parallel, the tab that is chosen is remembered even when the list of the databases fails, a "Save As..." keeps the line endings of the tab, the timer of "Retry" is cancelled when the panel closes, and an action of the sidebar that fails is said and logged instead of being silent.
- **The small ones are fixed too.** A trigger DDL whose state changes is said instead of being ignored; the `SET IDENTITY_INSERT OFF` is given back to the connection of the pool when the script fails; two objects whose names differ only by a forbidden character have two entries in the zip; two schemas whose slug is the same have two pages in the export; the databases that the limit of eight leaves out are named; a temporary table is not announced as a reference the server could not resolve; `ALTER TABLE ... DROP CONSTRAINT` is signalled; the columns that only change in the precision that is lost are named; the alias of the target of an `UPDATE` is resolved, so the risk names `dbo.Task` and not `t`; a self-join gives an edge in the join graph; the schema headers and the objects are sorted the same way; a folded group keeps its header, so it can be unfolded.

## [0.99.28] - 2026-12-10

### Fixed

- **The index of a database is not thrown away any more when the extension is updated.** The format of the index was bumped in 0.99.27, and every cached index on every machine became unreadable: every user had to rebuild every database, for a field that only adds what is missing. The formats that can be read are read now, and an index built before is corrected in place - no rebuild, no wait, and the index of the databases that are already built is kept.
- **A reference the server could not bind is not a table that no longer exists.** The server reports the `inserted` and `deleted` pseudo-tables of a trigger as references it could not resolve, and a module compiled before a table existed keeps an unbound reference to it - the table is there, and the module calls it. 0.99.27 said of those objects that they call a table that no longer exists, and said it in the details of every object of the database. Only a reference named with its schema, that no object of the database carries, is a hole now. The modules that call a table that is still missing are not analyzed again on every update any more - that is what made the index never settle down - and they are analyzed again as soon as the table exists.

### Added

- **Index window: a References tab.** What the server could not resolve, and what this database points at, is in one place now - in the details of every object it was repeated on every one of them, and it said things that were not true. The tab says what it knows: the objects whose references the server could not resolve at all (an encrypted module, or a database that cannot be read), the ones that call something this database does not hold - named, one by one - and the other databases this one points at, with the button that builds the index of the one that is missing it.

## [0.99.27] - 2026-12-10

### Fixed

- **Explorer: the objects whose references the server could not resolve are no longer counted as broken.** The server resolves the references of a module as a whole, and fails on the whole thing when one of them cannot be resolved - a table that was dropped, a temporary table that only exists while the module runs, an object of a database that is not on this server. The references it had already resolved were lost with the failed query, so the objects that call something that no longer exists were missing from the lists, and the message said how many there were without saying which. The references the server cannot resolve are now named, and told apart from each other: a table of THIS database that is really gone is a hole in this database, while a reference to another database (tempdb, a database that is not on this server) says nothing about the objects of this one - a database whose procedures call into tempdb is no longer reported as a database full of broken references. An object whose local reference is unresolved is analyzed again on every update of the index: the table it names may have been created since.

### Added

- **Table footprint: a table-valued function is part of the footprint.** A table-valued function (an inline one or a multi-statement one) returns rows, so it is read like a table: `FROM dbo.tvfOrders()` puts the function in the footprint, and the tables it reads come with it, the way a view is followed. It used to land in the "unresolved" list, as if it were a name the server could not resolve - it is a name the server knows very well. It is a node of its own in the graph and in the schema tab, drawn apart from the tables so it is never mistaken for one, and the data dictionary documents the columns of its result set.
- **Table footprint: the references to another database are followed.** A procedure of one database can read and write the tables of another one (`OtherDb.dbo.Orders`), and the server resolves those references - they are real references, not holes. The footprint follows them now: what the other database reads is read there, its tables are part of the footprint named with the database they belong to, and the triggers that fire on them are followed - the trigger of the other database writes what it writes, in the other database. The index of the other database is read when it is already built on this computer, and is never built without being asked for: when it is missing, the panel says which databases are missing and offers to build their index, and the analysis runs again once it is built.

## [0.99.26] - 2026-12-08

### Added

- **Explorer: the system databases are listed with the others.** `master`, `model`, `msdb` and `tempdb` were left out of the list of databases, so the Explorer could not work on them at all. They are listed now, first and in a group of their own (**System databases**), the databases of the user in another (**Databases**).
- **Explorer: master is the database when nothing is selected.** A fresh connection opened on an empty selector, and the Explorer had nothing to show until a database was picked. It opens on `master` now, so the objects, the foreign keys and the autocompletion have a database to work on right away. A database that was already selected is kept, and a server that has no master (Azure SQL) keeps the selector as it is.

### Changed

- **Schema: the table that was acted on stays in view.** "Add adjacent tables (+1 level)" pulled the new tables into the pane, which then jumped back to the whole graph and lost the table the user had asked about. The table that was acted on is selected now, and the pane zooms to it and to the tables that were just added around it - the Fit button zooms to that very selection. The focus is let go as soon as the user pans the pane, zooms it or changes the tables on screen.

## [0.99.25] - 2026-12-03

### Fixed

- **Compare tab, Data mode: the comparison runs on the tables that are ticked.** The filter only hid rows, and every comparable table was ticked by default: narrowing the list to one table still compared all of them, and read the whole database for nothing. No table is ticked any more - the tables to compare are the ones you tick - and the foot of the picker says what the comparison will read (`2 table(s) to compare`, `≈26,970 row(s) to read`), the button says how many tables it is about to read (`Compare 2 tables`), and the result names the two sides (`Current: Sales · Reference: SalesCopy`), the tables compared and the ones that are identical.

### Changed

- **Compare tab: the database to compare is chosen in the tab.** The tab took the database of the toolbar - and even the one of the "Run on" field of the query tab - so the two sides of a comparison were never named, and changing the database of the panel moved the comparison under the user's feet. The tab now has its own **Database** selector, moved into the toolbar of the mode that is showing: the sides are named (`Database`, `Compare with`). The selector of the toolbar is greyed out while the Compare tab is showing, and the tab keeps the database it was given.

## [0.99.24] - 2026-12-02

### Fixed

- **Dependency graph: the arrows say what the object does.** The label of an arrow was always `REFERENCE`, whatever the object did to the other one. It now shows the operations - `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `MERGE` - like the Operations column of the lists. `REFERENCE` is only left for the arrows whose operations could not be read, such as a procedure that calls another one.
- **Explorer: the objects the server could not resolve are named.** The Dependencies section said how many objects of the database call something that no longer exists, without saying which. A "Show them" link now lists them, with their type and how much is known of each: the tables read from their code, or no dependency at all.

## [0.99.23] - 2026-12-02

### Fixed

- **Explorer: a procedure the server cannot resolve is not missing from the lists any more.** The server resolves the references of a module as a whole, and fails entirely when the module calls something that does not exist - a table that was dropped but is still called by the code, a database that is not on this server. Nothing was recorded for such an object, so it was missing from the "Referenced by" list of the tables it uses, even when its references were plain (`FROM dbo.Orders`). The code is read as well: the tables the procedure uses are recovered from it, and the procedure is in the list, with what it does to them.
- **Explorer: the dependencies the server could not resolve are said so.** The Dependencies section counts the objects of the database that call something that no longer exists, and says they may be missing from the lists - instead of a list that looks complete and is not.

## [0.99.22] - 2026-12-02

### Fixed

- **Explorer: the objects that reference a table are all there.** A procedure that reads a table without naming its schema (`FROM Orders`), or naming its database (`FROM ProdDB.dbo.Orders`), was missing from the table's "Referenced by" list - the two ways a legacy source names the tables it uses. Both are now recognized, and the Operations column says what each of them does to the table. A reference through a synonym still points at the synonym, and a procedure of another database is still only known to that database. The dependencies of an existing index are the ones of before: rebuild the index ("Force reindex") to pick them up.

## [0.99.21] - 2026-12-01

### Fixed

- **Explorer: the objects that reference a table now say what they do to it.** Selecting a table listed every procedure, view and function that uses it, but the Operations column could only ever say "REFERENCE": a procedure that SELECTs the table and one that UPDATEs it looked exactly the same. The referencing objects are now parsed the way the selected object's own definition already was, and the column says SELECT, INSERT, UPDATE, DELETE or MERGE, as the "Dependencies" side did. An object whose code cannot be read or parsed still says REFERENCE - and so does a dynamic SQL reference, which no static analysis can follow.

## [0.99.20] - 2026-11-30

### Changed

- **Compare tab, Data mode: the tables to compare are picked without unchecking them one by one.** Every comparable table used to be checked, with no way to uncheck them all - on a real database, that was hundreds of clicks to narrow the comparison. The table picker and the result now have the master box and the "Uncheck all" button every data compare tool has, both acting on the tables the filter shows.
- The tables that exist on one side only are now named in the picker, with the reason, instead of being left out of the list without a word.
- Only the tables whose rows differ count as selected, and the footer says what the script will do ("23 to insert · 7 to update"), instead of a count that included the tables with nothing to write.
- The table picker says how many rows the comparison will read before it is run, so the cost is known before it is paid.

### Added

- **Compare tab, Data mode: an "Other tables" button** comes back to the table list after a comparison, the tables that were compared still checked - to compare other tables without listing them again.

## [0.99.19] - 2026-11-26

### Added

- **Schema tab: Back/Forward buttons** to navigate the history of table sets built up by Expand, per-table expand, Add table, and Remove - jumping to a previously-seen set is instant (no ELK layout, no relationships round trip), and restores that set's own camera position too.

### Changed

- **Schema tab's Expand and per-table expand now only follow real foreign keys.** The "used together" usage-neighbor signal (mined from the dependency index) is no longer mixed in - it has no hop limit by nature, so for a heavily-referenced table it could flood a precise, bounded action like Expand instead of showing what is actually adjacent.
- The write-footprint/query-graph popup now closes along with the specific Query or Explorer tab it was opened from, instead of staying open on top of whatever replaced that tab.
- The Schema/Graph tabs' zoom controls are now one solid card instead of three separate squares with gaps the diagram's lines showed through.

### Fixed

- The write-footprint/query-graph popup, maximized, no longer overlaps the Query tab's own left panel (Files/Instance) when that panel is open.
- **Query tab: a new draft now reuses the lowest available "Query N" number** - closing "Query 2" out of Query 1/2/3 frees it for the next new draft, instead of always counting up (Query 4, 5, ...).

## [0.99.18] - 2026-11-24

### Changed

- **Schema tab: tables are now laid out by ELK's layered algorithm** instead of dagre - placed in layers along the foreign keys, from child to parent, with the cycles a relational schema is full of (self-references, mutual FKs) broken before the layers are computed. Fewer crossing lines on schemas with those. Falls back to the previous dagre layout if the engine can't be loaded.

## [0.99.17] - 2026-11-22

### Added

- **Schema tab: "Expand related tables"**, mining the dependency index for tables commonly used alongside the current ones by other stored procedures, views or functions, even with no foreign key between them - built for legacy, FK-less, stored-procedure-heavy databases, where this signal isn't available any other way. FK neighbors are still found too, shown distinctly from usage-only ones.
- **Schema tab: "Add table"**, to bring in any table of the database by hand - every foreign key among the whole set shown is recomputed once it grows, not just the ones touching the original tables.
- **Schema and Graph tabs: a right-click menu** (zoom to a table, reveal it in the Explorer, remove a table Expand or Add table brought in), **zoom in/out/fit buttons**, and a **fullscreen toggle** - full window by default, without covering the app's own tab bar.
- **Schema tab: an "All columns" toggle**, to list every column of a table instead of just its keys.

### Fixed

- The write-footprint/query-graph popup used to float on top of whichever app tab you switched to, and could fail to reappear after leaving the one that opened it. It now belongs to the tab that opened it and is hidden/shown along with the rest of that tab's own content.
- Reveal in Explorer, and a stray click outside the popup, no longer close it.
- A small graph's auto-fit zoom no longer renders its tables oversized, and the mouse wheel zooms at a normal speed instead of a slowed one.

## [0.99.16] - 2026-11-22

### Added

- **Execution Plan: a "Top Operations" tabular view, next to the graphical plan.** A sortable, filterable list of every operator - sorted by cost % by default, the same number the diagram already shows under each node - with its object, estimated rows (and, for an actual plan, actual rows and executions), and any warnings (missing statistics, implicit conversions...) as a badge. Clicking a row jumps to and highlights the matching node in the diagram.

### Fixed

- **A node's tooltip in the graphical execution plan no longer runs off the bottom of the pane.** A scan or seek with a sizeable Output List could produce a tooltip taller than the visible area, with the rest of it simply cut off and no way to scroll it into view.

## [0.99.15] - 2026-11-22

### Added

- **Compare tab: a "Data" mode, to compare the rows of tables, not just the schema.** Pick a reference (a snapshot, or another database), pick which tables to compare, and see the rows added, modified or removed row by row, with a Reference/Current detail for each. Produces the same re-entrant script, zip export and Apply-to-another-database actions the schema comparison already has, written as MERGE/DELETE statements that can be run again without duplicating or failing on what is already done. Needs SQL Server 2016 or later (it uses `FOR JSON` to tell rows apart without reading every column by hand); a table with no primary key and no `NOT NULL` unique key cannot be matched row by row, and is listed as such.

## [0.99.14] - 2026-11-17

### Added

- **Instance tab: a content-search hit now opens on the Code tab, with the searched term highlighted and the find panel open on it.** The read-only code view (the Code tab's definition, and the query editor) gets a working Find (Ctrl+F) from now on, not just that one hit.

### Fixed

- **The generated CREATE TABLE script now includes CHECK constraints** (Script button and the Explorer's Code tab) - they were silently left out, unlike the primary key, indexes, unique constraints and foreign keys already there.
- **Query editor: a real editor background, not a code-span one.** The CodeMirror theme used a token meant for an inline code span sitting on ordinary text, noticeably lighter than a real editor in most dark themes - hard to read. It now matches the rest of the UI (also fixes the Code tab's definition view, which shares the same theme).

## [0.99.13] - 2026-11-17

### Fixed

- **Popup menus: hovering an item no longer leaves another one highlighted too.** The item auto-focused on open (for keyboard use) and the one the mouse was over could be two different ones, both shown as highlighted at once. Hovering now takes focus along, in every menu (Explorer, Instance tree, the new query editor one).
- **Explorer: the Code tab of a table now shows its CREATE TABLE script**, generated the same way the Script button already does, instead of a dead end pointing to the Structure tab.

## [0.99.12] - 2026-11-17

### Changed

- **Query: double-click on an object name opens a small menu** - find it across every database of the instance, or jump to its definition in the Explorer - instead of jumping to the Explorer right away. Closed by picking an action, Escape, or a click outside it. Ctrl+Click still jumps straight to the Explorer.

## [0.99.11] - 2026-11-16

### Added

- **Instance tab: search across every database, by name or by definition.** The search box now reaches every online database of the instance, not just the ones already expanded in the tree - modeled on the Files tab's own search: a button switches it from object names to the definitions of views, procedures and functions (`sys.sql_modules`), with an optional regular expression and a match-count badge per hit. Opening a hit from a database never expanded still switches the Explorer to it.

## [0.99.10] - 2026-11-12

### Added

- **Query: Save As.** A right click on the Save button offers Save and Save As, for a file and for a draft that holds text. The tab follows the new file, which shows in the Files list.
- **Query tabs keep their own results**, with their status and where they were scrolled. An answer goes to the tab that ran it, even if another tab is on screen by then.
- **A dot before the name of the query** says what state it is in: purple for a draft, orange for a file with unsaved changes, blue for a saved file. The list of the queries shows the same dots, and the frame of the editor is back to the theme's colour, toned down.
- **Side panel: it closes when its bar is dragged well under the minimum width**, as a side bar does in VS Code, and comes back at the width it had.
- **Query graph: a double click on a table opens it in the Explorer** (a single click only selects it).

### Changed

- **Query tab: edge to edge.** No padding at the top and at the sides, the results can be dragged down to nothing (the bar and the encoding stay), and there is no empty status bar when nothing has been run.
- **The Query tab has no title of its own**: the name of the query is it. A draft is called "Query 1", "Query 2"... instead of "Draft N".
- **Tab bar: one underline and one hover for the whole tab** (name, cross and list), the line under the bar runs from edge to edge, and the tabs tighten on a narrow window so that the bar stays on one line.
- **The list of the queries starts with the one used last**, and it is never open together with the list of the Explorer's objects.
- **The "Connected, select a database" hint appears under the database selector.**
- **The dynamic SQL name scan leaves the comments out**: a name in a comment is no longer listed as a possible table. A name in a string still is.

### Fixed

- **A recovered query comes back with its database**, and a change of database reaches the recovery snapshot.
- **Write footprint: a name in a comment or a string no longer hides that a trigger writes the table.**

## [0.99.9] - 2026-11-11

### Added

- **Explorer: one tab per object**, like the Query tabs. The Explorer tab names the active object, with its cross, the list of the other ones (with their database) and a "New tab" entry. A link (dependencies, graph, Ctrl+click in the editor, recent changes) opens an object in a tab of its own; a pick in the object list or the instance tree reuses the active one. Showing a tab puts the Explorer on its database.
- **Query tabs: a cross on the active one**, and the list shows only the other queries. A draft is named after the start of what is typed in it.

### Changed

- **Query editor: Ctrl+F and Ctrl+H open the editor's own find and replace panel**, in one compact row, instead of VS Code's find widget over the whole page.
- **Side panel: the Instance tree has coloured icons and the same filter box as Files**, and both lists show their counts as plain grey "(n)". The Files and Instance tabs keep their icon only when the panel is narrow, and the panel can be dragged down to 150px.

### Fixed

- **A file with CRLF line ends is no longer "modified" as soon as it opens.**
- **A long draft name no longer stretches the Query tab.**

## [0.99.8] - 2026-11-10

### Fixed

- **Files panel: the icons are coloured** (folders amber, files blue) whatever the theme: the theme's own icon colours are grey.
- **Files panel: the search box has a border all around**, so its focus ring is no longer cut on the left.

## [0.99.7] - 2026-11-10

### Changed

- **Compare: the tabs say what they show.** Differences / Reference (name) / Current (name), with a line above the code saying which side is the "before" and which the "after".
- **Compare export: the folders are `reference/` and `current/`** (they were `before/` and `after/`), with a `README.txt` that says which database each one is, and matching columns in `changes.csv`.
- **Files panel: coloured icons** (folders, files), no rule between the rows, and tighter rows so more files fit.

## [0.99.6] - 2026-11-10

### Changed

- **Compare: the tags add up.** Several statuses (Added, Modified, Removed) can be on at once, and a tag per kind of object (Tables, Views, Procedures…) narrows the list further. No tag on lists everything.
- **Compare: the script, the zip and Apply take only the changes shown** (the tags and the filter that are on narrow them). The footer option "Only the changes shown" is on by default; off, every change that is ticked is taken.
- **Compare: each group has a box** that ticks or unticks all its changes that are shown.

### Fixed

- **Explorer: a link to an object of another database did nothing on the Tree tab** (also on Code and Comments): only the structure was loaded. The tab that is showing now follows the object, and says it is loading it.

## [0.99.5] - 2026-11-10

### Added

- **Compare: filter the changes by status.** Three chips above the list (Added, Modified, Removed, each with its count) narrow it; a second click on the chip that is on shows everything again.
- **Compare: the tabs Changes / Before / After** in the detail show the whole code of an object in the reference and in the current database (for a table, its CREATE script lines). A side that does not exist is greyed out.
- **Compare: export the selected changes in a zip.** The list (`changes.csv`), the migration script (`script.sql`) and, for each selected object, its whole code before and after (`before/` and `after/`). Only the objects that are ticked are exported.
- **Files panel: the `.sql` files that are open are highlighted**, and the one of the active query tab more strongly.

### Changed

- **The editor tab shows the extension icon** instead of the generic webview one.

### Fixed

- **Index status: a procedure, view or function whose modification date moved without any change of code** (an identical `ALTER`, for example) is no longer reported out of date: the date is confirmed by comparing the text of the module, and only a different text counts.

## [0.99.4] - 2026-11-10

### Changed

- **Explorer: "Script" opens in a new query tab** instead of replacing the text of the query being edited.
- **Query: the file encoding select** moved to the right of the bar that resizes the editor, and is much smaller.
- **Result grid: compact cells** (less vertical padding), column names keep the case the server returned, and NULL cells have a background of their own.
- **Query tabs list: each query shows the database it runs on** as a tag.

### Fixed

- **Index status: a table was reported out of date after maintenance** that leaves what the analysis reads untouched (an index created or rebuilt, a foreign key added), because the modification date of a table moves for all of these. A table now counts as changed only when its computed columns, CHECK constraints or defaults changed. Once, after this update, every index is reported out of date: "Update index" re-analyzes the tables only.
- **Index window: the Stats view did not scroll**, so the end of it (slowest objects, previous builds) was cut off. Long object names now wrap.

## [0.99.3] - 2026-11-09

### Added

- **Files panel: search in the contents of the `.sql` files.** A toggle next to the filter searches the text in the files instead of filtering their names (plain text, or a regular expression with the second toggle; never case sensitive). The tree keeps the files that contain it, with their number of matches, and a click opens the file on the line of the first one. Files over 2 MB are skipped and the search stops at 500 files.
- **Objects can be dragged into the editor**, from the Explorer list and from the Instance tree: the name is dropped as `schema.object` when the object is in the database the query runs on, and as `database.schema.object` otherwise. The Explorer list always shows its schema headers (`dbo` too) and the Instance tree names its objects `schema.object`.
- **Query files: the encoding of the active query is shown** and can be changed.
- **Script as** a procedure, view or function gives `DROP` and `CREATE`, which works on every SQL Server version.
- **Instance: a spinner turns** while a database, or the list of them, is being read, and picking an object brings the Explorer to its database.

### Changed

- **Autocompletion always writes the schema**, the default one too.
- **Query history and drafts** are kept per user, not per open folder, so they follow the connection; the ones kept per folder are moved once.
- **The script of a comparison is only the statements**, each tested on the state it changes (so it can be run twice). No `SET NOEXEC` wrapper, no progress kept in the session, no check after each module. Applying it from the extension stops at the first batch that fails.
- **Compare, Modified since**: a snapshot of the database is a period, from the moment it was taken; a snapshot that was just taken is the reference, and the field names it in full.

### Fixed

- **Query files: a file with CRLF line ends did not open** (the editor counted `\r\n` as two characters, so placing the caret threw). It now opens and is saved with the line ends it had.
- **Query files: UTF-16 and UTF-8 files with a byte order mark** open, and saving keeps the encoding the file was opened with.
- **A file shown in the list opens even when it lives outside the workspace.**

## [0.99.1] - 2026-11-03

Release candidate of 1.0.0. No new feature: the features of 0.13.0 are corrected, and what runs a query is made safer.

### Changed

- **Destructive statement guardrails** are wider: a `WHERE` that is always true (`1=1`), `ALTER TABLE … DROP COLUMN` / `ALTER COLUMN`, every kind of `DROP` (schema, synonym, user, login, role, type, sequence, assembly…), `MERGE … THEN DELETE`, `ALTER DATABASE … SET SINGLE_USER/OFFLINE/EMERGENCY`, `xp_cmdshell`, and a statement written as a literal inside `EXEC('…')` or `sp_executesql`. Temporary tables and table variables no longer ask. The T-SQL parser is only asked about a query that has an `UPDATE` or a `DELETE` (it took 0.1 to 0.5 s of the host on each run).
- **Write footprint**: a trigger is followed only for the kind of write it is declared for (an `AFTER INSERT` trigger is not fired by a `DELETE`).
- **Write footprint**: a table written only in a `CATCH`, or in a trigger branch chosen by `IF UPDATE(column)` or by a test on `inserted` / `deleted`, is flagged as not written on every run (dotted border in the graph). What its triggers write is flagged too.
- **Write footprint**: a statement kept in a variable is followed when the variable is given a literal once and nothing else touches it (`DECLARE @s nvarchar(max) = N'DELETE …'; EXEC sp_executesql @s`). A variable that is a parameter, appended to, changed twice or passed on is still not followed.
- **Write footprint**: a write through a view over several tables is a write of the tables that have the columns it names, not of all of them (`UPDATE vOrderCustomer SET name = …` writes `Customers` and only reads `OrderLines`). A column the view does not name as such, an `INSERT` without a column list or a `DELETE` still stand for every table behind the view.
- **Index cache**: the index format is now 12 (the tables written only on some runs, the statements kept in a variable, the kind of each table write, `TRUNCATE` among them, the statements written as a literal in `EXEC`, checksums that no longer depend on the time zone, and no user-defined type among the dependencies): the first indexing after the update is a full rebuild.
- **Result grid**: a `date` column shows no time, a `time` column no date (grid, CSV and JSON); a `bigint` sent as text is aligned and sorted as a number; a column with no name is called `(No column name)`, and a name returned twice gets a suffix (`id`, `id (2)`) instead of folding into one.
- Closing a draft that holds text asks for a confirmation.
- **The request for a Marketplace rating is gone** (a message after five successful queries, at most every three weeks). It asked for something the extension has no use for: it is not a product.
- The progress messages of the extension host print only with the `SQLWAYFARER_DEBUG` environment variable; the Marketplace keywords are cut to the 30 it reads.
- **SQL Server driver**: `mssql` 12 (was 10). A vulnerable transitive dependency (`uuid`) is gone: `npm audit --omit=dev` reports nothing for what the extension ships. The driver `tedious` stays on 19, for the Node 20 of VS Code 1.100.
- **Third-party notices**: `THIRD_PARTY_NOTICES.md` ships in the package, with the license text of what the extension includes (the parser generator runtime, the SQL Server driver and its dependencies, the editor, the graph libraries, the icons), and the credits of the T-SQL grammar and of Graphviz. It is generated by `npm run notices`, and a test fails when it is out of date.
- **Graph libraries**: the footprint graph (cytoscape and its dagre layout) is built from the versions npm installs instead of copied by hand, and Viz.js with Graphviz (2 MB) is loaded the first time a dependency graph is drawn instead of each time the panel opens. Viz.js and html-query-plan (the execution plans) come from npm too, copied by the build instead of by hand: no library is kept in the sources any more, and `npm audit` sees them.

### Fixed

- **Run sent the whole editor even with a selection** (F5, Ctrl+Enter, the Run button). It now sends the selection when there is one, as SSMS does; the line of an error is still the one of the editor.
- **Code tab: Format cut string literals and comments, and replaced the code** (Copy then copied the changed text). It now uses the real formatter of the editor and is a way of looking: the code of the server is kept, Copy copies what is shown, pressed again the button gives the code back.
- **Comments tab listed a column twice**, and describing a column could fail, when an index carried a description too (AdventureWorks describes its indexes): the description of an index was read as that of the column of the same number.
- **Explorer: the structure of a wide table widened the whole page** and shrank the object list; it now scrolls in its panel. The same went for a wide result grid, which now scrolls in its pane, with one line per row (long values cut with an ellipsis), its actions bar and header staying in place.
- **Top 10 overwrote the text of the editor**: the query now goes to a new draft tab when the editor holds text.
- **Write footprint counted a `DELETE` that an `INSTEAD OF` trigger replaces as a write of the table.** The trigger now does what it says (a table's own `INSTEAD OF` trigger writing that table goes straight through). Checked on AdventureWorks against what the server really modifies (20 probes: INSERT, UPDATE and DELETE, with the conditional branches of the triggers and a trigger made to fail): no table written was missed; the footprint still lists what a static analysis cannot rule out (a `CATCH` branch, a condition on the updated column).
- **Write footprint: `TRUNCATE TABLE` was reported as a read.** It is now a write of the table, and fires no trigger.
- **Write footprint: a write through a view was reported as a read** of the table behind it, with the view "unresolved" and the triggers of the table missed. The table behind the view (through views of views) is now written, and its triggers are followed; a view with an `INSTEAD OF` trigger is what that trigger does, not a write of the tables behind it.
- **Write footprint did not follow a synonym**: a procedure that writes through `dbo.synOrders` was reported as writing nothing. The object a synonym stands for is now the one that is read or written (a synonym of an object in another database is left alone, and reported as unresolved).
- **Write footprint did not read `EXEC('INSERT …')` and `sp_executesql N'…'`**, though the statement is written in the procedure: it was only a "possible" table, with no trigger followed. A statement written as a literal is now analyzed like the rest of the definition (two levels of `EXEC` inside `EXEC`); one built in a variable or by concatenation is still unknown, and stays a "possible" table.
- **Write footprint reported a user-defined type** (`dbo.Flag`...) used by a procedure as an unresolved reference.
- **Query graph: the condition written on a join was hidden behind the tables** it joins; the gap is now made for it.
- **The query graph did not follow `EXEC`**, though the README says it follows the procedures a query calls: the procedure an `EXEC` runs, and the tables behind it, are now in the graph.
- **A production server was run like a test one**: nothing told them apart, and the confirmation before a destructive statement was the same on both. A saved connection can now be marked *Production* (a checkbox when you edit it): the list shows a `PROD` badge, the tab a `PRODUCTION` banner, and every statement that changes data or schema (`INSERT`, `UPDATE`, `DELETE`, `MERGE`, `CREATE`, `ALTER`, `DROP`, `TRUNCATE`) asks for a confirmation, whatever its `WHERE`.
- **A `CREATE` or `ALTER` of a procedure, view, function or trigger failed** ("must be the first statement in a query batch"): the `USE` and the plan setting now go as batches of their own.
- **A column with no name, or a name twice, lost a value** in the results (`SELECT COUNT(*), MAX(x)`, `a.id, b.id`).
- **Cancelling an indexing, or a failed force reindex, deleted the index that was there.**
- **Ctrl+Z brought back the text of the query tab that was open before.**
- **Save As outside the workspace**, then Save, was refused.
- **Explorer**: an answer for another database, or another object, than the one now shown no longer replaces what is on screen.
- **Dependency tree**: a node of another database is a link (the flag was lost), and a name with `&` or `<` was escaped twice.
- A change made by the code (history, a script, a snippet) now counts as an edit: the Save button, the drafts and the syntax check know it.
- An error raised inside a procedure names it (`In dbo.proc, line 4`) instead of giving a line of the script.
- **Saved connections**: a name that is taken is not overwritten with its password, and two windows of VS Code no longer overwrite one another's connections (they are read before each write, and a change made by another window is picked up).
- `.`, `(local)` and a bracketed IPv6 address, as SSMS lists them, now reach the SQL login driver as real host names.
- **A SQL Prompt snippet file made of tags that are never closed froze the extension host** for minutes.
- Names with a dot or a bracket in them work for the columns, the parameters, the stats and the scripts of an object; a bare name finds its schema instead of trying a list of AdventureWorks ones; the row count uses `COUNT_BIG`.
- The Code tab complexity counts T-SQL (joins, subqueries, CTEs, `CASE`, `EXISTS`, `UNION`, loops, cursors), not `WITH (NOLOCK)` nor words that are not T-SQL.
- A default of two parenthesized parts keeps its parentheses in the data dictionary; saving a snippet again from the Query tab keeps its abbreviation; the friendly message of an indexing error no longer depends on the case of the driver text.
- `package-lock.json` is tracked, which the CI (`npm ci`) needs.

### Known limits

- SQL built in a variable (`EXEC(@sql)`) and a procedure that deletes by its own logic are not seen by the guardrails; the footprint and the query graph do not follow dynamic SQL.
- **The write footprint reports every path of the code it reads**, so it can list more than one run does (checked on AdventureWorks against what the server really modifies: no table it wrote was missed). It does not know which branch runs: the `CATCH` of a trigger (`dbo.ErrorLog`), a condition on the updated column (`IF UPDATE(SubTotal)`), or what a trigger declared for several kinds of write does for one of them (`iduSalesOrderDetail`, for `INSERT`, `UPDATE` and `DELETE`, is read whole). A `DELETE` is shown writing what its `INSERT` branch writes.

## [0.13.0] - 2026-11-03

Release candidate: the features of the first version are in, from here on only fixes.

### Added

- **Compare tab**: what changed in a database since a reference, and the script that repeats it elsewhere.
  - The reference is a **SQL Server database snapshot** (taken from the tab, after the exact `CREATE DATABASE … AS SNAPSHOT OF` and its cost are shown; never taken on its own) or any other database of the instance. Not on Azure SQL Database; before SQL Server 2016 SP1 snapshots need Enterprise, Developer or Evaluation.
  - The two catalogs are read in one round trip (about 2 s for 700 tables and 2 100 modules) and compared: schemas, tables (columns, identity, computed columns, defaults, collations, keys, indexes with INCLUDE and filter, foreign keys, checks), views, procedures, functions, triggers. Constraints the server named itself are matched by what they do; a definition is compared without line ends, trailing blanks, or CREATE / ALTER. What is not read is counted and said.
  - Git-style view (added, modified, removed), a risk on every step (safe, caution, destructive, manual), a line diff for code.
  - **The script is re-entrant**: every step tests the state it changes, one statement per batch, ordered, and it stops at the first error; run again, on a database that is up to date or half done, it does no harm. Destructive steps are left out unless asked for. `CREATE OR ALTER` from SQL Server 2016 SP1, a stand-in and `ALTER` before.
  - **Apply…** runs it on another database of the connection or on another saved connection: where the target stands first (to do, already done, partly done or different), a confirmation naming the server and the database, a progress bar, Stop, then the target is read again.
  - **Modified since…** lists what was created or altered in the last 15 minutes to 30 days from the dates the server keeps on its objects, without a snapshot, with their code. It does not see what was dropped nor what happened to the data.
- **Open transactions**: a panel now runs its scripts on one connection of its own; a transaction a script leaves open is shown in the footer of the results with Commit and Roll back, and asked about when the panel closes. A `BEGIN TRAN` is no longer reported as error 266, and `#temp` tables survive from one run to the next.
- **Instance tree** in the side panel (Files / Instance): databases, tables, views, procedures and functions read level by level; script, rename and delete from the context menu, with the exact SQL and what refers to the object shown before anything runs.
- **Syntax check** by SQL Server itself (`sqlwayfarer.diagnostics.syntax`, off by default): errors underlined on their line.
- **Result grid**: column resizing, vertical separators, a **#Temp** button that scripts a result set into a temp table, and a pop-up with the column names to copy.
- **Import of servers** from a Central Management Server or a `.regsrvr` file, with connection groups; never a password.
- **Schema source**: the Explorer, the index and the autocompletion can read the schema of another saved connection while the queries run on the tab's own.
- **SQL Prompt snippets** (`.sqlpromptsnippet`) can be imported; snippets expand with Tab fields.
- **Autocompletion**: table-valued functions, temp tables and table variables, `OUTPUT`, `MERGE`, data types, `ORDER BY` aliases, `JOIN … ON` key proposals, `USE other_db`.
- **Format SQL** (`Shift+Alt+F`, GO-aware) and find and replace (`Ctrl+H`); more rows, JSON export and cell copy in the result grid.
- **Index**: what every build costs is recorded, with a Stats tab; the Explorer lists the objects an update would re-analyze.
- **Windows authentication** (current user) through a small helper; Microsoft Entra ID sign-in (beta).

### Changed

- The query editor takes two thirds of the Query tab by default.
- The top bar stays on one line (800 px for a Query tab; the actions go to a second line below 1100 px when the schema comes from another connection).
- **Indexing a database of the size of a real legacy one** (2 835 objects) takes 9 to 16 s instead of 488 s: the T-SQL parser predicts with SLL first and falls back to the full parse only when needed, and its workers are kept alive between batches.
- Every connection has its own pool (the driver's global pool was shared by every tab).
- **Index cache**: the index format is now 6: the first indexing after the update is a full rebuild.

### Fixed

- Server addresses with an instance, a port or a protocol; XML entities in imports decoded in one pass.
- A group name with a `/` is not a level; named pipes are skipped and reported.

### Known limits

- Not tested in a real VS Code yet: the native dialogs of the new features, and the connection to another server for Apply. Windows and Entra sign-in have seen limited testing.
- The comparison does not read permissions, user-defined types, synonyms, sequences, CLR, partitioning, columnstore or XML indexes, nor column properties such as sparse, masked or encrypted; temporal, memory-optimized, graph and file tables are left out. A rename is seen as a drop and an add.

## [0.12.12] - 2026-10-26

### Fixed

- **Table Footprint**: a `DELETE` was recorded as a *read*, so the triggers of the deleted table were never followed and the tables they write were missing from the footprint — the one effect the view exists to reveal. Writes are now tracked at the table level, next to the column level: a `DELETE` and an `INSERT` without a column list are writes even though they name no column, and the triggers of a written table fire as they should.
- **Table Footprint**: a table referenced without its schema was resolved to the first same-named table found, which could well be another schema's (`audit.Users` instead of `dbo.Users`), and the wrong triggers were then followed. It is now resolved the way SQL Server resolves it inside a module — against the schema of the module that mentions it — and a reference that stays ambiguous is reported as unresolved rather than guessed.
- **Parsing**: a double-quoted identifier (`"dbo"."Users"`) crashed the T-SQL lexer and took the whole analysis of the object down with it. The Babelfish grammar carries a PostgreSQL-ism behind that rule; the generated parser now fixes the flag to the SQL Server default (`QUOTED_IDENTIFIER ON`).
- **Parsing**: the delimiters of a delimited identifier (`"dbo"."Users"`, `[dbo].[Users]`) were kept in the table names, so those names never matched the objects of the index.

### Added

- **Table Footprint**: a warning when an object could not be parsed cleanly. The T-SQL parser recovers from a syntax error and analyzes the rest of the definition anyway, so the footprint built on it was partial but looked complete — it now says so.

### Changed

- **Index cache**: the index format changed (v5): the first indexing after the update is a full rebuild.

## [0.12.11] - 2026-10-26

### Fixed

- **Indexing**: since 0.12.9 the indexing messages (progress, failure, cancellation) threw an error, so the Explorer stayed locked on "Select a database to activate the explorer" and nothing worked. A test now guards against it.

## [0.12.10] - 2026-10-26

### Changed

- **Sidebar view**: it is named "SQL Wayfarer" instead of "Snippets" (0.12.9) or "SQL Snippets": the view holds the entry point of the whole extension, not only the snippets.

## [0.12.9] - 2026-10-26

### Added

- **Microsoft Entra ID sign-in (beta)**: a connection can now use *Microsoft Entra ID (Azure SQL)* as its authentication, for Azure SQL servers that no longer accept SQL logins. It signs in with the Microsoft account of VS Code (MFA and single sign-on included), stores no password, always encrypts the connection, and renews the access token in the background so the connection keeps working past the hour a token lives. Not yet tested against a live Azure SQL: please report problems via GitHub Issues.

### Changed

- **Sidebar view**: "SQL Snippets" is now simply "Snippets", as the extension is much more than snippets.
- **Authentication in the README**: it now says plainly what is supported. A Windows account is sent with its password (NTLM), saved once in the secret storage; integrated authentication (SSPI/Kerberos) is not available, because the underlying driver (tedious) cannot call SSPI.

### Fixed

- **Escaping in the Explorer**: text coming from the database (schema names, index filter definitions, indexing and documentation messages, the name in "No dependencies found") was inserted into the page without being escaped.
- **Operations query**: the dependency operations lookup built its SQL by interpolating the object name. It passes the name as parameters now, like every other query.

## [0.12.8] - 2026-10-26

### Added

- **Query graph**: a button in the Query toolbar graphs what the editor's query touches — the tables it reads, the join conditions between them, and the tables reached through the procedures, functions and views it calls. The joins come from a real T-SQL parser, so the edges are the ones the query actually writes: `ON` conditions with their columns, `LEFT`/`INNER`/`CROSS` kinds, comma joins (flagged as inferred), and CTEs or derived tables resolved to the tables behind them. **Select a query in the editor and the graph covers that query only**; with no selection, the whole buffer is graphed. The overlay has the same three tabs as the Table Footprint: the join graph, the PK/FK relations between those tables, and their documentation.

### Changed

- **Cross-database dependencies**: a dependency that lives in another database (a view of this one selecting from `OtherDb.dbo.Orders`) was a dead end — its type was guessed as "Object" and there was no way to reach it. It now shows its real type, resolved in the database that owns it, and is a link: one click opens that database in the Explorer and selects the object. Those nodes are dashed in the dependency graph.
- **Modal chrome**: the header of the dialogs (title and close button) and the tabs of the graph overlay took more room than the content itself. Both are more compact now.

## [0.12.7] - 2026-10-25

### Changed

- **Marketplace listing**: the extension was listed with the vocabulary of SQL tooling, but not with the one of its actual audience - the developer who inherits a legacy database with no documentation and no tests. The keywords and the first lines of the README now say it in those words, so the extension shows up when someone searches for a legacy database to document or a schema to audit.

## [0.12.6] - 2026-10-25

### Fixed

- **SQL Files panel**: some files would not open when they were clicked. The folder headers of the list were sticky, so on a long list they piled up over the files underneath and swallowed the clicks.
- **Toolbar icons**: the icons of the tab bar (settings, files, new tab) sat lower than the labels next to them. They now have the same height and the same box as the text tabs.
- **Snippets sidebar**: "Open SQL Wayfarer tab" was styled as a link, so it looked like plain text. It is a button now.

### Changed

- **SQL Files panel**: the list is now a real tree - folders nested by path, each row showing only its own name, indented under its parent, with the number of files it holds. The number of files of the workspace is shown in the panel header. The panel can be resized by dragging its right edge, and the width is remembered.

### Removed

- The emoji in front of the History and Snippets dropdowns, replaced by real icons.

## [0.12.5] - 2026-10-25

### Changed

- **Rating prompt**: the request for a Marketplace rating now comes after five successful queries instead of ten, and no more than once every three weeks. It also asks for a rating rather than a written review - a star is enough to make the number of ratings show up in the search results, which is the one thing the extension page is missing.

## [0.12.4] - 2026-10-25

### Fixed

- **Marketplace header**: the extension page header lost its dark blue colour when the banner was dropped from the package. The banner block is back - colour, theme and artwork - and the artwork ships in the VSIX again.

## [0.12.3] - 2026-10-25

### Changed

- **README**: the extension page on the Marketplace now opens on the project banner. The Marketplace has no banner slot of its own - the README is what visitors actually see.

### Removed

- The banner image is no longer packaged in the VSIX: nothing on the Marketplace ever displayed it. It stays in the repository, where it is useful for sharing the extension.

## [0.12.2] - 2026-10-25

### Fixed

- **Banner artwork**: the project banner added in 0.12.1 carried a hand-drawn copy of the compass instead of the real icon. It now uses the extension's own logo.

## [0.12.1] - 2026-10-25

### Added

- **Rating prompt**: after ten successful queries, SQL Wayfarer asks - once a month, and never twice in a row - whether you would like to leave a review on the Marketplace. The rating and the number of ratings are shown right in the Marketplace search results, which is how people find the extension in the first place.

### Changed

- **Marketplace listing**: the extension page now uses the full 30 keyword slots and two categories (Visualization and Data Science). Until now half of the keyword budget was unused, and the listing had a single category.

## [0.12.0] - 2026-10-25

### Added

- **CodeMirror 6 query editor**: the query editor is no longer a `<textarea>` with a hand-rolled highlighting overlay, but a real editor component - line numbers, SSMS-style rectangular selection (Alt+drag), and syntax highlighting driven by a T-SQL tokenizer.
- **Independent tabs**: every SQL Wayfarer tab now has its own connection, its own query history and its own draft recovery. A new tab is opened from the "+" button in the toolbar. One server + login can only be used by one tab at a time, so the per-connection query history stays unambiguous.
- **Snippet manager in the activity bar**: snippets are reachable without a tab open, and a change is broadcast live to every open tab.

### Fixed

- **Switching between tabs**: no more black screen, and no more full reload of the tab. VS Code was tearing the webview down every time a tab was hidden and rebuilding it on the way back - re-parsing ~3 MB of vendored scripts and re-running every request. The tab also kept its state, starting with the selected database.
- **Waiting screen**: a tab that is starting now shows a spinner instead of a blank panel, and says so if it is taking unusually long - so it is clear whether it is loading or stuck.
- **F5 in the query editor**: running a query no longer also opens VS Code's "Select debugger" picker in the middle of the screen.
- **Autocomplete predictions after a server lookup**: the suggestion list no longer stays empty when the column list of a `schema.table` reference (or the object list of a `database.schema.table` reference) came back from the server. The editor's focus is now detected through the editor itself - the focused element is the editor's own text area, so comparing it with the editor's container was never true, and the refresh was skipped every time.
- **Opening a new tab**: the tab no longer comes up blank. When the connection it would auto-connect to is already open in another tab, it says so - which connection is busy, and that a server + login can only be used by one tab at a time - instead of silently failing to connect.
- **Dates in the results grid**: shown as `2008-04-30 00:00:00.000` instead of the raw ISO 8601 `2008-04-30T00:00:00.000Z`. CSV and clipboard export keep the unambiguous ISO form.
- **Ctrl+Enter in the query editor**: no longer inserts a blank line while running the query, and accepting an autocomplete suggestion no longer adds a newline.
- **Editor focus frame**: the frame around the query editor now surrounds the line numbers as well - the line-number gutter is painted over the editor's own outline.
- **Tab state**: a tab that is rebuilt (page reload, window reload) comes back on the database it was working in, and on the tab it was showing. The database selector is rebuilt from scratch every time the list of databases is sent, which wiped the selection; the panel now remembers it per connection and sends it back with the list.
- **Big result sets**: the grid draws the first 2 000 rows of a result set instead of building the whole table at once - 200 000 rows x 10 columns was tens of megabytes of markup, which froze the tab and could take the renderer down. Copy and CSV export still export every row.
- **Autocomplete on large databases**: the object list is indexed once (by name and by schema) instead of being scanned - and every name lowercased - on every keystroke. Resolving a table name in a 20 000 object database went from 1.5 ms to instant.
- **Index cache**: the index files moved to a per-server folder, which left every index written before the move invisible - the extension silently rebuilt all of them at the update (minutes of indexing nobody asked for). They are now migrated on first use.
- **Editor undo**: inserting a snippet or accepting an autocomplete suggestion now replaces the range at the caret instead of the whole query - undoing it no longer throws away the entire query.

### Changed

- **Toolbar**: the Configuration tab is a cog instead of a text tab, a "+" next to the Query tab opens the list of open queries (what a double-click on it did), and the button that opens a new tab shows the extension's compass icon.

## [0.11.3] - 2026-10-24

### Changed

- README: added a Table Footprint screenshot near the top, showing a procedure that only mentions two tables in its own code touching five through a trigger cascade. No functional change.

## [0.11.2] - 2026-10-24

### Fixed

- Table Footprint graph: tables reached only through a trigger cascade were drawn as disconnected floating nodes, with no edge showing how they were reached. The graph now draws an edge from the table whose write actually fired the trigger to the cascaded table, labelled with the trigger's name, so the cascade is visible instead of implied by the node color alone.

## [0.11.1] - 2026-10-24

### Changed

- README reorganized to lead with what actually sets the extension apart (column-level lineage, trigger-aware Table Footprint, dependency analysis) instead of opening with generic connection/browsing features shared by every SQL client. No functional change.

## [0.11.0] - 2026-10-24

### Added

- **Multiple buffers in the Query tab**: a dropdown under "Query" lists every open buffer — a draft, or a `.sql` file on disk that can be saved straight back to it (`Ctrl+S` or a Save button, greyed out when there's nothing to save). Each buffer remembers which database it was last run against.
- **Workspace SQL file browser**: a collapsible side panel (folder icon next to the Query tab) lists every `.sql` file in the workspace, recursing into subfolders, with a filter box, per-folder collapse/expand, and a collapse-all toggle.
- **Crash recovery for the Query tab**: unsaved drafts and in-progress edits to an open file are snapshotted continuously and restored automatically after an unexpected close — only the in-editor buffer is touched, files on disk are never auto-written.
- **Result grid filtering and sorting**: a per-grid row filter and clickable column-header sorting, reset on every new run.
- **Unlimited row cap** option alongside the existing 100 / 1,000 / 5,000 / 10,000 choices.
- **Messages tab**: `PRINT` / `RAISERROR` output now collects in its own tab, interleaved in the order it actually happened relative to each result set, instead of attaching to whichever grid happened to be active.
- **Execution plans**: Estimated Plan and Actual Plan buttons render the plan inline via a vendored `html-query-plan`, with dark-mode support.
- **SQL Snippets**: a quick-insert dropdown in the Query toolbar (built-in templates plus custom ones), with a full add/edit/delete manager in the Configuration tab.
- **Go to definition** now also triggers on double-click (in addition to `Ctrl+Click`), and resolves 3-part `database.schema.object` references in another database on the same connection.
- Procedures and functions in the Explorer auto-show a generated call snippet (`EXEC`/`SELECT` template) in the Structure tab.

### Changed

- The query status line ("Done in … — N row(s)") moved from the toolbar to the bottom of the results pane, and the database selector is now pinned to the right of the toolbar — the toolbar no longer wraps to a second line as controls are added.

## [0.10.2] - 2026-10-24

### Fixed

- Toggling a type filter (Tables/Views/…) crashed the Objects list with a `TypeError`, leaving it stuck on "Loading objects…" — a lookup map introduced for collapsible schema groups was read from the wrong manager instance.
- The "NULL" nullability badge was unreadable in themes where the terminal background isn't dark; both nullability badges now use fixed, guaranteed-contrast colors.

## [0.10.1] - 2026-10-24

### Added

- Collapsible schema groups in the Explorer's Objects list — click a schema header to collapse/expand it, state persists across filter and reindex re-renders.

### Fixed

- Unchecking a type filter on a database with many objects did an O(n²) DOM scan to find each row, freezing the UI (~400ms+ on 9,000 objects, worse every keystroke). Replaced with a name → element map built once per render.

## [0.10.0] - 2026-10-24

### Added

- The Objects (raw JSON index) modal is now a collapsible tree instead of a flat pretty-printed dump: containers start collapsed with a one-line preview and expand on click, with children built lazily so opening the modal stays cheap regardless of database size.

## [0.9.2] - 2026-10-23

### Fixed

- Objects-view responsiveness on large databases.
- `large_db_test.sql` (a manual test fixture) is now excluded from the packaged VSIX.

## [0.9.1] - 2026-10-23

### Fixed

- The dependency **Graph** tab loaded `viz.js` from `cdnjs.cloudflare.com` at runtime. On a machine without internet access, or behind a proxy/firewall that blocks that host (common on corporate networks), the graph silently failed to render. `viz.js` is now vendored locally alongside the other graph libraries (dagre, cytoscape).
- Added a `Content-Security-Policy` to the webview, restricting scripts and styles to the extension's own bundled resources now that nothing is loaded from a CDN.
- Removed a stray `"# sqlwayfarer"` line left over from the repository's initial GitHub setup, which rendered at the bottom of this README.

### Changed

- `USE [database]` now doubles a literal `]` in the database name before building the identifier, closing a theoretical injection vector if a database name itself contains `]`.

## [0.9.0] - 2026-10-23

### Added

- **Tabbed multi-result-sets**: the Query tool now renders multiple result sets as tabs, with a hover tooltip naming the statement that produced each one.
- **SQL syntax highlighting** in the query editor, via a lightweight overlay on the textarea.
- **Cross-database autocomplete**: three-part `Database.Schema.Object` references now resolve across other databases on the same connection.

### Changed

- Autocomplete no longer suggests stored procedures outside an `EXEC` context.
- The dependency index is no longer built automatically on every connection — it only starts when the user opens the Explorer tab. The per-object dependency scan now runs 8-way concurrent instead of one round-trip at a time.
- **UI**: the top toolbar is now a single contextual bar whose action buttons swap between Explorer and Query depending on the active tab, reclaiming vertical space for the query editor. The app now lands on the Query tab after connecting, with Query ordered before Explorer.

## [0.8.9] - 2026-07-07

### Changed

- Restored the native Marketplace **Q & A** tab (removed the redirect to GitHub Issues).

## [0.8.8] - 2026-07-07

### Changed

- Marketplace listing refresh: the extension description, search keywords, and categories now reflect what the extension actually does today — column-level lineage, trigger-aware table footprints, the script generator, and the data-dictionary export (the previous one-liner predated all of them). The Marketplace **Q & A** tab now points to GitHub Issues, matching the stated feedback channel.

## [0.8.7] - 2026-07-07

### Improved

- **Table Footprint legend**: the graph legend now groups the table chips under "Tables" and adds an "Edges" group with line samples that mirror the graph's edge styles (writes, reads, FK relationship, possible), so the diagram is readable without guessing what each line means.

### Changed

- **Full data dictionary is now exported as a folder of files instead of one giant `.md`.** With the per-table Mermaid ER diagrams, a large database produced a single document with hundreds of `mermaid` blocks, which chokes Markdown viewers (VS Code preview, GitHub, Obsidian). The full export now writes a `<database>-data-dictionary-full/` folder: a `README.md` index (header, coverage, model summary, user-defined types, and a per-schema list of the page files) plus one file per page of objects. Each category is paginated with a hard cap (~40 tables per file), so no file ever carries more than ~40 diagrams; tables are grouped by name prefix (e.g. `Invoice_*`) so related tables stay together, degrading to alphabetical packing when there's no naming convention. Cross-object links (foreign keys, depends-on / referenced-by) resolve across files (`<file>#anchor`). The basic (unchecked) export is unchanged — still a single file.

## [0.8.6] - 2026-07-07

### Fixed

- The current database's on-disk index was deleted when the panel was closed (`dispose`), forcing a full rebuild on every reopen — very costly on large databases. The index is a persistent, checksum-validated cache and is now kept; staleness is handled by the schema checksum on next open. (Companion to the 0.8.5 `getDatabases` fix, which closed the other path that wiped a valid index.)

## [0.8.5] - 2026-07-07

### Added

- **Table Footprint** (a button on every procedure, function, and view): an interactive graph of every table the object reads and writes — following nested procedure/function/view calls and, crucially, the DML **trigger cascades** that fire when a table is written (a procedure that writes one table can silently touch a dozen more through triggers, and nobody sees it by reading the procedure). Tables are coloured by access — written, read, reached **only via a trigger**, or a low-confidence **possible** match. Three tabs:
  - **Graph**: the object-centric footprint with read / write / trigger-cascade edges and the FK relationships between the tables. A "Show reads" toggle isolates the writes and cascades.
  - **Schema**: a pure relational ER of the footprint tables, each entity listing its key columns (e.g. `BusinessEntityID (PK, FK)`).
  - **Tables**: lean per-table documentation (columns, types, nullability, defaults, PK/FK, and `MS_Description` descriptions), so you can analyze in place without opening the full Markdown export.

  Rendered with a locally vendored Cytoscape + dagre (no CDN). The analysis engine is fully unit-tested (trigger cascade, cycle handling, nested calls).
- **Dynamic-SQL name scan**: during indexing, qualified names (`schema.table`) of known objects that appear in a module's text but are not resolved by static analysis are recorded as low-confidence references — catching tables referenced only inside `EXEC` / `sp_executesql` strings. They surface as dashed **possible** tables in the Table Footprint (read/write direction unknown). The index format changed (**v3**): the first indexing after the update is a full rebuild.
- **Data dictionary — Full mode**: a "Full" checkbox next to the Dictionary button enriches the Markdown export with, per table, non-clustered/unique indexes, incoming foreign-key relations ("referenced by"), CHECK and UNIQUE constraints, triggers, a compact per-table Mermaid ER diagram (the table and its directly related tables, keys only — bounded so it stays readable on large schemas), plus a whole-database model summary, a User Defined Types section, and per-table row counts and size. The basic (unchecked) export is unchanged.
- **Auto-connect**: the last connection used is remembered and reconnected automatically when the panel opens; an "Auto-connect on startup" checkbox turns it off (the last connection stays pre-selected either way).

### Fixed

- A valid, up-to-date index was deleted and fully rebuilt after reconnecting to a database: the current database's index was cleared on every `getDatabases`, so a large database re-indexed from scratch after quitting and reconnecting. The redundant clear was removed — staleness is already handled by the schema checksum (incremental update).
- UI spacing: filter checkboxes, icon/label gaps on buttons (Dictionary and others), the "Used by" pill height, and the column-usage Copy button.

## [0.8.0] - 2026-07-05

### Added

- **Table statistics in the Explorer**:
  - The object list shows a badge next to each table with its row count and reserved size (e.g. `1.2M · 340 MB`), loaded with a single `sys.dm_db_partition_stats` query for the whole database right after the objects. Hovering the badge shows exact numbers.
  - The Structure tab shows a summary line under the table header with row count and disk usage breakdown (data, indexes, reserved), using the same formulas as `sp_spaceused`.
  - Both are metadata-based (no `COUNT(*)` scans) and best-effort: without `VIEW DATABASE STATE` permission the Explorer simply shows no badges.
- **Script generator**: a 📜 button on every object in the Explorer opens a menu of ready-to-edit scripts, inserted into the Query tab (without running): `SELECT` all columns, `INSERT`/`UPDATE` templates with typed placeholders and a PK-based `WHERE` for tables, full `CREATE TABLE` DDL (identity, computed columns, defaults, PK, secondary indexes, foreign keys with cascade rules), `EXEC` templates with declared `OUTPUT` parameters for procedures, call templates for scalar and table-valued functions, and the `CREATE` definition for views/procedures/functions.
- **Column-level lineage** ("what breaks if I rename this column?"): the background indexer now parses every view/procedure/function/trigger definition (Babelfish T-SQL grammar) and records which columns of which tables each object reads or writes. The Columns table of the table details gains a **Used by** column: a badge with the number of referencing objects (✍ marks writers, `~` marks ambiguous unqualified references); clicking it lists the objects and jumps to them in the Explorer. Alias resolution handles `UPDATE alias ... FROM Table alias`, CTE names are excluded, MERGE targets and `inserted`/`deleted` trigger pseudo-tables are resolved to their real tables. The index format changed (v2): the first indexing after the update is a full rebuild.
- **Dev tooling**: `scripts/print-ast.js` prints the pruned ANTLR parse tree of a T-SQL script next to the `analyzeOperations`/`analyzeColumns` results, to investigate parser edge cases (`node scripts/print-ast.js --sql "..."`).

## [0.7.4] - 2026-07-05

### Added

- **Ctrl+F search** in the panel (VS Code's native find widget): searches code definitions, query results and object lists.

### Fixed

- Explorer filtering: schema badges now show filtered counts ("3 of 15"), schemas with no matching object are hidden, and an explicit "no match" message replaces the empty list.

### Removed

- Expand/Collapse button in the Code tab: the code area now always fills the available height, making the button pointless.

## [0.7.2] - 2026-07-05

### Added

- **Copy / CSV export of query results**: every result set now has a 📋 Copy button (tab-separated, pastes straight into Excel) and a ⬇ CSV button (RFC 4180 escaping, UTF-8 BOM so Excel decodes accents correctly).
- **Destructive statement guardrails**: `UPDATE`/`DELETE` without a `WHERE` clause (detected by the T-SQL parser, so subqueries and multi-statement batches are analyzed correctly), `TRUNCATE TABLE` and `DROP` now require an explicit confirmation before execution.
- **Search in code**: a "Search in code" toggle in the Explorer searches inside view / procedure / function / trigger definitions (`sys.sql_modules`), answering "where is this column or table used?". Wildcards in the search text are escaped and matched literally.

## [0.7.1] - 2026-07-05

### Added

- **Go to definition**: Ctrl+Click (Cmd+Click on macOS) on an object name in the query editor jumps to that object in the Explorer. Aliases are resolved (`FROM Employee e` → Ctrl+Click on `e` opens `Employee`).
- **Incremental indexing**: when the schema changes, only added or modified objects (per-object checksum on name, type and `modify_date`) are re-analyzed; unchanged objects keep their cached dependencies and dropped objects are pruned. A full rebuild now only happens on first indexing or Force Reindex.

## [0.7.0] - 2026-07-05

### Added

- **Query tool overhaul**
  - Multiple result sets: scripts with several `SELECT` statements now render every grid, with `PRINT`/informational messages shown below the results.
  - Row limit selector (100 / 1 000 / 5 000 / 10 000) backed by streaming execution: rows beyond the cap are counted but never accumulate in memory.
  - Cancel button that actually interrupts the running query server-side, plus a 5-minute safety timeout.
  - Execution time in the status line; SQL error messages now carry the correct line number.
  - Persisted query history (last 50 queries per workspace) with one-click recall and a clear option.
  - Resizable editor: drag the splitter between the SQL editor and the results grid, double-click to reset.
- **SQL autocompletion** in the query editor: tables/views/procedures/functions from the object index, schema-aware completion (`Sales.` → objects), column completion after a table name or alias (`FROM Employee e` → `e.` lists columns with types), SQL keywords, Ctrl+Space to trigger manually.
- **Data dictionary export** (📖 Dictionary button): generates a Markdown document of the whole database — tables and views with columns, types, defaults, primary/foreign keys, procedure and function parameters, cross-linked dependencies, and the `MS_Description` extended properties edited in the Comments tab. Includes a documentation-coverage summary and deterministic ordering for clean git diffs.

### Changed

- Dependency indexing now runs one `dm_sql_referenced_entities` query per object from the extension instead of a single server-side cursor batch: the progress bar reports real per-object progress and the new Cancel button in the indexing modal interrupts the operation immediately.

### Fixed

- Indexing progress bar was permanently stuck at 0% (the progress callback was never invoked).
- Objects (Raw JSON Index) modal: was capped at 500px wide and showed nested scrollbars; now uses the full wide layout with a single scrollbar and unwrapped JSON lines.
- Indexing modal showed a spurious horizontal scrollbar.
- Query toolbar controls were vertically misaligned.

## [0.6.x]

- Explorer with object search, filters and per-object "Top 10" peek.
- Dependency tree and graph visualization, impact analysis.
- Extended properties (comments) viewing and editing.
- Background object indexing with checksum-based caching.
- Basic query panel.
- Initial BabelfishSqlParser implementation and test suite.
