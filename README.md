# SQL Wayfarer

<!-- auto:image:banner -->
![SQL Wayfarer: See what your code really touches. Sales.PlaceOrder writes 2 tables in its code, and 5 more through triggers](images/banner.png)
<!-- /auto -->

**A SQL Server and Azure SQL client for VS Code that shows what your code really touches.** Free, open source, no telemetry.

[![VS Code Marketplace](https://vsmarketplacebadges.dev/version/intarynx.sqlwayfarer.svg)](https://marketplace.visualstudio.com/items?itemName=intarynx.sqlwayfarer)
[![CI](https://github.com/INTARYNX/sqlwayfarer/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/INTARYNX/sqlwayfarer/actions/workflows/ci.yml)
[![GitHub](https://img.shields.io/badge/GitHub-Repository-181717?logo=github)](https://github.com/intarynx/sqlwayfarer)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
![No telemetry](https://img.shields.io/badge/telemetry-none-blue)

<!-- auto:image:footprint -->
![The code of Sales.PlaceOrder writes two tables; its Table footprint shows five more, reached through three triggers](images/readme/footprint.gif)
<!-- /auto -->

*This procedure writes two tables in its code. Its footprint shows the five others that the triggers write behind it.*

It was made to maintain a legacy database: hundreds of tables, procedures that call procedures, triggers nobody remembers. What reads this column? What does this procedure really write? What differs from last month? The answers come from the server's own metadata, in the editor you already have open.

**A button never changes your database behind your back.** The table designer, the row editor and the administration actions write a script. You read it, and you run it.

How it compares with SSMS and with the MSSQL extension of Microsoft: [189 features side by side](https://www.intarynx.com/blog/ssms-vs-mssql-extension-vs-sql-wayfarer/), with sources, and what it does not do.

## Get started

1. Install it from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=intarynx.sqlwayfarer).
2. Click the compass in the Activity Bar and add a connection: SQL login, Windows, Entra ID or a connection string. The panel is the *Registered Servers* of SSMS: groups, Central Management Servers, import from a CSV file or from SSMS, and export.
3. Pick a database. For the dependencies, open the **Explorer** and click **Build index**: it is never built without asking.

It needs VS Code <!-- auto:vscode -->1.100<!-- /auto --> or later, and SQL Server 2017 or later, or Azure SQL. `db_datareader` is enough to browse; the code and the dependencies also need `VIEW DEFINITION`.

## Write and run queries

<!-- auto:image:query -->
![A query typed with the autocompletion, run, and its rows](images/readme/query.gif)
<!-- /auto -->

- Autocompletion of tables, columns and joins, snippets in folders (those of SSMS and SQL Prompt can be imported), formatting.
- Several queries and `.sql` files, one connection per tab: a `BEGIN TRAN` stays open, as in SSMS.
- A result grid that filters, freezes columns, sums a selection and exports to CSV or JSON.
- A confirmation before a `DELETE` without `WHERE`, a `DROP` or a `TRUNCATE`, and before every write on a connection marked *production*.
- SQLCMD mode, when you turn it on: `:setvar`, `$(var)`, `:r`, `:on error`.

Estimated and actual plans open under the query. Save them as `.sqlplan`, or compare two side by side.

<!-- auto:image:plan -->
![The actual execution plan of a query, with the Instance panel on the left](images/readme/plan.png)
<!-- /auto -->

The **Instance** panel, on the left, is laid out like the Object Explorer of SSMS, right clicks included.

## Know what depends on what

For each object: its structure, its dependencies as a tree or a graph, its code, its comments. **Used by** lists the views, procedures, functions and triggers that read or write a column.

<!-- auto:image:explorer -->
![The Explorer on Sales.Orders: its columns, and the objects that use the column Status, with a pencil on those that write it](images/readme/explorer.png)
<!-- /auto -->

The schema around a procedure or a query is laid out for you, and you add the neighbours you want to see. The whole database can be exported as a Markdown data dictionary.

<!-- auto:image:schema -->
![The schema around a procedure, laid out with its keys and foreign keys](images/readme/schema.png)
<!-- /auto -->

## Change a table

Columns, keys, indexes, foreign keys and constraints, with the script written beside the form as you edit. What depends on a changed column is put back as it was.

<!-- auto:image:designer -->
![The table designer: a column is added and the type of UnitPrice changes; the script beside the form drops its CHECK constraint and puts it back](images/readme/designer.gif)
<!-- /auto -->

The **Data** tab reads, searches and edits the rows, and imports CSV files. There too, the changes are staged and become a script.

## Compare two databases

Against another database or a snapshot: tables, indexes, constraints, code, and the rows themselves. The differences become a script that can be run again elsewhere.

<!-- auto:image:compare -->
![Compare: what differs between two versions of the database, with the code of a changed procedure side by side](images/readme/compare.png)
<!-- /auto -->

Or against a **DACPAC** file: what would change in the database to be like the file, and the script. DACPAC and BACPAC files are also extracted, exported and imported. This part uses [SqlPackage](https://learn.microsoft.com/sql/tools/sqlpackage/sqlpackage), a free tool of Microsoft with its own license: it is not shipped with the extension, and its telemetry is turned off when the extension runs it.

## Look after the server

<!-- auto:image:management -->
![The overview of the server: health findings, backups, processor, blocking, and what to fix first](images/readme/management.png)
<!-- /auto -->

- **Management**: <!-- auto:managementReports -->98<!-- /auto --> read-only reports and <!-- auto:managementScripts -->202<!-- /auto --> scripts. Health, waits, blocking, deadlocks, Query Store, backups and restores, Always On, security, index maintenance, and a live activity monitor.
- **Agent**: <!-- auto:agentReports -->21<!-- /auto --> reports and <!-- auto:agentScripts -->51<!-- /auto --> scripts for SQL Server Agent. A timeline of the jobs, a job editor, operators, alerts, proxies.
- **Recorder**: what an application really sends while you use it, in place of the Profiler. Its calls are put together (`GetCustomer` ×240), with their time, their errors and their values, and each one opens as a query you can run. It listens to who you choose, never to the whole server, and removes its event session at the end.

The scripts are tested by the CI on SQL Server <!-- auto:servers -->2017, 2019, 2022 and 2025<!-- /auto -->. What your version or edition does not have is greyed out.

## Keyboard shortcuts

The keys are those of SSMS while a SQL Wayfarer tab has the focus. Change any of them in the Keyboard Shortcuts of VS Code, or set `sqlwayfarer.keyboard.profile` to `vscode`.

<details>
<summary>The list</summary>
<!-- auto:shortcuts -->

| | | |
|---|---|---|
| **Run** | Run Query | `F5` `Ctrl+Enter` `Ctrl+E` |
|  | Cancel the Query | `Alt+Pause` |
|  | Check the Syntax | `Ctrl+F5` |
|  | Show the Estimated Plan | `Ctrl+L` |
|  | Include the Actual Plan (On/Off) | `Ctrl+M` |
|  | Change Database | `Ctrl+U` |
| **Results** | Show or Hide the Results | `Ctrl+R` |
|  | Go to the Results, or Back to the Editor | `F6` |
| **Queries** | New Query | `Ctrl+N` |
|  | Save the Query | `Ctrl+S` |
|  | Close the Query | `Ctrl+F4` |
|  | Next Open Query | `Ctrl+Alt+PageDown` |
|  | Previous Open Query | `Ctrl+Alt+PageUp` |
| **Text** | Comment the Lines | `Ctrl+K Ctrl+C` |
|  | Uncomment the Lines | `Ctrl+K Ctrl+U` |
|  | Make Uppercase | `Ctrl+Shift+U` |
|  | Make Lowercase | `Ctrl+Shift+L` |
|  | Format the Query | `Shift+Alt+F` |
|  | Insert a Snippet | `Ctrl+K Ctrl+X` |
|  | Go to Line | `Ctrl+G` |
|  | Refresh the Autocompletion | `Ctrl+Shift+R` |
| **Instance** | Show the Instance Panel | `F8` |
|  | Refresh the Instance Panel | `F5` |

<!-- /auto -->
</details>

`Alt+F1` runs `sp_help` on the selected object. `Ctrl+1` to `Ctrl+0` run the queries you choose in `sqlwayfarer.keyboard.queryShortcuts`.

## Privacy

No analytics, no crash reports, no account. The extension talks to the SQL Server you point it at, and to the Microsoft sign-in of VS Code if you use Entra ID. The index, the history and the drafts stay on your machine.

One exception, off by default: an experimental feature lets you connect Claude Code and allow it a database. What it then reads, structure and code but never the rows, goes to Anthropic.

## Limits

- **Dynamic SQL** is followed only when the statement is a literal, or a variable given a single literal. A statement built at run time is only searched for names, and those tables are marked *possible*.
- **The footprint lists every path of the code**, so it can show more than one run does. A table that is not written on every run has a dotted border.
- **The Proof tab of the footprint really runs the call you give it**, in a transaction that is rolled back, after asking you each time. It then marks what the run confirmed, what it did not see and what the code did not announce, such as a table named by dynamic SQL. A rollback does not undo everything: another server, a program, a job or an identity value. You are told before the run when the code can do one of these.
- **The Recorder** needs two permissions, `ALTER ANY EVENT SESSION` and `VIEW SERVER STATE`, and does not work on Azure SQL Database. The values of the calls can be personal data: they stay in memory, unless you export them. When thousands of calls come in each second some can be missed, and it says how many.
- **It is young.** It is tested on AdventureWorks, on a generated database of 700 tables, on live servers and on one real work database. If it is wrong on yours, that is the most useful [bug report](https://github.com/intarynx/sqlwayfarer/issues).

## About

Made by [intarynx](https://www.intarynx.com), one developer, not a company. There is no paid version. [AGENTS.md](AGENTS.md) explains how the repository is built and tested.

[MIT](LICENSE). The third-party software it ships is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
