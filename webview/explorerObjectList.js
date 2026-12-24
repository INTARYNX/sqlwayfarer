/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// The part of the Explorer that shows the list of objects: the schema groups, the
// keyboard, the context menu and the script menu. It is mixed into ExplorerManager
// (see explorerManager.js), so `this` is the ExplorerManager.
// Methods of ExplorerManager: the list of objects.
class ExplorerObjectListMethods {
    // Jump to the Query tab and run a quick "SELECT TOP 10" on this object
    handlePeekTop10(obj) {
        const sql = `SELECT TOP 10 * FROM ${this._bracketedQualifiedName(obj)}`;

        if (window.tabManager) {
            window.tabManager.switchTab('query');
        }
        if (window.queryManager) {
            window.queryManager.runQueryText(sql);
        }
    }

    // "[schema].[object]" - the schema and the name come from the object
    // itself, never from splitting its qualified name: an object name may
    // contain a dot ('my.table'), and splitting it would build a three-part
    // name (database.schema.object) the server does not know.
    _bracketedQualifiedName(obj) {
        const schema = obj.schema_name || 'dbo';
        const name = obj.object_name || this._getQualifiedName(obj);
        // ']' must be doubled to close the bracketed identifier properly
        // ([Foo]]Bar]) - otherwise a name containing ']' breaks out of it.
        return `[${String(schema).replace(/]/g, ']]')}].[${String(name).replace(/]/g, ']]')}]`;
    }

    // Script types offered by the generate-script button, per object type
    _getScriptOptions(objectType) {
        switch (objectType) {
            case 'Table': return [
                { type: 'select', label: 'SELECT (all columns)' },
                { type: 'insert', label: 'INSERT template' },
                { type: 'update', label: 'UPDATE template' },
                { type: 'create', label: 'CREATE TABLE' }
            ];
            case 'View': return [
                { type: 'select', label: 'SELECT (all columns)' },
                { type: 'create', label: 'CREATE (definition)' },
                { type: 'dropcreate', label: 'DROP and CREATE' }
            ];
            case 'Procedure': return [
                { type: 'exec', label: 'EXEC template' },
                { type: 'create', label: 'CREATE (definition)' },
                { type: 'dropcreate', label: 'DROP and CREATE' }
            ];
            case 'Function': return [
                { type: 'select', label: 'SELECT (call)' },
                { type: 'create', label: 'CREATE (definition)' },
                { type: 'dropcreate', label: 'DROP and CREATE' }
            ];
            default: return [];
        }
    }

    openScriptMenu(anchorBtn, obj) {
        const items = this._getScriptOptions(obj.object_type).map(opt => ({
            label: opt.label,
            onClick: () => vscode.postMessage({
                command: 'generateScript',
                database: appState.currentDatabase,
                objectName: obj.qualified_name || obj.name,
                objectType: obj.object_type,
                scriptType: opt.type
            })
        }));
        this._openPopupMenu(anchorBtn, items, { alignRight: true });
    }

    // ---- Keyboard and context menu of the object list ------------------------

    // The rows that can be reached now: the schema headers, and the objects
    // that are neither filtered out nor in a collapsed schema.
    _visibleObjectRows() {
        return [...this.elements.objectList.querySelectorAll('.schema-header:not(.hidden), .object-item:not(.hidden):not(.schema-collapsed)')];
    }

    initObjectListKeyboard() {
        const list = this.elements.objectList;
        // One tab stop for the whole list; the rows are moved between with the
        // arrow keys (their own tabindex is -1).
        list.tabIndex = 0;
        list.setAttribute('role', 'tree');
        list.setAttribute('aria-label', 'Database objects');
        list.addEventListener('focus', (e) => {
            // Coming from outside: go to the selected object, or the first row.
            if (e.target !== list || list.contains(e.relatedTarget)) return;
            const rows = this._visibleObjectRows();
            const target = rows.find(r => r.classList.contains('selected')) || rows[0];
            if (target) target.focus();
        });
        list.addEventListener('keydown', (e) => this._onObjectListKey(e));
        list.addEventListener('contextmenu', (e) => {
            const row = e.target.closest('.object-item');
            if (!row) return;
            e.preventDefault();
            this.openObjectContextMenu(row, { x: e.clientX, y: e.clientY });
        });
    }

