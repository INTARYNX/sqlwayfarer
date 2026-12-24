const assert = require('assert');
const os = require('os');
const path = require('path');
const { createVsCodeRegisteredServerUi } = require('../panels/handlers/registeredServerUi');
const { createVsCodeConnectionImportUi } = require('../panels/handlers/connectionImportUi');

suite('the folder a new file is offered in', () => {
	const offered = async (workspaceFolders, use) => {
		let found = null;
		await use({ Uri: { file: fsPath => ({ fsPath }) }, workspace: { workspaceFolders }, window: { showSaveDialog: async ({ defaultUri }) => { found = defaultUri.fsPath; } } });
		return found;
	};
	const exportServers = vscode => createVsCodeRegisteredServerUi(vscode).pickExportFile('Prod/Europe');
	const template = vscode => createVsCodeConnectionImportUi(vscode).pickTemplateFile();

	test('the one open in VS Code, else the one of the user', async () => {
		const open = [{ uri: { fsPath: path.join('work', 'app') } }];
		assert.strictEqual(await offered(open, exportServers), path.join('work', 'app', 'Prod_Europe.csv'));
		assert.strictEqual(await offered(undefined, exportServers), path.join(os.homedir(), 'Prod_Europe.csv'));
		assert.strictEqual(await offered(open, template), path.join('work', 'app', 'registered-servers.csv'));
	});
});
