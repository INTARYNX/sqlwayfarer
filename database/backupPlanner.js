'use strict';

const { bracketIdentifier, escapeLiteral } = require('./sqlIdentifier');

// === Restore planner =======================================================
// Pure logic of the "Restore paths in a folder" report (B21): from the headers
// of the backup files found in a folder, it works out which restore chains are
// possible - a full backup, optionally the differential based on it, then the
// log backups that follow without a gap - and writes the T-SQL of each chain.
// Nothing here reads a file or runs a statement.
//
// The LSNs of RESTORE HEADERONLY are numeric(25, 0), which the driver turns into
// doubles. The rounding is monotone: equal LSNs stay equal and the order is kept,
// which is all the chain needs (two different LSNs of backups are never a few
// units apart).

const TYPE_FULL = 1;
const TYPE_LOG = 2;
const TYPE_DIFFERENTIAL = 5;

const TYPE_LABELS = {
    1: 'Full',
    2: 'Log',
    4: 'File',
    5: 'Differential',
    6: 'Differential file',
    7: 'Differential partial'
};

function pick(row, name) {
    const wanted = name.toLowerCase();
    for (const key of Object.keys(row || {})) {
        if (key.toLowerCase() === wanted) return row[key];
    }
    return null;
}

function toLsn(value) {
    if (value === null || value === undefined || value === '') return null;
    try {
        if (typeof value === 'number') return Number.isFinite(value) ? BigInt(Math.round(value)) : null;
        return BigInt(String(value).split('.')[0]);
    } catch {
        return null;
    }
}

function formatDate(value) {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString().slice(0, 19).replace('T', ' ');
    return String(value).slice(0, 19).replace('T', ' ');
}

function truthy(value) {
    return value === true || value === 1 || value === '1';
}

// One row of RESTORE HEADERONLY (one backup set of a file) as a plain object.
function setFromHeader(file, row) {
    const type = Number(pick(row, 'BackupType'));
    return {
        file,
        position: Number(pick(row, 'Position')) || 1,
        database: String(pick(row, 'DatabaseName') || ''),
        type,
        typeLabel: TYPE_LABELS[type] || `Type ${type}`,
        firstLsn: toLsn(pick(row, 'FirstLSN')),
        lastLsn: toLsn(pick(row, 'LastLSN')),
        checkpointLsn: toLsn(pick(row, 'CheckpointLSN')),
        baseLsn: toLsn(pick(row, 'DifferentialBaseLSN')),
        start: formatDate(pick(row, 'BackupStartDate')),
        finish: formatDate(pick(row, 'BackupFinishDate')),
        sizeBytes: Number(pick(row, 'CompressedBackupSize') || pick(row, 'BackupSize')) || 0,
        copyOnly: truthy(pick(row, 'IsCopyOnly')),
        damaged: truthy(pick(row, 'IsDamaged')),
        recoveryModel: pick(row, 'RecoveryModel') || null,
        serverName: pick(row, 'ServerName') || null,
        // The branch of the history of the database: a restore that is recovered starts another one.
        firstFork: pick(row, 'FirstRecoveryForkID') || pick(row, 'RecoveryForkID') || null,
        lastFork: pick(row, 'RecoveryForkID') || null,
        forkLsn: toLsn(pick(row, 'ForkPointLSN')),
        setGuid: pick(row, 'BackupSetGUID') || null,
        baseGuid: pick(row, 'DifferentialBaseGUID') || null,
        // A backup written on several files at once needs them all: which one this is, of how many
        // (RESTORE LABELONLY, or backupmediafamily).
        familyCount: Number(pick(row, 'FamilyCount')) || 1,
        familyNumber: Number(pick(row, 'FamilySequenceNumber')) || 1,
        files: [file],
        copies: []
    };
}

function compareLsn(a, b) {
    if (a === b) return 0;
    if (a === null) return -1;
    if (b === null) return 1;
    return a < b ? -1 : 1;
}

function compareText(a, b) {
    const left = a || '';
    const right = b || '';
    return left < right ? -1 : (left > right ? 1 : 0);
}

