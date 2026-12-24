'use strict';

const { diffModels } = require('./schemaDiff');
const { buildMigrationScript, supportsCreateOrAlter } = require('./migrationScript');

// === The whole database as a script =========================================
// buildDatabaseScript(model) writes the T-SQL that creates every object of a
// schema model on an empty database. It is the migration script of Compare,
// taken against an empty reference: the same ordering (types, synonyms,
// sequences, tables, keys, indexes, checks, foreign keys, then the code) and
// the same guards, so running it again on a database that already has the
// objects changes nothing. What the model does not hold (temporal tables,
// columnstore indexes...) is left out and said in the header.

function emptyModel(model) {
    return {
        formatVersion: model.formatVersion,
        database: '',
        serverVersion: model.serverVersion,
        collation: model.collation,
        schemas: [],
        tables: {},
        modules: {},
        synonyms: {},
        sequences: {},
        userTypes: {},
        notCompared: {}
    };
}

// What a kind is called, for one and for several (webview/compareManager.js has its own).
const KIND_LABELS = {
    clrObjects: 'CLR object', ddlTriggers: 'database trigger', otherIndexes: 'columnstore, XML or hash index',
    temporalTables: 'temporal table', memoryOptimizedTables: 'memory-optimized table', fileTables: 'file table', graphTables: 'graph table',
    partitionedTables: 'partition scheme of a table', maskedColumns: 'column mask', permissions: 'permission', descriptions: 'description', userStatistics: 'user-created statistic',
    boundDefaults: 'bound default or rule', numberedProcedures: 'numbered procedure', securityPolicies: 'security policy'
};
const PLURALS = { otherIndexes: 'columnstore, XML or hash indexes', partitionedTables: 'partition schemes of tables', boundDefaults: 'bound defaults or rules', securityPolicies: 'security policies' };

function notScriptedNote(notCompared) {
    const parts = Object.entries(notCompared || {})
        .filter(([, count]) => Number(count) > 0)
        .map(([kind, count]) => (Number(count) === 1 ? `1 ${KIND_LABELS[kind] || kind}` : `${count} ${PLURALS[kind] || (KIND_LABELS[kind] ? `${KIND_LABELS[kind]}s` : kind)}`));
    return parts.length ? `-- Not scripted (to be made by hand): ${parts.join(', ')}.` : '';
}

function buildDatabaseScript(model, options = {}) {
    if (!model || typeof model !== 'object') throw new Error('The schema of the database was not read.');
    const now = options.now instanceof Date ? options.now : new Date();
    const diff = diffModels(emptyModel(model), model);
    const built = buildMigrationScript(diff, {
        allowDestructive: false,
        createOrAlter: supportsCreateOrAlter(model.serverVersion),
        reference: '(empty database)',
        current: model.database || '(current)',
        now
    });
    const lines = [
        `-- SQL Wayfarer: full script of the database ${model.database || '(current)'}`,
        `-- Generated from the catalog of the database. Run it on an empty database` + (model.collation ? ` with collation ${model.collation}.` : '.'),
        notScriptedNote(model.notCompared)
    ].filter(Boolean);
    return `${lines.join('\n')}\n${built.script}`;
}

module.exports = { buildDatabaseScript, emptyModel };
