'use strict';

// === Graph export ===========================================================
// Turns a Cytoscape diagram into an SVG document or a PNG data URL. SVG is
// built from the graph's own positions and computed styles (Cytoscape has no
// SVG export of its own); PNG comes from Cytoscape's canvas renderer.

const DEFAULT_BACKGROUND = '#1e1e1e';
const PADDING = 32;

// How far out of its box the edge of a table to itself goes.
const LOOP_SIZE = 28;

// The limits of the PNG raster: a canvas bigger than this is not allocated by
// the browser, and the export comes back empty (no data URL at all).
const PNG_MAX_WIDTH = 4096;
const PNG_MAX_HEIGHT = 4096;

// Below this scale the picture is too small to be of any use: the export is
// refused with a message that says why, instead of a useless image.
const PNG_MIN_SCALE = 0.1;

function escapeXml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function num(value, fallback) {
    const n = parseFloat(value);
    return Number.isFinite(n) ? n : fallback;
}

function round(value) {
    return Math.round(value * 100) / 100;
}

function styleValue(element, name, fallback) {
    try {
        const style = element.pstyle(name);
        if (style && style.value !== undefined && style.value !== null && style.value !== '') {
            // Cytoscape gives a color as [red, green, blue].
            if (Array.isArray(style.value) && style.value.length === 3 && style.value.every(Number.isFinite)) return `rgb(${style.value.join(',')})`;
            return style.value;
        }
    } catch {
        // A headless or unrendered element has no computed style: use the fallback.
    }
    return fallback;
}

function isVisible(element) {
    try {
        return typeof element.visible === 'function' ? element.visible() : true;
    } catch {
        return true;
    }
}

// The plain description of what is visible on the graph: what buildSvg draws.
function describe(cy) {
    const nodes = [];
    const edges = [];
    cy.nodes().forEach(node => {
        if (!isVisible(node)) return;
        const position = node.position();
        const width = num(typeof node.outerWidth === 'function' ? node.outerWidth() : node.width && node.width(), 120);
        const height = num(typeof node.outerHeight === 'function' ? node.outerHeight() : node.height && node.height(), 40);
        const shape = String(styleValue(node, 'shape', 'round-rectangle')).toLowerCase();
        nodes.push({
            id: node.id(),
            x: num(position && position.x, 0),
            y: num(position && position.y, 0),
            width: width || 120,
            height: height || 40,
            label: String(node.data('label') || node.data('qname') || ''),
            ellipse: shape === 'ellipse' || shape === 'circle',
            fill: String(styleValue(node, 'background-color', '#0e639c')),
            stroke: String(styleValue(node, 'border-color', '#3794ff')),
            strokeWidth: num(styleValue(node, 'border-width', 1), 1),
            dashed: ['dashed', 'dotted'].includes(String(styleValue(node, 'border-style', 'solid')).toLowerCase()),
            color: String(styleValue(node, 'color', '#ffffff')),
            fontSize: num(styleValue(node, 'font-size', 11), 11),
            bold: String(styleValue(node, 'font-weight', 'normal')) === 'bold'
        });
    });
    cy.edges().forEach(edge => {
        if (!isVisible(edge)) return;
        const source = edge.source();
        const target = edge.target();
        const a = source.position();
        const b = target.position();
        edges.push({
            source: edge.source().id(),
            target: edge.target().id(),
            x1: num(a && a.x, 0),
            y1: num(a && a.y, 0),
            x2: num(b && b.x, 0),
            y2: num(b && b.y, 0),
            color: String(styleValue(edge, 'line-color', '#8796a8')),
            width: num(styleValue(edge, 'width', 1.5), 1.5),
            dashed: ['dashed', 'dotted'].includes(String(styleValue(edge, 'line-style', 'solid')).toLowerCase()),
            arrow: String(styleValue(edge, 'target-arrow-shape', 'none')) !== 'none',
            label: String(edge.data('label') || ''),
            labelColor: String(styleValue(edge, 'color', '#9ecbff')),
            fontSize: num(styleValue(edge, 'font-size', 9), 9)
        });
    });
    return { nodes, edges };
}

// A point on the edge of a node's box, towards the other node.
function boxPoint(node, ux, uy) {
    const halfW = node.width / 2;
    const halfH = node.height / 2;
    const scale = Math.min(halfW / Math.abs(ux || 1e-6), halfH / Math.abs(uy || 1e-6));
    return { x: node.x + ux * scale, y: node.y + uy * scale };
}

function wrapLabel(text, maxChars) {
    const lines = [];
    for (const rawLine of String(text || '').split(/\r?\n/)) {
        const words = rawLine.split(/\s+/).filter(Boolean);
        if (words.length === 0) { lines.push(''); continue; }
        let line = '';
        for (const word of words) {
            if (line && (line.length + 1 + word.length) > maxChars) {
                lines.push(line);
                line = word;
            } else {
                line = line ? `${line} ${word}` : word;
            }
        }
        if (line) lines.push(line);
    }
    return lines;
}

