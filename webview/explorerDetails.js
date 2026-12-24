/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// The part of the Explorer that shows an object: its structure (columns, indexes,
// foreign keys), the column usage, and the dependency tree and graph. It is mixed
// into ExplorerManager (see explorerManager.js), so `this` is the ExplorerManager.
// Methods of ExplorerManager: the details of an object.
class ExplorerDetailsMethods {
    // Whether the details that arrive are the ones the panel waits for: the
    // object selected, in its database - or an object whose dependencies were
    // asked for to be drawn. The user may have clicked another object since.
    _isAwaitedDetails(database, name) {
        // The database the panel waits for: the one of the object it shows,
        // or the one on screen. An answer of another database (the user
        // switched meanwhile) is refused - it would show a wrong object.
        const awaited = this._currentDetailsDatabase || appState.currentDatabase;
        if (database && database !== awaited) return false;
        if (appState.pendingVisualization) return true;
        const selected = appState.selectedObject;
        return !selected || !name || name === this._getQualifiedName(selected);
    }

    // === The object on screen ===============================================
    // Its name, its type and what can be done with it stay above the tabs: the tree,
    // the graph or the code no longer have to say of what they are. Shown as soon as
    // the object is picked; the size of a table comes with its details.
    showObjectHeader(qualifiedName, type, stats = null) {
        const header = document.getElementById('objectHeader');
        if (!header) return;
        header.hidden = !qualifiedName;
        if (!qualifiedName) { header.innerHTML = ''; return; }
        const database = this._currentDetailsDatabase || appState.currentDatabase;
        const dot = qualifiedName.indexOf('.');
        const schema = dot > 0 ? qualifiedName.slice(0, dot) : 'dbo';
        const name = dot > 0 ? qualifiedName.slice(dot + 1) : qualifiedName;
        const listed = database === appState.currentDatabase ? (appState.allObjects || []).find(o => this._getQualifiedName(o) === qualifiedName) : null;
        const row = listed && this._objectItemsByName && this._objectItemsByName.get(listed.name);
        const button = (id, icon, label, title) => `<button id="${id}" class="object-action" title="${title}"><i class="codicon codicon-${icon}"></i><span>${label}</span></button>`;
        const isData = type === 'Table' || type === 'View';
        // The selector at the top says another database: the one of the object is written with its name.
        const elsewhere = database !== appState.currentDatabase;
        header.innerHTML = `
            <span class="instance-icon" data-icon="${this.escapeHtml(type || '')}">${swObjectIcon(type, null)}</span>
            <span class="object-header-name" title="${this.escapeHtml(`${type || 'Object'} ${database}.${qualifiedName}`)}">${elsewhere ? `<span class="object-header-database">${this.escapeHtml(database)}.</span>` : ''}<span class="object-header-schema">${this.escapeHtml(schema)}.</span>${this.escapeHtml(name)}</span>
            ${type ? `<span class="object-header-type">${this.escapeHtml(type)}</span>` : ''}
            ${!elsewhere && ['Procedure', 'Function', 'View'].includes(type) ? '<button id="writeFootprintBtn" class="object-action primary" title="Graph the tables this object reads and writes, including tables reached through trigger cascades"><i class="codicon codicon-type-hierarchy"></i><span>Table footprint</span></button>' : ''}
            ${this.buildStatsSection(stats)}
            <span class="object-header-actions">
                ${isData ? button('showRowsBtn', 'table', 'Rows', 'Its rows, in the Data tab') : ''}
                ${type === 'Table' ? button('designTableBtn', 'edit', 'Design', 'Change its columns, keys, indexes and constraints: a script is written') : ''}
                ${row ? '<button id="objectMoreBtn" class="object-action" aria-haspopup="menu" title="Scripts, and the actions of the Management tab" aria-label="More actions"><i class="codicon codicon-ellipsis"></i></button>' : ''}
            </span>`;
        const on = (id, run) => { const el = document.getElementById(id); if (el) el.onclick = run; };
        on('showRowsBtn', () => window.instanceTree.openInDataBrowser(database, { schema_name: schema, object_name: name, object_type: type }));
        on('designTableBtn', () => window.tableDesigner.openTable(database, schema, name));
        on('writeFootprintBtn', () => { if (window.footprintManager) window.footprintManager.open(qualifiedName); });
        on('objectMoreBtn', event => {
            const box = event.currentTarget.getBoundingClientRect();
            event.stopPropagation();
            this.openObjectContextMenu(row, { x: box.right, y: box.bottom + 2 });
        });
    }

