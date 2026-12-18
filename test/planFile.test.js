const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PlanFile = require('../database/planFile');

const PLAN_A = '<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.5"><BatchSequence /></ShowPlanXML>';
const PLAN_B = '<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.5"><BatchSequence><Batch /></BatchSequence></ShowPlanXML>';

suite('planFile: reading and writing .sqlplan files', () => {
	test('combinePlans strips the declaration and keeps a single plan as-is', () => {
		const saved = PlanFile.combinePlans([`\uFEFF<?xml version="1.0" encoding="utf-16"?>\n${PLAN_A}`]);
		assert.strictEqual(saved, PLAN_A + '\n');
	});

	test('combinePlans wraps several plans in a ShowPlanCollection and parsePlanFile gives them back', () => {
		const saved = PlanFile.combinePlans([PLAN_A, PLAN_B]);
		assert.ok(saved.startsWith('<ShowPlanCollection>'));
		assert.ok(saved.endsWith('</ShowPlanCollection>\n'));
		assert.deepStrictEqual(PlanFile.parsePlanFile(saved), [PLAN_A, PLAN_B]);
	});

	test('combinePlans refuses an empty plan list', () => {
		assert.throws(() => PlanFile.combinePlans([]), /No execution plan to save/);
	});

	test('parsePlanFile accepts a single SSMS-style plan with declaration and whitespace', () => {
		const file = `<?xml version="1.0" encoding="utf-16"?>\r\n${PLAN_A}\r\n`;
		assert.deepStrictEqual(PlanFile.parsePlanFile(file), [PLAN_A]);
	});

	test('parsePlanFile accepts concatenated ShowPlanXML documents too', () => {
		assert.deepStrictEqual(PlanFile.parsePlanFile(PLAN_A + '\n' + PLAN_B), [PLAN_A, PLAN_B]);
	});

	test('parsePlanFile rejects empty files, other XML and truncated plans', () => {
		assert.throws(() => PlanFile.parsePlanFile('   '), /empty/i);
		assert.throws(() => PlanFile.parsePlanFile('<foo />'), /not a SQL Server execution plan/i);
		assert.throws(() => PlanFile.parsePlanFile('<ShowPlanXML><BatchSequence>'), /incomplete or malformed/i);
	});

	test('decodePlanBuffer reads UTF-16 LE and BE with a BOM, UTF-8 with a BOM and plain UTF-8', () => {
		const le = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(PLAN_A, 'utf16le')]);
		assert.strictEqual(PlanFile.decodePlanBuffer(le), PLAN_A);
		const beBody = Buffer.from(PLAN_A, 'utf16le');
		beBody.swap16();
		const be = Buffer.concat([Buffer.from([0xFE, 0xFF]), beBody]);
		assert.strictEqual(PlanFile.decodePlanBuffer(be), PLAN_A);
		const utf8 = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(PLAN_A, 'utf8')]);
		assert.strictEqual(PlanFile.decodePlanBuffer(utf8), PLAN_A);
		assert.strictEqual(PlanFile.decodePlanBuffer(Buffer.from(PLAN_A, 'utf8')), PLAN_A);
	});

	test('a saved file written and read through the filesystem round-trips', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-plan-'));
		const file = path.join(dir, 'test.sqlplan');
		try {
			fs.writeFileSync(file, PlanFile.combinePlans([PLAN_A, PLAN_B]), 'utf8');
			const bytes = fs.readFileSync(file);
			assert.deepStrictEqual(PlanFile.parsePlanFile(PlanFile.decodePlanBuffer(bytes)), [PLAN_A, PLAN_B]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
