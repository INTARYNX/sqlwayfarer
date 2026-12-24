/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The Recorder tab ===
//
// One recording at a time for a panel. It is read about once a second, or again at once while a lot
// comes in, and it never lasts: a limit of time and of calls stops it.

const MAX_MINUTES = 15;
const MAX_ROWS = 50000;
const PAUSE_MS = 1000;
const BUSY_PAUSE_MS = 150;
const BUSY_EVENTS = 300;

class RecorderHandlers {
    constructor(post, { recorder, confirm, getServerName, isProduction }) {
        this._post = post;
        this._recorder = recorder;
        this._confirm = confirm;
        this._getServerName = getServerName;
        this._isProduction = isProduction;
        this._run = null;     // { stop, wake, over }
    }

    async handleGetState() {
        try {
            this._post({ command: 'recorderState', success: true, ...(await this._recorder.state()) });
        } catch (error) {
            this._post({ command: 'recorderState', success: false, message: error.message });
        }
    }

    async handleRemove(name) {
        const yes = await this._confirm('Remove this recording from the server?', 'It was made by SQL Wayfarer and never stopped: VS Code was probably closed too soon. If a colleague is recording right now, it ends their recording.', 'Remove');
        if (!yes) return;
        try {
            await this._recorder.remove(name);
        } catch (error) {
            this._post({ command: 'recorderFailed', message: error.message });
        }
        await this.handleGetState();
    }

    async handleStart(filters, statements) {
        if (this._run) { this._post({ command: 'recorderFailed', message: 'A recording is not over yet.' }); return; }
        const run = this._run = { stop: null, wake: () => {} };
        run.over = this._record(run, filters || {}, !!statements).finally(() => { this._run = null; });
        await run.over;
    }

    async _record(run, filters, statements) {
        try {
            if (this._isProduction() && !(await this._confirm(`PRODUCTION: record on ${this._getServerName()}?`,
                'A temporary event session is created on the server, for what the filters let through only, and dropped at the end.', 'Record'))) {
                this._post({ command: 'recorderFailed', message: '', cancelled: true });
                return;
            }
            if (run.stop) { this._post({ command: 'recorderFailed', message: '', cancelled: true }); return; }
            await this._recorder.start(filters, { statements });
        } catch (error) {
            this._post({ command: 'recorderFailed', message: error.message });
            return;
        }
        this._post({ command: 'recorderStarted', minutes: MAX_MINUTES });
        const deadline = Date.now() + MAX_MINUTES * 60000;
        let count = 0, lost = 0, lostStatements = 0, message = '';
        const send = events => {
            count += events.rows.length;
            lost = events.lost;
            lostStatements = events.lostStatements || 0;
            if (events.rows.length) this._post({ command: 'recorderEvents', groups: events.groups, rows: events.rows, lost, lostStatements });
        };
        try {
            while (!run.stop) {
                const events = await this._recorder.read();
                if (!events) { run.stop = 'gone'; break; }
                send(events);
                if (count >= MAX_ROWS) run.stop = 'full';
                else if (Date.now() > deadline) run.stop = 'time';
                else if (!run.stop) await new Promise(resolve => { run.wake = resolve; setTimeout(resolve, events.fresh > BUSY_EVENTS ? BUSY_PAUSE_MS : PAUSE_MS); });
            }
        } catch (error) {
            run.stop = 'error';
            message = error.message;
        }
        try {
            const rest = await this._recorder.stop({ last: run.stop === 'user' || run.stop === 'time' });
            if (rest) send(rest);
        } catch (error) {
            // Nothing more can be done from here: it is offered again as a leftover.
            message = message || error.message;
            run.stop = 'error';
        }
        this._post({ command: 'recorderStopped', reason: run.stop, lost, lostStatements, message });
    }

    handleStop(reason = 'user') {
        if (!this._run) return;
        this._run.stop = this._run.stop || reason;
        this._run.wake();
    }

    // The tab is closed: the session must not stay on the server.
    async dispose() {
        if (!this._run) return;
        this.handleStop('closed');
        await Promise.race([this._run.over, new Promise(resolve => setTimeout(resolve, 5000))]);
    }
}

module.exports = RecorderHandlers;
