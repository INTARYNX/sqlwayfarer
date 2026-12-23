/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Which key does what. The defaults are the keybindings of package.json, and the
// user changes them in the Keyboard Shortcuts of VS Code: no API gives the result,
// so it is computed here from package.json and the keybindings.json of the user.
// It only serves to show the keys (tooltips, help); VS Code is what applies them.

const COMMAND_PREFIX = 'sqlwayfarer.';
// The commands that the page carries out; the others are the extension's own.
const PAGE_COMMAND = /^sqlwayfarer\.(query|instance|help)\./;
const SLOT_PREFIX = 'query.shortcut';
const MODIFIERS = ['ctrl', 'shift', 'alt', 'cmd', 'win'];

// "Shift+Ctrl+K" -> "ctrl+shift+k"; a chord keeps its two strokes.
function normalizeKey(key) {
    return String(key || '').toLowerCase().trim().split(/\s+/).filter(Boolean).map(stroke => {
        const parts = stroke.replace(/\+\+$/, '+plus').split('+').map(part => part.trim().replace(/^meta$/, 'cmd'));
        const main = parts.pop();
        return [...MODIFIERS.filter(modifier => parts.includes(modifier)), main].join('+');
    }).join(' ');
}

// keybindings.json is JSON with comments and trailing commas.
function parseJsonc(text) {
    const source = String(text || '').replace(/^\uFEFF/, '');
    const plain = source.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (match, string) => string || '');
    return JSON.parse(plain.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[\]}])/g, (match, string) => string || ''));
}

// The rules of the user about our commands, in the order of the file. A file that
// cannot be read changes nothing: the defaults are shown.
function userRules(text) {
    let entries;
    try { entries = parseJsonc(text); } catch { return []; }
    if (!Array.isArray(entries)) return [];
    return entries
        .filter(entry => entry && typeof entry.command === 'string' && PAGE_COMMAND.test(entry.command.replace(/^-/, '')))
        .map(entry => ({ command: entry.command, key: normalizeKey(entry.key) }));
}

function pageCommands(manifest) {
    return manifest.contributes.commands.filter(command => PAGE_COMMAND.test(command.command));
}

// { "query.run": ["f5", "ctrl+enter", "ctrl+e"], ... }, for every command of the page.
function effectiveKeys(manifest, { profile = 'ssms', mac = false, rules = [] } = {}) {
    const keys = new Map(pageCommands(manifest).map(command => [command.command, []]));
    for (const binding of manifest.contributes.keybindings) {
        const ssmsOnly = /keyboard\.profile == 'ssms'/.test(binding.when || '');
        if (!keys.has(binding.command) || (ssmsOnly && profile !== 'ssms')) continue;
        keys.get(binding.command).push(normalizeKey((mac && binding.mac) || binding.key));
    }
    for (const { command, key } of rules) {
        const removed = command.startsWith('-');
        const name = removed ? command.slice(1) : command;
        const current = keys.get(name);
        if (!current) continue;
        const others = key ? current.filter(k => k !== key) : (removed ? [] : current);
        keys.set(name, removed || !key ? others : [...others, key]);
    }
    return Object.fromEntries([...keys].map(([command, list]) => [command.slice(COMMAND_PREFIX.length), list]));
}

// "Ctrl+3" -> "query.shortcutCtrl3", the command of that query shortcut.
const slotId = slot => SLOT_PREFIX + slot.replace(/\+/g, '');

// Reads the sqlwayfarer.keyboard.* settings.
function readKeyboardSettings(config, manifest) {
    const property = manifest.contributes.configuration.properties['sqlwayfarer.keyboard.queryShortcuts'];
    const get = (key, fallback) => (config && typeof config.get === 'function' ? config.get(key, fallback) : fallback);
    const own = get('queryShortcuts', {}) || {};
    const queryShortcuts = [];
    for (const slot of Object.keys(property.default)) {
        const value = Object.hasOwn(own, slot) ? own[slot] : property.default[slot];
        queryShortcuts.push({ slot, id: slotId(slot), sql: typeof value === 'string' ? value.trim() : '' });
    }
    return { profile: get('profile', 'ssms') === 'vscode' ? 'vscode' : 'ssms', queryShortcuts };
}

module.exports = { PAGE_COMMAND, COMMAND_PREFIX, normalizeKey, parseJsonc, userRules, pageCommands, effectiveKeys, slotId, readKeyboardSettings };
