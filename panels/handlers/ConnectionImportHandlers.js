'use strict';

const fs = require('fs').promises;
const { readCmsServers } = require('../../database/cmsImport');
const { parseRegisteredServersFile } = require('../../database/regsrvrImport');
const { planConnectionImport } = require('../../database/connectionImport');
const { parseServersCsv, CSV_TEMPLATE } = require('../../database/connectionCsv');
const { decodeImportBuffer } = require('../../database/csvImport');
const { addCmsEntries } = require('../../database/cmsAdmin');
const GroupPaths = require('../../webview/groupPaths');

const MAX_FILE_BYTES = 5000000;

// Imports connections from a CSV file, from the registered servers of SSMS (its own, or
// a .regsrvr file) or from a Central Management Server, into the saved connections or into
// a Central Management Server. The dialogs are `ui`
// (VS Code's own pickers, see connectionImportUi.js); the reading is in
// database/connectionCsv.js, regsrvrImport.js and cmsImport.js.
class ConnectionImportHandlers {
    // createManager(): a ConnectionManager of its own, used to read the CMS.
    // onImported(): the list of saved connections changed. onCmsChanged(name): that CMS did.
    constructor(postMessage, connectionStorage, { createManager, ui, onImported = async () => {}, onCmsChanged = async () => {} }) {
        this._post = postMessage;
        this._storage = connectionStorage;
        this._createManager = createManager;
        this._ui = ui;
        this._onImported = onImported;
        this._onCmsChanged = onCmsChanged;
    }

    // target: { group } to put them in a group, { cms, groupId } for a Central Management Server.
    async handleImportConnections(target = {}) {
        try {
            const source = await this._ui.pickSource();
            if (!source) return;
            if (source === 'template') { await this._writeTemplate(); return; }
            const found = source === 'cms' ? await this._readCms() : await this._readFile(source);
            if (!found) return;
            if (target.cms) await this._offerToCms(found, target);
            else await this._offer(found, target.group || '');
        } catch (error) {
            console.error('Connection import failed:', error);
            this._ui.error(`Import failed: ${error.message}`);
        }
    }

    // { entries, skipped } of the Central Management Server, or null (said to the user).
    async _readCms() {
        const saved = this._storage.getSavedConnections();
        if (saved.length === 0) {
            this._ui.info('Save the connection to the Central Management Server first, then import from it.');
            return null;
        }
        const name = await this._ui.pickCmsConnection(saved);
        if (!name) return null;
        const manager = this._createManager();
        try {
            await manager.connectWithSaved(name);
            const found = await readCmsServers(manager);
            if (found.entries.length === 0) {
                this._ui.info(found.skipped.length
                    ? `No server of the Central Management Server of '${name}' can be imported (${found.skipped[0].reason}).`
                    : `No registered server in the Central Management Server of '${name}'.`);
                return null;
            }
            return found;
        } catch (error) {
            this._ui.error(`Could not read the Central Management Server of '${name}': ${error.message}${/permission|denied/i.test(error.message) ? ' (reading it takes the ServerGroupReaderRole role in msdb)' : ''}`);
            return null;
        } finally {
            try { await manager.dispose(); } catch { /* nothing was open */ }
        }
    }

    async _writeTemplate() {
        const file = await this._ui.pickTemplateFile();
        if (!file) return;
        await fs.writeFile(file, CSV_TEMPLATE, 'utf8');
        await this._ui.showFile(file);
    }

    // source: 'csv', 'file' (.regsrvr) or 'ssms' (what SSMS keeps on this computer).
    async _readFile(source) {
        const file = source === 'ssms' ? await this._ui.pickSsmsStore() : await this._ui.pickFile(source);
        if (!file) return null;
        let text;
        try {
            const stat = await fs.stat(file);
            if (stat.size > MAX_FILE_BYTES) throw new Error('the file is too large');
            text = decodeImportBuffer(await fs.readFile(file));
        } catch (error) {
            this._ui.error(`Cannot read the file: ${error.message}`);
            return null;
        }
        const parsed = source === 'csv' ? parseServersCsv(text) : parseRegisteredServersFile(text);
        if (parsed.entries.length === 0) {
            this._ui.error(parsed.errors[0] || `No server of the file can be imported (${parsed.skipped[0].name}: ${parsed.skipped[0].reason}).`);
            return null;
        }
        return parsed;
    }

    async _offer({ entries, groups = [], skipped, passwords }, into) {
        const placed = into ? entries.map(entry => ({ ...entry, group: entry.group ? GroupPaths.join(into, entry.group) : into })) : entries;
        const plan = planConnectionImport(this._storage.getSavedConnections(), placed);
        const chosen = await this._ui.pickEntries(plan);
        if (!chosen || chosen.length === 0) return;

        const result = await this._storage.saveConnections(chosen.map(item => item.config));
        const overwritten = chosen.filter(item => item.sameName && result.saved.includes(item.config.name)).length;
        // The groups of the file that have something to say, or that are empty on purpose.
        const described = groups.filter(group => group.description || !entries.some(entry => entry.group && GroupPaths.isInside(entry.group, group.path)));
        if (described.length) await this._storage.addGroups(described.map(group => ({ ...group, path: GroupPaths.join(into, group.path) })));
        this._said({ added: result.saved.length - overwritten, overwritten, failed: result.failed.length }, skipped, passwords);
        await this._onImported();
    }

    // What was left out is named: a line of a file is found again by it.
    _said(counts, skipped, passwords) {
        const message = { command: 'connectionsImported', ...counts, skipped: skipped.length };
        if (skipped.length) message.reasons = skipped.slice(0, 5).map(item => `${item.name}: ${item.reason}`);
        if (passwords) message.passwords = true;
        this._post(message);
    }

    async _offerToCms({ entries, skipped, passwords }, { cms, groupId }) {
        const chosen = await this._ui.pickEntries(planConnectionImport([], entries), cms);
        if (!chosen || chosen.length === 0) return;
        const manager = this._createManager();
        try {
            await manager.connectWithSaved(cms);
            const result = await addCmsEntries(manager, groupId, chosen.map(item => item.entry));
            this._said({ added: result.added, overwritten: 0, failed: result.failed.length }, [
                ...result.failed, ...skipped,
                ...(result.existing ? [{ name: `${result.existing} already there`, reason: 'left as they are' }] : [])
            ], passwords);
        } finally {
            try { await manager.dispose(); } catch { /* nothing was open */ }
        }
        await this._onCmsChanged(cms);
    }
}

module.exports = ConnectionImportHandlers;
