'use strict';

// === The files of the server ================================================
// A path of a backup or of a database file is one the SQL Server service opens: the folders are
// read by the server itself, which may be another machine. Read-only. `rows` runs a query:
// async (database, sql, params) => rows.

function firstLine(error) {
    return String((error && error.message) || error || '').split(/\r?\n/)[0];
}

function separatorOf(path) {
    return String(path).startsWith('/') ? '/' : '\\';
}

function joinPath(folder, name) {
    return /[\\/]$/.test(folder) ? folder + name : folder + separatorOf(folder) + name;
}

// The folder above, or null at the top (C:\, \\server\share, /).
function parentOf(folder) {
    const path = String(folder);
    const bare = path.length > 1 ? path.replace(/[\\/]+$/, '') : path;
    if (bare === '/' || bare === '' || /^[A-Za-z]:$/.test(bare) || /^\\\\[^\\]+(\\[^\\]+)?$/.test(bare)) return null;
    const cut = Math.max(bare.lastIndexOf('\\'), bare.lastIndexOf('/'));
    if (cut < 0) return null;
    const parent = bare.slice(0, cut);
    if (parent === '') return '/';
    return /^[A-Za-z]:$/.test(parent) ? parent + '\\' : parent;
}

// "C:\Backups\a.bak" is the folder C:\Backups and the file a.bak; a folder ends with its separator.
function splitPath(path) {
    const raw = String(path || '').trim();
    const cut = Math.max(raw.lastIndexOf('\\'), raw.lastIndexOf('/'));
    if (cut < 0) return { folder: '', name: raw };
    const folder = raw.slice(0, cut);
    return { folder: folder === '' ? '/' : (/^[A-Za-z]:$/.test(folder) ? folder + '\\' : folder), name: raw.slice(cut + 1) };
}

// The folders then the files of a folder: { name, folder, size, date }. xp_dirtree lists them on
// every version; the date (in UTC there) and the size come from the view of SQL Server 2017, where it is there.
async function listFolder(rows, folder) {
    const [tree, details] = await Promise.all([
        settle(rows(null, 'EXEC master.sys.xp_dirtree @folder, 1, 1', { folder })),
        settle(rows(null, `SELECT file_or_directory_name AS name, is_directory AS folder, size_in_bytes AS size, is_system AS system, CONVERT(varchar(16), DATEADD(minute, DATEDIFF(minute, GETUTCDATE(), GETDATE()), last_write_time), 120) AS date
FROM sys.dm_os_enumerate_filesystem(@folder, N'*') WHERE level = 0`, { folder }))
    ]);
    const known = new Map(details.rows.map(row => [String(row.name), row]));
    const names = tree.rows.length
        ? tree.rows.map(row => ({ name: String(row.subdirectory), folder: Number(row.file) !== 1 }))
        : details.rows.map(row => ({ name: String(row.name), folder: Number(row.folder) === 1 }));
    const entries = names.filter(entry => !(known.has(entry.name) && Number(known.get(entry.name).system) === 1)).map(entry => {
        const row = known.get(entry.name);
        return { ...entry, size: row && !entry.folder ? Number(row.size) : null, date: row ? row.date : null };
    });
    return { entries, problem: names.length ? '' : tree.problem };
}

// Two reads that must not make each other fail.
async function settle(reading) {
    try {
        return { rows: await reading, problem: '' };
    } catch (error) {
        return { rows: [], problem: firstLine(error) };
    }
}

async function listDrives(rows) {
    const { rows: drives } = await settle(rows(null, 'EXEC master.sys.xp_fixeddrives'));
    return drives.map(row => `${row.drive}:\\`);
}

// What a path is for the service; null when the server cannot say.
async function pathKind(rows, path) {
    const { rows: [row] } = await settle(rows(null, 'EXEC master.sys.xp_fileexist @path', { path }));
    return !row ? null : (Number(row['File is a Directory']) === 1 ? 'folder' : (Number(row['File Exists']) === 1 ? 'file' : 'none'));
}

// msdb remembers the backups whose file was deleted since.
async function stillThere(rows, backups) {
    const kinds = await Promise.all(backups.map(item => pathKind(rows, item.path)));
    return backups.filter((_item, index) => kinds[index] === 'file' || kinds[index] === null);
}

// What the file dialog shows for a path: { folder, name, parent, entries, problem }, and with
// `places` the drives and the last backups. `file`: the path may be the one of a file, new or not.
async function browse(rows, { path, file, places, backups }) {
    const asked = String(path || '').trim();
    // On Linux everything is under /.
    const drives = asked.startsWith('/') ? ['/'] : (places || !asked ? await listDrives(rows) : []);
    let folder = asked || drives[0] || '/';
    let name = '';
    const kind = asked ? await pathKind(rows, asked) : 'folder';
    const parts = splitPath(asked);
    // Only a path that is not a folder can be a file: "C:\\Backups" is where to look.
    if (kind !== 'folder' && parts.name && parts.folder && (kind === 'file' || (file && /\.[^.]+$/.test(parts.name)))) {
        folder = parts.folder;
        name = parts.name;
    }
    if (/[^:\\/][\\/]+$/.test(folder)) folder = folder.replace(/[\\/]+$/, '');
    const { entries, problem } = await listFolder(rows, folder);
    const missing = !entries.length && !problem && await pathKind(rows, folder) === 'none';
    return {
        folder,
        name,
        parent: parentOf(folder),
        entries,
        problem: problem || (missing ? `${folder} does not exist, or the account of the SQL Server service cannot read it.` : ''),
        ...(places ? { drives: drives.length ? drives : ['/'], recent: backups ? await stillThere(rows, await recentBackups(rows)) : [] } : {})
    };
}

// The last backups msdb knows, whatever their folder.
async function recentBackups(rows) {
    try {
        return (await rows(null, `SELECT TOP (15) m.physical_device_name AS path, MAX(bs.database_name) AS database_name, MAX(bs.type) AS type, CONVERT(varchar(16), MAX(bs.backup_finish_date), 120) AS date
FROM msdb.dbo.backupset bs JOIN msdb.dbo.backupmediafamily m ON m.media_set_id = bs.media_set_id
WHERE m.device_type IN (2, 102) AND bs.is_snapshot = 0 AND m.physical_device_name NOT IN (N'NUL', N'/dev/null')
GROUP BY m.physical_device_name ORDER BY MAX(bs.backup_finish_date) DESC`))
            .map(row => ({ path: String(row.path), database: row.database_name, date: row.date, kind: { D: 'full', I: 'differential', L: 'log' }[String(row.type).trim()] || 'backup' }));
    } catch {
        return [];
    }
}

module.exports = { joinPath, parentOf, splitPath, listFolder, listDrives, recentBackups, browse };
