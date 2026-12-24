const assert = require('assert');
const {
	LABELS, INFORMATION_TYPES, RANKS, NO_RANK,
	suggestClassification, classificationCandidates, buildClassificationScript
} = require('../database/dataClassification');

suite('dataClassification: suggestions', () => {
	test('the common personal-data column names are recognised, business columns are not', () => {
		assert.deepStrictEqual(suggestClassification('Email'), { label: 'Confidential', informationType: 'Email' });
		assert.deepStrictEqual(suggestClassification('customer_email'), { label: 'Confidential', informationType: 'Email' });
		assert.deepStrictEqual(suggestClassification('PhoneNumber'), { label: 'Confidential', informationType: 'Phone' });
		assert.deepStrictEqual(suggestClassification('ssn'), { label: 'Highly Confidential', informationType: 'SSN' });
		assert.deepStrictEqual(suggestClassification('credit_card_number'), { label: 'Highly Confidential', informationType: 'Credit Card' });
		assert.deepStrictEqual(suggestClassification('IBAN'), { label: 'Highly Confidential', informationType: 'Banking' });
		assert.deepStrictEqual(suggestClassification('PasswordHash'), { label: 'Highly Confidential', informationType: 'Credential' });
		assert.deepStrictEqual(suggestClassification('DateOfBirth'), { label: 'Confidential', informationType: 'Birth Date' });
		assert.deepStrictEqual(suggestClassification('first_name'), { label: 'Confidential', informationType: 'Name' });
		assert.deepStrictEqual(suggestClassification('PostalCode'), { label: 'Confidential', informationType: 'Address' });
		assert.strictEqual(suggestClassification('TotalAmount'), null);
		assert.strictEqual(suggestClassification('ProductName'), null);
		assert.strictEqual(suggestClassification('OrderDate'), null);
		assert.strictEqual(suggestClassification(null), null);
	});

	test('in other languages, between underscores, and with the type of the column', () => {
		const type = (...args) => (suggestClassification(...args) || {}).informationType || null;
		for (const [name, expected] of Object.entries({
			CLI_NO_AVS: 'SSN', CLI_FAX: 'Phone', CLI_TEL_PROF: 'Phone', CliTelMobile: 'Phone', CLI_PRENOM: 'Name', CLI_NAISSANCE: 'Birth Date', CLI_DATE_NAISSANCE: 'Birth Date', CLI_ADRESSE: 'Address', CODE_POSTAL: 'Address',
			UTI_MDP: 'Credential', MotDePasse: 'Credential', Prénom: 'Name', Nachname: 'Name', Geburtsdatum: 'Birth Date', Kennwort: 'Credential', FechaNacimiento: 'Birth Date',
			Panier: null, Telecharge: null, Hotel: null, Description: null, Company: null, Pinceau: null, ART_NOM: null
		})) assert.strictEqual(type(name), expected, name);
		assert.strictEqual(type('CLI_NOM', 'T_CLIENT'), 'Name');
		assert.strictEqual(type('ART_NOM', 'T_ARTICLE'), null);
		assert.strictEqual(type('OptInEmail', 'Customers', 'bit'), null);
		assert.strictEqual(type('EmailSentAt', 'Customers', 'datetime2'), null);
		assert.strictEqual(type('BirthDate', 'Customers', 'date'), 'Birth Date');
	});
});

suite('dataClassification: candidates and script', () => {
	test('only the unclassified candidates are listed, with the script that classifies each one', () => {
		const columns = [
			{ schema_name: 'dbo', table_name: 'Customers', column_name: 'Email', data_type: 'nvarchar' },
			{ schema_name: 'dbo', table_name: 'Customers', column_name: 'Phone', data_type: 'varchar' },
			{ schema_name: 'dbo', table_name: 'Orders', column_name: 'Total', data_type: 'decimal' }
		];
		const classified = [{ schema_name: 'dbo', table_name: 'Customers', column_name: 'email' }];
		const { rows, scripts } = classificationCandidates(columns, classified);
		assert.strictEqual(rows.length, 1);
		assert.deepStrictEqual(rows[0], {
			column_path: 'dbo.Customers.Phone', schema_name: 'dbo', table_name: 'Customers', column_name: 'Phone',
			data_type: 'varchar', suggested_label: 'Confidential', suggested_information_type: 'Phone'
		});
		assert.deepStrictEqual(Object.keys(scripts), ['dbo.Customers.Phone']);
		assert.ok(scripts['dbo.Customers.Phone'].includes("ADD SENSITIVITY CLASSIFICATION TO [dbo].[Customers].[Phone]"));
		assert.ok(scripts['dbo.Customers.Phone'].includes("INFORMATION_TYPE = N'Phone'"));
	});

	test('the ADD statement writes the label, the information type and the optional rank', () => {
		const withRank = buildClassificationScript({ schema: 'dbo', table: 'Customers', column: 'Email', label: 'Confidential', informationType: 'Email', rank: 'MEDIUM' });
		assert.strictEqual(withRank,
			"ADD SENSITIVITY CLASSIFICATION TO [dbo].[Customers].[Email]\nWITH (LABEL = N'Confidential', INFORMATION_TYPE = N'Email', RANK = MEDIUM);");
		const noRank = buildClassificationScript({ schema: 'dbo', table: 'Customers', column: 'Email', label: 'confidential', informationType: 'Email', rank: NO_RANK });
		assert.strictEqual(noRank, "ADD SENSITIVITY CLASSIFICATION TO [dbo].[Customers].[Email]\nWITH (LABEL = N'Confidential', INFORMATION_TYPE = N'Email');");
	});

	test('the DROP statement names the column and the identifiers are bracketed and escaped', () => {
		const drop = buildClassificationScript({ schema: 'a b', table: 'We]ird', column: 'Col' }, { mode: 'DROP' });
		assert.strictEqual(drop, 'DROP SENSITIVITY CLASSIFICATION FROM [a b].[We]]ird].[Col];');
	});

	test('unknown labels, information types and ranks are refused', () => {
		const base = { schema: 'dbo', table: 'T', column: 'C', label: 'Confidential', informationType: 'Email' };
		assert.throws(() => buildClassificationScript(Object.assign({}, base, { label: 'Secret' })), /Label must be one of/);
		assert.throws(() => buildClassificationScript(Object.assign({}, base, { informationType: 'Magic' })), /Information type must be one of/);
		assert.throws(() => buildClassificationScript(Object.assign({}, base, { rank: 'EXTREME' })), /Rank must be one of/);
		assert.throws(() => buildClassificationScript({ schema: 'dbo', table: 'T', column: 'C' }, { mode: 'MERGE' }), /Action must be one of/);
		assert.ok(LABELS.length === 3 && INFORMATION_TYPES.includes('Other') && RANKS.includes('CRITICAL'));
	});
});