function textBlock(lines, x, y, fontSize, fill, extra) {
    const lineHeight = fontSize * 1.3;
    const start = y - ((lines.length - 1) * lineHeight) / 2;
    const parts = [];
    lines.forEach((line, index) => {
        parts.push(`<text x="${round(x)}" y="${round(start + index * lineHeight)}" fill="${escapeXml(fill)}" font-size="${round(fontSize)}" text-anchor="middle" dominant-baseline="central"${extra || ''}>${escapeXml(line)}</text>`);
    });
    return parts;
}

function edgeLabel(edge, x, y, background) {
    const lines = wrapLabel(edge.label, 30);
    const boxWidth = Math.max(...lines.map(line => line.length)) * edge.fontSize * 0.62 + 8;
    const boxHeight = lines.length * edge.fontSize * 1.3 + 4;
    return [
        `<rect x="${round(x - boxWidth / 2)}" y="${round(y - boxHeight / 2)}" width="${round(boxWidth)}" height="${round(boxHeight)}" rx="3" fill="${escapeXml(background)}" fill-opacity="0.8"/>`,
        ...textBlock(lines, x, y, edge.fontSize, edge.labelColor)
    ];
}

// A table joined to itself: a loop over the top right corner of its box.
function loop(node, edge, background) {
    const right = node.x + node.width / 2;
    const top = node.y - node.height / 2;
    const from = { x: right - Math.min(24, node.width / 4), y: top };
    const to = { x: right, y: top + Math.min(12, node.height / 3) };
    const out = LOOP_SIZE * 1.3;
    const dash = edge.dashed ? ' stroke-dasharray="6 4"' : '';
    const parts = [`<path d="M ${round(from.x)} ${round(from.y)} C ${round(from.x)} ${round(from.y - out)} ${round(to.x + out)} ${round(to.y)} ${round(to.x)} ${round(to.y)}" fill="none" stroke="${escapeXml(edge.color)}" stroke-width="${round(edge.width)}"${dash}/>`];
    if (edge.arrow) parts.push(`<polygon points="${round(to.x)},${round(to.y)} ${round(to.x + 8)},${round(to.y - 4)} ${round(to.x + 8)},${round(to.y + 4)}" fill="${escapeXml(edge.color)}"/>`);
    if (edge.label) parts.push(...edgeLabel(edge, right, top - LOOP_SIZE / 2, background));
    return parts;
}

// The SVG of a described graph: pure string work, no Cytoscape needed.
function buildSvg(description, options = {}) {
    const nodes = (description && description.nodes) || [];
    const edges = (description && description.edges) || [];
    const background = options.background || DEFAULT_BACKGROUND;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const node of nodes) {
        minX = Math.min(minX, node.x - node.width / 2);
        maxX = Math.max(maxX, node.x + node.width / 2);
        minY = Math.min(minY, node.y - node.height / 2);
        maxY = Math.max(maxY, node.y + node.height / 2);
    }
    for (const edge of edges) {
        const node = edge.source === edge.target && nodes.find(n => n.id === edge.source);
        if (!node) continue;
        maxX = Math.max(maxX, node.x + node.width / 2 + LOOP_SIZE);
        minY = Math.min(minY, node.y - node.height / 2 - LOOP_SIZE);
    }
    if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 240; maxY = 120; }
    minX -= PADDING; minY -= PADDING; maxX += PADDING; maxY += PADDING;
    maxX = Math.max(maxX, minX + 1); maxY = Math.max(maxY, minY + 1);
    const width = Math.max(1, Math.ceil(maxX - minX));
    const height = Math.max(1, Math.ceil(maxY - minY));
    const byId = new Map(nodes.map(node => [node.id, node]));
    const parts = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${round(minX)} ${round(minY)} ${width} ${height}" font-family="Segoe UI, Tahoma, Arial, sans-serif">`,
        `<rect x="${round(minX)}" y="${round(minY)}" width="${width}" height="${height}" fill="${escapeXml(background)}"/>`
    ];
    for (const edge of edges) {
        const source = byId.get(edge.source);
        const target = byId.get(edge.target);
        if (source && source === target) {
            parts.push(...loop(source, edge, background));
            continue;
        }
        let x1 = edge.x1, y1 = edge.y1, x2 = edge.x2, y2 = edge.y2;
        if (source && target) {
            const dx = target.x - source.x;
            const dy = target.y - source.y;
            const length = Math.hypot(dx, dy) || 1;
            const ux = dx / length;
            const uy = dy / length;
            const start = boxPoint(source, ux, uy);
            const end = boxPoint(target, -ux, -uy);
            x1 = start.x; y1 = start.y; x2 = end.x; y2 = end.y;
            if (edge.arrow) {
                const size = 8;
                const backX = x2 - ux * size;
                const backY = y2 - uy * size;
                const px = -uy * size * 0.5;
                const py = ux * size * 0.5;
                parts.push(`<polygon points="${round(x2)},${round(y2)} ${round(backX + px)},${round(backY + py)} ${round(backX - px)},${round(backY - py)}" fill="${escapeXml(edge.color)}"/>`);
            }
        }
        const dash = edge.dashed ? ' stroke-dasharray="6 4"' : '';
        parts.push(`<line x1="${round(x1)}" y1="${round(y1)}" x2="${round(x2)}" y2="${round(y2)}" stroke="${escapeXml(edge.color)}" stroke-width="${round(edge.width)}"${dash}/>`);
        if (edge.label) parts.push(...edgeLabel(edge, (x1 + x2) / 2, (y1 + y2) / 2, background));
    }
    for (const node of nodes) {
        const x = node.x - node.width / 2;
        const y = node.y - node.height / 2;
        const dash = node.dashed ? ' stroke-dasharray="6 4"' : '';
        if (node.ellipse) {
            parts.push(`<ellipse cx="${round(node.x)}" cy="${round(node.y)}" rx="${round(node.width / 2)}" ry="${round(node.height / 2)}" fill="${escapeXml(node.fill)}" stroke="${escapeXml(node.stroke)}" stroke-width="${round(node.strokeWidth)}"${dash}/>`);
        } else {
            parts.push(`<rect x="${round(x)}" y="${round(y)}" width="${round(node.width)}" height="${round(node.height)}" rx="6" fill="${escapeXml(node.fill)}" stroke="${escapeXml(node.stroke)}" stroke-width="${round(node.strokeWidth)}"${dash}/>`);
        }
        if (node.label) {
            const lines = node.label.split(/\r?\n/);
            const weight = node.bold ? ' font-weight="bold"' : '';
            parts.push(...textBlock(lines, node.x, node.y, node.fontSize, node.color, weight));
        }
    }
    parts.push('</svg>');
    return parts.join('\n') + '\n';
}

