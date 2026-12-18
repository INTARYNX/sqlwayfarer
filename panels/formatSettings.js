/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Reads the sqlwayfarer.format.* settings into the plain object the query
// editor hands to formatSqlScript.
function readFormatSettings(config) {
    const get = (key, fallback) => (config && typeof config.get === 'function' ? config.get(key, fallback) : fallback);
    const tabWidth = Number(get('tabWidth', 4));
    const linesBetweenQueries = Number(get('linesBetweenQueries', 1));
    return {
        keywordCase: get('keywordCase', 'upper') === 'lower' ? 'lower' : 'upper',
        tabWidth: Number.isInteger(tabWidth) && tabWidth >= 1 && tabWidth <= 8 ? tabWidth : 4,
        useTabs: get('useTabs', false) === true,
        linesBetweenQueries: Number.isInteger(linesBetweenQueries) && linesBetweenQueries >= 0 && linesBetweenQueries <= 5 ? linesBetweenQueries : 1
    };
}

module.exports = { readFormatSettings };