    // A name that opens its object: in the list when it is in this database.
    _objectLink(database, qualifiedName, label = qualifiedName) {
        const clean = String(qualifiedName || '').replace(/[[\]]/g, '');
        const dot = clean.indexOf('.');
        const schema = dot > 0 ? clean.slice(0, dot) : 'dbo';
        const name = dot > 0 ? clean.slice(dot + 1) : clean;
        return `<button class="dep-link" data-db="${this.escapeHtml(database)}" data-schema="${this.escapeHtml(schema)}" data-name="${this.escapeHtml(name)}" title="Open ${this.escapeHtml(`${database}.${schema}.${name}`)}">${this.escapeHtml(label)}</button>`;
    }

    _detailsDatabase() {
        return this._currentDetailsDatabase || appState.currentDatabase || '';
    }

    static heading(icon, label, count) {
        return `<h3>${icon} ${label}${typeof count === 'number' ? ` <span class="details-count">${count}</span>` : ''}</h3>`;
    }

    onTableDetailsLoaded(tableName, columns, indexes, foreignKeys, dependencies, stats, database) {
        if (!this._isAwaitedDetails(database, tableName)) return;
        clearTimeout(this._structureTimer);
        appState.currentDependencies = dependencies;
        this._currentDetailsTable = tableName;
        this._onExternalResolved(tableName, 'Table');

        // Column lineage comes from the in-memory index - fetched separately
        // so the details view never waits on it. Uses the database these
        // details were actually fetched from, not necessarily the one
        // currently selected (e.g. a cross-database reference).
        vscode.postMessage({
            command: 'getColumnUsage',
            database: this._currentDetailsDatabase || appState.currentDatabase,
            table: tableName
        });

        const html = [
            this.buildColumnsTable(columns, indexes, foreignKeys),
            this.buildIndexesTable(indexes),
            this.buildForeignKeysTable(foreignKeys),
            this.buildDependenciesSection(dependencies)
        ].join('');

        this.elements.detailsContent.innerHTML = html;
        this.showObjectHeader(tableName, 'Table', stats);

        // Update graph tab if it's active
        if (appState.activeDetailsTab === 'graph') {
            this.displayDependencyGraph(tableName, dependencies);
        }

        this.checkPendingVisualization(tableName, dependencies);
    }

    onObjectDetailsLoaded(objectName, objectType, dependencies, definition, database) {
        if (!this._isAwaitedDetails(database, objectName)) return;
        const forTable = appState.selectedObject && appState.selectedObject.object_type === 'Table';
        if (!forTable) clearTimeout(this._structureTimer);
        appState.currentDependencies = dependencies;
        this._onExternalResolved(objectName, objectType);

        if (appState.selectedObject) {
            appState.selectedObject.definition = definition;
        }

        // The dependencies of a table asked for its graph: its structure is on screen
        // already, with all its columns, and stays.
        if (forTable) {
            if (appState.activeDetailsTab === 'graph') this.displayDependencyGraph(objectName, dependencies);
            this.checkPendingVisualization(objectName, dependencies);
            return;
        }

        // Update structure tab
        const ftType = appState.selectedObject && appState.selectedObject.object_type;
        this.showObjectHeader(objectName, ftType || objectType);
        this.elements.detailsContent.innerHTML = this.buildDependenciesSection(dependencies);

        // Update graph tab if it's active
        if (appState.activeDetailsTab === 'graph') {
            this.displayDependencyGraph(objectName, dependencies);
        }

        // Handle code tab
        if (appState.activeDetailsTab === 'code' && window.codeViewManager) {
            window.codeViewManager.onDefinitionReceived(objectName, definition);
        }

        this.checkPendingVisualization(objectName, dependencies);
    }

