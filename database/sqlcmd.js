/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { splitBatches } = require('./sqlBatches');

// === SQLCMD preprocessing (opt-in mode) ===
//
// SQLCMD mode is opt-in: the query toolbar toggle is off by default and the
// extension only calls this module when the user turns it on. Supported:
//   :setvar Name [value]     - define (or clear, without a value) a variable
//   $(Name)                  - substitute a variable, case-insensitive
//   :r <file>                - include a script file, relative to the script
//                              that names it (or the workspace folder when
//                              the script is an unsaved draft). Only a file
//                              of the folder of the script, or of a
//                              workspace folder, may be included.
//   :on error exit|ignore    - stop the script after a failing batch, or keep
//                              going (ignore is the default, as in sqlcmd)
// Every other directive (:connect, :!!, :out, :xml, ...) is rejected with a
// clear error instead of being sent to the server as T-SQL. Directive lines
// become blank lines in the expanded text, so a top-level script keeps its
// line numbers; each expanded line records where it really came from, so an
// error in an included file is reported with that file's own line.

const VARIABLE_RE = /\$\(([^()\s]+)\)/g;
const DIRECTIVE_LINE_RE = /^[ \t]*:/;
const MAX_INCLUDE_DEPTH = 16;
// The size of a file :r may pull in: a script is not a way to read a whole
// disk into a query.
const MAX_INCLUDE_BYTES = 5 * 1024 * 1024;

// === Directive arguments ===
//
// :setvar Name [value] and :r path both accept a double-quoted argument in
// which a doubled quote ("") stands for one literal quote, as sqlcmd does.

function directiveError(message, line, file = null) {
    return { ok: false, error: { message, line, file } };
}

function parseQuotedText(text) {
    let value = '';
    let i = 1;
    let closed = false;
    for (; i < text.length; i++) {
        if (text[i] === '"') {
            if (text[i + 1] === '"') { value += '"'; i++; continue; }
            closed = true;
            i++;
            break;
        }
        value += text[i];
    }
    if (!closed) return { error: 'Unterminated quoted value.' };
    if (text.slice(i).trim() !== '') return { error: 'Unexpected text after the quoted value.' };
    return { value };
}

