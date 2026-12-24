/**
 * What the scenes are played with: the extension connected to the demo database, a
 * mouse that can be seen, and the two ways to keep what is on the screen (a picture,
 * an animation).
 */
'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { launch, webviewFrame } = require('./vscode');

const ANIMATION = { fps: 12, width: 1000 };
const SERVER_NAME = 'SHOP-SQL';     // what is read in place of the name of the machine

class Session {
    static async open({ connection, secrets, outDir, workDir }) {
        const vs = await launch();
        const session = new Session(vs, secrets, outDir, workDir);
        try {
            await session._connect(connection);
        } catch (error) {
            await session.failure('connect');
            await vs.close();
            throw error;
        }
        return session;
    }

    constructor(vs, secrets, outDir, workDir) {
        this.vs = vs;
        this.window = vs.window;
        this.secrets = secrets;
        this.outDir = outDir;
        this.workDir = workDir;
        this.encodings = [];
        this.at = { x: 620, y: 420 };
    }

    close() { return this.vs.close(); }
    wait(ms) { return this.window.waitForTimeout(ms); }

    // Through the form of the side panel, like a user.
    async _connect(connection) {
        const icon = this.window.locator('.activitybar [aria-label^="SQL Wayfarer"]').first();
        await icon.click();
        const sidebar = await webviewFrame(this.window, '#newConnectionBtn');
        await sidebar.click('#newConnectionBtn');
        await sidebar.fill('#connectionNameInput', 'Coffee shop');
        await sidebar.fill('#serverInput', connection.server);
        if (connection.port) await sidebar.fill('#portInput', String(connection.port));
        await sidebar.fill('#databaseInput', connection.database);
        await sidebar.fill('#usernameInput', connection.user);
        await sidebar.fill('#passwordInput', connection.password);
        await sidebar.click('#saveAndOpenConnectionBtn');
        this.page = await webviewFrame(this.window, '#explorerTab');
        await this._mask(this.page);
        await this.page.waitForSelector('#appLoading', { state: 'detached' });
        await this.page.waitForSelector('#instanceTree .instance-row', { state: 'attached' });
        await icon.click();     // the side panel closes: the room goes to the tab
        await this._showMouse();
    }

    // The dependency index, built the way the user is offered to.
    async buildIndex() {
        await this.page.click('[data-tab=explorer]');
        await this.page.click('#indexNotice [data-index-action=build]');
        await this.page.waitForSelector('#objectsIndicatorDot.dot-ready', { state: 'attached', timeout: 60000 });
        await this.page.waitForSelector('#indexNotice', { state: 'hidden' });
    }

    // === What must not be read ==============================================

    // Replaces the names of the machine and of the account, now and at every change of
    // the page: an observer runs before the browser paints.
    async _mask(frame) {
        await frame.evaluate(([secrets, name]) => {
            const masked = text => secrets.reduce((kept, secret) => kept.split(secret).join(name), text);
            const clean = node => {
                const text = masked(node.nodeValue);
                if (text !== node.nodeValue) node.nodeValue = text;
            };
            const cleanTitle = element => {
                const text = masked(element.title || '');
                if (text !== (element.title || '')) element.title = text;
            };
            const walk = root => {
                if (root.nodeType === Node.TEXT_NODE) return clean(root);
                if (root.nodeType !== Node.ELEMENT_NODE) return;
                cleanTitle(root);
                root.querySelectorAll('[title]').forEach(cleanTitle);
                const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
                while (walker.nextNode()) clean(walker.currentNode);
            };
            walk(document.body);
            new MutationObserver(changes => {
                for (const change of changes) {
                    if (change.type === 'characterData') clean(change.target);
                    else if (change.type === 'attributes') cleanTitle(change.target);
                    else change.addedNodes.forEach(walk);
                }
            }).observe(document.body, { subtree: true, childList: true, characterData: true, attributeFilter: ['title'] });
        }, [this.secrets, SERVER_NAME]);
    }

    // The last word: a picture that still shows one of them is not written.
    async _checkSecrets(name) {
        for (const frame of this.window.frames()) {
            const text = await frame.evaluate(() => {
                const values = [...document.querySelectorAll('input, textarea')].map(input => input.value);
                return `${document.body ? document.body.innerText : ''}\n${values.join('\n')}`;
            }).catch(() => '');
            const found = this.secrets.filter(secret => text.toLowerCase().includes(secret.toLowerCase()));
            if (found.length) throw new Error(`${name}: the name of this machine or of its user is on the screen (${found.length} of them).`);
        }
    }

    // === The mouse ==========================================================

    // Neither a screenshot nor a screencast holds the pointer: one is drawn.
    async _showMouse() {
        await this.window.evaluate(() => {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            shape.setAttribute('d', 'M1 1v18l4.6-4.4 3 7 3.4-1.5-3-6.8h6.5z');
            shape.setAttribute('fill', '#fff');
            shape.setAttribute('stroke', '#000');
            shape.setAttribute('stroke-width', '1.2');
            svg.append(shape);
            svg.id = 'readmeMouse';
            Object.assign(svg.style, { position: 'fixed', left: '0', top: '0', width: '22px', height: '26px', zIndex: '100000', pointerEvents: 'none', display: 'none' });
            document.body.append(svg);
        });
    }