    // NEW METHOD: Display dependency graph in the graph tab
    displayDependencyGraph(objectName, dependencies) {
        const container = document.getElementById('graphContainer');
        if (!container) return;

        if (!dependencies || (!dependencies.dependsOn?.length && !dependencies.referencedBy?.length)) {
            container.innerHTML = `
                <div class="graph-placeholder">
                    <p class="placeholder-text">${this.escapeHtml(objectName)} uses no other object, and none uses it.</p>
                    ${this.indexMissingHtml()}
                </div>
            `;
            return;
        }

        // Create a new visualization container for the graph tab
        container.innerHTML = `
            <div class="graph-viz-container">
                <div class="graph-header">
                    <div class="viz-controls">
                        <button id="showDependenciesBtn" class="viz-btn">Dependencies</button>
                        <button id="showReferencesBtn" class="viz-btn">References</button>
                        <button id="showBothBtn" class="viz-btn active">Both</button>
                    </div>
                </div>
                <div id="dependencyGraph" class="dependency-graph"></div>
            </div>
        `;

        // Show the dependency visualization in the graph container
        setTimeout(() => {
            this.dependencyVisualizer.currentMode = 'both';
            this.dependencyVisualizer.currentObjectName = objectName;
            this.dependencyVisualizer.dependencies = dependencies;
            this.dependencyVisualizer.generateGraph(objectName, dependencies);

            // Re-attach event listeners for the controls
            document.getElementById('showDependenciesBtn').addEventListener('click', () => {
                this.dependencyVisualizer.setMode('dependencies');
            });
            document.getElementById('showReferencesBtn').addEventListener('click', () => {
                this.dependencyVisualizer.setMode('references');
            });
            document.getElementById('showBothBtn').addEventListener('click', () => {
                this.dependencyVisualizer.setMode('both');
            });
        }, 100);
    }

    checkPendingVisualization(objectName, dependencies) {
        if (appState.pendingVisualization === objectName) {
            appState.pendingVisualization = null;
            setTimeout(() => {
                this.dependencyVisualizer.showDependencyVisualization(objectName, dependencies);
            }, 100);
        }
    }

    // Shown in place of a result that needs the dependency index while it is
    // not built: an empty result would read as "no dependencies".
    indexMissingHtml() {
        // An object of another database: the index that counts is the one of its database.
        if (this._detailsDatabase() !== appState.currentDatabase) {
            return appState.currentDependencies && appState.currentDependencies.notIndexed
                ? `<p class="placeholder-text index-missing">The dependency index of ${this.escapeHtml(this._detailsDatabase())} is not built, so what uses it is not known. Pick that database at the top to build it.</p>` : '';
        }
        if (appState.indexState !== 'none') {
            return appState.partialView ? '<p class="placeholder-text">This account does not see every object of the database (VIEW DEFINITION is missing): there may be others.</p>' : '';
        }
        return `<p class="placeholder-text index-missing">The dependency index of this database is not built, so dependencies cannot be shown. <button class="link-btn" data-index-action="build">Build index</button></p>`;
    }

    displayDependencyTree(treeData) {
        const container = document.getElementById('treeContainer');
        if (!container) return;

        if (!treeData) {
            container.innerHTML = `<p class="placeholder-text">No dependency data</p>${this.indexMissingHtml()}`;
            return;
        }

        if (!treeData.dependencies || treeData.dependencies.length === 0) {
            container.innerHTML = `<p class="placeholder-text">${this.escapeHtml(treeData.name)} uses no other object. What uses it is under Referenced by, in Structure, and in Graph.</p>${this.indexMissingHtml()}`;
            return;
        }

        const types = new Map((appState.allObjects || []).map(o => [this._getQualifiedName(o).toLowerCase(), o.object_type]));
        const database = this._detailsDatabase();
        const nameOf = (node, root) => {
            const ext = node.external;
            const type = ext ? null : types.get(node.name.toLowerCase());
            const icon = `<span class="instance-icon" data-icon="${this.escapeHtml(type || '')}">${type ? swObjectIcon(type, null) : `<i class="codicon codicon-${ext ? 'link-external' : 'symbol-misc'}"></i>`}</span>`;
            if (root) return `${icon}<strong>${this.escapeHtml(node.name)}</strong>`;
            return icon + (ext && ext.database
                ? this._objectLink(ext.database, `${ext.schema || 'dbo'}.${ext.object}`, node.name)
                : this._objectLink(database, node.name));
        };
        const build = (node, root = false) => (node.dependencies && node.dependencies.length
            ? `<details class="dep-node" open><summary>${nameOf(node, root)}<span class="details-count">${node.dependencies.length}</span></summary><div class="dep-children">${node.dependencies.map(child => build(child)).join('')}</div></details>`
            : `<div class="dep-node dep-leaf">${nameOf(node, root)}</div>`);
        container.innerHTML = `<p class="details-hint">What it uses, and what that uses in turn, up to three levels.</p>${build(treeData, true)}`;
    }

