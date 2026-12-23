'use strict';

// === "Write with Claude", in the Domains tab ===
// The switches of ClaudeLink for the database on screen.
class ClaudeHandlers {
    // ui: { confirm(message, detail, action), copy(text), openClaude(prompt) or null }
    constructor(post, { link, connectionManager, ui }) {
        this._post = post;
        this._link = link;
        this._connectionManager = connectionManager;
        this._ui = ui;
    }

    handleState(database) {
        this._database = database;
        const server = this._connectionManager.isConnected() ? this._connectionManager.getServerName() : '';
        this._post({ command: 'claudeState', ...this._link.state(server, server ? database : null), canOpen: !!this._ui.openClaude });
    }

    // Something was read, or changed in another tab.
    refresh() {
        if (this._database !== undefined) this.handleState(this._database);
    }

    async handleInstall(installed) {
        try {
            if (installed) await this._link.install();
            else await this._link.uninstall();
        } catch (error) {
            this._post({ command: 'domainMessage', kind: 'error', message: `Claude Code could not be connected: ${error.message}` });
        }
        this.refresh();
    }

    async handleAccess(database, allowed, exclude) {
        try {
            if (!this._connectionManager.isConnected()) throw new Error('no active connection');
            const server = this._connectionManager.getServerName();
            const already = this._link.state(server, database).allowed;
            if (allowed && !already && !await this._ui.confirm(`Let Claude read the code of ${database}?`,
                `Claude Code will be able to read the names, the structure, the code and the descriptions of every object of ${database} on ${server}, except those you hide. `
                + 'What it reads is sent to Anthropic, under the account you use in Claude Code. The rows of the tables are never read, and passwords written in the code are masked when they can be recognized.', 'Allow')) return this.refresh();
            if (allowed) this._link.allow(server, database, exclude);
            else this._link.forbid(server, database);
        } catch (error) {
            this._post({ command: 'domainMessage', kind: 'error', message: `The access was not changed: ${error.message}` });
        }
        this.refresh();
    }

    // tables: the names chosen for a schema alone; without them, a whole domain is asked for.
    async handleAsk(database, subject, how, tables = null) {
        const about = String(subject || '').trim();
        const text = tables && tables.length ? `Write a schema for SQL Wayfarer with these tables of the ${database} database, and how they are linked: ${tables.join(', ')}\n${about ? `What it is for: ${about}\n` : ''}\n`
            + 'Use the sqlwayfarer tools: read "A schema only" in domain_guide first, find the links in the foreign keys then in the code, check the schema, then save it. '
            + `Write it in ${about ? 'the language of what it is for' : 'the language of the comments of the database'}.`
            : `Write a business domain for SQL Wayfarer about this subject of the ${database} database: ${about || 'the one you find most important'}\n\n`
            + 'Use the sqlwayfarer tools: read domain_guide first, study the code, check the domain, then save it. Write it in the language the subject is written in.';
        if (how === 'open' && this._ui.openClaude) return this._ui.openClaude(text);
        await this._ui.copy(text);
        this._post({ command: 'domainMessage', kind: 'success', message: 'The request is copied. Paste it in a new conversation of Claude Code.' });
    }

    async handleCopyCommand() {
        const server = this._connectionManager.isConnected() ? this._connectionManager.getServerName() : '';
        await this._ui.copy(this._link.state(server, null).manual);
        this._post({ command: 'domainMessage', kind: 'success', message: 'The command is copied. Run it in a terminal where Claude Code is installed.' });
    }
}

module.exports = ClaudeHandlers;
