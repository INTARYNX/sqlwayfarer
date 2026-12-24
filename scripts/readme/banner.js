/**
 * Draws images/banner.png, the banner at the top of the README and so of the page of the
 * Marketplace, on a canvas in a headless Chromium.
 *
 *   npm run readme:images -- banner      (no SQL Server needed)
 *
 * Nothing on it is made up: the graph is what Sales.PlaceOrder writes in demo.sql, the one
 * of the first animation, and the background starts from the galleryBanner of package.json.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const manifest = require('../../package.json');

const root = path.join(__dirname, '..', '..');
const FILE = path.join(root, 'images', 'banner.png');
const PROCEDURE = 'Sales.PlaceOrder';
const TEXT = {
    title: manifest.displayName,
    tagline: ['See what your code', 'really touches.'],
    footer: 'SQL Server & Azure SQL, in VS Code'
};

// === What is drawn =========================================================

// The tables a module writes, in the order of its code. UPDATE names an alias.
function writesOf(body) {
    const aliases = Object.fromEntries([...body.matchAll(/\b(?:FROM|JOIN)\s+(\w+\.\w+)\s+(?:AS\s+)?(\w+)/gi)].map(m => [m[2], m[1]]));
    const targets = [...body.matchAll(/\b(?:INSERT\s+INTO|MERGE|UPDATE|DELETE\s+FROM)\s+(\w+(?:\.\w+)?)/gi)]
        .map(m => m[1].includes('.') ? m[1] : aliases[m[1]])
        .filter(Boolean);
    return [...new Set(targets)];
}

// { name, children }: the procedure, the tables it writes, and those the triggers write behind.
function footprint(sql = fs.readFileSync(path.join(__dirname, 'demo.sql'), 'utf8')) {
    const batches = sql.split(/^\s*GO\s*$/im);
    const procedure = batches.find(batch => new RegExp(`CREATE\\s+PROCEDURE\\s+${PROCEDURE.replace('.', '\\.')}\\b`, 'i').test(batch));
    if (!procedure) throw new Error(`demo.sql has no ${PROCEDURE}.`);
    const triggers = batches.map(body => ({ body, on: /CREATE\s+TRIGGER\s+\S+\s+ON\s+(\S+)/i.exec(body)?.[1] })).filter(trigger => trigger.on);
    const seen = new Set();
    const nodes = names => names.filter(name => !seen.has(name) && seen.add(name));
    const grow = name => ({
        name,
        children: nodes(triggers.filter(trigger => trigger.on === name).flatMap(trigger => writesOf(trigger.body))).map(grow)
    });
    return { name: PROCEDURE, children: nodes(writesOf(procedure)).map(grow) };
}

const size = node => 1 + node.children.reduce((sum, child) => sum + size(child), 0);

function alt() {
    const { children } = footprint();
    const direct = children.length;
    const behind = children.reduce((sum, child) => sum + size(child), 0) - direct;
    return `${TEXT.title}: ${TEXT.tagline.join(' ')} ${PROCEDURE} writes ${direct} tables in its code, and ${behind} more through triggers`;
}

// === How it is drawn =======================================================

// Runs in the page: only what it is given exists there.
async function paint({ tree, text, base, logo }) {
    const WIDTH = 1280, HEIGHT = 440, SCALE = 2;     // twice the size, for the sharp screens
    const FONT = '"Segoe UI", system-ui, sans-serif';
    const COLORS = { ink: '#ffffff', soft: '#9fb6c6', accent: '#22d3ee', direct: '#4fc3f7', behind: '#ffa552', box: '#12324a' };
    const BOX = { width: 150, height: 56 };
    const GRAPH = { left: 540, right: 1240, top: 92, bottom: 400 };

    const canvas = document.createElement('canvas');
    canvas.width = WIDTH * SCALE;
    canvas.height = HEIGHT * SCALE;
    const ctx = canvas.getContext('2d');
    ctx.scale(SCALE, SCALE);

    const write = (string, x, y, { size, weight = 400, color = COLORS.ink, align = 'left', fit }) => {
        ctx.font = `${weight} ${size}px ${FONT}`;
        // A name too long for its box is written smaller, never cut.
        if (fit) ctx.font = `${weight} ${Math.min(size, size * fit / ctx.measureText(string).width)}px ${FONT}`;
        ctx.fillStyle = color;
        ctx.textAlign = align;
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(string, x, y);
    };

    // The background, darker on the left. One colour per column of pixels: the browser adds
    // noise to its own gradients, which makes the file ten times heavier.
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    for (let x = 0; x < canvas.width; x++) {
        ctx.fillStyle = `rgb(0 0 0 / ${.5 * (1 - x / canvas.width)})`;
        ctx.fillRect(x / SCALE, 0, 1 / SCALE, HEIGHT);
    }

    // The name and the promise.
    const image = new Image();
    image.src = logo;
    await image.decode();
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 46, 50, 108, 108);
    write(text.title, 56, 226, { size: 58, weight: 700 });
    text.tagline.forEach((line, i) => write(line, 58, 280 + i * 40, { size: 31, color: COLORS.accent }));
    write(text.footer, 58, 382, { size: 20, color: COLORS.soft });

    // Where each box goes: a column per level, a row per leaf, a parent in the middle of its children.
    const boxes = [];
    let leaves = 0;
    const place = (node, level, parent) => {
        const box = { node, level, parent };
        boxes.push(box);
        const children = node.children.map(child => place(child, level + 1, box));
        box.row = children.length ? (children[0].row + children[children.length - 1].row) / 2 : leaves++;
        return box;
    };
    place(tree, 0, null);
    const levels = Math.max(...boxes.map(box => box.level));
    const columnX = level => GRAPH.left + level * (GRAPH.right - GRAPH.left - BOX.width) / levels;
    const rowHeight = (GRAPH.bottom - GRAPH.top) / leaves;
    for (const box of boxes) {
        box.x = columnX(box.level);
        box.y = GRAPH.top + (box.row + .5) * rowHeight - BOX.height / 2;
        box.color = [COLORS.accent, COLORS.direct][box.level] || COLORS.behind;
    }

    // The headings say what the colours mean.
    const heading = (string, from, to, color) => {
        const left = columnX(from), right = columnX(to) + BOX.width;
        write(string, (left + right) / 2, 58, { size: 18, weight: 600, color, align: 'center' });
        ctx.fillStyle = color;
        ctx.fillRect(left, 72, right - left, 2);
    };
    heading('The code writes', 1, 1, COLORS.direct);
    if (levels > 1) heading('The triggers write behind it', 2, levels, COLORS.behind);

    for (const { parent, x, y, color } of boxes) {
        if (!parent) continue;
        const from = { x: parent.x + BOX.width, y: parent.y + BOX.height / 2 };
        const to = { x: x - 8, y: y + BOX.height / 2 };
        const middle = (from.x + to.x) / 2;
        ctx.strokeStyle = ctx.fillStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.bezierCurveTo(middle, from.y, middle, to.y, to.x, to.y);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x - 1, to.y);
        ctx.lineTo(x - 10, to.y - 5);
        ctx.lineTo(x - 10, to.y + 5);
        ctx.fill();
    }
    for (const { node, x, y, color } of boxes) {
        const [schema, name] = node.name.split('.');
        ctx.beginPath();
        ctx.roundRect(x, y, BOX.width, BOX.height, 8);
        ctx.fillStyle = COLORS.box;
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.stroke();
        write(schema, x + BOX.width / 2, y + 21, { size: 14, color: COLORS.soft, align: 'center' });
        write(name, x + BOX.width / 2, y + 43, { size: 18, weight: 600, align: 'center', fit: BOX.width - 16 });
    }
    return canvas.toDataURL('image/png');
}

async function drawBanner() {
    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage();
        const url = await page.evaluate(paint, {
            tree: footprint(),
            text: TEXT,
            base: manifest.galleryBanner.color,
            logo: `data:image/png;base64,${fs.readFileSync(path.join(root, manifest.icon)).toString('base64')}`
        });
        fs.writeFileSync(FILE, Buffer.from(url.split(',')[1], 'base64'));
    } finally {
        await browser.close();
    }
    console.log(`images/banner.png  ${Math.round(fs.statSync(FILE).size / 1024)} KB`);
}

module.exports = { drawBanner, footprint, alt, FILE };
