# SQL Wayfarer

A SQL Server and Azure SQL client for VS Code, for the people who write T-SQL and maintain the database behind it. Free, open source, no telemetry.

![SQL Wayfarer: a procedure that only mentions two tables, shown touching five through the triggers it fires](images/banner.png)

[![VS Code Marketplace](https://vsmarketplacebadges.dev/version/intarynx.sqlwayfarer.svg)](https://marketplace.visualstudio.com/items?itemName=intarynx.sqlwayfarer)
[![CI](https://github.com/INTARYNX/sqlwayfarer/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/INTARYNX/sqlwayfarer/actions/workflows/ci.yml)
[![GitHub](https://img.shields.io/badge/GitHub-Repository-181717?logo=github)](https://github.com/intarynx/sqlwayfarer)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
![No telemetry](https://img.shields.io/badge/telemetry-none-blue)

## Why

Microsoft's tooling for SQL Server has never settled on who it is for, DBAs or developers. The polished tools for developers are commercial, and priced like it.

This is the tool its author wanted while maintaining a legacy database: hundreds of tables, procedures that call procedures, triggers nobody remembers. *What reads this column? What does this procedure really write? What fires when I delete a row?* It answers from the server's own metadata, in the editor you already have open.

- **Free.** No paid tier, no account, no licence key. It is not a product and will not become one.
- **No telemetry.** Nothing is collected, nothing is sent anywhere. The one exception is yours to make: an experimental feature, off by default, lets you connect Claude Code and allow it a database. What it then reads (structure and code, never the rows) goes to Anthropic.
- **Open source, MIT.**

## What it does

Coming from SSMS? The **Instance** panel on the left is laid out like its Object Explorer: the server, its databases, Tables, Views, Programmability, Security, SQL Server Agent. The box at the top filters the whole instance without losing your place, and each folder has its own filter (name, schema, dates). **New Query** is at the top and in every right click, next to Select Top 1000 Rows, Script Table as, Modify, Tasks and Reports. What differs is where it leads: each entry opens the tab below that deals with it.

The keys are those of SSMS too, while a SQL Wayfarer tab has the focus: F5 or Ctrl+E runs, Ctrl+L and Ctrl+M give the plans, Ctrl+N a new query, Ctrl+R hides the results, Ctrl+K Ctrl+C comments, F8 goes to the Instance panel, Alt+F1 runs `sp_help` on the selected object, and Ctrl+3 to Ctrl+0 run the queries you choose (`sqlwayfarer.keyboard.queryShortcuts`). Change any of them in the Keyboard Shortcuts of VS Code, or go back to the keys of VS Code with `sqlwayfarer.keyboard.profile`. The keyboard icon under the results lists the ones in use.

Six tabs. One rule everywhere: a button that writes never writes - it produces a script you read, and you run it yourself.

- **Query.** Several tabs and `.sql` files, one connection per tab like SSMS (a `BEGIN TRAN` stays open), estimated and actual execution plans, two plans compared side by side, `.sqlplan` files saved and opened, autocompletion, snippets (SQL Prompt files can be imported), formatting, session settings, CSV and JSON export. The graph of the tables a query reads, how they are joined and what its `EXEC`s reach. The result grid freezes and hides columns, tells you what a selection adds up to, and opens the cell under the cursor.
- **Explorer.** The objects of the database and, for each of them, the structure, the dependencies (tree and graph), the code and the comments. Search inside the code of every definition, and the column lineage: which views, procedures, functions and triggers read or write a column. The footprint window says what an object really touches: every table it reads and writes, through the nested calls and the triggers that fire. The same window lays the whole schema out with ELK, and lists the tables three ways: the ones on screen, the ones your code uses most, the others.
- **Compare.** What changed since a snapshot, what was created or altered lately, or what differs in the rows themselves, with a re-runnable script to repeat it elsewhere: tables, columns, keys, indexes, constraints, modules, synonyms, sequences and user types.
- **Management.** A dashboard of the server, 97 read-only reports, a live activity monitor and 202 scripts, grouped: server, high availability, database, table, view, procedure/function/trigger, index, security, maintenance. Health check, wait statistics, blocking, deadlocks, Query Store, backups and the restore paths they allow, Always On from its activation to the failover, log shipping, partitions, encryption, audits, logins and permissions, indexes to rebuild.
- **Agent.** 21 read-only reports and 51 scripts about SQL Server Agent: a timeline of what ran and what runs next, a job editor with its steps and schedules on one screen, the activity monitor, operators, alerts, proxies, credentials, error logs, multi-server administration.
- **Data Browser.** Read the rows of a table or a view, search them on the server, edit them; the changes are staged and the SQL is written for you. Import a CSV or a TXT file. Design a table, here or from a right click in the Explorer - columns, computed columns, descriptions, keys, every kind of index, foreign keys, CHECK constraints - with the script written beside the form as you edit, and everything that depends on a changed column put back as it was.

![Table Footprint: a procedure that only mentions two tables in its own code, shown touching five through two trigger cascades](table-footprint.jpg)

*`usp_PlaceOrder` only mentions `Orders` and `Inventory`. The Table Footprint graph follows the triggers it fires and shows the other three tables it actually touches.*

Three things are worth their own line:

- **Guardrails.** A confirmation before a `DELETE` without `WHERE`, a `DROP`, a `TRUNCATE`... and before every write on a connection marked *production*.
- **SQLCMD mode.** Opt-in, in the Query tab: `:setvar`, `$(var)`, `:r` to include a file of the script or of a workspace folder, and `:on error` to stop at the first failing batch. Off by default, the directives then go to the server untouched.
- **Data dictionary.** A Markdown export of the whole database.

Connections are a SQL login, Windows, Entra ID or a connection string, imported from a Central Management Server or from SSMS.

Where the analysis is unsure (dynamic SQL, an ambiguous name, a definition that did not parse), it says so instead of looking complete.

## Getting started

1. Install it from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=intarynx.sqlwayfarer).
2. Click the compass in the Activity Bar, add a connection, pick a database.

The dependency analysis needs a local index. It is never built behind your back: the Explorer offers **Build index** and says what it costs. Everything else works without it.

Needs VS Code 1.100+ and SQL Server 2017+ or Azure SQL. The Management and Agent tabs offer what your version and edition have: every one of their scripts is run by the CI on SQL Server 2017, 2019, 2022 and 2025. `db_datareader` is enough to browse; `VIEW DEFINITION` for code and dependencies.

## Privacy

No analytics, no crash reports. It only talks to the SQL Server you point it at (and the Microsoft sign-in of VS Code if you use Entra ID). Nothing is loaded from the internet; the index, history and drafts stay on your machine.

## Limits

It is young, and it says what it does not know. It is tested on AdventureWorks, on a generated 700-table database, on a live SQL Server in CI, and on a real work database - but not on enough production schemas to claim it works everywhere.

Dynamic SQL is followed only when the statement is a literal, or a variable given one literal and nothing else; a statement built at run time is only name-scanned. The footprint lists every path of the code it reads, so it can show more than one run does. A table written only in a `CATCH`, or in a trigger branch chosen by `IF UPDATE(column)` or by a test on `inserted` / `deleted`, is drawn with a dotted border: it is not written on every run. On AdventureWorks it never missed a table the server really modified. A wrong result on your database is the most useful bug report.

## Author

Made by [intarynx](https://www.intarynx.com), one developer who builds all kinds of things, not a company. Bugs and ideas: [GitHub Issues](https://github.com/intarynx/sqlwayfarer/issues). `AGENTS.md` explains how the repository is built and tested.

## License

[MIT](LICENSE). The third-party software it ships, and its licenses, are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
