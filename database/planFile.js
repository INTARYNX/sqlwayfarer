/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Reading and writing .sqlplan files. A single plan is kept as the ShowPlan
// XML itself - the format SSMS writes and reads. A batch with several
// statements produces several ShowPlanXML documents; they are saved together
// in one <ShowPlanCollection> envelope so nothing is lost and opening our own
// file gives the plans back separately.

const MAX_PLAN_FILE_CHARS = 20000000;
// The size of a plan file in bytes, checked before the file is read: the
// limit in characters is only checked once the file is in memory, and a file
// of several gigabytes would fill the heap of the extension host. A big plan
// XML is a few megabytes, so 64 MB leaves room for every real plan.
const MAX_PLAN_FILE_BYTES = 64 * 1024 * 1024;

// SQL Server's showplan XML starts with <?xml version="1.0" encoding="utf-16"?>
// and can carry a leading BOM. Both are meaningless once the file is decoded
// into a string, but the webview's DOMParser chokes on them - strip them
// before a plan reaches html-query-plan (same rule as QueryHandlers.js).
function sanitizePlanXml(xmlText) {
    const text = typeof xmlText === 'string' ? xmlText : String(xmlText || '');
    return text.replace(/^\uFEFF/, '').replace(/^<\?xml[^>]*\?>\s*/i, '').trim();
}

// The bytes of a .sqlplan file as text: UTF-16 LE or BE with a byte order
// mark (SSMS writes UTF-16), UTF-8 with a mark, or plain UTF-8.
function decodePlanBuffer(buffer) {
    if (typeof buffer === 'string') return buffer;
    if (!Buffer.isBuffer(buffer)) return String(buffer || '');
    if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
        return buffer.slice(2).toString('utf16le');
    }
    if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
        const body = buffer.slice(2);
        const even = body.length % 2 === 0 ? body : body.slice(0, body.length - 1);
        const swapped = Buffer.from(even);
        swapped.swap16();
        return swapped.toString('utf16le');
    }
    if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
        return buffer.slice(3).toString('utf8');
    }
    // No byte order mark: UTF-16 usually shows a zero in every other byte
    // near the start (the XML declaration or the opening '<').
    const sample = buffer.slice(0, 64);
    let zerosAtOdd = 0;
    for (let i = 1; i < sample.length; i += 2) if (sample[i] === 0) zerosAtOdd++;
    if (sample.length >= 8 && zerosAtOdd >= sample.length / 4) {
        return buffer.toString('utf16le');
    }
    return buffer.toString('utf8');
}

// One or more plans as the text of a .sqlplan file.
function combinePlans(planXmls) {
    const docs = (planXmls || []).map(sanitizePlanXml).filter(Boolean);
    if (docs.length === 0) throw new Error('No execution plan to save.');
    if (docs.length === 1) return docs[0] + '\n';
    return '<ShowPlanCollection>\n' + docs.join('\n') + '\n</ShowPlanCollection>\n';
}

// The plans in a .sqlplan file. Throws a readable error when the file is
// empty or holds no ShowPlanXML element.
function parsePlanFile(text) {
    const source = sanitizePlanXml(text);
    if (!source) throw new Error('The plan file is empty.');
    if (source.length > MAX_PLAN_FILE_CHARS) throw new Error('The plan file is too large.');
    const plans = [...source.matchAll(/<ShowPlanXML\b[^>]*>[\s\S]*?<\/ShowPlanXML>/g)]
        .map(match => sanitizePlanXml(match[0]))
        .filter(Boolean);
    if (plans.length === 0) {
        if (!/<ShowPlanXML\b/i.test(source)) {
            throw new Error('This file is not a SQL Server execution plan (no ShowPlanXML element).');
        }
        throw new Error('The execution plan file is incomplete or malformed.');
    }
    return plans;
}

module.exports = {
    MAX_PLAN_FILE_CHARS,
    MAX_PLAN_FILE_BYTES,
    sanitizePlanXml,
    decodePlanBuffer,
    combinePlans,
    parsePlanFile
};
