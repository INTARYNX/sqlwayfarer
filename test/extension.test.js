const assert = require('assert');
const vscode = require('vscode');

suite('Extension activation', () => {
	test('sqlwayfarer.sqlwayfarer command is registered', async () => {
		const extension = vscode.extensions.getExtension('intarynx.sqlwayfarer');
		if (extension && !extension.isActive) {
			await extension.activate();
		}

		const commands = await vscode.commands.getCommands(true);
		assert.ok(commands.includes('sqlwayfarer.sqlwayfarer'), 'sqlwayfarer.sqlwayfarer should be registered after activation');
	});

	test('every command of package.json is registered, the keyboard shortcuts included', async () => {
		const extension = vscode.extensions.getExtension('intarynx.sqlwayfarer');
		await extension.activate();
		const commands = new Set(await vscode.commands.getCommands(true));
		const missing = extension.packageJSON.contributes.commands.map(c => c.command).filter(c => !commands.has(c));
		assert.deepStrictEqual(missing, []);
		// Without a tab open, a shortcut does nothing - and does not fail.
		await vscode.commands.executeCommand('sqlwayfarer.query.run');
	});
});
