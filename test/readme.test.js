const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { render, facts, README } = require('../scripts/readme/facts');
const { SCENES } = require('../scripts/readme/scenes');
const { secretsOf } = require('../scripts/readme/demoServer');

suite('README', () => {
	const text = fs.readFileSync(README, 'utf8');

	test('says what the code says: if not, run `npm run readme`', () => {
		assert.strictEqual(text, render(text));
	});

	test('shows every picture, and every picture is there', () => {
		for (const scene of SCENES) {
			assert.ok(text.includes(`<!-- auto:image:${scene.name} -->`), `${scene.name} is not in the README`);
			assert.ok(fs.existsSync(path.join(path.dirname(README), 'images', 'readme', `${scene.name}.${scene.kind}`)), `${scene.name}: run npm run readme:images`);
		}
	});

	test('a mark nobody knows is an error, and a known one is filled in whatever it held', () => {
		assert.throws(() => render('<!-- auto:nope -->1<!-- /auto -->'), /nope/);
		assert.strictEqual(render('a <!-- auto:managementReports -->1<!-- /auto --> b'), `a <!-- auto:managementReports -->${facts().managementReports}<!-- /auto --> b`);
	});

	test('the parts of the name of an account are all kept off the pictures', () => {
		assert.deepStrictEqual(secretsOf(['BOX\\somebody', 'localhost', 'sa']), ['BOX\\somebody', 'somebody', 'BOX']);
	});
});
