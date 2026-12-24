'use strict';

const CONNECTIONS_KEY = 'sqlwayfarer.connections';
const GROUPS_KEY = 'sqlwayfarer.connectionGroups';
const { normalizeConnectionConfig } = require('../database/connectionString');
const GroupPaths = require('../webview/groupPaths');

// Passwords are stored in VS Code secrets API; only non-sensitive config goes in the connections map.
// The secret storage is shared by every window of VS Code: a change is read from it before it is
// made (not from what this window loaded long ago), and a change made by another window is picked up.
class ConnectionStorage {
    constructor(context) {
        this._context = context;
        this._savedConnections = new Map();
        // Path of a group -> its description. A connection carries the path of its own; the
        // groups are kept too, so that one without a server stays, like in SSMS.
        this._groups = new Map();
        this._storedGroups = '[]';
        this._listeners = new Set();
        // Writes go one after the other, each from what the previous one left.
        this._queue = Promise.resolve();
        // The subscription to the changes another window makes, released when
        // the storage is disposed.
        this._secretsListener = null;
    }

    async initialize() {
        await this._loadSavedConnections();
        const onDidChange = this._context.secrets.onDidChange;
        if (typeof onDidChange === 'function') {
            // The reload goes through the write queue like every other write:
            // reloading outside of it would replace the connections while a
            // save was in flight, and the save would then write back the
            // reloaded map - the change the user just made would be lost,
            // and the save would still answer "success".
            this._secretsListener = onDidChange.call(this._context.secrets, event => {
                if (event.key !== CONNECTIONS_KEY && event.key !== GROUPS_KEY) return;
                this._exclusively(async () => {
                    for (const listener of this._listeners) listener();
                }).catch(error => {
                    console.warn('Could not read the connections changed by another window:', error.message);
                });
            });
        }
    }

    // Stops listening to the changes another window makes. The storage lives
    // as long as the extension does, so this is only called when it is
    // disposed.
    dispose() {
        if (this._secretsListener && typeof this._secretsListener.dispose === 'function') {
            this._secretsListener.dispose();
            this._secretsListener = null;
        }
        this._listeners.clear();
    }