function parseSetvarArguments(arg) {
    if (!arg) return { error: "':setvar' requires a variable name." };
    const space = arg.search(/[ \t]/);
    const name = space === -1 ? arg : arg.slice(0, space);
    const rest = space === -1 ? '' : arg.slice(space).trim();
    if (!/^[A-Za-z0-9_@#]+$/.test(name)) return { error: `Invalid SQLCMD variable name '${name}'.` };
    if (!rest) return { name, value: undefined };
    if (rest[0] === '"') {
        const parsed = parseQuotedText(rest);
        if (parsed.error) return { error: `${parsed.error.replace(/\.$/, '')} in :setvar.` };
        return { name, value: parsed.value };
    }
    return { name, value: rest };
}

function parsePathArgument(arg) {
    const text = (arg || '').trim();
    if (!text) return { error: "':r' requires a file name." };
    if (text[0] === '"') {
        const parsed = parseQuotedText(text);
        if (parsed.error) return { error: `${parsed.error.replace(/\.$/, '')} in :r.` };
        if (!parsed.value) return { error: "':r' requires a file name." };
        return { value: parsed.value };
    }
    return { value: text };
}

// Replaces every $(Name) with the current value of the variable (names are
// case-insensitive). Returns { error: name } for the first undefined one.
function substituteVariables(text, variables) {
    let missing = null;
    const out = text.replace(VARIABLE_RE, (whole, name) => {
        const key = name.toLowerCase();
        if (!variables.has(key)) {
            if (missing === null) missing = name;
            return whole;
        }
        return variables.get(key);
    });
    return missing === null ? { text: out } : { error: missing };
}

// === Included files ===
//
// :r may only read a file inside the folder of the script that names it, or
// inside one of the workspace folders: a script never pulls in a file from
// anywhere else on the disk. A file above the size cap is refused too.

// A workspace folder is a path, or a VS Code folder ({ uri: { fsPath } }).
function folderPath(folder) {
    if (folder && typeof folder === 'object') return folder.uri ? folder.uri.fsPath : '';
    return String(folder || '');
}

// True when the file is inside the folder.
function isInsideFolder(folder, target) {
    const relative = path.relative(folder, target);
    if (relative === '' || path.isAbsolute(relative)) return false;
    return relative !== '..' && !relative.startsWith('..' + path.sep);
}

// The size of a file, or null when it cannot be told.
async function fileSize(file) {
    try {
        const stats = await fs.promises.stat(file);
        return stats.size;
    } catch {
        return null;
    }
}

// A size, as it is written.
function formatSize(bytes) {
    if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} bytes`;
}

// === Script preprocessing ===
//
// Reads the script line by line, resolving directives and variables in order
// (an included file shares the same variables) and recording where each
// output line came from. Returns { ok: true, text, origins, onErrorChanges }
// or { ok: false, error: { message, line, file } }.

async function preprocessSqlcmd(script, options = {}) {
    const readFile = options.readFile || (file => fs.promises.readFile(file, 'utf8'));
    const maxIncludeDepth = options.maxIncludeDepth || MAX_INCLUDE_DEPTH;
    const maxIncludeBytes = options.maxIncludeBytes || MAX_INCLUDE_BYTES;
    const variables = new Map();
    const lines = [];
    const onErrorChanges = [];
    const sourcePath = options.sourcePath ? path.resolve(options.sourcePath) : null;
    const startDir = options.baseDir || (sourcePath ? path.dirname(sourcePath) : process.cwd());
    const startStack = sourcePath ? [sourcePath] : [];
    // The workspace folders a script may pull a file from. The caller knows
    // them (options.workspaceFolders); without them only the folder of the
    // script itself is allowed.
    const workspaceFolders = (options.workspaceFolders || [])
        .map(folderPath)
        .filter(Boolean)
        .map(folder => path.resolve(folder));

    async function processText(text, file, currentDir, stack) {
        const clean = text.charAt(0) === '\uFEFF' ? text.slice(1) : text;
        const rawLines = clean.split(/\r\n|\n|\r/);
        for (let i = 0; i < rawLines.length; i++) {
            const raw = rawLines[i];
            const lineNo = i + 1;
            if (DIRECTIVE_LINE_RE.test(raw)) {
                const expandedLineNo = lines.length + 1;
                const match = /^[ \t]*:([^\s]+)(?:[ \t]+(.*))?[ \t]*$/.exec(raw);
                if (!match) return directiveError(`Invalid SQLCMD directive: '${raw.trim()}'.`, lineNo, file);
                const command = match[1].toLowerCase();
                const arg = (match[2] || '').trim();
                // The directive line stays as a blank line so the lines that
                // follow keep their original numbers.
                lines.push({ text: '', line: lineNo, file });
                if (command === 'setvar') {
                    const parsed = parseSetvarArguments(arg);
                    if (parsed.error) return directiveError(parsed.error, lineNo, file);
                    const key = parsed.name.toLowerCase();
                    if (parsed.value === undefined) variables.delete(key);
                    else variables.set(key, parsed.value);
                } else if (command === 'r') {
                    const parsed = parsePathArgument(arg);
                    if (parsed.error) return directiveError(parsed.error, lineNo, file);
                    const expanded = substituteVariables(parsed.value, variables);
                    if (expanded.error) {
                        return directiveError(`'${expanded.error}' scripting variable not defined.`, lineNo, file);
                    }
                    const target = expanded.text;
                    const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(currentDir, target);
                    // Only the folder of the script that names the file, and
                    // the workspace folders, may be read.
                    if (!workspaceFolders.some(folder => isInsideFolder(folder, resolved)) && !isInsideFolder(currentDir, resolved)) {
                        return directiveError(`The file for :r must be inside the folder of the script or of a workspace folder: '${target}'.`, lineNo, file);
                    }
                    if (stack.includes(resolved)) {
                        return directiveError(`Circular :r include of '${target}'.`, lineNo, file);
                    }
                    if (stack.length >= maxIncludeDepth) {
                        return directiveError(`:r includes are nested more than ${maxIncludeDepth} levels deep.`, lineNo, file);
                    }
                    // The size is checked before the file is read, so a huge
                    // one is never pulled into the query.
                    const size = options.readFile ? null : await fileSize(resolved);
                    if (size !== null && size > maxIncludeBytes) {
                        return directiveError(`The file for :r is larger than ${formatSize(maxIncludeBytes)}: '${target}'.`, lineNo, file);
                    }
                    let content;
                    try {
                        content = await readFile(resolved);
                    } catch {
                        return directiveError(`Cannot open file for :r: '${target}'.`, lineNo, file);
                    }
                    if (Buffer.byteLength(String(content), 'utf8') > maxIncludeBytes) {
                        return directiveError(`The file for :r is larger than ${formatSize(maxIncludeBytes)}: '${target}'.`, lineNo, file);
                    }
                    const nested = await processText(String(content), resolved, path.dirname(resolved), [...stack, resolved]);
                    if (!nested.ok) return nested;
                } else if (command === 'on') {
                    const onMatch = /^error(?:[ \t]+(.*))?$/i.exec(arg);
                    const mode = onMatch ? (onMatch[1] || '').trim().toLowerCase() : '';
                    if (!onMatch || (mode !== 'exit' && mode !== 'ignore')) {
                        return directiveError("':on error' expects 'exit' or 'ignore'.", lineNo, file);
                    }
                    onErrorChanges.push({ line: expandedLineNo, mode });
                } else {
                    return directiveError(`SQLCMD directive :${match[1]} is not supported in this extension.`, lineNo, file);
                }
                continue;
            }
            const substituted = substituteVariables(raw, variables);
            if (substituted.error) {
                return directiveError(`'${substituted.error}' scripting variable not defined.`, lineNo, file);
            }
            lines.push({ text: substituted.text, line: lineNo, file });
        }
        return { ok: true };
    }

    const result = await processText(script == null ? '' : String(script), null, startDir, startStack);
    if (!result.ok) return result;
    return {
        ok: true,
        text: lines.map(line => line.text).join('\n'),
        origins: lines.map(line => ({ line: line.line, file: line.file })),
        onErrorChanges
    };
}

// === Batches ===
//
// Splits the expanded text on GO exactly as a plain script is split, adding to
// each batch the :on error mode in force where it begins (ignore by default,
// like SQLCMD itself and like the extension has always behaved).

// The line of the first statement of a batch: the blank lines and the
// comments in front of it are part of the batch, but a directive among them
// still applies to it.
function firstStatementLine(batch) {
    const lines = String(batch.sql).split(/\r\n|\n|\r/);
    let inComment = false;
    for (let i = 0; i < lines.length; i++) {
        let text = lines[i].trim();
        if (inComment) {
            const end = text.indexOf('*/');
            if (end === -1) continue;
            inComment = false;
            text = text.slice(end + 2).trim();
        }
        if (text === '' || text.startsWith('--')) continue;
        if (text.startsWith('/*')) {
            const end = text.indexOf('*/', 2);
            if (end === -1) { inComment = true; continue; }
            text = text.slice(end + 2).trim();
            if (text === '') continue;
        }
        return batch.startLine + i;
    }
    return batch.startLine;
}

async function prepareSqlcmd(script, options = {}) {
    const processed = await preprocessSqlcmd(script, options);
    if (!processed.ok) return processed;
    const batches = splitBatches(processed.text).map(batch => {
        // The mode in force when the batch begins applies to it: the one of
        // the batches before it, and the directives inside the batch, before
        // its first statement.
        const limit = firstStatementLine(batch);
        let onError = 'ignore';
        for (const change of processed.onErrorChanges) {
            if (change.line <= limit) onError = change.mode;
        }
        return { ...batch, onError };
    });
    return { ok: true, text: processed.text, batches, origins: processed.origins };
}

module.exports = { preprocessSqlcmd, prepareSqlcmd, substituteVariables, MAX_INCLUDE_DEPTH, MAX_INCLUDE_BYTES };
