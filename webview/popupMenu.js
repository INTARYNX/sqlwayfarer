/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// The popup menus of the pages: the context menus, the script menu. Mixed into
// ExplorerManager (see explorerManager.js), and used on its own by the side panel.
class PopupMenuMethods {
    // One menu open
    // at a time, closed by any outside click or Escape, usable with the
    // keyboard (arrows, Home/End, Enter) - the focus goes back to where it was.
    // `at` ({ x, y }) opens it at a point (right click) instead of under an anchor.
    _openPopupMenu(anchorBtn, items, { alignRight = false, at = null } = {}) {
        this.closePopupMenu();
        if (items.length === 0) return;
        const returnFocus = document.activeElement;

        const menu = this._buildPopupMenu(items);
        menu.addEventListener('keydown', (e) => this._onPopupMenuKey(e, menu, returnFocus));

        document.body.appendChild(menu);
        if (at) {
            menu.style.top = `${Math.max(8, Math.min(at.y, window.innerHeight - menu.offsetHeight - 8))}px`;
            menu.style.left = `${Math.max(8, Math.min(at.x, window.innerWidth - menu.offsetWidth - 8))}px`;
        } else {
            const rect = anchorBtn.getBoundingClientRect();
            menu.style.top = `${Math.min(rect.bottom + 2, window.innerHeight - menu.offsetHeight - 8)}px`;
            const left = alignRight ? rect.right - menu.offsetWidth : rect.left;
            menu.style.left = `${Math.min(Math.max(8, left), window.innerWidth - menu.offsetWidth - 8)}px`;
        }

        this._popupMenu = menu;
        this._popupMenuCloser = (e) => {
            if (!menu.contains(e.target) && !(this._popupSubmenu && this._popupSubmenu.contains(e.target))) this.closePopupMenu();
        };
        // Taken on the document, in the capture phase: a control that stops
        // the propagation of its own click does not keep the menu open, and
        // the click that opened the menu is over before it is attached.
        document.addEventListener('click', this._popupMenuCloser, true);
        const first = menu.querySelector('.script-menu-item');
        if (first) first.focus();
    }

    // The menu itself, not placed yet. An item has a label and either what it
    // does (`onClick`) or the items it opens beside it (`submenu`, one level).
    _buildPopupMenu(items, isSubmenu = false) {
        const menu = document.createElement('div');
        menu.className = 'script-menu';
        menu.setAttribute('role', 'menu');
        items.forEach(({ label, title, onClick, separatorBefore, submenu }) => {
            if (separatorBefore) {
                const separator = document.createElement('div');
                separator.className = 'script-menu-separator';
                separator.setAttribute('role', 'separator');
                menu.appendChild(separator);
            }
            const item = document.createElement('button');
            item.className = 'script-menu-item';
            item.setAttribute('role', 'menuitem');
            item.textContent = label;
            if (title) item.title = title;
            if (submenu) {
                item.classList.add('has-submenu');
                item.setAttribute('aria-haspopup', 'menu');
                item.setAttribute('aria-expanded', 'false');
                item._openSubmenu = focusFirst => this._openSubmenu(item, submenu, focusFirst);
            }
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                if (submenu) { item._openSubmenu(false); return; }
                this.closePopupMenu();
                onClick();
            });
            // The mouse moving over an item takes focus along with it - otherwise
            // the item auto-focused on open (below) and the one under the mouse
            // can be two different ones, both highlighted at once.
            item.addEventListener('mouseenter', () => {
                item.focus();
                if (submenu) item._openSubmenu(false);
                else if (!isSubmenu) this._closeSubmenu();
            });
            menu.appendChild(item);
        });
        return menu;
    }

    // Beside its item, on the side that has room for it.
    _openSubmenu(item, items, focusFirst) {
        if (!this._popupSubmenu || this._popupSubmenu._opener !== item) {
            this._closeSubmenu();
            const menu = this._buildPopupMenu(items, true);
            menu._opener = item;
            menu.addEventListener('keydown', (e) => this._onSubmenuKey(e, menu));
            document.body.appendChild(menu);
            const rect = item.getBoundingClientRect();
            const right = rect.right + menu.offsetWidth <= window.innerWidth - 8;
            menu.style.left = `${Math.max(8, right ? rect.right : rect.left - menu.offsetWidth)}px`;
            menu.style.top = `${Math.max(8, Math.min(rect.top - 5, window.innerHeight - menu.offsetHeight - 8))}px`;
            item.setAttribute('aria-expanded', 'true');
            this._popupSubmenu = menu;
        }
        if (focusFirst) this._popupSubmenu.querySelector('.script-menu-item').focus();
    }

    _closeSubmenu() {
        if (!this._popupSubmenu) return;
        this._popupSubmenu._opener.setAttribute('aria-expanded', 'false');
        this._popupSubmenu.remove();
        this._popupSubmenu = null;
    }

    _onSubmenuKey(event, menu) {
        if (event.key === 'ArrowLeft' || event.key === 'Escape') {
            event.preventDefault();
            const opener = menu._opener;
            this._closeSubmenu();
            opener.focus();
            return;
        }
        this._onPopupMenuKey(event, menu, null);
    }

    _onPopupMenuKey(event, menu, returnFocus) {
        const entries = [...menu.querySelectorAll('.script-menu-item')];
        const index = entries.indexOf(document.activeElement);
        let next = null;
        switch (event.key) {
            case 'ArrowDown': next = entries[(index + 1) % entries.length]; break;
            case 'ArrowUp': next = entries[(index - 1 + entries.length) % entries.length]; break;
            case 'Home': next = entries[0]; break;
            case 'End': next = entries[entries.length - 1]; break;
            case 'ArrowRight':
                if (index < 0 || !entries[index]._openSubmenu) return;
                event.preventDefault();
                entries[index]._openSubmenu(true);
                return;
            case 'Escape':
            case 'Tab':
                event.preventDefault();
                this.closePopupMenu();
                if (returnFocus && returnFocus.focus) returnFocus.focus();
                return;
            default: return;
        }
        event.preventDefault();
        if (next) next.focus();
    }

    closePopupMenu() {
        this._closeSubmenu();
        if (this._popupMenu) {
            this._popupMenu.remove();
            document.removeEventListener('click', this._popupMenuCloser, true);
            this._popupMenu = null;
            this._popupMenuCloser = null;
        }
    }
}