    _onObjectListKey(event) {
        const row = event.target.closest('.schema-header, .object-item');
        if (!row || event.altKey || event.ctrlKey || event.metaKey) return;
        const rows = this._visibleObjectRows();
        const index = rows.indexOf(row);
        const isHeader = row.classList.contains('schema-header');
        let target = null;

        switch (event.key) {
            case 'ArrowDown': target = rows[index + 1]; break;
            case 'ArrowUp': target = rows[index - 1]; break;
            case 'PageDown': target = rows[Math.min(index + 10, rows.length - 1)]; break;
            case 'PageUp': target = rows[Math.max(index - 10, 0)]; break;
            case 'Home': target = rows[0]; break;
            case 'End': target = rows[rows.length - 1]; break;
            case 'ArrowRight':
                if (isHeader) {
                    if (row.classList.contains('collapsed')) this._toggleSchemaCollapse(row.dataset.schema);
                    else target = rows[index + 1] && !rows[index + 1].classList.contains('schema-header') ? rows[index + 1] : null;
                }
                break;
            case 'ArrowLeft':
                if (isHeader) {
                    if (!row.classList.contains('collapsed')) this._toggleSchemaCollapse(row.dataset.schema);
                } else {
                    target = this.elements.objectList.querySelector(`.schema-header[data-schema="${CSS.escape(row.dataset.schema)}"]`);
                }
                break;
            case 'Enter':
            case ' ':
                if (isHeader) this._toggleSchemaCollapse(row.dataset.schema);
                else row.click();
                break;
            case 'ContextMenu':
                if (!isHeader) {
                    const box = row.getBoundingClientRect();
                    this.openObjectContextMenu(row, { x: box.left + 24, y: box.bottom });
                }
                break;
            case 'F10':
                if (event.shiftKey && !isHeader) {
                    const box = row.getBoundingClientRect();
                    this.openObjectContextMenu(row, { x: box.left + 24, y: box.bottom });
                    break;
                }
                return;
            default:
                // Typing the start of a name jumps to the next object that begins with it.
                if (event.key.length === 1 && /\S/.test(event.key)) {
                    this._objectTypeahead = (this._objectTypeahead || '') + event.key.toLowerCase();
                    clearTimeout(this._objectTypeaheadTimer);
                    this._objectTypeaheadTimer = setTimeout(() => { this._objectTypeahead = ''; }, 600);
                    const needle = this._objectTypeahead;
                    const ordered = rows.slice(index + 1).concat(rows.slice(0, index + 1));
                    target = ordered.find(r => (r.querySelector('.object-name-with-icon, .schema-name')?.textContent || '').trim().toLowerCase().startsWith(needle));
                    break;
                }
                return;
        }
        event.preventDefault();
        if (target) {
            target.focus();
            target.scrollIntoView({ block: 'nearest' });
        }
    }

    // Right click (or the menu key) on an object: what the row's own buttons
    // offer, plus opening its details and copying its name.
    openObjectContextMenu(row, at) {
        const obj = (appState.allObjects || []).find(o => o.name === row.dataset.name);
        if (!obj) return;
        const database = appState.currentDatabase;
        const qualified = this._getQualifiedName(obj);
        const items = [{ label: 'Show details', onClick: () => this.handleObjectClick(row, obj) }];
        if (obj.object_type === 'Table' || obj.object_type === 'View') {
            items.push({ label: 'Select top 10 rows', onClick: () => this.handlePeekTop10(obj) });
        }
        if (obj.object_type === 'Table') {
            items.push({ label: 'Design…', title: 'Change its columns, keys, indexes and constraints: a script is written', onClick: () => window.tableDesigner.openTable(database, obj.schema_name || 'dbo', obj.object_name || obj.name) });
        }
        this._getScriptOptions(obj.object_type).forEach((opt, i) => items.push({
            label: `Script: ${opt.label}`,
            separatorBefore: i === 0,
            onClick: () => vscode.postMessage({
                command: 'generateScript', database, objectName: qualified, objectType: obj.object_type, scriptType: opt.type
            })
        }));
        items.push(...this.managementItems(row, at, obj.object_type, qualified, database));
        items.push({
            label: 'Copy name',
            separatorBefore: true,
            onClick: () => navigator.clipboard.writeText(qualified).catch(() => {})
        });
        this._openPopupMenu(row, items, { at });
    }

