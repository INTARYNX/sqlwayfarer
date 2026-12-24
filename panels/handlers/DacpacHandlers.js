/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runSqlPackage, extractArgs, exportArgs, importArgs, scriptArgs } = require('../../database/sqlPackage');
const { parseDeployReport } = require('../../database/deployReport');

// === DACPAC and BACPAC files ===
//
// The DACPAC view of the Compare tab, and the "Data-tier Application" entries of the instance
// tree. The work is done by SqlPackage, when it is on the computer. A database that exists is
// never changed from here: the script that makes it like a DACPAC goes to the editor. Only
// "Import" writes to the server, in a database it creates, after a yes.
//
// `ui` holds the dialogs (see dacpacUi.js), findTool() gives the path of SqlPackage or null.

const NAME_MAX = 128;
const fileName = name => String(name).replace(/[<>:"/\\|?*]/g, '_').split('').map(c => (c.charCodeAt(0) < 32 ? '_' : c)).join('');

class DacpacHandlers {
    constructor(post, { connectionManager, ui, findTool, run = runSqlPackage, onDatabaseCreated = () => {} }) {
        this._post = post;
        this._connectionManager = connectionManager;
        this._ui = ui;
        this._findTool = findTool;
        this._run = run;
        this._onDatabaseCreated = onDatabaseCreated;
        this._comparing = null;   // the AbortController of the comparison that runs
    }

    dispose() {
        this.handleCancel();
    }

    handleGetTool() {
        this._post({ command: 'dacpacTool', path: this._findTool() });
    }

    // The tool, or null once the user was offered to install it.
    async _tool() {
        const tool = this._findTool();
        if (!tool) await this._ui.offerInstall();
        return tool;
    }

    async handleInstall() {
        await this._ui.offerInstall();
        this.handleGetTool();
    }

    async handlePickDacpac() {
        const file = await this._ui.openFile('dacpac');
        if (file) this._post({ command: 'dacpacPicked', path: file });
    }

    // What the database lacks to be like the file: the report, and the script.
    async handleCompare(database, file, dropExtra, allowDataLoss) {
        const fail = (message, cancelled = false) => this._post({ command: 'dacpacFailed', database, path: file, message, cancelled });
        if (!database || !file) { fail('Pick a database and a DACPAC file.'); return; }
        if (this._comparing) { fail('A comparison is running.'); return; }
        const tool = this._findTool();
        if (!tool) { this.handleGetTool(); fail('SqlPackage was not found.'); return; }
        const controller = this._comparing = new AbortController();
        const startedAt = Date.now();
        let folder = null;
        try {
            folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlwayfarer-'));
            const scriptPath = path.join(folder, 'script.sql');
            const reportPath = path.join(folder, 'report.xml');
            const client = await this._connectionManager.clientConnection(database);
            await this._run(tool, scriptArgs(client, file, { scriptPath, reportPath, dropExtra: dropExtra === true, allowDataLoss: allowDataLoss === true }), {
                signal: controller.signal,
                onLine: text => { if (!text.startsWith('***')) this._post({ command: 'dacpacProgress', text }); }
            });
            const read = async name => (await fs.promises.readFile(name, 'utf8')).replace(/^\uFEFF/, '');
            const report = parseDeployReport(await read(reportPath));
            this._post({ command: 'dacpacResult', database, path: file, ...report, script: await read(scriptPath), durationMs: Date.now() - startedAt });
        } catch (error) {
            fail(error.message, error.cancelled === true);
        } finally {
            this._comparing = null;
            if (folder) await fs.promises.rm(folder, { recursive: true, force: true }).catch(() => {});
        }
    }

    handleCancel() {
        if (this._comparing) this._comparing.abort();
    }

    // === The files made from a database ===

    handleExtract(database) { return this._write(database, 'dacpac', extractArgs, `Extracting the schema of ${database}`); }

    handleExport(database) { return this._write(database, 'bacpac', exportArgs, `Exporting ${database}, schema and data`); }

    // Written beside the file that was chosen, and put in its place once it is whole: a file
    // that is replaced is still there when the tool fails or is stopped.
    async _write(database, kind, args, title) {
        if (!database) return;
        const tool = await this._tool();
        if (!tool) return;
        const target = await this._ui.saveFile(kind, `${fileName(database)}.${kind}`);
        if (!target) return;
        const partial = path.join(path.dirname(target), `~${process.pid}-${Date.now()}.${kind}`);
        try {
            const client = await this._connectionManager.clientConnection(database);
            await this._ui.progress(title, (signal, onLine) => this._run(tool, args(client, partial), { signal, onLine }));
            await fs.promises.rename(partial, target);
            await this._ui.done(`${path.basename(target)} was written.`, target);
        } catch (error) {
            await fs.promises.rm(partial, { force: true }).catch(() => {});
            if (!error.cancelled) this._ui.error(`${path.basename(target)} was not written: ${error.message}`);
        }
    }

    // === A database made from a BACPAC ===

    async handleImport() {
        const tool = await this._tool();
        if (!tool) return;
        const file = await this._ui.openFile('bacpac');
        if (!file) return;
        try {
            const { recordset } = await this._connectionManager.executeQuery('SELECT name FROM sys.databases');
            const taken = new Set((recordset || []).map(row => row.name.toLowerCase()));
            const problem = value => {
                const name = String(value || '').trim();
                if (!name) return 'Type the name of the new database.';
                if (name.length > NAME_MAX) return `A name has ${NAME_MAX} characters at most.`;
                return taken.has(name.toLowerCase()) ? 'This database exists already: a BACPAC is imported in a new one.' : null;
            };
            const suggested = path.basename(file, path.extname(file));
            const answer = await this._ui.ask(`Name of the new database, made from ${path.basename(file)}`, problem(suggested) ? `${suggested}_import` : suggested, problem);
            if (answer === undefined || answer === null) return;
            const database = answer.trim();
            if (problem(database)) { this._ui.error(problem(database)); return; }
            const server = this._connectionManager.getServerName();
            if (!(await this._ui.confirm(`Create the database ${database} on ${server}?`, `SqlPackage creates it, then copies the tables and the rows of ${path.basename(file)}. No other database is touched.`, 'Import'))) return;
            const client = await this._connectionManager.clientConnection(database);
            try {
                await this._ui.progress(`Importing ${path.basename(file)} into ${database}`, (signal, onLine) => this._run(tool, importArgs(client, file), { signal, onLine }));
            } catch (error) {
                const rest = `If ${database} was created, it is not complete: delete it before you try again.`;
                this._ui.error(error.cancelled ? `The import was stopped. ${rest}` : `The import failed: ${error.message}\n${rest}`);
                this._onDatabaseCreated();
                return;
            }
            this._onDatabaseCreated();
            await this._ui.done(`The database ${database} was created.`);
        } catch (error) {
            this._ui.error(`The import failed: ${error.message}`);
        }
    }
}

module.exports = DacpacHandlers;
