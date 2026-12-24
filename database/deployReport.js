/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The deployment report of SqlPackage ===
//
// A small XML file: the operations (Create, Alter, Drop, TableRebuild...), each with its
// objects, and the alerts (data that may be lost), which an object points to by number.
// The alert "DataMotion" only names a table that is rebuilt: its rows are copied, not lost.

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decode(text) {
    return String(text).replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, name) => {
        if (name[0] !== '#') return ENTITIES[name] || all;
        const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
        return code <= 0x10FFFF ? String.fromCodePoint(code) : all;
    });
}

function attribute(tag, name) {
    const found = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
    return found ? decode(found[1] !== undefined ? found[1] : found[2]) : '';
}

// "SqlTableValuedFunction" -> "table valued function"
const typeWords = type => type.replace(/^Sql/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

// { operations: [{ name, items: [{ name, type, issues }] }], alerts: [text], rebuilt: [table] }
function parseDeployReport(xml) {
    if (!/<DeploymentReport\b/.test(xml)) throw new Error('The report of SqlPackage could not be read.');
    const texts = new Map();
    const alerts = [];
    const rebuilt = [];
    const operations = [];
    let alert = null, operation = null, item = null;
    for (const [tag, closing, name] of String(xml).matchAll(/<(\/?)([A-Za-z]+)(?:\s+[\w:]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/g)) {
        const alone = tag.endsWith('/>');
        if (name === 'Alert') alert = closing || alone ? null : attribute(tag, 'Name');
        else if (name === 'Operation') {
            operation = closing || alone ? null : { name: attribute(tag, 'Name'), items: [] };
            if (operation) operations.push(operation);
        } else if (name === 'Item') {
            item = closing ? null : { name: attribute(tag, 'Value'), type: typeWords(attribute(tag, 'Type')), issues: [] };
            if (item && operation) operation.items.push(item);
            if (alone) item = null;
        } else if (name === 'Issue' && !closing) {
            const id = attribute(tag, 'Id');
            if (alert !== null) {
                const text = attribute(tag, 'Value');
                const moved = alert === 'DataMotion';
                (moved ? rebuilt : alerts).push(text);
                if (id) texts.set(id, moved ? 'The table is rebuilt: its rows are copied to a new one.' : text);
            } else if (item) item.issues.push(id);
        }
    }
    for (const op of operations) for (const one of op.items) one.issues = one.issues.map(id => texts.get(id)).filter(Boolean);
    return { operations: operations.filter(op => op.items.length), alerts, rebuilt };
}

module.exports = { parseDeployReport };
