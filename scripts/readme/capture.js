/**
 * Takes the pictures of the README again, on the extension as it is now.
 *
 *   npm run readme:images                 all of them
 *   npm run readme:images -- plan query   only these
 *   npm run readme:images -- banner       the banner alone, drawn without a server
 *
 * The others need a SQL Server (Windows authentication on localhost, or the variable
 * SQLWAYFARER_TEST_SQL of the live tests), sqlcmd and ffmpeg on the PATH, and
 * `npm run build` before. It opens windows of VS Code: let them work.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const demo = require('./demoServer');
const { Session } = require('./session');
const { SCENES } = require('./scenes');
const { drawBanner } = require('./banner');

const root = path.join(__dirname, '..', '..');
const outDir = path.join(root, 'images', 'readme');

// One window of VS Code plays its scenes one after the other.
async function play(scenes, server, workDir) {
    const failed = [];
    const session = await Session.open({ ...server, outDir, workDir });
    try {
        await session.buildIndex();
        for (const scene of scenes) {
            const start = Date.now();
            try {
                await scene.play(session, { previous: demo.PREVIOUS });
                console.log(`${scene.name}: ${((Date.now() - start) / 1000).toFixed(1)} s`);
            } catch (error) {
                await session.failure(scene.name);
                console.error(`${scene.name}: ${error.message}`);
                failed.push(scene.name);
            }
        }
        await session.encoded();
    } finally {
        await session.close();
    }
    return failed;
}

async function main() {
    const wanted = process.argv.slice(2);
    const unknown = wanted.filter(name => name !== 'banner' && !SCENES.some(scene => scene.name === name));
    if (unknown.length) throw new Error(`No such picture: ${unknown.join(', ')}. There are: banner, ${SCENES.map(s => s.name).join(', ')}`);
    if (!wanted.length || wanted.includes('banner')) await drawBanner();
    const chosen = SCENES.filter(scene => !wanted.length || wanted.includes(scene.name));
    if (!chosen.length) return;
    if (!fs.existsSync(path.join(root, 'dist', 'extension.js'))) throw new Error('Run `npm run build` first: the pictures are taken on dist/.');

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-shots-'));
    fs.mkdirSync(outDir, { recursive: true });
    let failed = [];
    try {
        const server = demo.create();
        // The animations and the pictures, each in a window of its own, at the same time.
        const groups = ['gif', 'png'].map(kind => chosen.filter(scene => scene.kind === kind)).filter(group => group.length);
        const results = await Promise.allSettled(groups.map(group => play(group, server, workDir)));
        for (const result of results) {
            if (result.status === 'fulfilled') failed.push(...result.value);
            else { console.error(result.reason); failed.push('a window'); }
        }
    } finally {
        demo.drop();
    }
    if (failed.length) throw new Error(`Failed: ${failed.join(', ')}. See ${workDir}`);
    fs.rmSync(workDir, { recursive: true, force: true });
    for (const scene of chosen) {
        const file = `${scene.name}.${scene.kind}`;
        console.log(`images/readme/${file}  ${Math.round(fs.statSync(path.join(outDir, file)).size / 1024)} KB`);
    }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
