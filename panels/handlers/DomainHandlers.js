'use strict';

const fs = require('fs').promises;
const { readDomain, serializeDomain, collectFacts, checkDomain, RULE_STATUSES } = require('../../database/businessDomain');

// === Domains tab ===========================================================
// Lists, opens, saves, exports and checks the business domains
// (database/businessDomain.js). Nothing is written to the database, and a
// snippet is only opened in a query tab by the page.
class DomainHandlers {
    // examplePath: the domain that comes with the extension.
    // ui: { pickFile(), saveFile(defaultName), confirm(message, detail, action) }
    constructor(post, { storage, connectionManager, examplePath, ui }) {
        this._post = post;
        this._storage = storage;
        this._connectionManager = connectionManager;
        this._examplePath = examplePath;
        this._ui = ui;
        // One change at a time: two quick clicks must not write over each other.
        this._queue = Promise.resolve();
    }

    async handleList(select) {
        try {
            const { domains, unreadable } = await this._storage.list();
            const example = await this._example();
            // The example leaves its place to the domains of the user on that database, the copy
            // made by reviewing it included: the queries would say everything twice.
            const kept = example && domains.some(d => d.database.toLowerCase() === example.database.toLowerCase());
            this._post({
                command: 'domainsList',
                domains: [...domains, ...(example && !kept ? [{ ...example, example: true }] : [])],
                unreadable,
                select: select || null
            });
        } catch (error) {
            this._fail(`The domains could not be read: ${error.message}`);
        }
    }

    async _example() {
        try {
            return readDomain(await fs.readFile(this._examplePath, 'utf8')).domain;
        } catch (error) {
            console.error('The example domain could not be read:', error.message);
            return null;
        }
    }

    async _get(database, id) {
        const domain = await this._storage.get(database, id);
        if (domain) return domain;
        const example = await this._example();
        if (example && example.id === id && example.database === database) return example;
        throw new Error('this domain is no longer there');
    }

    async handleOpenFile() {
        try {
            const file = await this._ui.pickFile();
            if (!file) return;
            const { domain, problems } = readDomain(await fs.readFile(file, 'utf8'));
            if (await this._storage.get(domain.database, domain.id).catch(() => true)) {
                const replace = await this._ui.confirm(`Replace the domain "${domain.title}"?`,
                    `There is already a domain "${domain.id}" for ${domain.database}. What was accepted or rejected in it is replaced by what the file says.`, 'Replace');
                if (!replace) return;
            }
            await this._storage.save(domain);
            await this.handleList({ database: domain.database, id: domain.id });
            this._post({ command: 'domainMessage', kind: problems.length ? 'warning' : 'success', message: [`"${domain.title}" is added.`, ...problems].join(' ') });
        } catch (error) {
            this._fail(`The domain could not be opened: ${error.message}`);
        }
    }

    handleRuleStatus(database, id, index, title, status) {
        this._queue = this._queue.then(async () => {
            try {
                if (!RULE_STATUSES.includes(status)) throw new Error('unknown answer');
                const domain = await this._get(database, id);
                // The title too: the file may have been replaced from another tab.
                const rule = domain.rules[index];
                if (!rule || rule.title !== title) throw new Error('the domain changed meanwhile, look at it again');
                rule.status = status;
                await this._storage.save(domain);
            } catch (error) {
                this._fail(`The answer was not saved: ${error.message}`);
            }
            await this.handleList();
        });
        return this._queue;
    }

    async handleExport(database, id) {
        try {
            const domain = await this._get(database, id);
            const file = await this._ui.saveFile(`${domain.database}-${domain.id}.domain.json`.replace(/[\\/:*?"<>|]+/g, '_'));
            if (!file) return;
            await fs.writeFile(file, serializeDomain(domain), 'utf8');
            this._post({ command: 'domainMessage', kind: 'success', message: `Saved to ${file}` });
        } catch (error) {
            this._fail(`The domain could not be saved: ${error.message}`);
        }
    }

    async handleDelete(database, id) {
        try {
            const domain = await this._get(database, id);
            if (!await this._ui.confirm(`Delete the domain "${domain.title}"?`, 'The rules you accepted or rejected go with it. The database is not touched.', 'Delete')) return;
            await this._storage.remove(database, id);
            await this.handleList();
        } catch (error) {
            this._fail(`The domain could not be deleted: ${error.message}`);
        }
    }

    // Compares the domain with `target`, a database of the connection.
    async handleCheck(database, id, target) {
        const answer = { command: 'domainChecked', database, id, target };
        try {
            const domain = await this._get(database, id);
            if (!this._connectionManager.isConnected()) throw new Error('no active connection');
            const run = async (sql, params) => (await this._connectionManager.executeQueryInDatabase(target, sql, params)).recordset || [];
            this._post({ ...answer, result: checkDomain(domain, await collectFacts(run, domain)) });
        } catch (error) {
            this._post({ ...answer, error: error.message });
        }
    }

    _fail(message) {
        this._post({ command: 'domainMessage', kind: 'error', message });
    }
}

module.exports = DomainHandlers;