    // Row count and disk usage summary line shown under the table header.
    // stats is null when the backend could not read allocation metadata.
    buildStatsSection(stats) {
        if (!stats) return '';

        const parts = [
            `<strong>${Number(stats.rowCount).toLocaleString('en-US')}</strong> rows`,
            `<strong>${this._formatKb(stats.dataKb)}</strong> data`,
            `<strong>${this._formatKb(stats.indexKb)}</strong> indexes`
        ];
        return `<span class="table-stats" title="${this._formatKb(stats.reservedKb)} reserved on disk">${parts.join('<span class="stat-separator">·</span>')}</span>`;
    }

    // The type as it is written in a CREATE TABLE.
    static typeOf(col) {
        const type = String(col.DATA_TYPE || '');
        const length = col.CHARACTER_MAXIMUM_LENGTH;
        if (/^n?(var)?char$|^(var)?binary$/i.test(type) && length) return `${type}(${length === -1 ? 'max' : length})`;
        if (/^(decimal|numeric)$/i.test(type)) return `${type}(${col.NUMERIC_PRECISION},${col.NUMERIC_SCALE || 0})`;
        if (/^(datetime2|datetimeoffset|time)$/i.test(type) && typeof col.DATETIME_PRECISION === 'number') return `${type}(${col.DATETIME_PRECISION})`;
        return type;
    }

    buildColumnsTable(columns, indexes, foreignKeys) {
        const icon = swIcon('table');
        if (!columns || columns.length === 0) return `${ExplorerDetailsMethods.heading(icon, 'Columns')}<p>No columns found.</p>`;

        const lower = text => String(text).trim().toLowerCase();
        const primary = (indexes || []).find(index => index.is_primary_key);
        const inKey = new Set(primary ? (primary.columnNames || String(primary.columns || '').split(',').map(name => name.replace(/\s+(ASC|DESC)\s*$/i, ''))).map(lower) : []);
        const targets = new Map((foreignKeys || []).map(fk => [lower(fk.column_name), `${fk.referenced_table}.${fk.referenced_column}`]));
        const extraOf = col => {
            if (col.IS_COMPUTED) return col.COMPUTED_DEFINITION ? `computed: ${col.COMPUTED_DEFINITION}` : 'computed';
            if (!col.IS_IDENTITY) return '';
            const seed = [col.IDENTITY_SEED, col.IDENTITY_INCREMENT];
            return seed.every(n => n !== null && n !== undefined) ? `identity(${seed.join(',')})` : 'identity';
        };
        // A column of the table where nothing is written is only space lost.
        const hasDefault = columns.some(col => col.COLUMN_DEFAULT);
        const hasExtra = columns.some(col => extraOf(col));

        const rows = columns.map(col => {
            const name = lower(col.COLUMN_NAME);
            const target = targets.get(name);
            const marks = (inKey.has(name) ? `<span class="col-mark col-pk" title="In the primary key">${swIcon('key')}</span>` : '')
                + (target ? `<span class="col-mark col-fk" title="Refers to ${this.escapeHtml(target)}">${swIcon('fk')}</span>` : '');
            return `<tr>
               <td class="col-name"><strong>${this.escapeHtml(col.COLUMN_NAME)}</strong>${marks}</td>
               <td><code>${this.escapeHtml(ExplorerDetailsMethods.typeOf(col))}</code></td>
               <td class="col-null">${col.IS_NULLABLE === 'YES' ? 'null' : 'not null'}</td>
               ${hasDefault ? `<td><code>${this.escapeHtml(col.COLUMN_DEFAULT || '')}</code></td>` : ''}
               ${hasExtra ? `<td><small>${this.escapeHtml(extraOf(col))}</small></td>` : ''}
               <td class="col-usage" data-column="${this.escapeHtml(col.COLUMN_NAME.toLowerCase())}" data-column-label="${this.escapeHtml(col.COLUMN_NAME)}">…</td>
           </tr>`;
        });
        return `${ExplorerDetailsMethods.heading(icon, 'Columns', columns.length)}<table>
           <tr><th>Name</th><th>Type</th><th>Null</th>${hasDefault ? '<th>Default</th>' : ''}${hasExtra ? '<th>Extra</th>' : ''}<th>Used by</th></tr>
           ${rows.join('')}</table>`;
    }