function svg(cy, options = {}) {
    return buildSvg(describe(cy), options);
}

// The box of what the renderer will draw: the very call the canvas renderer
// makes, so the size of the raster is known before it is asked for.
function boundingBoxOf(cy) {
    try {
        const elements = cy && typeof cy.mutableElements === 'function'
            ? cy.mutableElements()
            : (cy && typeof cy.elements === 'function' ? cy.elements() : null);
        if (!elements || typeof elements.boundingBox !== 'function') return null;
        const box = elements.boundingBox();
        if (!box) return null;
        return { w: num(box.w, 0), h: num(box.h, 0) };
    } catch {
        return null;
    }
}

// The pixel ratio of the screen the diagram is drawn on: the canvas of the
// export is multiplied by it.
function pixelRatioOf(cy) {
    try {
        const view = cy && typeof cy.window === 'function' ? cy.window() : null;
        const ratio = (view && view.devicePixelRatio) || (typeof window !== 'undefined' ? window.devicePixelRatio : 1);
        return num(ratio, 1) || 1;
    } catch {
        return 1;
    }
}

// The scale that keeps the raster inside the limits: the box of the graph,
// scaled (and multiplied by the pixel ratio of the screen), must not exceed
// them. Pure, so it can be unit-tested without a diagram.
function scaleFor(boundingBox, requestedScale, limits = {}) {
    const maxWidth = num(limits.maxWidth, PNG_MAX_WIDTH) || PNG_MAX_WIDTH;
    const maxHeight = num(limits.maxHeight, PNG_MAX_HEIGHT) || PNG_MAX_HEIGHT;
    const ratio = num(limits.pixelRatio, 1) || 1;
    const wanted = num(requestedScale, 2) || 2;
    const width = num(boundingBox && boundingBox.w, 0);
    const height = num(boundingBox && boundingBox.h, 0);
    if (!(width > 0) || !(height > 0)) return wanted;
    return Math.min(wanted, maxWidth / (width * ratio), maxHeight / (height * ratio));
}

function png(cy, options = {}) {
    if (!cy || typeof cy.png !== 'function') throw new Error('The diagram renderer is not available.');
    const limits = {
        maxWidth: num(options.maxWidth, PNG_MAX_WIDTH) || PNG_MAX_WIDTH,
        maxHeight: num(options.maxHeight, PNG_MAX_HEIGHT) || PNG_MAX_HEIGHT,
        pixelRatio: pixelRatioOf(cy)
    };
    // The renderer applies the scale itself and ignores the limits when a
    // scale is given, so the scale is what keeps the raster small enough.
    const scale = scaleFor(boundingBoxOf(cy), options.scale, limits);
    if (scale < PNG_MIN_SCALE) {
        throw new Error(`The diagram is too large to be rendered as PNG (it would need a scale of ${scale.toFixed(2)}). Export it as SVG instead.`);
    }
    const dataUrl = cy.png({
        full: true,
        scale,
        bg: options.background || DEFAULT_BACKGROUND,
        output: 'base64uri'
    });
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) {
        throw new Error('The diagram could not be rendered as PNG.');
    }
    return dataUrl;
}

const GraphExport = { DEFAULT_BACKGROUND, escapeXml, describe, buildSvg, svg, png, scaleFor, boundingBoxOf };

if (typeof window !== 'undefined') window.GraphExport = GraphExport;

// Allow unit tests to require() this file; in the webview module is undefined.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = GraphExport;
}
