const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { FILES } = require('../scripts/copy-vendor');

// Chromium no longer has XSLTProcessor: a script of the page that needs it would work
// here, on the VS Code of today, and draw nothing on the one of tomorrow.
test('no script of the page uses XSLTProcessor', () => {
	const root = path.join(__dirname, '..');
	const scripts = [
		...fs.readdirSync(path.join(root, 'webview')).filter(name => name.endsWith('.js')).map(name => path.join(root, 'webview', name)),
		...FILES.map(([from]) => path.join(root, 'node_modules', from)).filter(file => file.endsWith('.js'))
	];
	assert.ok(scripts.some(file => file.endsWith('elk.bundled.js')) && scripts.some(file => file.endsWith('planDiagram.js')));
	for (const file of scripts) assert.ok(!/new\s+XSLTProcessor|window\.XSLTProcessor/.test(fs.readFileSync(file, 'utf8')), path.basename(file));
});
