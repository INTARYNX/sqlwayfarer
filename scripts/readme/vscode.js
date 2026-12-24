/**
 * A real VS Code, with the extension of this folder and a profile of its own, driven
 * by Playwright: the pictures show what a user sees, the theme included.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright');
const { downloadAndUnzipVSCode } = require('@vscode/test-electron');

const root = path.join(__dirname, '..', '..');

// A fixed version, so that the pictures only change when the extension does.
const VSCODE_VERSION = '1.143.1';
const SIZE = { width: 1240, height: 780 };

// Nothing but the extension on the screen.
const SETTINGS = {
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'workbench.layoutControl.enabled': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'workbench.editor.showTabs': 'multiple',
    'workbench.enableExperiments': false,
    'window.commandCenter': false,
    'window.menuBarVisibility': 'compact',
    'window.title': 'SQL Wayfarer',
    'window.restoreWindows': 'none',
    'chat.disableAIFeatures': true,
    'chat.commandCenter.enabled': false,
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.autoCheckUpdates': false,
    'extensions.autoUpdate': false,
    'extensions.ignoreRecommendations': true,
    'git.enabled': false
};

async function launch({ scale = 1.5 } = {}) {
    const executablePath = await downloadAndUnzipVSCode({ version: VSCODE_VERSION, cachePath: path.join(root, '.vscode-test') });
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-readme-'));
    fs.mkdirSync(path.join(profile, 'data', 'User'), { recursive: true });
    fs.mkdirSync(path.join(profile, 'shop'));
    fs.writeFileSync(path.join(profile, 'data', 'User', 'settings.json'), JSON.stringify(SETTINGS, null, 4));

    const env = { ...process.env };
    // Set when this script itself is started from a terminal of VS Code.
    for (const name of Object.keys(env)) if (/^(VSCODE_|ELECTRON_)/.test(name)) delete env[name];

    const app = await _electron.launch({
        executablePath, env, timeout: 60000,
        args: [
            path.join(profile, 'shop'),
            `--extensionDevelopmentPath=${root}`,
            `--user-data-dir=${path.join(profile, 'data')}`,
            `--extensions-dir=${path.join(profile, 'extensions')}`,
            `--force-device-scale-factor=${scale}`,
            '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
            '--no-sandbox', '--disable-updates', '--disable-gpu',
            '--disable-features=CalculateNativeWinOcclusion', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'
        ]
    });
    const window = await app.firstWindow();
    await window.waitForSelector('.monaco-workbench .activitybar', { timeout: 60000 });
    await app.evaluate(({ BrowserWindow }, size) => {
        const [main] = BrowserWindow.getAllWindows();
        main.setContentSize(size.width, size.height);
    }, SIZE);
    window.setDefaultTimeout(6000);

    const close = async () => {
        await app.close().catch(() => {});
        try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (error) {
            console.warn(`The profile ${profile} is still in use: ${error.message}`);
        }
    };
    return { app, window, close };
}

// The document of a webview: VS Code puts it in a frame of a frame. The marker is an
// element only this page holds.
async function webviewFrame(window, marker, timeout = 30000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
        for (const frame of window.frames()) {
            if (await frame.locator(marker).count().catch(() => 0)) return frame;
        }
        await window.waitForTimeout(200);
    }
    throw new Error(`No webview holds ${marker}`);
}

module.exports = { launch, webviewFrame, SIZE };
