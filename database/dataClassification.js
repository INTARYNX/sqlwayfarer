'use strict';

const { bracketIdentifier, escapeLiteral } = require('./sqlIdentifier');

// === Data classification ====================================================
// SQL Server 2019+ keeps the sensitivity label and information type of a
// column in sys.sensitivity_classifications. Here are the pure parts: which
// columns look like personal data from their name, and the ADD / DROP
// SENSITIVITY CLASSIFICATION statements the Management tab scripts.

const LABELS = ['General', 'Confidential', 'Highly Confidential'];
const INFORMATION_TYPES = ['Contact Info', 'Credential', 'Credit Card', 'Banking', 'SSN', 'Name', 'Email', 'Phone', 'Address', 'Birth Date', 'Other'];
const RANKS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const NO_RANK = '(none)';

// The order matters: a column that matches several rules takes the first one.
const RULES = [
    { pattern: /password|passwd|pwd|secret|token|api[_-]?key|pin\b/i, label: 'Highly Confidential', informationType: 'Credential' },
    { pattern: /credit[_-]?card|card[_-]?number|\bpan\b|cc[_-]?num/i, label: 'Highly Confidential', informationType: 'Credit Card' },
    { pattern: /\bssn\b|social[_-]?security|national[_-]?id|tax[_-]?id|\bnin\b/i, label: 'Highly Confidential', informationType: 'SSN' },
    { pattern: /iban|bank[_-]?account|sort[_-]?code|routing[_-]?number|\bbic\b/i, label: 'Highly Confidential', informationType: 'Banking' },
    { pattern: /passport|driver[_-]?licen[cs]e/i, label: 'Confidential', informationType: 'Other' },
    { pattern: /e[-_]?mail|email[_-]?address/i, label: 'Confidential', informationType: 'Email' },
    { pattern: /phone|mobile|telephone|\btel\b|\bfax\b|msisdn/i, label: 'Confidential', informationType: 'Phone' },
    { pattern: /birth[_-]?date|date[_-]?of[_-]?birth|\bdob\b|birthday/i, label: 'Confidential', informationType: 'Birth Date' },
    { pattern: /(^|_)(first|last|full|middle|sur|family|given)[_-]?name($|_)/i, label: 'Confidential', informationType: 'Name' },
    { pattern: /address|street|postal[_-]?code|postcode|zip[_-]?code|\bzip\b/i, label: 'Confidential', informationType: 'Address' }
];

// The suggestion for a column name, or null when it looks like business data.
function suggestClassification(columnName) {
    const name = String(columnName || '');
    for (const rule of RULES) {
        if (rule.pattern.test(name)) return { label: rule.label, informationType: rule.informationType };
    }
    return null;
}

function columnPath(schema, table, column) {
    return `${schema}.${table}.${column}`;
}

function nameLiteral(value) {
    return `N'${escapeLiteral(value)}'`;
}

// ADD SENSITIVITY CLASSIFICATION TO [schema].[table].[column] WITH (...), or
// DROP SENSITIVITY CLASSIFICATION FROM [schema].[table].[column]. RANK is only
// written when one was picked: SQL Server 2019 does not have it.
function buildClassificationScript({ schema, table, column, label, informationType, rank }, options = {}) {
    const mode = String(options.mode || 'ADD').toUpperCase();
    if (!schema || !table || !column) throw new Error('The table and the column are required.');
    const target = `${bracketIdentifier(schema)}.${bracketIdentifier(table)}.${bracketIdentifier(column)}`;
    if (mode === 'DROP') return `DROP SENSITIVITY CLASSIFICATION FROM ${target};`;
    if (mode !== 'ADD') throw new Error('Action must be one of: ADD, DROP.');
    const chosenLabel = LABELS.find(item => item.toLowerCase() === String(label || '').toLowerCase());
    if (!chosenLabel) throw new Error('Label must be one of: ' + LABELS.join(', ') + '.');
    const chosenType = INFORMATION_TYPES.find(item => item.toLowerCase() === String(informationType || '').toLowerCase());
    if (!chosenType) throw new Error('Information type must be one of: ' + INFORMATION_TYPES.join(', ') + '.');
    const parts = [
        `LABEL = ${nameLiteral(chosenLabel)}`,
        `INFORMATION_TYPE = ${nameLiteral(chosenType)}`
    ];
    const chosenRank = String(rank == null ? '' : rank).trim();
    if (chosenRank && chosenRank !== NO_RANK) {
        const upper = chosenRank.toUpperCase();
        if (!RANKS.includes(upper)) throw new Error('Rank must be one of: ' + [NO_RANK, ...RANKS].join(', ') + '.');
        parts.push(`RANK = ${nameLiteral(upper)}`);
    }
    return `ADD SENSITIVITY CLASSIFICATION TO ${target}\nWITH (${parts.join(', ')});`;
}

// The unclassified columns whose name looks like personal data, with the
// script that classifies each one (keyed by column_path for the row link).
// classified is the list of rows of sys.sensitivity_classifications.
function classificationCandidates(columns, classified) {
    const done = new Set((classified || []).map(row =>
        columnPath(row.schema_name, row.table_name, row.column_name).toLowerCase()));
    const rows = [];
    const scripts = {};
    for (const column of columns || []) {
        const suggestion = suggestClassification(column.column_name);
        if (!suggestion) continue;
        const path = columnPath(column.schema_name, column.table_name, column.column_name);
        if (done.has(path.toLowerCase())) continue;
        scripts[path] = buildClassificationScript({
            schema: column.schema_name,
            table: column.table_name,
            column: column.column_name,
            label: suggestion.label,
            informationType: suggestion.informationType
        });
        rows.push({
            column_path: path,
            schema_name: column.schema_name,
            table_name: column.table_name,
            column_name: column.column_name,
            data_type: column.data_type,
            suggested_label: suggestion.label,
            suggested_information_type: suggestion.informationType
        });
    }
    return { rows, scripts };
}

module.exports = {
    LABELS,
    INFORMATION_TYPES,
    RANKS,
    NO_RANK,
    suggestClassification,
    classificationCandidates,
    buildClassificationScript
};