    // listener() is called when the saved connections changed, whoever made it.
    // Returns the function that stops listening.
    onDidChange(listener) {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    _exclusively(task) {
        const run = this._queue.then(async () => {
            await this._loadSavedConnections();
            return task();
        });
        this._queue = run.catch(() => {});
        return run;
    }

    async saveConnection(connectionConfig, originalName = null) {
        try {
            return await this._exclusively(() => this._saveConnection(connectionConfig, originalName));
        } catch (error) {
            return { success: false, message: `Failed to save connection: ${error.message}` };
        }
    }

    async _saveConnection(connectionConfig, originalName) {
        try {
            const normalizedConfig = { ...normalizeConnectionConfig(connectionConfig) };
            // passwordFrom: the copy of a connection starts with the password of the original.
            const { name, password, passwordFrom } = normalizedConfig;
            delete normalizedConfig.passwordFrom;
            if (!name) throw new Error('Connection name is required');

            const isRename = !!originalName && originalName !== name;

            // A name that is taken is not overwritten (with its password): neither by
            // a new connection, nor by renaming another one onto it.
            if (name !== originalName && this._savedConnections.has(name)) {
                return { success: false, message: `A connection named '${name}' already exists.` };
            }

            // On a rename without a newly typed password, carry over the existing secret
            // instead of leaving the new entry without one and the old secret orphaned.
            let secretToStore = password;
            if (!secretToStore && isRename) {
                secretToStore = await this.getConnectionPassword(originalName);
            }
            if (!secretToStore && !originalName && passwordFrom && normalizedConfig.authType === 'sql') {
                secretToStore = await this.getConnectionPassword(passwordFrom);
            }
            if (secretToStore) {
                await this._context.secrets.store(`sqlwayfarer.password.${name}`, secretToStore);
            }

            this._savedConnections.set(name, { ...normalizedConfig, password: undefined });

            if (isRename) {
                await this._context.secrets.delete(`sqlwayfarer.password.${originalName}`);
                this._savedConnections.delete(originalName);
                // Keep the auto-connect pointer valid across a rename.
                if (this.getLastConnectionName() === originalName) {
                    await this.setLastConnectionName(name);
                }
            }

            await this._persistConnections();
            return { success: true, message: `Connection '${name}' saved successfully!` };
        } catch (error) {
            return { success: false, message: `Failed to save connection: ${error.message}` };
        }
    }

    // Several connections at once (an import), written to the secret storage
    // once instead of once each. No password is touched: an entry over a
    // connection of the same name was merged before it got here (see
    // mergeIntoExisting), so the password the user saved stays with it.
    // Returns the names that were saved and the ones refused (no name).
    async saveConnections(configs) {
        return this._exclusively(() => this._saveConnections(configs));
    }

    async _saveConnections(configs) {
        const before = new Map(this._savedConnections);
        const saved = [];
        const failed = [];
        for (const config of configs) {
            if (!config || !config.name) { failed.push((config && config.name) || ''); continue; }
            const normalized = normalizeConnectionConfig(config);
            this._savedConnections.set(normalized.name, { ...normalized, password: undefined });
            saved.push(config.name);
        }
        try {
            await this._persistConnections();
        } catch (error) {
            this._savedConnections = before;
            throw error;
        }
        return { saved, failed };
    }

    async deleteConnection(connectionName) {
        try {
            return await this._exclusively(() => this._deleteConnection(connectionName));
        } catch (error) {
            return { success: false, message: `Failed to delete connection: ${error.message}` };
        }
    }

    async _deleteConnection(connectionName) {
        try {
            if (!connectionName) throw new Error('Connection name is required');
            // The secret is only dropped once the connection is known to be
            // there: deleting a name that does not exist must not erase the
            // password of another connection that happens to share it.
            if (!this._savedConnections.has(connectionName)) {
                throw new Error(`Connection '${connectionName}' not found`);
            }
            await this._context.secrets.delete(`sqlwayfarer.password.${connectionName}`);
            this._savedConnections.delete(connectionName);
            // Drop the auto-connect pointer if it referenced the deleted connection.
            if (this.getLastConnectionName() === connectionName) {
                await this.setLastConnectionName(null);
            }
            await this._persistConnections();
            return { success: true, message: `Connection '${connectionName}' deleted successfully!` };
        } catch (error) {
            return { success: false, message: `Failed to delete connection: ${error.message}` };
        }
    }

    // === Groups ==============================================================

    // [{ path, description }], in the order of their names, the parents first.
    getGroups() {
        return [...this._allGroups()].map(([path, description]) => ({ path, description }))
            .sort((a, b) => GroupPaths.compare(a.path, b.path));
    }

    _allGroups() {
        const all = new Map(this._groups);
        const paths = [...all.keys(), ...[...this._savedConnections.values()].map(config => config.group || '')];
        for (const path of paths) for (const part of GroupPaths.chain(path)) if (!all.has(part)) all.set(part, '');
        return all;
    }

    // Adds a group, or gives another name, description or parent to the one at `original`:
    // what it holds follows.
    saveGroup({ parent = '', name, description }, original = null) {
        return this._exclusively(async () => {
            const leaf = GroupPaths.name(name);
            if (!leaf) throw new Error('Enter a name.');
            const path = GroupPaths.join(parent, leaf);
            const taken = [...this._groups.keys()].find(other => GroupPaths.same(other, path) && other !== original);
            if (taken) throw new Error(`There is already a group named '${GroupPaths.leaf(taken)}' here.`);
            if (original !== null) {
                if (!this._groups.has(original)) throw new Error(`The group '${GroupPaths.leaf(original)}' does not exist any more.`);
                if (GroupPaths.isInside(parent, original)) throw new Error('A group cannot be moved into itself.');
                this._groups = new Map([...this._groups].map(([key, value]) => [GroupPaths.rebase(key, original, path), value]));
                for (const [key, config] of this._savedConnections) {
                    if (config.group && GroupPaths.isInside(config.group, original)) this._savedConnections.set(key, { ...config, group: GroupPaths.rebase(config.group, original, path) });
                }
            }
            if (description !== undefined || !this._groups.has(path)) this._groups.set(path, String(description || '').trim());
            await this._persistConnections();
            return path;
        });
    }

    // Groups found in a file: only what is not there yet is added.
    addGroups(groups) {
        return this._exclusively(async () => {
            for (const { path, description } of groups) if (path && !this._groups.get(path)) this._groups.set(path, description || '');
            await this._persistConnections();
        });
    }

    // With every group and every connection it holds, and their passwords.
    deleteGroup(path) {
        return this._exclusively(async () => {
            const names = [...this._savedConnections].filter(([, config]) => config.group && GroupPaths.isInside(config.group, path)).map(([name]) => name);
            for (const name of names) this._savedConnections.delete(name);
            for (const key of [...this._groups.keys()]) if (GroupPaths.isInside(key, path)) this._groups.delete(key);
            await this._persistConnections();
            for (const name of names) await this._context.secrets.delete(`sqlwayfarer.password.${name}`);
            if (names.includes(this.getLastConnectionName())) await this.setLastConnectionName(null);
            return names;
        });
    }

    moveConnections(names, group) {
        return this._exclusively(async () => {
            for (const name of names) {
                const config = this._savedConnections.get(name);
                if (config) this._savedConnections.set(name, { ...config, group });
            }
            await this._persistConnections();
        });
    }

    getSavedConnections() {
        return Array.from(this._savedConnections.entries()).map(([name, config]) => ({ name, ...config }));
    }

    getConnection(connectionName) {
        const config = this._savedConnections.get(connectionName);
        return config ? { name: connectionName, ...config } : null;
    }

    async getConnectionPassword(connectionName) {
        try {
            return await this._context.secrets.get(`sqlwayfarer.password.${connectionName}`);
        } catch (error) {
            console.error(`Error retrieving password for connection '${connectionName}':`, error);
            return null;
        }
    }

    hasConnection(connectionName) {
        return this._savedConnections.has(connectionName);
    }

    // Name of the last saved connection the user connected to, used to
    // pre-select and auto-connect on startup. Non-sensitive, so plain
    // globalState (shared across windows like the connections themselves).
    getLastConnectionName() {
        return this._context.globalState.get('sqlwayfarer.lastConnection') || null;
    }

    async setLastConnectionName(name) {
        await this._context.globalState.update('sqlwayfarer.lastConnection', name || undefined);
    }

    async _loadSavedConnections() {
        try {
            const json = await this._context.secrets.get(CONNECTIONS_KEY);
            this._savedConnections = json ? new Map(Object.entries(JSON.parse(json))) : new Map();
            this._storedGroups = await this._context.secrets.get(GROUPS_KEY) || '[]';
            this._groups = new Map(JSON.parse(this._storedGroups).map(({ path, description }) => [path, description || '']));
            this._groups = this._allGroups();
        } catch (error) {
            console.error('Error loading saved connections:', error);
            throw new Error(`Failed to load saved connections: ${error.message}`);
        }
    }

    async _persistConnections() {
        const groups = JSON.stringify(this.getGroups());
        if (groups !== this._storedGroups) {
            await this._context.secrets.store(GROUPS_KEY, groups);
            this._storedGroups = groups;
        }
        await this._context.secrets.store(CONNECTIONS_KEY, JSON.stringify(Object.fromEntries(this._savedConnections)));
    }
}

module.exports = ConnectionStorage;
