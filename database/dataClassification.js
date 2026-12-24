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

// Read on the words of the name: "CLI_NoAVS" is "cli_no_avs", and [_] stands for a border. English,
// French, German, Spanish and Italian words. The order matters: the first rule that matches is taken.
const RULES = [
    { pattern: /password|passwd|_pwd|pwd_|passwort|kennwort|mot_de_passe|motdepasse|_mdp_|contrasen|secret|token|api_?key|_pin_|code_pin/, label: 'Highly Confidential', informationType: 'Credential' },
    { pattern: /credit_?card|card_?number|_pan_|_cc_?num|carte_?(?:de_)?(?:credit|bancaire)|(?:no|num|numero)_carte_|kreditkarte|tarjeta_credito/, label: 'Highly Confidential', informationType: 'Credit Card' },
    { pattern: /_ssn_|social_?security|national_?id_|tax_?id_|_nin_|_avs_|_avs[0-9]|_ahv_|_nir_|_nss_|securite_?sociale|_secu_|steuernummer|codice_?fiscale|_dni_/, label: 'Highly Confidential', informationType: 'SSN' },
    { pattern: /iban|bank_?account|sort_?code|routing_?number|_bic_|_swift_|_rib_|compte_?bancaire|bankkonto|kontonummer|cuenta_?bancaria/, label: 'Highly Confidential', informationType: 'Banking' },
    { pattern: /passport|passeport|reisepass|pasaporte|driver_?licen[cs]e|permis_?(?:de_)?conduire/, label: 'Confidential', informationType: 'Other' },
    { pattern: /e_?mail|courriel/, label: 'Confidential', informationType: 'Email' },
    { pattern: /phone|mobile|telefon|_tel_|_tel[0-9]|_fax_|_fax[0-9]|msisdn|_gsm_|_natel_|_handy_/, label: 'Confidential', informationType: 'Phone' },
    { pattern: /birth_?date|date_?of_?birth|_dob_|birth_?day|naissance|date_naiss|geburt|nacimiento|nascita/, label: 'Confidential', informationType: 'Birth Date', dates: true },
    { pattern: /_(?:first|last|full|middle|sur|family|given)_?name_|prenom|vorname|nachname|nom_(?:famille|complet|jeune_fille|usage)_|apellido|cognome/, label: 'Confidential', informationType: 'Name' },
    { pattern: /_(?:nom|name)_/, label: 'Confidential', informationType: 'Name', people: true },
    { pattern: /address|adresse|direccion|indirizzo|street|strasse|_rue_|postal_?code|code_?postal|postcode|zip_?code|_zip_|_npa_|_plz_/, label: 'Confidential', informationType: 'Address' }
];
// A column called "name" alone is a person's in the table of people.
const PEOPLE = /_(?:client|clients|customer|customers|patient|patients|person|persons|people|personne|personnes|personnel|user|users|utilisateur|utilisateurs|employee|employees|employe|employes|contact|contacts|member|members|membre|membres|medecin|medecins|doctor|doctors|resident|residents|kunde|kunden|benutzer|mitarbeiter|cliente|clientes|empleado|empleados)_/;
const NOT_DATA = new Set(['bit']);
const DATES = /^(?:small)?date|^time/;

// "CLI_TelProf" -> "_cli_tel_prof_"
function words(name) {
    return `_${String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1_$2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1_$2').toLowerCase().replace(/[^\p{L}\d]+/gu, '_')}_`.replace(/_+/g, '_');
}

// The suggestion for a column, or null when it looks like business data.
function suggestClassification(columnName, tableName = '', dataType = '') {
    const name = words(columnName);
    if (NOT_DATA.has(dataType)) return null;
    for (const rule of RULES) {
        if (!rule.pattern.test(name)) continue;
        if (rule.people && !PEOPLE.test(words(tableName))) continue;
        // When something happened to an email is not an email.
        if (DATES.test(dataType) && !rule.dates) continue;
        return { label: rule.label, informationType: rule.informationType };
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
        parts.push(`RANK = ${upper}`);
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
        const suggestion = suggestClassification(column.column_name, column.table_name, column.data_type);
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
