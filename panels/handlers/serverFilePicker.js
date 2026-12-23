'use strict';

const { joinPath, parentOf, splitPath, listFolder, listDrives, recentBackups } = require('../../database/serverFiles');

// === The file picker of the server ==========================================
// A list the user goes through folder by folder. `ui.pick(items, options)` shows it and answers
// the chosen item, or undefined when it is closed. The answer is the path, null when nothing was
// chosen, or LOCAL when the user prefers the dialog of this computer.

const LOCAL = Symbol('this computer');

function sizeText(bytes) {
    if (!(bytes >= 0) || bytes === null) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${unit && value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function matches(name, extensions) {
    return !extensions.length || extensions.some(extension => name.toLowerCase().endsWith('.' + extension.toLowerCase()));
}

async function pickServerPath(ui, rows, { mode, defaultPath, filters, title }) {
    const extensions = Object.values(filters || {}).flat().filter(extension => extension !== '*');
    const wantsFolder = mode === 'folder';
    const isBackup = !wantsFolder && extensions.some(extension => /^(bak|trn)$/i.test(extension));
    let folder = wantsFolder ? String(defaultPath || '').trim() : splitPath(defaultPath).folder;
    // "C:\Backups" given for a file is the folder to start in, not a file named Backups.
    if (!wantsFolder && defaultPath && splitPath(defaultPath).name && !/\.[^.\\/]+$/.test(defaultPath)) folder = String(defaultPath).trim();
    let everything = false;
    const recent = isBackup ? (await recentBackups(rows)).filter(item => matches(item.path, extensions)) : [];

    for (;;) {
        const { entries, problem } = folder ? await listFolder(rows, folder) : { entries: [], problem: '' };
        const drives = folder ? [] : await listDrives(rows);
        const files = wantsFolder ? [] : entries.filter(entry => !entry.folder && (everything || matches(entry.name, extensions)));
        const hidden = wantsFolder ? 0 : entries.filter(entry => !entry.folder).length - files.length;
        const items = [];
        if (wantsFolder && folder) items.push({ label: '$(check) Use this folder', description: folder, path: folder, alwaysShow: true });
        if (folder) items.push({ label: '$(arrow-up) ..', description: parentOf(folder) || 'drives', go: parentOf(folder) || '' });
        for (const drive of drives) items.push({ label: `$(server) ${drive}`, go: drive });
        if (!folder && !drives.length) items.push({ label: '$(server) /', go: '/' });
        for (const file of files) items.push({ label: `$(file) ${file.name}`, description: [sizeText(file.size), file.date].filter(Boolean).join(' · '), path: joinPath(folder, file.name) });
        for (const entry of entries.filter(item => item.folder)) items.push({ label: `$(folder) ${entry.name}`, go: joinPath(folder, entry.name) });
        if (hidden > 0) items.push({ label: `$(eye) Show the ${hidden} other file${hidden === 1 ? '' : 's'}`, everything: true, alwaysShow: true });
        if (recent.length) {
            items.push({ label: 'Last backups of this server', separator: true });
            for (const item of recent) items.push({ label: `$(history) ${splitPath(item.path).name}`, description: `${item.database} · ${item.kind} · ${item.date}`, detail: item.path, path: item.path });
        }
        items.push({ label: 'Elsewhere', separator: true }, { label: '$(device-desktop) Browse this computer...', description: 'when it is the server, or for a path both see', local: true, alwaysShow: true });

        const nothing = folder && !files.length && !wantsFolder;
        const chosen = await ui.pick(items, {
            title: `${title || 'Choose a file'} — on the server`,
            placeholder: (folder || 'The drives of the server')
                + (nothing ? ` — ${problem || (extensions.length ? `no .${extensions.join(' / .')} file here, or the service cannot read the folder` : 'no file here')}` : '')
        });
        if (!chosen) return null;
        if (chosen.local) return LOCAL;
        if (chosen.path) return chosen.path;
        if (chosen.everything) everything = true;
        else { folder = chosen.go; everything = false; }
    }
}

module.exports = { pickServerPath, LOCAL };
