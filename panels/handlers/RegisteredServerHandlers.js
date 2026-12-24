'use strict';

const fs = require('fs').promises;
const { readCmsTree, changeCms, cmsServerEntry, findRegistered } = require('../../database/cmsAdmin');
const { planConnectionImport } = require('../../database/connectionImport');
const { buildServersCsv } = require('../../database/connectionCsv');
const { buildRegisteredServersFile } = require('../../database/regsrvrExport');
const GroupPaths = require('../../webview/groupPaths');

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

// The groups of the registered servers and the Central Management Servers, managed from
// the side panel. The servers themselves are in SavedConnectionHandlers, the imports in
// ConnectionImportHandlers. The dialogs are `ui` (see registeredServerUi.js).
class RegisteredServerHandlers {
    // createManager(): a ConnectionManager of its own, used to reach a CMS.
    // onChanged(): the list of saved connections changed.
    // openConnection(name): opens it in a tab.
    constructor(postMessage, connectionStorage, { createManager, ui, onChanged = async () => {}, openConnection = async () => {} }) {
        this._post = postMessage;
        this._storage = connectionStorage;
        this._createManager = createManager;
        this._ui = ui;
        this._onChanged = onChanged;
        this._openConnection = openConnection;
    }

    // Runs a change and says how it went: in the form when `form` is set, else above the list.
    async _change(form, task) {
        try {
            const message = await task();
            if (message === undefined) return;
            this._post({ command: 'registrationSaved', success: true, form, message });
        } catch (error) {
            this._post({ command: 'registrationSaved', success: false, form, message: error.message });
        }
    }

    // === Groups on this computer ============================================

    // original: the path of the group that is edited, null for a new one. description is left
    // out by a rename in the tree.
    handleSaveGroup({ parent, name, description, original = null, form = true }) {
        return this._change(form, async () => {
            await this._storage.saveGroup({ parent, name, description }, original);
            await this._onChanged();
            return `Group '${GroupPaths.name(name)}' saved.`;
        });
    }

    handleDeleteGroup(path) {
        return this._change(false, async () => {
            const held = this._storage.getSavedConnections().filter(c => c.group && GroupPaths.isInside(c.group, path)).length;
            const question = held
                ? `Delete the group "${GroupPaths.leaf(path)}" and the ${plural(held, 'server registration')} it holds?`
                : `Delete the group "${GroupPaths.leaf(path)}"?`;
            if (!await this._ui.confirmDelete(question, held ? 'Their passwords are deleted too. The servers are not touched.' : undefined)) return undefined;
            await this._storage.deleteGroup(path);
            await this._onChanged();
            return `Group '${GroupPaths.leaf(path)}' deleted.`;
        });
    }

    // One connection or one group to the group `to`, '' for the top.
    handleMove({ connection = null, group = null, to = '' }) {
        return this._change(false, async () => {
            if (group !== null) await this._storage.saveGroup({ parent: to, name: GroupPaths.leaf(group) }, group);
            else await this._storage.moveConnections([connection], to);
            await this._onChanged();
            return `Moved to ${to ? to.split('/').join(' / ') : 'Local Server Groups'}.`;
        });
    }

    // The servers of a group ('' for all), to a file.
    handleExport(group = '') {
        return this._change(false, async () => {
            const connections = this._storage.getSavedConnections().filter(c => !c.isCms && GroupPaths.isInside(c.group || '', group));
            const groups = this._storage.getGroups().filter(g => GroupPaths.isInside(g.path, group));
            if (connections.length === 0) throw new Error('There is no server to export here.');
            const file = await this._ui.pickExportFile(group ? GroupPaths.leaf(group) : 'registered-servers');
            if (!file) return undefined;
            const ssms = /\.regsrvr$/i.test(file);
            await fs.writeFile(file, ssms ? buildRegisteredServersFile(connections, groups) : buildServersCsv(connections), 'utf8');
            return `${plural(connections.length, 'server')} exported, without the passwords.`;
        });
    }

    // === Central Management Servers =========================================

    async _withCms(name, task) {
        const manager = this._createManager();
        try {
            await manager.connectWithSaved(name);
            return await task(manager);
        } finally {
            try { await manager.dispose(); } catch { /* nothing was open */ }
        }
    }

    async handleLoadCms(name) {
        try {
            this._post({ command: 'cmsLoaded', name, tree: await this._withCms(name, readCmsTree) });
        } catch (error) {
            const hint = /permission|denied/i.test(error.message) ? ' Reading it takes the ServerGroupReaderRole role in msdb.' : '';
            this._post({ command: 'cmsLoaded', name, error: error.message + hint });
        }
    }

    // action: see database/cmsAdmin.js. label: the name of what is deleted.
    handleCmsChange({ name, action, values, label, form = false }) {
        return this._change(form, async () => {
            if (/^delete/.test(action)) {
                const what = action === 'deleteGroup' ? `the group "${label}" and every server it holds` : `the server registration "${label}"`;
                if (!await this._ui.confirmDelete(`Delete ${what} from the Central Management Server "${name}"?`, 'Everyone who uses this Central Management Server is concerned. The servers themselves are not touched.')) return undefined;
            }
            const tree = await this._withCms(name, async manager => {
                await changeCms(manager, action, values);
                return readCmsTree(manager);
            });
            this._post({ command: 'cmsLoaded', name, tree });
            return 'The Central Management Server was updated.';
        });
    }

    // A server of a CMS is opened through a registration on this computer: it is where the way
    // of signing in is kept. It is made the first time, with the Windows account like in SSMS.
    async handleOpenCmsServer({ name, id, newQuery = false }) {
        try {
            const entry = cmsServerEntry(await this._withCms(name, readCmsTree), id);
            if (!entry) throw new Error('The server is not registered there any more. Refresh the Central Management Server.');
            const known = findRegistered(this._storage.getSavedConnections(), entry);
            let connection = known ? known.name : null;
            if (!connection) {
                const inGroup = { ...entry, group: GroupPaths.join(GroupPaths.name(name), entry.group) };
                const saved = this._storage.getSavedConnections();
                const [{ config, sameName }] = planConnectionImport(saved, [inGroup]);
                // The name is taken by another server: this one says where it comes from.
                if (sameName) {
                    config.name = `${entry.name} (${name})`;
                    for (let n = 2; saved.some(c => GroupPaths.same(c.name, config.name)); n++) config.name = `${entry.name} (${name} ${n})`;
                    Object.assign(config, planConnectionImport([], [inGroup])[0].config, { name: config.name });
                }
                await this._storage.saveConnections([config]);
                await this._onChanged();
                connection = config.name;
                this._post({ command: 'registrationSaved', success: true, form: false, message: `'${connection}' was added to Local Server Groups, where its way of signing in can be changed.` });
            }
            await this._openConnection(connection, { newQuery });
        } catch (error) {
            this._post({ command: 'registrationSaved', success: false, form: false, message: error.message });
        }
    }
}

module.exports = RegisteredServerHandlers;
