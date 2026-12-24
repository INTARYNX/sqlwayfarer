'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// === The unsaved queries, kept in case VS Code stops ===
//
// One file per open tab of SQL Wayfarer, in the storage folder of the extension: two windows of VS
// Code on the same server each write their own, where one shared list was the one of the last
// window that wrote. A file names the process that owns it. When that process is gone, or when it let the file go
// (the tab was closed), its queries are offered to the next tab opened on the same connection.
// They are only removed once that tab has them in a file of its own.

// The owner touches its file this often; a file not touched for longer than STALE has no owner,
// whatever process has taken its number since.
const HEARTBEAT = 5 * 60 * 1000;
const STALE = 4 * HEARTBEAT;

function processRuns(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

class DraftStore {
    // older: { get(identity), clear(identity) }, where the drafts were kept before.
    constructor(folder, { older = null, pid = process.pid, runs = processRuns, now = Date.now } = {}) {
        this._folder = folder;
        this._older = older;
        this._pid = pid;
        this._runs = runs;
        this._now = now;
        this._file = path.join(folder, `${crypto.randomUUID()}.json`);
        this._own = null;       // { identity, drafts }: what the file holds
        this._offered = [];     // the files of others whose drafts were offered
        this._offeredOlder = null;
        this._writing = Promise.resolve();
        this._heartbeat = null;
    }

    _hasOwner(file, content) {
        if (!content.pid || !this._runs(content.pid)) return false;
        try { return this._now() - fs.statSync(file).mtimeMs < STALE; } catch { return false; }
    }

    // What is there to give back to this connection: what this tab wrote (its page was rebuilt),
    // and what nobody holds any more, the oldest first.
    load(identity) {
        const found = [];
        let names = [];
        try { names = fs.readdirSync(this._folder).filter(name => name.endsWith('.json')); } catch { /* nothing was ever kept */ }
        for (const name of names) {
            const file = path.join(this._folder, name);
            if (file === this._file) continue;
            try {
                const content = JSON.parse(fs.readFileSync(file, 'utf8'));
                if (content.identity === identity && Array.isArray(content.drafts) && !this._hasOwner(file, content)) found.push({ file, content });
            } catch { /* cut short by the end of its process: nothing to read in it */ }
        }
        found.sort((a, b) => (a.content.savedAt || 0) - (b.content.savedAt || 0));
        this._offered = found.map(entry => entry.file);
        const own = this._own && this._own.identity === identity ? this._own.drafts : [];
        const older = this._older ? this._older.get(identity) || [] : [];
        this._offeredOlder = older.length > 0 ? identity : null;
        return [...own, ...older, ...found.flatMap(entry => entry.content.drafts)];
    }

    // adopted: the drafts that were offered are now among these ones.
    save(identity, drafts, adopted = false) {
        this._own = { identity, drafts };
        const offered = adopted ? this._offered : [];
        const older = adopted ? this._offeredOlder : null;
        if (adopted) {
            this._offered = [];
            this._offeredOlder = null;
        }
        this._writing = this._writing.then(async () => {
            // A newer list waits behind this one: it is the one to write.
            if (this._own.drafts === drafts || offered.length > 0 || older) await this._write(this._own, this._pid);
            for (const file of offered) await fs.promises.rm(file, { force: true });
            if (older) await this._older.clear(older);
        }).catch(error => console.error('The unsaved queries could not be kept:', error));
        this._beat(drafts.length > 0);
        return this._writing;
    }

    _content(own, pid) {
        return JSON.stringify({ identity: own.identity, pid, savedAt: this._now(), drafts: own.drafts });
    }

    async _write(own, pid) {
        if (own.drafts.length === 0) {
            await fs.promises.rm(this._file, { force: true });
            return;
        }
        await fs.promises.mkdir(this._folder, { recursive: true });
        // Written aside then moved: the file is never half of one.
        await fs.promises.writeFile(`${this._file}.tmp`, this._content(own, pid));
        await fs.promises.rename(`${this._file}.tmp`, this._file);
    }

    _beat(on) {
        if (!on) { clearInterval(this._heartbeat); this._heartbeat = null; return; }
        if (this._heartbeat) return;
        this._heartbeat = setInterval(() => {
            const now = new Date(this._now());
            fs.promises.utimes(this._file, now, now).catch(() => {});
        }, HEARTBEAT);
        this._heartbeat.unref();
    }

    // The tab is closed: its queries go to the next one. At once, because the process may be ending.
    release() {
        this._beat(false);
        if (!this._own || this._own.drafts.length === 0) return;
        try {
            fs.mkdirSync(this._folder, { recursive: true });
            fs.writeFileSync(this._file, this._content(this._own, null));
        } catch (error) {
            console.error('The unsaved queries could not be kept:', error);
        }
    }
}

module.exports = DraftStore;