    // The Management actions of an object (or of a database): the first ones in the menu itself,
    // the others behind "Manage…", which opens in its place.
    managementItems(anchor, at, type, name, database) {
        const items = this.managementActionsOf(type, name, database);
        const menu = items.filter(item => item.short);
        const others = items.filter(item => !item.short);
        if (others.length) menu.push({ label: 'Manage…', title: 'The other actions of the Management tab', onClick: () => this._openPopupMenu(anchor, others, { at }) });
        if (menu.length) menu[0].separatorBefore = true;
        return menu;
    }

    managementActionsOf(type, name, database) {
        const manager = window.managementManager;
        if (!manager) return [];
        return (OBJECT_LINKS[type] || []).filter(link => manager.actions.has(link.action) && !manager.blockedReason(manager.actions.get(link.action)))
            .map(link => ({
                short: link.short,
                label: link.label,
                title: manager.actions.get(link.action).description,
                onClick: () => manager.openAction(link.action, link.values(name), database)
            }));
    }

    _buildStatsBadge(qualifiedName) {
        const stats = this.tableStats.get(qualifiedName);
        if (!stats) return null;

        const badge = document.createElement('span');
        badge.className = 'object-stats';
        badge.textContent = `${this._formatCompactCount(stats.row_count)} · ${this._formatKb(stats.reserved_kb)}`;
        badge.title = `${Number(stats.row_count).toLocaleString('en-US')} rows · ${this._formatKb(stats.reserved_kb)} reserved`;
        return badge;
    }

    _formatCompactCount(n) {
        n = Number(n) || 0;
        if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
        if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
        if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
        return String(n);
    }

    _formatKb(kb) {
        kb = Number(kb) || 0;
        if (kb >= 1024 * 1024) return (kb / (1024 * 1024)).toFixed(1) + ' GB';
        if (kb >= 1024) return (kb / 1024).toFixed(1) + ' MB';
        return `${kb} KB`;
    }

