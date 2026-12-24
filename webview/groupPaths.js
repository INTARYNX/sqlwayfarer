/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === Paths of groups =======================================================
// A folder of the side panel (a group of registered servers, a folder of snippets) is
// known by its path, "Production/Europe". Pure, shared by the page and the extension.
// A '/' inside a name would pass for a level: it becomes the look-alike '∕'.

const GroupPaths = {
    name: text => String(text || '').trim().replace(/\//g, '∕'),
    // What a user types, "Production / Europe/": a path.
    clean: text => String(text || '').split('/').map(part => part.trim()).filter(Boolean).join('/'),
    parent: path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
    leaf: path => path.slice(path.lastIndexOf('/') + 1),
    join: (parent, name) => parent ? `${parent}/${name}` : name,

    // "A/B/C" -> ["A", "A/B", "A/B/C"].
    chain(path) {
        const parts = path ? path.split('/') : [];
        return parts.map((_part, i) => parts.slice(0, i + 1).join('/'));
    },

    // Whether a path is the group itself, or below it. '' holds everything.
    isInside: (path, group) => group === '' || path === group || (path || '').startsWith(group + '/'),

    // The path once the group `from` is called `to`.
    rebase: (path, from, to) => path === from ? to : path && path.startsWith(from + '/') ? to + path.slice(from.length) : path,

    same: (a, b) => a.toLowerCase() === b.toLowerCase(),

    compare: (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })
};

if (typeof module !== 'undefined' && module.exports) module.exports = GroupPaths;
