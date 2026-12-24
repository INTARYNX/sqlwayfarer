/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// The window shown while the index of a database is built. It can be put away: the build goes on, and
// only the Explorer waits for it.
class IndexingModalManager {
    constructor() {
        this.overlay = document.getElementById('indexingModalOverlay');
        this.messageEl = document.getElementById('indexingModalMessage');
        this.progressFill = document.getElementById('indexingProgressFill');
        this.progressText = document.getElementById('indexingProgressText');
        this.cancelBtn = document.getElementById('indexingCancelBtn');
        this.hideBtn = document.getElementById('indexingHideBtn');
        this.hideBtn.addEventListener('click', () => this._close());
        this._previousFocus = null;
        this.database = null;
        this.cancelBtn.addEventListener('click', () => {
            this.cancelBtn.disabled = true;
            this.messageEl.textContent = 'Cancelling…';
            // Cancel the build the modal actually shows, not whatever database
            // the dropdown happens to be on right now (the user may have
            // switched away while this indexing run kept going in the background).
            vscode.postMessage({ command: 'cancelIndexing', database: this.database });
        });
        // Focus trap: the overlay blocks the clicks but not the keyboard -
        // without it, a Ctrl+Enter would run the query of the editor behind it,
        // and Tab would reach the UI in the background.
        document.addEventListener('keydown', (e) => {
            if (!this.overlay.classList.contains('visible')) return;
            if (e.key === 'Tab' || !this.overlay.contains(e.target)) {
                e.preventDefault();
                e.stopPropagation();
                const next = document.activeElement === this.hideBtn && !this.cancelBtn.disabled ? this.cancelBtn : this.hideBtn;
                next.focus();
            } else if (e.key === 'Escape') this._close();
        }, true);
    }

    show(message, database) {
        this.database = database;
        this.messageEl.textContent = message;
        this.progressFill.style.width = '0%';
        this.progressText.textContent = '';
        this.cancelBtn.disabled = false;
        this._open();
    }

    _open() {
        this.overlay.classList.add('visible');
        this._previousFocus = document.activeElement;
        this.hideBtn.focus();
    }

    // The window that was put away, while the build it is about goes on. False when there is none.
    reopen() {
        if (!this.database) return false;
        this._open();
        return true;
    }

    updateProgress(progress, current, total, message) {
        this.progressFill.style.width = `${progress}%`;
        this.progressText.textContent = `${progress}% (${current}/${total})`;
        if (message) {
            this.messageEl.textContent = message;
        }
    }

    // The build is over (of the database it is about, when the message says which).
    hide(database) {
        if (database && this.database && database !== this.database) return;
        this._close();
        this.database = null;
    }

    _close() {
        if (!this.overlay.classList.contains('visible')) return;
        this.overlay.classList.remove('visible');
        if (this._previousFocus && typeof this._previousFocus.focus === 'function') {
            this._previousFocus.focus();
        }
        this._previousFocus = null;
    }
}