    displayObjects(objects) {
        this.elements.objectList.innerHTML = '';
        this._objectItemsByName.clear();

        if (objects.length === 0) {
            this.elements.objectList.innerHTML = '<p class="placeholder-text">No objects found in this database.</p>';
            return;
        }

        const objectsBySchema = this._groupObjectsBySchema(objects);

        [...objectsBySchema.keys()].sort((a, b) => this._compareNames(a, b)).forEach(schema => {
            const schemaObjects = objectsBySchema.get(schema);
            const schemaHeader = document.createElement('div');
            schemaHeader.className = 'schema-header';
            // dataset lets the filter update the badge and hide empty schemas
            schemaHeader.dataset.schema = schema;
            schemaHeader.dataset.total = schemaObjects.length;
            schemaHeader.innerHTML = `
            <span class="schema-name"><i class="codicon codicon-chevron-down schema-chevron"></i>${this.escapeHtml(schema)}</span>
            <span class="schema-count">${schemaObjects.length}</span>
        `;
            schemaHeader.tabIndex = -1;
            schemaHeader.setAttribute('role', 'treeitem');
            schemaHeader.setAttribute('aria-expanded', String(!this._closedSchemas().has(schema)));
            schemaHeader.addEventListener('click', () => this._toggleSchemaCollapse(schema));
            this.elements.objectList.appendChild(schemaHeader);

            schemaObjects.forEach(obj => {
                const div = document.createElement('div');
                div.className = 'object-item';
                div.tabIndex = -1;
                div.setAttribute('role', 'treeitem');

                const objectDisplayName = obj.object_name || obj.name.split('.').pop();

                // Get icon based on object type
                const icon = this._getObjectTypeIcon(obj.object_type);

                const nameSpan = document.createElement('span');
                nameSpan.className = 'object-name-with-icon';
                nameSpan.innerHTML = `${icon} ${this.escapeHtml(objectDisplayName)}`;

                div.appendChild(nameSpan);
                div.dataset.name = obj.name;
                div.dataset.qualifiedName = obj.qualified_name || obj.name;
                div.dataset.type = obj.object_type;
                div.dataset.schema = obj.schema_name || 'dbo';
                ObjectDrag.attach(div, () => ObjectDrag.forEditor(appState.currentDatabase, div.dataset.schema, objectDisplayName));
                this._objectItemsByName.set(obj.name, div);

                if (obj.object_type === 'Table') {
                    const badge = this._buildStatsBadge(div.dataset.qualifiedName);
                    if (badge) div.appendChild(badge);
                }

                if (this._getScriptOptions(obj.object_type).length > 0) {
                    const scriptBtn = document.createElement('button');
                    scriptBtn.className = 'object-script-btn';
                    // Reached from the keyboard through the context menu.
                    scriptBtn.tabIndex = -1;
                    scriptBtn.title = 'Generate a SQL script for this object';
                    scriptBtn.innerHTML = '<i class="codicon codicon-file-code"></i>';
                    scriptBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        this.openScriptMenu(scriptBtn, obj);
                    });
                    div.appendChild(scriptBtn);
                }

                if (obj.object_type === 'Table' || obj.object_type === 'View') {
                    const peekBtn = document.createElement('button');
                    peekBtn.className = 'object-peek-btn';
                    peekBtn.tabIndex = -1;
                    peekBtn.title = 'Run SELECT TOP 10 * FROM this object';
                    peekBtn.innerHTML = `${swIcon('run')} Top 10`;
                    peekBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        this.handlePeekTop10(obj);
                    });
                    div.appendChild(peekBtn);
                }

                div.addEventListener('click', () => this.handleObjectClick(div, obj));

                this.elements.objectList.appendChild(div);
            });
        });

        // Shown by the filter when a search matches nothing
        const noMatches = document.createElement('p');
        noMatches.id = 'noMatchesMessage';
        noMatches.className = 'placeholder-text hidden';
        noMatches.textContent = 'No objects match the current search.';
        this.elements.objectList.appendChild(noMatches);

        // Re-apply whichever schemas were already collapsed - displayObjects
        // rebuilds the whole list (new DOM nodes) on every call, so the
        // collapsed/expanded state itself lives in _collapsedSchemas, not the DOM.
        this._applySchemaCollapseState();
    }

    // While a search is typed, every schema with a match is open: what was closed before is kept apart,
    // and is back once the search is emptied.
    setSearching(searching) {
        if (searching === !!this._searchCollapsed) return;
        this._searchCollapsed = searching ? new Set() : null;
        this._applySchemaCollapseState();
    }

    _closedSchemas() {
        return this._searchCollapsed || this._collapsedSchemas;
    }

    _toggleSchemaCollapse(schema) {
        const closed = this._closedSchemas();
        if (closed.has(schema)) {
            closed.delete(schema);
        } else {
            closed.add(schema);
        }
        this._applySchemaCollapseState();
    }

    _applySchemaCollapseState() {
        const closed = this._closedSchemas();
        this.elements.objectList.querySelectorAll('.schema-header').forEach(header => {
            header.classList.toggle('collapsed', closed.has(header.dataset.schema));
            header.setAttribute('aria-expanded', String(!closed.has(header.dataset.schema)));
        });
        // A separate class from .hidden (used by the search/type filter) so the
        // two stay independent - an item is visible only when neither hides it.
        this.elements.objectList.querySelectorAll('.object-item').forEach(item => {
            item.classList.toggle('schema-collapsed', closed.has(item.dataset.schema));
        });
    }

    _getObjectTypeIcon(objectType) {
        return swObjectIcon(objectType, null);
    }

    // The order every name of the Explorer is shown in: locale-aware, so
    // the schema headers and the objects they hold are sorted the same
    // way (the plain Array.sort compares the UTF-16 codes and puts the
    // upper case first, which is not how the objects of a schema are
    // ordered).
    _compareNames(a, b) {
        return (a || '').localeCompare(b || '');
    }

    _groupObjectsBySchema(objects) {
        // A Map, not a plain object: a schema named like a member of
        // Object.prototype ('constructor', '__proto__') is a legal name in SQL
        // Server, and the inherited member would be taken for a group.
        const grouped = new Map();

        objects.forEach(obj => {
            const schema = obj.schema_name || 'dbo';
            if (!grouped.has(schema)) {
                grouped.set(schema, []);
            }
            grouped.get(schema).push(obj);
        });

        grouped.forEach(list => {
            list.sort((a, b) => {
                const typeA = a.object_type || '';
                const typeB = b.object_type || '';
                if (typeA !== typeB) return this._compareNames(typeA, typeB);
                return this._compareNames(a.name, b.name);
            });
        });

        return grouped;
    }
}
