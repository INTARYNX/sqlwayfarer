const assert = require('assert');
const fs = require('fs');
const path = require('path');
const DomainHints = require('../webview/domainHints');
const { readDomain } = require('../database/businessDomain');

const { domain } = readDomain(fs.readFileSync(path.join(__dirname, '..', 'examples', 'adventureworks-sales.domain.json'), 'utf8'));
const rules = DomainHints.rulesFor([domain], 'adventureworks');
const FROZEN = 'The year-to-date sales are frozen';

// [underlined text, titles] of a query.
const hints = sql => DomainHints.find(sql, rules).map(hint => [sql.slice(hint.from, hint.to), hint.rules.map(rule => rule.title).join(' | ')]);

suite('Domain hints: what is underlined in a query', () => {
	test('a column is found through its alias, its table or alone', () => {
		for (const sql of [
			'SELECT p.BusinessEntityID, p.SalesYTD FROM Sales.SalesPerson AS p',
			'SELECT SalesYTD FROM Sales.SalesPerson',
			'SELECT SalesPerson.SalesYTD FROM Sales.SalesPerson',
			'SELECT 1 FROM Sales.Store s, Sales.SalesPerson p WHERE p.SalesYTD > 1'
		]) assert.deepStrictEqual(hints(sql), [['SalesYTD', FROZEN]], sql);
		assert.deepStrictEqual(hints('SELECT [SalesYTD] FROM [Sales].[SalesPerson]'), [['[SalesYTD]', FROZEN]]);
	});

	test('nothing is underlined when the table is not certain', () => {
		for (const sql of [
			'SELECT SalesYTD FROM Sales.SalesPerson p JOIN Sales.Customer c ON 1 = 1',
			'SELECT c.SalesYTD FROM Sales.SalesPerson p JOIN dbo.Other c ON 1 = 1',
			'SELECT SalesYTD FROM dbo.SalesPerson',
			'SELECT SalesYTD FROM SalesPerson',
			"-- SalesYTD\nSELECT 'SalesYTD' FROM Sales.SalesPerson",
			'SELECT SUM(x) AS SalesYTD FROM Sales.SalesPerson',
			'SELECT 1 FROM Sales.SalesPerson; SELECT SalesYTD FROM dbo.Other'
		]) assert.deepStrictEqual(hints(sql), [], sql);
	});

	test('a rule about a change is silent when the query only reads', () => {
		assert.deepStrictEqual(hints('SELECT CarrierTrackingNumber FROM Sales.SalesOrderDetail'), []);
		assert.deepStrictEqual(hints('UPDATE Sales.SalesOrderDetail SET OrderQty = 1 WHERE CarrierTrackingNumber = 1'), []);
		assert.strictEqual(hints('UPDATE d SET d.CarrierTrackingNumber = 1 FROM Sales.SalesOrderDetail d')[0][0], 'CarrierTrackingNumber');
		assert.deepStrictEqual(hints('DELETE FROM Sales.SalesOrderDetail WHERE SalesOrderID = 1'), [['SalesOrderDetail', 'Deleting a line does not correct the subtotal']]);
		assert.deepStrictEqual(hints('DELETE d FROM Sales.SalesOrderDetail d'), [['SalesOrderDetail', 'Deleting a line does not correct the subtotal']]);
		assert.deepStrictEqual(hints('INSERT INTO Sales.SalesOrderDetail (SpecialOfferID) SELECT SpecialOfferID FROM #t').map(h => h[0]), ['SalesOrderDetail', 'SpecialOfferID']);
	});

	test('the events and UPDATE() of a trigger change nothing', () => {
		assert.deepStrictEqual(hints('CREATE TRIGGER t ON Sales.SalesOrderDetail AFTER INSERT, UPDATE AS IF UPDATE(SpecialOfferID) SELECT 1'), []);
	});

	test('rejected rules, plain rules and other databases give nothing', () => {
		assert.deepStrictEqual(DomainHints.rulesFor([domain], 'Other'), []);
		assert.deepStrictEqual(DomainHints.rulesFor([domain], null), []);
		assert.ok(!rules.some(rule => rule.title === 'Sold means shipped'));
		const refused = { ...domain, rules: domain.rules.map(rule => ({ ...rule, status: 'rejected' })) };
		assert.deepStrictEqual(DomainHints.rulesFor([refused], 'AdventureWorks'), []);
	});

	test('no caret position of a half-written query breaks it', () => {
		const sql = "WITH x AS (SELECT p.SalesYTD FROM Sales.SalesPerson p) MERGE INTO Sales.SalesOrderDetail AS t USING x ON t.a = x.b WHEN MATCHED THEN UPDATE SET CarrierTrackingNumber = 'a' WHEN NOT MATCHED THEN INSERT (a) VALUES (1); INSERT INTO Sales.SalesOrderDetail (a";
		for (let end = 0; end <= sql.length; end++) {
			for (const hint of DomainHints.find(sql.slice(0, end), rules)) assert.ok(hint.from < hint.to && hint.to <= end);
			DomainHints.find(sql.slice(end), rules);
		}
	});
});
