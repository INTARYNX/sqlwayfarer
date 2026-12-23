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

// The folders then the files of a folder: { name, folder, size, date }.
async function listFolder(rows, folder) {
    let found;
    let problem = '';
    try {
        found = (await rows(null, `SELECT file_or_directory_name AS name, is_directory AS folder, size_in_bytes AS size, CONVERT(varchar(16), last_write_time, 120) AS date
FROM sys.dm_os_enumerate_filesystem(@folder, N'*') WHERE level = 0`, { folder }))
            .map(row => ({ name: String(row.name), folder: Number(row.folder) === 1, size: Number(row.size), date: row.date }));
    } catch (error) {
        problem = firstLine(error);
        found = [];
    }
    if (!found.length) {
        try {
            found = (await rows(null, 'EXEC master.sys.xp_dirtree @folder, 1, 1', { folder }))
                .map(row => ({ name: String(row.subdirectory), folder: Number(row.file) !== 1, size: null, date: null }));
        } catch (error) {
            problem = problem || firstLine(error);
        }
    }
    found.sort((a, b) => (a.folder === b.folder ? a.name.localeCompare(b.name) : (a.folder ? -1 : 1)));
    return { entries: found, problem: found.length ? '' : problem };
}

async function listDrives(rows) {
    try {
        return (await rows(null, 'SELECT fixed_drive_path AS path FROM sys.dm_os_enumerate_fixed_drives ORDER BY fixed_drive_path')).map(row => String(row.path));
    } catch {
        return [];
    }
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

module.exports = { joinPath, parentOf, splitPath, listFolder, listDrives, recentBackups };
