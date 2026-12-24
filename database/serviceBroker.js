'use strict';

// === Service Broker: who runs when a message is sent ========================
// A procedure that sends a message names neither the queue nor the procedure that empties it:
// SEND goes to a service, the service has a queue, and the queue starts its activation procedure.
// The server records no dependency between the two ends, so the way is read here: the catalog for
// the services and the queues, the code of the modules for what they send.

const { stripCommentsAndStrings } = require('./QueryRiskAnalyzer');
const { baseName } = require('./synonyms');

const QUEUES_SQL = `
    SELECT SCHEMA_NAME(q.schema_id) + '.' + q.name AS queue_name, q.activation_procedure,
           CASE WHEN q.is_activation_enabled = 1 AND q.is_receive_enabled = 1 THEN 1 ELSE 0 END AS is_active,
           s.name AS service_name,
           (SELECT m.name FROM sys.service_contract_usages u
            JOIN sys.service_contract_message_usages cm ON cm.service_contract_id = u.service_contract_id AND cm.is_sent_by_initiator = 1
            JOIN sys.service_message_types m ON m.message_type_id = cm.message_type_id
            WHERE u.service_id = s.service_id FOR JSON PATH) AS messages_json
    FROM sys.service_queues q
    LEFT JOIN sys.services s ON s.service_queue_id = q.object_id
    WHERE q.is_ms_shipped = 0
`;

// Only the modules that speak to the broker: a database without a queue never gets here.
// Compared byte by byte: a LIKE with the rules of a language took five times longer.
const SENDERS_SQL = `
    SELECT SCHEMA_NAME(o.schema_id) + '.' + o.name AS module_name, m.definition
    FROM sys.sql_modules m
    JOIN sys.objects o ON o.object_id = m.object_id
    CROSS APPLY (SELECT UPPER(m.definition COLLATE Latin1_General_BIN2) AS code) c
    WHERE o.is_ms_shipped = 0 AND (c.code LIKE '%CONVERSATION%' OR c.code LIKE '%DIALOG%' OR c.code LIKE '%RECEIVE%')
`;

const NAME = String.raw`\[(?:[^\]]|\]\])+\]|"(?:[^"]|"")+"|[^\s\[\]"'(),;]+`;
const TEXT = String.raw`N?'(?:[^']|'')*'`;

const lower = name => String(name || '').replace(/[[\]]/g, '').toLowerCase();
const unquote = text => (/^\[/.test(text) ? text.slice(1, -1).replace(/\]\]/g, ']') : /^"/.test(text) ? text.slice(1, -1).replace(/""/g, '"') : text);
const literal = text => text.replace(/^N?'|'$/gi, '').replace(/''/g, "'");