    // Fill the "Used by" cells once the index-based column lineage arrives.
    // usage: { columnNameLower: [{ object, type, write, confident }] }
    // partial: the objects that use the table, and whose code could not be read to the end.
    onColumnUsageResult(tableName, usage, partial = []) {
        if (tableName !== this._currentDetailsTable) return;
        const shown = (partial || []).slice(0, 5).join(', ') + ((partial || []).length > 5 ? '...' : '');

        this.elements.detailsContent.querySelectorAll('.col-usage').forEach(cell => {
            // usage === null: lookup failed (index unreadable) - unlike an
            // empty object, this is not a confident "no references"
            if (!usage) {
                cell.textContent = '';
                cell.title = 'Column usage unavailable (index could not be read)';
                return;
            }
            const refs = usage[cell.dataset.column] || [];
            if (refs.length === 0) {
                cell.textContent = shown ? '— ?' : '—';
                cell.title = shown
                    ? `No object is seen using this column, but the code of ${partial.length} that use${partial.length > 1 ? '' : 's'} the table could not be read to the end (dynamic SQL, encrypted, or syntax not understood): ${shown}`
                    : 'No indexed object names this column. A SELECT * does not name the columns it reads.';
                return;
            }

            const writes = refs.filter(r => r.write).length;
            const uncertain = refs.filter(r => !r.confident).length;
            const label = `${refs.length} object${refs.length > 1 ? 's' : ''}` +
                (writes ? ` · ${writes} <i class="codicon codicon-edit"></i>` : '') + (uncertain ? ' · ~' : '');

            cell.innerHTML = '';
            const btn = document.createElement('button');
            btn.className = 'col-usage-btn';
            btn.innerHTML = label;
            btn.title = 'Objects referencing this column (pencil = writes, ~ = uncertain matches). Click for the list.';
            const columnLabel = cell.dataset.columnLabel || cell.dataset.column;
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.openColumnUsageModal(columnLabel, refs);
            });
            cell.appendChild(btn);
        });
    }

    // List of referencing objects; click reveals the object in the Explorer.
    // A real modal, not a dropdown: the list can hold 150+ objects and a menu
    // pinned to the viewport can neither scroll nor show them all.
    openColumnUsageModal(columnLabel, refs) {
        if (!this._usageModal) {
            this._usageModal = {
                overlay: document.getElementById('columnUsageModalOverlay'),
                title: document.getElementById('columnUsageModalTitle'),
                filter: document.getElementById('columnUsageFilter'),
                list: document.getElementById('columnUsageList')
            };
            const m = this._usageModal;
            document.getElementById('columnUsageModalCloseBtn').addEventListener('click', () => this.closeColumnUsageModal());
            m.overlay.addEventListener('click', (e) => {
                if (e.target === m.overlay) this.closeColumnUsageModal();
            });
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && m.overlay.classList.contains('visible')) {
                    this.closeColumnUsageModal();
                }
            });
            m.filter.addEventListener('input', () => this._renderColumnUsageList());
            m.copyBtn = document.getElementById('columnUsageCopyBtn');
            m.copyBtn.addEventListener('click', () => this._copyColumnUsageList());
        }

        const m = this._usageModal;
        this._usageRefs = refs;
        m.title.textContent = `Objects using ${columnLabel} (${refs.length})`;
        m.filter.value = '';
        // A filter box on a three-line list is clutter
        m.filter.style.display = refs.length > 8 ? '' : 'none';
        this._renderColumnUsageList();
        m.overlay.classList.add('visible');
        if (refs.length > 8) m.filter.focus();
    }

    _renderColumnUsageList() {
        const m = this._usageModal;
        const needle = m.filter.value.trim().toLowerCase();
        const matching = this._usageRefs.filter(ref => !needle || ref.object.toLowerCase().includes(needle));
        // Kept for the Copy button: it copies what the user sees (filter applied)
        this._usageVisibleRefs = matching;

        m.list.innerHTML = '';
        if (matching.length === 0) {
            m.list.innerHTML = '<p class="placeholder-text">No matching object.</p>';
            return;
        }
        matching.forEach(ref => {
            const item = document.createElement('button');
            item.className = 'column-usage-item';
            item.append(ref.ddl ? `${ref.object} (DDL trigger)` : ref.object);
            if (ref.write) {
                const pencil = document.createElement('i');
                pencil.className = 'codicon codicon-edit';
                item.append(' ', pencil);
            }
            if (ref.via) item.append(` via ${ref.via}`);
            if (!ref.confident) item.append(' (?)');
            const doubt = ref.confident ? '' : ref.via ? ' (the view or the function does not name it: it may be the column of another table)' : ' (ambiguous, unqualified reference)';
            item.title = `${ref.write ? 'Writes to' : 'Reads'} this column${ref.via ? ` through ${ref.via}` : ''}${doubt}. Click to reveal in Explorer.`;
            item.addEventListener('click', () => {
                const obj = (appState.allObjects || []).find(o =>
                    (o.qualified_name || '').toLowerCase() === ref.object.toLowerCase());
                this.closeColumnUsageModal();
                if (obj) this.revealObject(obj);
            });
            m.list.appendChild(item);
        });
    }

    _copyColumnUsageList() {
        const m = this._usageModal;
        const refs = this._usageVisibleRefs || [];
        if (refs.length === 0) return;

        const text = refs.map(ref => ref.object).join('\n');
        const resetLabel = '<i class="codicon codicon-copy"></i> Copy';
        navigator.clipboard.writeText(text).then(
            () => {
                m.copyBtn.innerHTML = `<i class="codicon codicon-check"></i> ${refs.length} copied`;
                setTimeout(() => { m.copyBtn.innerHTML = resetLabel; }, 1500);
            },
            () => {
                m.copyBtn.innerHTML = '<i class="codicon codicon-close"></i> Copy failed';
                setTimeout(() => { m.copyBtn.innerHTML = resetLabel; }, 1500);
            }
        );
    }

    closeColumnUsageModal() {
        if (this._usageModal) this._usageModal.overlay.classList.remove('visible');
    }

    buildIndexesTable(indexes) {
        let html = ExplorerDetailsMethods.heading(swIcon('index'), 'Indexes', (indexes || []).length);

        if (indexes && indexes.length > 0) {
            const hasDetails = indexes.some(idx => idx.has_filter || idx.fill_factor);
            html += `<table><tr><th>Name</th><th>Columns</th><th>Type</th>${hasDetails ? '<th>Details</th>' : ''}</tr>`;

            indexes.forEach(idx => {
                let badges = '';

                if (idx.is_primary_key === true || idx.is_primary_key === 1) {
                    badges += `<span class="index-badge index-primary">${swIcon('key')} Primary Key</span>`;
                }

                // A primary key and a unique constraint are unique: said once.
                if ((idx.is_unique === true || idx.is_unique === 1) && !idx.is_primary_key && !idx.is_unique_constraint) {
                    badges += '<span class="index-badge index-unique">Unique</span>';
                }

                if (idx.is_unique_constraint === true || idx.is_unique_constraint === 1) {
                    badges += '<span class="index-badge index-unique">Unique Constraint</span>';
                }

                if (idx.type_desc) {
                    const typeDesc = idx.type_desc.toLowerCase();
                    if (typeDesc.includes('clustered') && !typeDesc.includes('nonclustered')) {
                        badges += '<span class="index-badge index-clustered">Clustered</span>';
                    } else if (typeDesc.includes('nonclustered')) {
                        badges += '<span class="index-badge index-normal">NonClustered</span>';
                    }
                }

                if (!badges) {
                    badges = '<span class="index-badge index-normal">Index</span>';
                }

                const details = [];
                if (idx.fill_factor && idx.fill_factor !== 0) {
                    details.push(`Fill Factor: ${idx.fill_factor}%`);
                }
                if (idx.has_filter) {
                    details.push(`Filtered: ${this.escapeHtml(idx.filter_definition || 'Yes')}`);
                }

                html += `<tr>
                  <td><strong>${this.escapeHtml(idx.index_name)}</strong></td>
                  <td><code>${this.escapeHtml(idx.columns)}</code>${idx.included_columns ? `<br><small>INCLUDE <code>${this.escapeHtml(idx.included_columns)}</code></small>` : ''}</td>
                  <td>${badges}</td>
                  ${hasDetails ? `<td><small>${details.join('<br>')}</small></td>` : ''}
              </tr>`;
            });

            html += '</table>';
        } else {
            html += '<p class="details-none">None.</p>';
        }

        return html;
    }

    buildForeignKeysTable(foreignKeys) {
        let html = ExplorerDetailsMethods.heading(swIcon('fk'), 'Foreign keys', new Set((foreignKeys || []).map(fk => fk.fk_name)).size);

        if (foreignKeys && foreignKeys.length > 0) {
            const hasActions = foreignKeys.some(fk => [fk.delete_referential_action_desc, fk.update_referential_action_desc].some(action => action && action !== 'NO_ACTION'));
            html += `<table><tr><th>Column</th><th>Refers to</th><th>Name</th>${hasActions ? '<th>Actions</th>' : ''}</tr>`;

            foreignKeys.forEach(fk => {
                const actions = [];
                if (fk.delete_referential_action_desc && fk.delete_referential_action_desc !== 'NO_ACTION') {
                    actions.push(`ON DELETE ${fk.delete_referential_action_desc}`);
                }
                if (fk.update_referential_action_desc && fk.update_referential_action_desc !== 'NO_ACTION') {
                    actions.push(`ON UPDATE ${fk.update_referential_action_desc}`);
                }

                html += `<tr>
                  <td><strong>${this.escapeHtml(fk.column_name)}</strong></td>
                  <td>${this._objectLink(this._detailsDatabase(), fk.referenced_table)} <span class="col-null">${this.escapeHtml(fk.referenced_column)}</span></td>
                  <td>${this.escapeHtml(fk.fk_name)}</td>
                  ${hasActions ? `<td><small>${actions.join('<br>')}</small></td>` : ''}
              </tr>`;
            });

            html += '</table>';
        } else {
            html += '<p class="details-none">None.</p>';
        }

        return html;
    }

    buildDependenciesSection(dependencies) {
        if (!dependencies) {
            return '<h3><i class="codicon codicon-type-hierarchy"></i> Dependencies</h3><p>No dependency information available.</p>';
        }

        let html = dependencies.unreadable
            ? '<p class="details-unreadable"><i class="codicon codicon-lock"></i> The code of this object cannot be read: it is encrypted, or this account may not see it. The references come from the server, which does not see dynamic SQL and does not say what a TRUNCATE does.</p>' : '';
        html += ExplorerDetailsMethods.heading('<i class="codicon codicon-type-hierarchy-sub"></i>', 'Depends on', (dependencies.dependsOn || []).length);
        if (dependencies.dependsOn && dependencies.dependsOn.length > 0) {
            html += '<table><tr><th>Object</th><th>Type</th><th>Operations</th></tr>';
            dependencies.dependsOn.forEach(dep => {
                const operations = dep.operations ? dep.operations.join(', ') : (dep.dependency_type || 'Unknown');
                html += `<tr>
              <td>${this.renderDependencyName(dep)}${dep.via_synonym ? ` <small>(synonym ${this.escapeHtml(dep.via_synonym)})</small>` : ''}${dep.via_queue ? ` <small>(queue ${this.escapeHtml(dep.via_queue)})</small>` : ''}</td>
              <td>${this.escapeHtml(dep.referenced_object_type)}</td>
              <td><small>${this.escapeHtml(operations)}</small></td>
          </tr>`;
            });
            html += '</table>';
        } else {
            html += `<p class="details-none">None.</p>${this.indexMissingHtml()}`;
        }

        html += ExplorerDetailsMethods.heading('<i class="codicon codicon-type-hierarchy-super"></i>', 'Referenced by', (dependencies.referencedBy || []).length);
        if (dependencies.referencedBy && dependencies.referencedBy.length > 0) {
            html += '<table><tr><th>Object</th><th>Type</th><th>Operations</th></tr>';
            dependencies.referencedBy.forEach(ref => {
                const operations = ref.operations ? ref.operations.join(', ') : (ref.dependency_type || 'Unknown');
                html += `<tr>
              <td>${ref.ddl ? `<span title="A trigger of the database itself (ON DATABASE): it belongs to no table">${this.escapeHtml(ref.referencing_object)}</span>` : this._objectLink(this._detailsDatabase(), ref.referencing_object)}${ref.via_synonym ? ` <small>(synonym ${this.escapeHtml(ref.via_synonym)})</small>` : ''}${ref.via_queue ? ` <small>(queue ${this.escapeHtml(ref.via_queue)})</small>` : ''}${ref.via_default ? ` <small>(default ${this.escapeHtml(ref.via_default)})</small>` : ''}</td>
              <td>${this.escapeHtml(ref.referencing_object_type)}</td>
              <td><small>${this.escapeHtml(operations)}</small></td>
          </tr>`;
            });
            html += '</table>';
        } else {
            html += dependencies.notIndexed ? '<p class="details-none">Not known without the index.</p>' : '<p class="details-none">None.</p>';
        }

        // The references of THIS object the server could not bind. It is
        // said here, for this object only: what the other objects of the
        // database are concerned about is a matter of the database, and it
        // belongs to the Index window - repeated in the details of every
        // object, it says nothing about the one being read.
        const own = dependencies.unresolvedReferences || [];
        if (own.length > 0) {
            const names = own.map(ref => {
                const where = ref.local
                    ? (ref.name.includes('.')
                        ? 'it is not in this database'
                        : 'the server did not say which schema it is in')
                    : `it is in the ${ref.database || 'other'} database`;
                return `<li>${this.escapeHtml(ref.name)} <small>(${this.escapeHtml(where)})</small></li>`;
            });
            html += '<h4>References the server could not bind:</h4>'
                + '<p>The module keeps a reference it could not resolve. It does not mean the object is missing: a module compiled before the object existed keeps it too.</p>'
                + `<ul>${names.join('')}</ul>`;
        }

        // The references of this object are not known at all: the module is
        // encrypted, or the database it reads cannot be read. What is listed
        // above then comes from its code.
        if (dependencies.dependenciesIncomplete) {
            const how = dependencies.dependenciesApproximate
                ? 'The server could not resolve the references of this object: the tables it uses were read from its code, and they may be incomplete.'
                : 'The server could not resolve the references of this object at all (an encrypted module, or a database that cannot be read).';
            html += `<p class="placeholder-text">${how}</p>`;
        }

        return html;
    }

    // A dependency living in another database is a link: clicking it opens
    // that database in the Explorer and selects the object - the same path as
    // the Ctrl+Click "go to definition" on a cross-database reference.
    renderDependencyName(dep) {
        if (dep && dep.is_external && dep.external_database) {
            const schema = dep.schema_name || 'dbo';
            const label = `${dep.external_database}.${schema}.${dep.object_name}`;
            return `<button class="dep-link" data-db="${this.escapeHtml(dep.external_database)}" data-schema="${this.escapeHtml(schema)}" data-name="${this.escapeHtml(dep.object_name)}" title="Open ${this.escapeHtml(label)} in ${this.escapeHtml(dep.external_database)}">${this.escapeHtml(dep.referenced_object)}</button>`;
        }
        return dep && dep.referenced_object ? this._objectLink(this._detailsDatabase(), dep.referenced_object) : '';
    }
}
