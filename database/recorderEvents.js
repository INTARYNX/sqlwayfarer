/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const { readCall, fingerprint } = require('./callText');

// === The events of a recording ===
//
// `readRing` reads the XML of a ring buffer; `CallReader` turns its events into the calls of
// the page. Every read of the buffer gives all it holds: the sequence number of an event tells
// the ones that were already read, and a number that never comes, one that was lost.

const MAX_TEXT = 100000;

const EVENT = /<event name="(\w+)"[^>]*? timestamp="([^"]+)"|<(?:data|action) name="(\w+)"[^>]*>\s*<type[^>]*?(?:\/>|>\s*<\/type>)\s*<value(?:\/>|>((?:<!\[CDATA\[[\s\S]*?\]\]>)+|[^<]*)<\/value>)/g;
const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
// "]]>" in a text ends a CDATA section and starts another one.
const textOf = value => (value && value.startsWith('<![CDATA[')
    ? [...value.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map(m => m[1]).join('')
    : String(value || '').replace(/&(?:(lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-f]+));/gi, (all, name, dec, hex) => (name ? ENTITIES[name.toLowerCase()] : String.fromCodePoint(dec ? Number(dec) : parseInt(hex, 16)))));

// [{ type, at, sequence, <field>: text }], in the order they happened.
function readRing(xml) {
    const events = [];
    for (const [, type, timestamp, field, value] of String(xml || '').matchAll(EVENT)) {
        if (type) events.push({ type, at: Date.parse(timestamp) });
        else if (events.length) events[events.length - 1][field] = textOf(value);
    }
    // The last one may be cut: the server gives 4 MB of XML at most.
    return events.filter(event => event.event_sequence).map(event => ({ ...event, sequence: Number(event.event_sequence) })).sort((a, b) => a.sequence - b.sequence);
}

// What is not the work of the code: its settings, and the statistics the server makes for itself.
const OWN_STATEMENT = /^\s*(?:set\s+[a-z_]+\s|select\s+1\s*;?\s*$|select\s+(?:top\b.{0,40}?)?statman\s*\()/i;

class CallReader {
    // `startedAt`: the time of the server when the recording began, in milliseconds.
    constructor(startedAt) {
        this._startedAt = startedAt;
        // Of each source (0: the calls and the errors, 1: the statements), which counts its own events.
        this._counts = [{ last: 0, seen: 0 }, { last: 0, seen: 0 }];
        this._sessions = new Map();    // session -> { handles, errors }
        this._groups = new Map();      // key -> number
    }

    // The events that never came.
    lost(source = 0) { return this._counts[source].last - this._counts[source].seen; }

    // -> { fresh, groups, rows }: `groups` holds the ones that were not known yet.
    add(events, source = 0) {
        const counts = this._counts[source];
        const groups = [], rows = [];
        const fresh = events.filter(event => event.sequence > counts.last);
        for (const event of fresh) {
            const session = this._session(event.session_id);
            if (event.type === 'error_reported') {
                session.errors.push({ number: Number(event.error_number), severity: Number(event.severity), message: event.message || '', caught: event.is_intercepted === 'true' });
                continue;
            }
            const row = event.type.endsWith('statement_completed') ? this._statement(event, groups) : this._call(event, session, groups);
            // The number of a row is its key in the page: a half keeps the two sources apart.
            row.sequence += source / 2;
            rows.push(row);
        }
        if (fresh.length) {
            counts.last = fresh[fresh.length - 1].sequence;
            counts.seen += fresh.length;
        }
        return { fresh: fresh.length, groups, rows };
    }

    _session(id) {
        if (!this._sessions.has(id)) this._sessions.set(id, { handles: new Map(), errors: [] });
        return this._sessions.get(id);
    }

    _call(event, session, groups) {
        const sent = event.statement || event.batch_text || '';
        const call = readCall(sent, session.handles);
        // A procedure that fails half way ends as "OK": its errors came before its end.
        const errors = session.errors.splice(0);
        // 0 OK, 1 Error, 2 Abort (the application gave up: a time-out, a cancel).
        const result = event.result === '2' ? 'aborted' : event.result === '1' || errors.some(e => !e.caught) ? 'error' : 'ok';
        return {
            ...this._row(event), type: 'call', group: this._group(event, call, groups), chatter: call.chatter, result, errors,
            ...CallReader._text(call.text), ...(sent !== call.text && sent.length <= MAX_TEXT && { sent })
        };
    }

    _statement(event, groups) {
        const text = event.statement || '';
        const object = event.object_name && !/^(ADHOC|PREPARED)$/i.test(event.object_name) ? event.object_name.replace(/_{5,}[0-9A-F]+$/, '') : null;
        const print = fingerprint(text);
        const label = print.slice(0, 300);
        const group = this._group(event, { kind: 'statement', name: object, label, key: `statement ${object || ''} ${event.line_number} ${print.toLowerCase()}`, line: Number(event.line_number) || 0 }, groups);
        return { ...this._row(event), type: 'statement', group, chatter: OWN_STATEMENT.test(text), result: 'ok', errors: [], ...CallReader._text(text) };
    }

    static _text(text) {
        return text.length > MAX_TEXT ? { text: text.slice(0, MAX_TEXT), cut: true } : { text };
    }

    // The event comes at the end of the call: it began `duration` before.
    _row(event) {
        const ms = (Number(event.duration) || 0) / 1000;
        return {
            sequence: event.sequence, at: Math.max(0, event.at - this._startedAt - ms), ms, cpu: (Number(event.cpu_time) || 0) / 1000,
            reads: Number(event.logical_reads) || 0, writes: Number(event.writes) || 0, rows: Number(event.row_count) || 0,
            session: Number(event.session_id) || 0, database: event.database_name || '', application: event.client_app_name || '',
            computer: event.client_hostname || '', login: event.server_principal_name || ''
        };
    }

    _group(event, { kind, name, label, key, line }, groups) {
        const whole = `${event.database_name || ''} ${key}`;
        if (!this._groups.has(whole)) {
            this._groups.set(whole, this._groups.size + 1);
            groups.push({ id: this._groups.size, kind, name, label, database: event.database_name || '', ...(line && { line }) });
        }
        return this._groups.get(whole);
    }
}

module.exports = { readRing, CallReader };