// What a module says to the broker: the dialogs it begins, the messages it sends, the queues it reads.
function readConversations(definition) {
    const code = stripCommentsAndStrings(String(definition || ''), true);
    // The name of a service is often held by a variable that is given one text.
    const given = name => {
        const values = [...code.matchAll(new RegExp(`${name}\\b[^=;'@]*=\\s*(${TEXT})`, 'gi'))].map(match => literal(match[1]));
        return new Set(values).size === 1 ? values[0] : null;
    };
    const dialogs = [...code.matchAll(new RegExp(`BEGIN\\s+DIALOG\\s+(?:CONVERSATION\\s+)?(@[\\w$#@]+)\\s+FROM\\s+SERVICE\\s+(${NAME})\\s+TO\\s+SERVICE\\s+(${TEXT}|@[\\w$#@]+)`, 'gi'))]
        .map(match => ({ handle: match[1].toLowerCase(), from: unquote(match[2]), to: match[3].startsWith('@') ? given(match[3]) : literal(match[3]) }));
    const sends = [...code.matchAll(new RegExp(`\\bSEND\\s+ON\\s+CONVERSATION\\s*(\\([^)]*\\)|${TEXT}|@[\\w$#@]+)(?:\\s*MESSAGE\\s+TYPE\\s+(${NAME}))?`, 'gi'))]
        .map(match => ({ handles: (match[1].match(/@[\w$#@]+/g) || []).map(handle => handle.toLowerCase()), message: match[2] && !match[2].startsWith('@') ? unquote(match[2]) : null }));
    const receives = [...code.matchAll(new RegExp(`\\bRECEIVE\\b[^;]*?\\bFROM\\s+((?:${NAME.replace('[^\\s', '[^\\s.')})(?:\\s*\\.\\s*(?:${NAME.replace('[^\\s', '[^\\s.')}))*)`, 'gi'))]
        .map(match => baseName(match[1].replace(/"([^"]*)"/g, '[$1]'))).map(name => lower(name.includes('.') ? name : `dbo.${name}`));
    return { dialogs, sends, receives };
}

// The way of every message: { queues: Set of names, routes: { module: [{ queue, procedure, sure }] },
// lost: { module: [services that are not in this database] } }, all the keys in lower case.
function brokerRoutes(queueRows, moduleRows, database) {
    const queues = new Map();
    const services = new Map();
    for (const row of queueRows || []) {
        const key = lower(row.queue_name);
        if (!queues.has(key)) queues.set(key, { queue: row.queue_name, procedure: row.is_active && row.activation_procedure ? baseName(row.activation_procedure, database) : null });
        let messages = [];
        try { messages = JSON.parse(row.messages_json || '[]').map(item => item.name); } catch { /* none */ }
        if (row.service_name) services.set(row.service_name, { queue: key, messages });
    }
    const modules = new Map((moduleRows || []).filter(row => row.definition).map(row => [lower(row.module_name), readConversations(row.definition)]));
    const everyDialog = [...modules.values()].flatMap(module => module.dialogs);

    const routes = {};
    const lost = {};
    for (const [name, { dialogs, sends, receives }] of modules) {
        const found = new Map();
        const add = (service, sure) => {
            const target = services.get(service);
            if (!target) { if (service) lost[name] = [...new Set([...(lost[name] || []), service])]; return; }
            const known = found.get(target.queue);
            found.set(target.queue, { ...queues.get(target.queue), sure: sure || !!(known && known.sure) });
        };
        for (const send of sends) {
            const own = dialogs.filter(dialog => send.handles.includes(dialog.handle) && dialog.to);
            if (own.length > 0) { for (const dialog of own) add(dialog.to, true); continue; }
            // The handle comes from elsewhere. In a procedure that reads a queue it is an answer: it
            // goes to the other end of the dialogs of that queue.
            const here = service => services.has(service) && receives.includes(services.get(service).queue);
            const answers = everyDialog.flatMap(dialog => [here(dialog.to) && dialog.from, here(dialog.from) && dialog.to]).filter(Boolean);
            if (receives.length > 0) { for (const service of answers) add(service, false); continue; }
            // Otherwise, any service that takes this kind of message.
            for (const [service, { messages }] of services) if (messages.includes(send.message || 'DEFAULT')) add(service, false);
        }
        if (found.size > 0) routes[name] = [...found.values()];
    }
    return { queues: new Set(queues.keys()), routes, lost };
}

const NOTHING = () => ({ queues: new Set(), routes: {}, lost: {} });

// Worth having, never worth failing for: without the right to read the queues, there is no route.
async function readBroker(connectionManager, database) {
    if (!connectionManager) return NOTHING();
    try {
        const queues = (await connectionManager.executeQueryInDatabase(database, QUEUES_SQL)).recordset || [];
        if (!queues.some(row => row.queue_name)) return NOTHING();
        const modules = (await connectionManager.executeQueryInDatabase(database, SENDERS_SQL)).recordset || [];
        return brokerRoutes(queues, modules, database);
    } catch (error) {
        console.warn(`[serviceBroker] Could not read the queues of ${database}: ${error.message}`);
        return NOTHING();
    }
}

module.exports = { readBroker, brokerRoutes, readConversations };
