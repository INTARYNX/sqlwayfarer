/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The view on the map of a domain ===
// Moves and zooms the `.domain-canvas` drawn in a container: drag, wheel,
// arrows, buttons, and a small map of the whole. The gestures and the limits are
// those of the graphs (see the cytoscape options in footprintManager.js).
const CANVAS_ZOOM = { min: 0.2, max: 3, readable: 0.65 };
const CANVAS_MARGIN = 12;
// What always stays on screen of the map, however far it is moved.
const CANVAS_KEPT = 60;
const CANVAS_MINI = { width: 170, height: 110 };

class DomainCanvas {
    constructor(container) {
        this.container = container;
        this.size = null;      // { width, height } of the map, at zoom 1
        this.view = { x: 0, y: 0, zoom: 1 };
        this._own = false;     // moved by the user: a resize keeps the place
        this._drag = null;

        container.addEventListener('wheel', event => this._onWheel(event), { passive: false });
        container.addEventListener('pointerdown', event => this._onDown(event));
        container.addEventListener('pointermove', event => this._onMove(event));
        for (const name of ['pointerup', 'pointercancel']) container.addEventListener(name, () => this._onUp());
        // The click that ends a drag chooses nothing.
        container.addEventListener('click', event => {
            if (this._dragged) { this._dragged = false; event.stopImmediatePropagation(); return; }
            const button = event.target.closest('[data-view]');
            if (!button) return;
            event.stopImmediatePropagation();
            if (button.dataset.view === 'fit') this.fit(CANVAS_ZOOM.min);
            else this.zoomBy(button.dataset.view === 'in' ? 1.25 : 0.8);
        }, true);
        container.addEventListener('keydown', event => this._onKey(event));
        // A table reached with Tab comes into view; the browser must not scroll to it.
        container.addEventListener('focusin', event => { if (event.target.matches('.domain-node:focus-visible')) this.reveal(event.target); });
        container.addEventListener('scroll', () => { container.scrollLeft = container.scrollTop = 0; });
        new ResizeObserver(() => { if (this._own) this._apply(); else this.fit(); }).observe(container);
    }

    static controls() {
        return `<div class="domain-view">
            <div class="domain-view-buttons">
                <button data-view="out" title="Zoom out" aria-label="Zoom out"><i class="codicon codicon-zoom-out"></i></button>
                <button data-view="in" title="Zoom in" aria-label="Zoom in"><i class="codicon codicon-zoom-in"></i></button>
                <button data-view="fit" title="See the whole map" aria-label="See the whole map"><i class="codicon codicon-screen-full"></i></button>
            </div>
            <div class="domain-mini" title="Drag to move the map" aria-hidden="true"></div>
        </div>`;
    }

    // The map was drawn again. `fresh`: it is another one, seen from the start.
    // nodes: [{ x, y, width, height, className }]
    drawn(size, nodes, fresh) {
        this.size = size;
        const scale = Math.min(CANVAS_MINI.width / size.width, CANVAS_MINI.height / size.height);
        this._mini = { scale, element: this.container.querySelector('.domain-mini') };
        this._mini.element.innerHTML = `<svg width="${Math.round(size.width * scale)}" height="${Math.round(size.height * scale)}" viewBox="0 0 ${size.width} ${size.height}">
            ${nodes.map(node => `<rect class="${node.className}" x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="8"/>`).join('')}
            <rect class="domain-mini-view"/></svg>`;
        if (fresh) { this._own = false; this.fit(); } else this._apply();
    }

    // The whole map, unless that makes it smaller than `least`.
    fit(least = CANVAS_ZOOM.readable) {
        const { clientWidth: width, clientHeight: height } = this.container;
        if (!this.size || !width || !height) return;
        const zoom = Math.max(least, Math.min(1, (width - 2 * CANVAS_MARGIN) / this.size.width, (height - 2 * CANVAS_MARGIN) / this.size.height));
        const room = width - this.size.width * zoom;
        this.view = { zoom, x: Math.max(CANVAS_MARGIN, room / 2), y: CANVAS_MARGIN };
        this._own = false;
        this._apply();
    }

