/**
 * Writes in README.md what the code already knows: the number of reports and scripts,
 * the versions, the keyboard shortcuts, the pictures and their description.
 *
 *   npm run readme              fills in every <!-- auto:name --> ... <!-- /auto -->
 *   npm run readme -- --check   only says whether something is out of date
 *
 * The text around the marks is written by hand. test/readme.test.js runs the check.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const manifest = require('../../package.json');
const { MANAGEMENT_GROUPS } = require('../../webview/managementCatalog');
const { AGENT_GROUPS } = require('../../webview/agentCatalog');
const KeyboardShortcuts = require('../../webview/keyboardShortcuts');
const { SCENES } = require('./scenes');
const banner = require('./banner');

const root = path.join(__dirname, '..', '..');
const README = path.join(root, 'README.md');

const count = (groups, kind) => groups.flatMap(group => group.actions).filter(action => action.kind === kind).length;

// "2017, 2019, 2022 and 2025": the servers the CI runs the live tests on.
function testedServers() {
    const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
    const versions = [...workflow.match(/sqlserver:\s*\[([^\]]+)\]/)[1].matchAll(/\d{4}/g)].map(match => match[0]);
    return `${versions.slice(0, -1).join(', ')} and ${versions[versions.length - 1]}`;
}

// One line per subject, as in the help of the extension.
function shortcuts() {
    const keysOf = id => manifest.contributes.keybindings.filter(binding => binding.command === `sqlwayfarer.${id}`).map(binding => `\`${KeyboardShortcuts.label(binding.key)}\``);
    const titleOf = id => manifest.contributes.commands.find(command => command.command === `sqlwayfarer.${id}`).title;
    const rows = KeyboardShortcuts.SHORTCUT_GROUPS.flatMap(([group, ids]) => ids
        .filter(id => keysOf(id).length)
        .map((id, i) => `| ${i === 0 ? `**${group}**` : ''} | ${titleOf(id)} | ${keysOf(id).join(' ')} |`));
    return ['', '', '| | | |', '|---|---|---|', ...rows, '', ''].join('\n');
}

function facts() {
    const all = {
        managementReports: count(MANAGEMENT_GROUPS, 'report'),
        managementScripts: count(MANAGEMENT_GROUPS, 'script'),
        agentReports: count(AGENT_GROUPS, 'report'),
        agentScripts: count(AGENT_GROUPS, 'script'),
        vscode: manifest.engines.vscode.replace(/^\D*(\d+\.\d+).*$/, '$1'),
        servers: testedServers(),
        shortcuts: shortcuts(),
        'image:banner': `\n![${banner.alt()}](images/banner.png)\n`
    };
    // On a line of its own: what follows a comment on its line is HTML for Markdown, not a picture.
    for (const scene of SCENES) all[`image:${scene.name}`] = `\n![${scene.alt}](images/readme/${scene.name}.${scene.kind})\n`;
    return all;
}

// The text with every mark filled in. A mark nobody knows is an error, not a blank.
function render(text) {
    const known = facts();
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    return text.replace(/(<!-- auto:(\S+) -->)[\s\S]*?(<!-- \/auto -->)/g, (whole, open, name, close) => {
        if (!(name in known)) throw new Error(`README.md: nothing is known under the name "${name}".`);
        return open + String(known[name]).replace(/\n/g, eol) + close;
    });
}

if (require.main === module) {
    const text = fs.readFileSync(README, 'utf8');
    const fresh = render(text);
    if (text === fresh) console.log('README.md is up to date.');
    else if (process.argv.includes('--check')) {
        console.error('README.md is out of date: run `npm run readme`.');
        process.exitCode = 1;
    } else {
        fs.writeFileSync(README, fresh);
        console.log('README.md was updated.');
    }
}

module.exports = { render, facts, README };