// The same backup copied to several folders is one backup: the first file keeps it,
// the others are listed as its copies. The files of a backup written on several ones
// are put together, in their order; `missing` tells how many were not found.
function dedupe(sets) {
    const seen = new Map();
    const result = [];
    for (const set of sets) {
        const key = [set.database.toLowerCase(), set.type, set.firstLsn, set.lastLsn, set.checkpointLsn, set.setGuid || set.finish].join('|');
        let known = seen.get(key);
        if (!known) {
            known = { ...set, copies: [], byFamily: new Map() };
            seen.set(key, known);
            result.push(known);
        }
        if (known.byFamily.has(set.familyNumber)) known.copies.push(set.file);
        else known.byFamily.set(set.familyNumber, set.file);
    }
    for (const set of result) {
        set.files = [...set.byFamily].sort((a, b) => a[0] - b[0]).map(entry => entry[1]);
        set.file = set.files[0];
        set.missing = Math.max(0, set.familyCount - set.files.length);
        delete set.byFamily;
    }
    return result;
}

// The log backups that follow `fromLsn` without a gap: each one starts at or before the
// end of the previous one and goes further. `gap` is the next log backup that does not
// connect to the chain, when there is one. `fork` is the branch of the backup it starts from: after a
// restore in the past, the log backups of the abandoned branch have LSNs that would connect. The one that
// starts the new branch is only reached from its fork point or before, and is taken first: past the
// abandoned one, it could not be restored any more.
function logChain(logs, fromLsn, fork = null) {
    let branch = fork;
    const chain = [];
    let current = fromLsn;
    for (;;) {
        const next = logs
            .filter(log => compareLsn(log.firstLsn, current) <= 0 && compareLsn(log.lastLsn, current) > 0 && sameFork(log.firstFork, branch)
                && !(startsBranch(log) && log.forkLsn !== null && compareLsn(log.forkLsn, current) < 0))
            .sort((a, b) => (startsBranch(b) - startsBranch(a)) || (startsBranch(a) ? compareText(b.finish, a.finish) : compareLsn(a.lastLsn, b.lastLsn)))[0];
        if (!next) break;
        chain.push(next);
        current = next.lastLsn;
        branch = next.lastFork || branch;
    }
    const gap = logs
        .filter(log => compareLsn(log.firstLsn, current) > 0 && sameFork(log.firstFork, branch))
        .sort((a, b) => compareLsn(a.firstLsn, b.firstLsn))[0] || null;
    return { chain, gap, endLsn: current };
}

// A log backup that begins on a branch and ends on another: the database was restored in between.
const startsBranch = log => !sameFork(log.firstFork, log.lastFork);

// Two branches are only known to differ when both are known.
function sameFork(a, b) {
    return !a || !b || String(a).toLowerCase() === String(b).toLowerCase();
}

function sizeOf(steps) {
    return Math.round(steps.reduce((sum, set) => sum + set.sizeBytes, 0) / 1048576 * 100) / 100;
}

function variantText(steps) {
    const diffs = steps.filter(set => set.type === TYPE_DIFFERENTIAL).length;
    const logs = steps.filter(set => set.type === TYPE_LOG).length;
    const parts = ['Full'];
    if (diffs) parts.push('Differential');
    if (logs) parts.push(`${logs} log${logs === 1 ? '' : 's'}`);
    return parts.join(' + ');
}

function makePlan(database, steps, warnings) {
    const data = steps.filter(set => set.type !== TYPE_LOG);
    const last = steps[steps.length - 1];
    const lastData = data[data.length - 1];
    return {
        database,
        steps,
        text: variantText(steps),
        // Any instant from the end of the last data backup to the end of the last log can be restored.
        from: lastData.finish,
        to: last.finish,
        sizeMb: sizeOf(steps),
        warnings: warnings.slice()
    };
}

