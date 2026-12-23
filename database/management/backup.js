'use strict';

const { id, literal, required, integer, optionalInteger, choice, warning, databaseName, fromMaster, names, requiredNames, yes, lines } = require('./kit');

// === Backups and restores beyond the everyday ones ==========================

function lastName(url) {
    return url.slice(0, url.lastIndexOf('/'));
}

const scripts = {
    B30: {
        scope: 'named',
        build(p, database) {
            const url = required(p.url, 'URL');
            if (!/^(https|s3):\/\/\S+\/\S+$/i.test(url)) throw new Error('URL must look like https://account.blob.core.windows.net/container/file.bak or s3://server:port/bucket/file.bak.');
            const s3 = /^s3:/i.test(url);
            const db = databaseName(database);
            const credential = yes(p.credential) && (s3
                ? `CREATE CREDENTIAL ${id(lastName(url))}\nWITH IDENTITY = 'S3 Access Key', SECRET = '<access key id>:<secret key>';\nGO`
                : `CREATE CREDENTIAL ${id(lastName(url))}\nWITH IDENTITY = 'SHARED ACCESS SIGNATURE', SECRET = '<token, without the leading ?>';\nGO`);
            const mode = choice(p.mode, 'Action', ['FULL', 'DIFFERENTIAL', 'LOG', 'COPY_ONLY', 'RESTORE'], 'FULL');
            if (mode === 'RESTORE') return fromMaster(lines(credential, `RESTORE DATABASE ${db} FROM URL = ${literal(url)}\nWITH RECOVERY, STATS = 10;`));
            const extra = { FULL: null, LOG: null, DIFFERENTIAL: 'DIFFERENTIAL', COPY_ONLY: 'COPY_ONLY' }[mode];
            // A block blob holds 50 000 blocks: larger blocks let a large database fit.
            return lines(credential, `BACKUP ${mode === 'LOG' ? 'LOG' : 'DATABASE'} ${db} TO URL = ${literal(url)}\nWITH ${[extra, 'COMPRESSION', 'CHECKSUM', s3 ? null : 'MAXTRANSFERSIZE = 4194304, BLOCKSIZE = 65536', 'STATS = 10'].filter(Boolean).join(', ')};`);
        }
    },
    B31: {
        scope: 'server',
        build: p => `-- Reads the whole backup and checks its pages; nothing is restored.\nRESTORE VERIFYONLY FROM DISK = ${literal(required(p.path, 'Backup file'))}\nWITH FILE = ${optionalInteger(p.position, 'Backup in the file', 1, 100000) || 1}, CHECKSUM, STATS = 10;`
    },
    B32: {
        scope: 'named',
        build(p, database) {
            const db = databaseName(database);
            if (choice(p.mode, 'Mode', ['RECOVERY', 'STANDBY'], 'RECOVERY') === 'STANDBY') {
                return fromMaster(`-- Readable between two restores.\nRESTORE DATABASE ${db} WITH STANDBY = ${literal(required(p.standbyFile, 'Standby file'))};`);
            }
            return fromMaster(warning('no other backup can be restored on the database afterwards.', `RESTORE DATABASE ${db} WITH RECOVERY;`));
        }
    },
    B38: {
        scope: 'named',
        build(p, database) {
            const db = databaseName(database);
            const pages = requiredNames(p.pages, 'Pages').map(page => {
                if (!/^\d+:\d+$/.test(page)) throw new Error('A page is written file:page, such as 1:57.');
                return page;
            });
            const tail = literal(required(p.tailPath, 'Backup of the tail of the log'));
            return fromMaster(lines(
                '-- FULL recovery model only. The damaged pages: SELECT * FROM msdb.dbo.suspect_pages. Enterprise restores them online.',
                `RESTORE DATABASE ${db} PAGE = ${literal(pages.join(', '))} FROM DISK = ${literal(required(p.path, 'Full backup'))} WITH NORECOVERY;`,
                names(p.logs).map(log => `RESTORE LOG ${db} FROM DISK = ${literal(log)} WITH NORECOVERY;`),
                '-- The log written since the last backup brings the pages up to date.',
                `BACKUP LOG ${db} TO DISK = ${tail} WITH INIT, CHECKSUM;`,
                `RESTORE LOG ${db} FROM DISK = ${tail} WITH RECOVERY;`
            ));
        }
    },
    B39: {
        scope: 'server',
        build(p) {
            const db = id(required(p.target, 'Database'));
            const groups = requiredNames(p.fileGroups, 'Filegroups').map(name => `FILEGROUP = ${literal(name)}`).join(', ');
            const partial = choice(p.mode, 'Mode', ['PARTIAL', 'FILEGROUP'], 'PARTIAL') === 'PARTIAL';
            const recovery = choice(p.recovery, 'Recovery', ['NORECOVERY', 'RECOVERY'], 'NORECOVERY');
            return fromMaster(lines(
                partial ? '-- Starts a piecemeal restore: PRIMARY and these filegroups first, the others later. The database is usable meanwhile.' : '-- These filegroups only; the database exists already. Restore the log backups that follow, then recover.',
                `RESTORE DATABASE ${db} ${groups}\nFROM DISK = ${literal(required(p.path, 'Backup file'))}\nWITH ${partial ? 'PARTIAL, ' : ''}${recovery}, STATS = 10;`));
        }
    },
    B40: {
        scope: 'server',
        build(p) {
            const mark = required(p.mark, 'Mark');
            const mode = choice(p.mode, 'Action', ['MARK', 'STOPATMARK', 'STOPBEFOREMARK'], 'STOPATMARK');
            const db = id(required(p.target, 'Database'));
            if (mode === 'MARK') {
                return lines('-- The mark is kept in the log of the databases the transaction writes to.', `USE ${db};\nGO`,
                    `BEGIN TRANSACTION ${id(mark)} WITH MARK ${literal(mark)};\n    -- At least one change: INSERT, UPDATE...\nCOMMIT TRANSACTION ${id(mark)};\nSELECT database_name, mark_name, mark_time, lsn FROM msdb.dbo.logmarkhistory ORDER BY mark_time DESC;`);
            }
            return fromMaster(`-- The full backup is restored WITH NORECOVERY first.\nRESTORE LOG ${db} FROM DISK = ${literal(required(p.path, 'Log backup'))}\nWITH ${mode} = ${literal(mark)}, RECOVERY, STATS = 10;`);
        }
    },
    B52: {
        scope: 'server',
        build(p, database) {
            if (choice(p.mode, 'Purge', ['OLDER_THAN', 'DATABASE'], 'OLDER_THAN') === 'DATABASE') {
                return warning('the restore paths of this database are not known any more; the files stay.', `EXEC msdb.dbo.sp_delete_database_backuphistory @database_name = ${literal(required(database, 'Database'))};`);
            }
            return `-- The history of msdb, not the files. On years of history, go down by steps.\nDECLARE @oldest datetime = DATEADD(DAY, -${integer(p.days, 'Older than', 1, 3650)}, GETDATE());\nEXEC msdb.dbo.sp_delete_backuphistory @oldest_date = @oldest;`;
        }
    }
};

module.exports = { scripts };
