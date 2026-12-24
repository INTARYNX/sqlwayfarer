/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const os = require('os');
const path = require('path');

// Where a new file is offered: in the folder open in VS Code, or in the one of the user. The name
// alone would be read as a file at the root of the disk.
function defaultFile(vscode, name) {
    const folder = (vscode.workspace && vscode.workspace.workspaceFolders || [])[0];
    return vscode.Uri.file(path.join(folder ? folder.uri.fsPath : os.homedir(), name));
}

module.exports = { defaultFile };