// The restore chains of one database: for each of the `maxFulls` newest full backups, the full
// alone, the full and its newest differential, and the full (and differential) followed by every
// log backup that continues from there.
function planDatabase(sets, maxFulls) {
    const fulls = sets.filter(set => set.type === TYPE_FULL)
        .sort((a, b) => compareText(b.finish, a.finish) || compareLsn(b.lastLsn, a.lastLsn));
    const diffs = sets.filter(set => set.type === TYPE_DIFFERENTIAL && !set.copyOnly);
    const logs = sets.filter(set => set.type === TYPE_LOG);
    const plans = [];
    for (const full of fulls.slice(0, maxFulls)) {
        const notes = [];
        if (full.copyOnly) notes.push('The full backup is COPY_ONLY.');
        if (full.damaged) notes.push('The full backup is flagged as damaged.');
        const based = diffs
            .filter(diff => compareLsn(diff.baseLsn, full.checkpointLsn) === 0 && sameFork(diff.baseGuid, full.setGuid))
            .sort((a, b) => compareText(b.finish, a.finish))[0] || null;
        const variants = [];
        const afterFull = logChain(logs, full.lastLsn, full.lastFork);
        const afterDiff = based ? logChain(logs, based.lastLsn, based.lastFork) : null;
        // A chain that starts with a gap stops at the backup it starts from, so
        // the warning belongs to that variant too: without it the plan list
        // says nothing about the log backups that cannot be applied.
        variants.push({ steps: [full], gap: afterFull.chain.length ? null : afterFull.gap });
        if (based) variants.push({ steps: [full, based], gap: afterDiff.chain.length ? null : afterDiff.gap });
        if (afterFull.chain.length) variants.push({ steps: [full, ...afterFull.chain], gap: afterFull.gap });
        if (based && afterDiff.chain.length) variants.push({ steps: [full, based, ...afterDiff.chain], gap: afterDiff.gap });
        for (const variant of variants) {
            const warnings = notes.slice();
            if (variant.gap) {
                warnings.push(`The log chain stops at ${variant.steps[variant.steps.length - 1].finish}: the next log backup (${variant.gap.start}) does not connect, a log backup is missing.`);
            }
            plans.push(makePlan(full.database, variant.steps, warnings));
        }
    }
    return plans;
}

// Every restore chain of every database found. `sets` come from setFromHeader().
// Options: database (a name to keep), maxFulls (how many full backups of each database to start from).
function planRestores(sets, options) {
    const opts = options || {};
    const filter = String(opts.database || '').trim().toLowerCase();
    const maxFulls = Number.isInteger(opts.maxFulls) && opts.maxFulls > 0 ? opts.maxFulls : 3;
    const usable = dedupe(sets.filter(set => set.database
        && (!filter || set.database.toLowerCase() === filter)
        && [TYPE_FULL, TYPE_LOG, TYPE_DIFFERENTIAL].includes(set.type)));
    const byDatabase = new Map();
    for (const set of usable) {
        const key = set.database.toLowerCase();
        if (!byDatabase.has(key)) byDatabase.set(key, []);
        byDatabase.get(key).push(set);
    }
    const databases = [];
    for (const group of byDatabase.values()) {
        const complete = group.filter(set => set.missing === 0);
        const plans = planDatabase(complete, maxFulls);
        const hasFull = complete.some(set => set.type === TYPE_FULL);
        const incomplete = group.filter(set => set.missing > 0).map(set => `The ${set.typeLabel.toLowerCase()} backup of ${set.finish} was written on ${set.familyCount} files, and only ${set.files.length} of them ${set.files.length === 1 ? 'was' : 'were'} found (${set.files.join(', ')}): it cannot be restored.`);
        databases.push({
            name: group[0].database,
            backups: group.length,
            plans,
            warnings: hasFull ? incomplete : [...incomplete, 'No full backup of this database was found: nothing can be restored from these files.']
        });
    }
    databases.sort((a, b) => compareText(a.name.toLowerCase(), b.name.toLowerCase()));
    return databases;
}

// === The script of a restore chain =========================================

function literal(value) {
    return `N'${escapeLiteral(value)}'`;
}

function extensionOf(path) {
    const match = /(\.[A-Za-z0-9]+)$/.exec(String(path || ''));
    return match ? match[1] : '';
}

