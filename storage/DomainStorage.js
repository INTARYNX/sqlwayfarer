'use strict';

const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const { readDomain, serializeDomain } = require('../database/businessDomain');

// === The business domains kept by the extension ============================
// One file per domain, <folder>/db_<database>/d_<id>.domain.json. The name of the
// database is the key, not the server: what is written on a development copy
// describes production too.
class DomainStorage {
    constructor(folder) {
        this._folder = folder;
    }

    // A name that is safe as a file, and still different when the original is.
    static fileName(value) {
        const safe = String(value).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 80);
        if (safe === value) return safe;
        return `${safe}_${crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 8)}`;
    }

    _path(database, id) {
        const file = name => DomainStorage.fileName(String(name).toLowerCase());
        return path.join(this._folder, `db_${file(database)}`, `d_${file(id)}.domain.json`);
    }

    // Every domain that can be read; a damaged file is reported, never fatal.
    async list() {
        const domains = [];
        const unreadable = [];
        for (const folder of await this._entries(this._folder)) {
            if (!folder.isDirectory()) continue;
            const directory = path.join(this._folder, folder.name);
            for (const file of await this._entries(directory)) {
                if (!file.name.endsWith('.domain.json')) continue;
                const fullPath = path.join(directory, file.name);
                try {
                    domains.push(readDomain(await fs.readFile(fullPath, 'utf8')).domain);
                } catch (error) {
                    unreadable.push(`${fullPath}: ${error.message}`);
                }
            }
        }
        return { domains, unreadable };
    }

    async _entries(directory) {
        try {
            return await fs.readdir(directory, { withFileTypes: true });
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }
    }

    async get(database, id) {
        try {
            return readDomain(await fs.readFile(this._path(database, id), 'utf8')).domain;
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
    }

    // Written beside, then renamed: a crash never leaves half a file.
    async save(domain) {
        const target = this._path(domain.database, domain.id);
        await fs.mkdir(path.dirname(target), { recursive: true });
        const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
        await fs.writeFile(temporary, serializeDomain(domain), 'utf8');
        await fs.rename(temporary, target);
    }

    async remove(database, id) {
        await fs.rm(this._path(database, id), { force: true });
    }
}

module.exports = DomainStorage;