    // Around a point of the container (its centre when none is given).
    zoomBy(factor, at = { x: this.container.clientWidth / 2, y: this.container.clientHeight / 2 }) {
        const zoom = Math.min(CANVAS_ZOOM.max, Math.max(CANVAS_ZOOM.min, this.view.zoom * factor));
        const ratio = zoom / this.view.zoom;
        this._go({ zoom, x: at.x - (at.x - this.view.x) * ratio, y: at.y - (at.y - this.view.y) * ratio });
    }

    moveBy(x, y) {
        this._go({ ...this.view, x: this.view.x + x, y: this.view.y + y });
    }

    // Moves only when the table is not whole on screen.
    reveal(node) {
        const box = node.getBoundingClientRect();
        const frame = this.container.getBoundingClientRect();
        const shift = (from, to, low, high) => (from < low ? low - from : to > high ? high - to : 0);
        const x = shift(box.left, box.right, frame.left + CANVAS_MARGIN, frame.right - CANVAS_MARGIN);
        const y = shift(box.top, box.bottom, frame.top + CANVAS_MARGIN, frame.bottom - CANVAS_MARGIN);
        if (x || y) this.moveBy(x, y);
    }

    _go(view) {
        this.view = view;
        this._own = true;
        this._apply();
    }

    _apply() {
        const canvas = this.container.querySelector('.domain-canvas');
        const { clientWidth: width, clientHeight: height } = this.container;
        if (!canvas || !this.size || !width) return;
        const { zoom } = this.view;
        const keep = (value, room, length) => Math.min(room - CANVAS_KEPT, Math.max(CANVAS_KEPT - length * zoom, value));
        this.view.x = keep(this.view.x, width, this.size.width);
        this.view.y = keep(this.view.y, height, this.size.height);
        canvas.style.transform = `translate(${this.view.x}px, ${this.view.y}px) scale(${zoom})`;
        const frame = this.container.querySelector('.domain-mini-view');
        if (!frame) return;
        const at = { x: -this.view.x / zoom, y: -this.view.y / zoom, width: width / zoom, height: height / zoom };
        for (const [name, value] of Object.entries(at)) frame.setAttribute(name, value);
    }

    // === The gestures ===

    _onWheel(event) {
        if (event.target.closest('.domain-view')) return;
        event.preventDefault();
        const frame = this.container.getBoundingClientRect();
        const step = event.deltaY * (event.deltaMode === 1 ? 33 : 1);
        this.zoomBy(Math.exp(-Math.max(-200, Math.min(200, step)) * 0.0015), { x: event.clientX - frame.left, y: event.clientY - frame.top });
    }

    _onDown(event) {
        this._dragged = false;
        if (event.button !== 0 && event.button !== 1) return;
        if (event.target.closest('.domain-mini')) {
            this._drag = { mini: true };
            this.container.setPointerCapture(event.pointerId);
            this._moveMini(event);
            // Not the start of a selection.
            event.preventDefault();
            return;
        }
        if (event.target.closest('.domain-view')) return;
        this._drag = { x: event.clientX, y: event.clientY };
    }

    _onMove(event) {
        if (!this._drag) return;
        if (this._drag.mini) return this._moveMini(event);
        const x = event.clientX - this._drag.x;
        const y = event.clientY - this._drag.y;
        if (!this._dragged) {
            // A click whose hand trembled is still a click.
            if (Math.hypot(x, y) < 4) return;
            this._dragged = true;
            this.container.setPointerCapture(event.pointerId);
            this.container.classList.add('dragging');
        }
        this._drag = { x: event.clientX, y: event.clientY };
        this.moveBy(x, y);
    }

    _onUp() {
        if (this._drag && this._drag.mini) this._dragged = true;
        this._drag = null;
        this.container.classList.remove('dragging');
    }

    // The point under the pointer goes to the middle of the screen.
    _moveMini(event) {
        const box = this._mini.element.querySelector('svg').getBoundingClientRect();
        const x = (event.clientX - box.left) / this._mini.scale;
        const y = (event.clientY - box.top) / this._mini.scale;
        const { zoom } = this.view;
        this._go({ zoom, x: this.container.clientWidth / 2 - x * zoom, y: this.container.clientHeight / 2 - y * zoom });
    }

    _onKey(event) {
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        const moves = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] };
        if (moves[event.key]) this.moveBy(...moves[event.key]);
        else if (event.key === '+') this.zoomBy(1.25);
        else if (event.key === '-') this.zoomBy(0.8);
        else return;
        event.preventDefault();
    }
}