// WITH MOVE clauses that put the files of a database restored under another name next to
// the instance default paths, never on top of the files of the source database.
function moveClauses(files, target, paths) {
    if (!files || !files.length) return [];
    const join = (folder, name) => {
        const dir = String(folder || '');
        if (!dir) return name;
        return dir + (/[\\/]$/.test(dir) ? '' : (dir.includes('/') && !dir.includes('\\') ? '/' : '\\')) + name;
    };
    return files.map(file => {
        const isLog = String(file.type || '').toUpperCase() === 'L';
        const folder = isLog ? (paths && (paths.log || paths.data)) : (paths && paths.data);
        const extension = extensionOf(file.physicalName) || (isLog ? '.ldf' : '.mdf');
        return `MOVE ${literal(file.logicalName)} TO ${literal(join(folder, `${target}_${file.logicalName}${extension}`))}`;
    });
}

// The T-SQL that restores `plan`. Options: target (name of the restored database, the source name
// by default), replace, recovery (RECOVERY | NORECOVERY), stopAt ('yyyy-mm-dd hh:mm:ss', the last log
// backup needed is restored WITH STOPAT), files (FILELISTONLY of the full backup, for the moves),
// paths ({ data, log }, the instance default folders).
function buildRestoreScript(plan, options) {
    const opts = options || {};
    const source = plan.database;
    const target = String(opts.target || '').trim() || source;
    const recovery = opts.recovery === 'NORECOVERY' ? 'NORECOVERY' : 'RECOVERY';
    const stopAt = String(opts.stopAt || '').trim();
    const lines = ['USE [master];', 'GO'];
    const notes = [];

    let steps = plan.steps;
    let stopStep = null;
    if (stopAt) {
        const dataEnd = plan.from;
        if (dataEnd && stopAt < dataEnd) {
            throw new Error(`Stop at ${stopAt} is before the end of the data backup (${dataEnd}): choose a later instant.`);
        }
        const logs = steps.filter(set => set.type === TYPE_LOG);
        const containing = logs.find(set => set.finish >= stopAt);
        if (containing) {
            stopStep = containing;
            steps = steps.slice(0, steps.indexOf(containing) + 1);
        } else if (logs.length) {
            notes.push(`The last log backup ends at ${plan.to}, before ${stopAt}: the database is restored to that point.`);
        } else {
            notes.push('This path has no log backup: STOPAT is ignored.');
        }
    }

    lines.push(`-- Restore of [${source}]${target === source ? '' : ' as ' + target}: ${variantText(steps)}`);
    lines.push(`-- Ends at ${stopStep && stopAt ? stopAt : steps[steps.length - 1].finish}.`);
    for (const warning of plan.warnings || []) notes.push(warning);
    if (opts.replace) notes.push('REPLACE overwrites the existing database of the same name.');
    for (const note of notes) lines.push(`-- Warning: ${note}`);
    const moves = target === source ? [] : moveClauses(opts.files, target, opts.paths);
    if (target !== source && moves.length === 0) {
        lines.push('-- Note: the files of the source database are not known here: add WITH MOVE or the restore will use their original paths.');
    }
    const database = bracketIdentifier(target);
    steps.forEach((set, index) => {
        const isLast = index === steps.length - 1;
        const isLog = set.type === TYPE_LOG;
        const options = [`FILE = ${set.position}`];
        if (set.type === TYPE_FULL) {
            options.push(...moves);
            if (opts.replace) options.push('REPLACE');
        }
        options.push(isLast ? recovery : 'NORECOVERY');
        if (isLog && stopStep === set) options.push(`STOPAT = ${literal(stopAt.replace(' ', 'T'))}`);
        options.push('STATS = 10');
        lines.push(`${isLog ? 'RESTORE LOG' : 'RESTORE DATABASE'} ${database}`);
        lines.push(`FROM ${set.files.map(file => `DISK = ${literal(file)}`).join(',\n     ')}`);
        lines.push(`WITH ${options.join(', ')};`);
        lines.push('GO');
    });
    return lines.join('\n');
}

module.exports = {
    setFromHeader,
    planRestores,
    buildRestoreScript,
    logChain,
    toLsn,
    TYPE_FULL,
    TYPE_LOG,
    TYPE_DIFFERENTIAL
};
