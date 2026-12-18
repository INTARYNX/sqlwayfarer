const assert = require('assert');
const { readFormatSettings } = require('../panels/formatSettings');

suite('readFormatSettings', () => {
	function config(values) {
		return { get: (key, fallback) => (key in values ? values[key] : fallback) };
	}

	test('returns the defaults for an empty configuration', () => {
		assert.deepStrictEqual(readFormatSettings(config({})), { keywordCase: 'upper', tabWidth: 4, useTabs: false, linesBetweenQueries: 1 });
	});

	test('keeps valid values and falls back for invalid ones', () => {
		assert.deepStrictEqual(
			readFormatSettings(config({ keywordCase: 'lower', tabWidth: 2, useTabs: true, linesBetweenQueries: 3 })),
			{ keywordCase: 'lower', tabWidth: 2, useTabs: true, linesBetweenQueries: 3 }
		);
		assert.deepStrictEqual(
			readFormatSettings(config({ keywordCase: 'weird', tabWidth: 99, useTabs: 'yes', linesBetweenQueries: -4 })),
			{ keywordCase: 'upper', tabWidth: 4, useTabs: false, linesBetweenQueries: 1 }
		);
	});
});