    async _placeMouse({ x, y }) {
        this.at = { x, y };
        await this.window.evaluate(([left, top]) => {
            document.getElementById('readmeMouse').style.transform = `translate(${left}px, ${top}px)`;
        }, [x, y]);
        await this.window.mouse.move(x, y);
    }

    async moveTo(target, { duration = 550 } = {}) {
        const locator = typeof target === 'string' ? this.page.locator(target).first() : target;
        await locator.scrollIntoViewIfNeeded();
        const box = await locator.boundingBox();
        const from = this.at;
        const to = { x: box.x + Math.min(box.width / 2, 90), y: box.y + box.height / 2 };
        const start = Date.now();
        for (let t = 0; t < 1;) {
            t = Math.min(1, (Date.now() - start) / duration);
            const eased = t * t * (3 - 2 * t);
            await this._placeMouse({ x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased });
            await this.wait(16);
        }
    }

    // Goes there, in sight of the viewer, and clicks.
    async click(target) {
        await this.moveTo(target);
        await this.wait(180);
        await this.window.mouse.down();
        await this.wait(60);
        await this.window.mouse.up();
        await this.wait(120);
    }

    async type(text, delay = 55) {
        await this.window.keyboard.type(text, { delay });
    }

    // === What is kept =======================================================

    // The part of the window that is the extension: its tab, without what VS Code puts around.
    async _area() {
        const box = await this.window.locator('.part.editor').boundingBox();
        return { x: Math.ceil(box.x), y: Math.ceil(box.y), width: Math.floor(box.width), height: Math.floor(box.height) };
    }

    async picture(name) {
        await this._checkSecrets(name);
        const raw = path.join(this.workDir, `${name}.raw.png`);
        await this.window.screenshot({ path: raw, clip: await this._area(), animations: 'disabled' });
        // A palette of 256 colours is enough for a page of an editor, and three times lighter.
        this.encodings.push(this._ffmpeg(['-i', raw, '-vf', 'split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none', '-frames:v', '1', path.join(this.outDir, `${name}.png`)]));
    }

    // Films play(): the browser gives a frame every time something changes on the screen.
    async animation(name, play) {
        const area = await this._area();
        const cdp = await this.window.context().newCDPSession(this.window);
        const folder = path.join(this.workDir, name);
        fs.mkdirSync(folder, { recursive: true });
        const frames = [];
        let size = null;
        cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
            const file = path.join(folder, `${String(frames.length).padStart(5, '0')}.png`);
            size = metadata;
            frames.push({ file, at: metadata.timestamp });
            fs.writeFileSync(file, Buffer.from(data, 'base64'));
            cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
        });
        await this._mouseVisible(true);
        await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
        try {
            await play();
        } finally {
            await cdp.send('Page.stopScreencast').catch(() => {});
            await cdp.detach().catch(() => {});
            await this._mouseVisible(false);
        }
        await this._checkSecrets(name);
        if (frames.length < 10) throw new Error(`${name}: only ${frames.length} frames were filmed.`);
        const end = Date.now() / 1000;
        const list = frames.map((frame, i) => `file '${path.basename(frame.file)}'\nduration ${Math.max(0.001, (i + 1 < frames.length ? frames[i + 1].at : end) - frame.at).toFixed(4)}`);
        list.push(`file '${path.basename(frames[frames.length - 1].file)}'`);
        fs.writeFileSync(path.join(folder, 'frames.txt'), list.join('\n'));
        const crop = `crop=iw*${area.width / size.deviceWidth}:ih*${area.height / size.deviceHeight}:iw*${area.x / size.deviceWidth}:ih*${area.y / size.deviceHeight}`;
        this.encodings.push(this._ffmpeg(['-f', 'concat', '-safe', '0', '-i', path.join(folder, 'frames.txt'),
            '-vf', `fps=${ANIMATION.fps},${crop},scale=${ANIMATION.width}:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`,
            '-loop', '0', path.join(this.outDir, `${name}.gif`)]));
    }

    _mouseVisible(visible) {
        return this.window.evaluate(display => { document.getElementById('readmeMouse').style.display = display; }, visible ? 'block' : 'none');
    }

    _ffmpeg(args) {
        const done = promisify(execFile)('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
        done.catch(() => {});   // reported by encoded()
        return done;
    }

    encoded() { return Promise.all(this.encodings); }

    // The whole window as it was when a scene failed: kept out of the repository.
    async failure(name) {
        const file = path.join(this.workDir, `failed-${name}.png`);
        await this.window.screenshot({ path: file }).catch(() => {});
        console.error(`${name}: the window at that moment is in ${file}`);
    }
}

module.exports = { Session };
