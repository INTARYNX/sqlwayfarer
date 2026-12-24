// The Compare tab: the database the queries run on against a reference (a
// snapshot of it, or another database), what changed, and the re-entrant
// script of the changes that are picked. Nothing is ever run from here: the
// script goes to the editor, to be read first.

const COMPARE_GROUPS = [
    { kind: 'schema', label: 'Schemas' },
    { kind: 'table', label: 'Tables' },
    { kind: 'view', label: 'Views' },
    { kind: 'function', label: 'Functions' },
    { kind: 'procedure', label: 'Procedures' },
    { kind: 'trigger', label: 'Triggers' },
    { kind: 'sequence', label: 'Sequences' },
    { kind: 'synonym', label: 'Synonyms' },
    { kind: 'userType', label: 'User-defined types' }
];
const COMPARE_CODE_KINDS = ['view', 'function', 'procedure', 'trigger'];
const COMPARE_RISKS = ['safe', 'caution', 'destructive', 'manual'];
const COMPARE_STATUS = {
    added: { icon: 'diff-added', title: 'Added since the reference' },
    removed: { icon: 'diff-removed', title: 'Removed since the reference' },
    modified: { icon: 'diff-modified', title: 'Modified since the reference' }
};
const COMPARE_RISK_TITLE = {
    caution: 'Can fail on the data that is there, or loses something that is not data (an index, a permission, code)',
    destructive: 'Loses data (a table, a column, or a type that rounds or cuts the values): left out of the script unless destructive changes are included',
    manual: 'Cannot be done in place: left out of the script'
};

class CompareManager {
    constructor() {
        this.el = {
            source: document.getElementById('compareDatabase'),
            sourceField: document.getElementById('compareSourceField'),
            reference: document.getElementById('compareReference'),
            run: document.getElementById('compareRunBtn'),
            snapshot: document.getElementById('compareSnapshotBtn'),
            dropSnapshot: document.getElementById('compareDropSnapshotBtn'),
            note: document.getElementById('compareNote'),
            empty: document.getElementById('compareEmpty'),
            result: document.getElementById('compareResult'),
            summary: document.getElementById('compareSummary'),
            filter: document.getElementById('compareFilter'),
            statusFilter: document.getElementById('compareStatusFilter'),
            shownOnly: document.getElementById('compareShownOnly'),
            list: document.getElementById('compareList'),
            detail: document.getElementById('compareDetail'),
            footer: document.getElementById('compareFooter'),
            destructive: document.getElementById('compareDestructive'),
            target: document.getElementById('compareTarget'),
            selected: document.getElementById('compareSelected'),
            script: document.getElementById('compareScriptBtn'),
            exportZip: document.getElementById('compareExportBtn'),
            apply: document.getElementById('compareApplyBtn'),
            overlay: document.getElementById('compareApplyOverlay'),
            applyConnection: document.getElementById('compareApplyConnection'),
            applyDatabase: document.getElementById('compareApplyDatabase'),
            applyStatus: document.getElementById('compareApplyStatus'),
            applyProgress: document.getElementById('compareApplyProgress'),
            applyBar: document.getElementById('compareApplyBar'),
            applyProgressText: document.getElementById('compareApplyProgressText'),
            applyResult: document.getElementById('compareApplyResult'),
            applyStop: document.getElementById('compareApplyStopBtn'),
            applyRun: document.getElementById('compareApplyRunBtn'),
            applyClose: document.getElementById('compareApplyCloseBtn')
        };
        this.applying = false;
        this.targetReady = false;
        this.mode = 'ref';
        this.modeToolbars = {
            ref: document.getElementById('compareRefToolbar'),
            recent: document.getElementById('compareRecentToolbar'),
            data: document.getElementById('compareDataToolbar'),
            dacpac: document.getElementById('compareDacpacToolbar')
        };
        this.modeRef = document.getElementById('compareModeRef');
        this.modeRecent = document.getElementById('compareModeRecent');
        this.modeData = document.getElementById('compareModeData');
        this.modeDacpac = document.getElementById('compareModeDacpac');
        this.refView = document.getElementById('compareRefView');
        this.recentView = document.getElementById('compareRecentView');
        this.dataView = document.getElementById('compareDataView');
        this.dacpacView = document.getElementById('compareDacpacView');
        this.modeRef.addEventListener('click', () => this.setMode('ref'));
        this.modeRecent.addEventListener('click', () => this.setMode('recent'));
        this.modeData.addEventListener('click', () => this.setMode('data'));
        this.modeDacpac.addEventListener('click', () => this.setMode('dacpac'));
        this.database = null;     // the database the sources were listed for
        this.sourceFixed = false; // the Compare tab has a database of its own
        this.loaded = null;       // the database the sources were last asked for
        this.sources = null;
        this.result = null;       // { database, reference, diff, ... }
        this.selected = new Set();
        this.active = null;       // the id of the change shown on the right
        this.filter = '';
        this.statuses = new Set(); // the statuses that are listed; none: all of them
        this.kinds = new Set();    // the kinds that are listed; none: all of them
        this.view = 'changes';    // what the right side shows: the changes, the code before, or after
        this.running = false;
        // The comparison that is running, and the database and the reference
        // it is about: an answer that comes back late - the user changed the
        // selection meanwhile - is not shown (see onFailed).
        this._compareRequest = null;
        this.chosen = new Map();  // database -> the reference picked last

        this.el.source.addEventListener('change', () => this.onSourceChanged());
        this.el.reference.addEventListener('change', () => {
            this.chosen.set(this.database, this.el.reference.value);
            this.el.reference.title = this.el.reference.selectedOptions[0] ? this.el.reference.selectedOptions[0].textContent : '';
            // The result that is shown is the one of the reference that was
            // picked before: it says nothing about the one that is picked now.
            this.result = null;
            this.renderResult();
            this.updateButtons();
        });
        this.el.run.addEventListener('click', () => this.compare());
        this.el.snapshot.addEventListener('click', () => vscode.postMessage({ command: 'takeSnapshot', database: this.database }));
        this.el.dropSnapshot.addEventListener('click', () => vscode.postMessage({ command: 'dropSnapshot', database: this.database, name: this.el.reference.value }));
        this.el.filter.addEventListener('input', () => { this.filter = this.el.filter.value.trim().toLowerCase(); this.renderList(); });
        // The tags add up: a click turns one on or off, and none on lists everything.
        this.el.statusFilter.addEventListener('click', (e) => {
            const chip = e.target.closest('.compare-chip');
            if (!chip) return;
            const set = chip.dataset.status ? this.statuses : this.kinds;
            const value = chip.dataset.status || chip.dataset.kind;
            if (set.has(value)) set.delete(value); else set.add(value);
            this.renderStatusFilter();
            this.renderList();
        });
        this.el.shownOnly.addEventListener('change', () => this.renderFooter());
        // The box of a group picks or drops all its changes that are shown.
        this.el.list.addEventListener('click', (e) => {
            const box = e.target.closest('.compare-group input[type="checkbox"]');
            if (!box) return;
            for (const id of box.closest('.compare-group').dataset.ids.split('\n')) {
                if (box.checked) this.selected.add(id); else this.selected.delete(id);
            }
            this.syncBoxes();
            this.renderFooter();
        });
        this.el.detail.addEventListener('click', (e) => {
            const tab = e.target.closest('[data-view]');
            if (!tab || tab.disabled) return;
            this.view = tab.dataset.view;
            this.renderDetail();
        });
        this.el.destructive.addEventListener('change', () => this.renderFooter());
        this.el.script.addEventListener('click', () => this.buildScript());
        this.el.exportZip.addEventListener('click', () => vscode.postMessage({ command: 'exportCompareZip', ...this.choice() }));
        this.el.list.addEventListener('click', (e) => {
            const row = e.target.closest('.compare-row');
            if (!row) return;
            if (e.target.closest('input[type="checkbox"]')) {
                if (e.target.checked) this.selected.add(row.dataset.id); else this.selected.delete(row.dataset.id);
                this.syncBoxes();
                this.renderFooter();
                return;
            }
            this.show(row.dataset.id);
        });
        this.el.list.addEventListener('keydown', (e) => this.onListKey(e));

        this.el.apply.addEventListener('click', () => this.openApply());
        this.el.applyClose.addEventListener('click', () => this.closeApply());
        this.el.overlay.addEventListener('click', (e) => { if (e.target === this.el.overlay) this.closeApply(); });
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && this.el.overlay.classList.contains('visible')) this.closeApply(); });
        this.el.applyConnection.addEventListener('change', () => this.requestTargetDatabases());
        this.el.applyDatabase.addEventListener('change', () => this.requestTargetStatus());
        this.el.applyRun.addEventListener('click', () => this.runApply());
        this.el.applyStop.addEventListener('click', () => vscode.postMessage({ command: 'cancelApplyCompare' }));
    }

    // The tab shows one of three views: the comparison with a reference, what was
    // modified lately, or the data (rows) of chosen tables compared with a reference.
    setMode(mode) {
        this.mode = mode;
        this.modeRef.classList.toggle('active', mode === 'ref');
        this.modeRef.setAttribute('aria-selected', String(mode === 'ref'));
        this.modeRecent.classList.toggle('active', mode === 'recent');
        this.modeRecent.setAttribute('aria-selected', String(mode === 'recent'));
        this.modeData.classList.toggle('active', mode === 'data');
        this.modeData.setAttribute('aria-selected', String(mode === 'data'));
        this.modeDacpac.classList.toggle('active', mode === 'dacpac');
        this.modeDacpac.setAttribute('aria-selected', String(mode === 'dacpac'));
        this.refView.hidden = mode !== 'ref';
        this.recentView.hidden = mode !== 'recent';
        this.dataView.hidden = mode !== 'data';
        this.dacpacView.hidden = mode !== 'dacpac';
        this.moveSourceField(mode);
        if (mode === 'recent' && window.recentChanges) window.recentChanges.onActivated(this.database);
        if (mode === 'data' && window.dataCompareManager) window.dataCompareManager.onActivated(this.database);
        if (mode === 'dacpac' && window.dacpacManager) window.dacpacManager.onActivated(this.database);
    }

    // The database selector belongs to the mode that is showing: it is moved
    // into its toolbar, so there is only one of them.
    moveSourceField(mode) {
        const toolbar = this.modeToolbars[mode];
        const field = this.el.sourceField;
        if (!toolbar || !field || field.parentElement === toolbar) return;
        toolbar.insertBefore(field, toolbar.firstChild);
    }

    // === Pure helpers (also used by the tests) ==============================

    static idOf(change) { return `${change.kind}:${change.name}`; }

    static worstRisk(ops) {
        return ops.reduce((worst, op) => (COMPARE_RISKS.indexOf(op.risk) > COMPARE_RISKS.indexOf(worst) ? op.risk : worst), 'safe');
    }

    // The changes by kind, those that match the filter, and a count per group.
    // statuses and kinds: one, or several (an array or a Set); none means all.
    static group(changes, filter, statuses, kinds) {
        const wanted = value => new Set([].concat(value instanceof Set ? [...value] : (value || [])));
        const byStatus = wanted(statuses);
        const byKind = wanted(kinds);
        return COMPARE_GROUPS
            .filter(group => byKind.size === 0 || byKind.has(group.kind))
            .map(group => ({ ...group, changes: changes.filter(c => c.kind === group.kind && (byStatus.size === 0 || byStatus.has(c.status)) && (!filter || c.name.toLowerCase().includes(filter))) }))
            .filter(group => group.changes.length > 0);
    }

    static columns(list) { return list.map(c => `${c.name}${c.desc ? ' DESC' : ''}`).join(', '); }

    static describeColumn(c) {
        if (c.computed) return `${c.name} AS ${c.computed.definition}${c.computed.persisted ? ' PERSISTED' : ''}`;
        let text = `${c.name} ${c.type}`;
        if (c.collation) text += ` COLLATE ${c.collation}`;
        if (c.identity) text += ` IDENTITY(${c.identity.seed},${c.identity.increment})`;
        text += c.nullable ? ' NULL' : ' NOT NULL';
        if (c.default) text += ` DEFAULT ${c.default.definition}`;
        return text;
    }

    static describeKey(key) { return `(${CompareManager.columns(key.columns)})${key.clustered ? ' clustered' : ''}`; }

    static describeIndex(ix) {
        return `${ix.unique ? 'unique ' : ''}${ix.name} (${CompareManager.columns(ix.columns)})${ix.included.length ? ` INCLUDE (${ix.included.join(', ')})` : ''}${ix.filter ? ` WHERE ${ix.filter}` : ''}${ix.disabled ? ' (disabled)' : ''}`;
    }

    static describeSequence(seq) {
        const parts = [`${seq.type}`, `start ${seq.start}`, `increment ${seq.increment}`];
        if (seq.min != null) parts.push(`min ${seq.min}`);
        if (seq.max != null) parts.push(`max ${seq.max}`);
        if (seq.cycling) parts.push('cycle');
        if (seq.cached) parts.push(seq.cacheSize != null ? `cache ${seq.cacheSize}` : 'cache');
        return parts.join(', ');
    }

    static describeUserType(type) {
        if (type.kind === 'table') {
            return `table (${(type.columns || []).map(c => `${c.name} ${c.type}${c.nullable ? ' NULL' : ' NOT NULL'}`).join(', ')})`;
        }
        return `${type.type} ${type.nullable ? 'NULL' : 'NOT NULL'}`;
    }

    static describeForeignKey(fk) {
        const action = a => String(a).replace(/_/g, ' ');
        return `${fk.systemNamed ? '' : `${fk.name} `}(${fk.columns.join(', ')}) → ${fk.refSchema}.${fk.refTable} (${fk.refColumns.join(', ')})${fk.onDelete !== 'NO_ACTION' ? ` ON DELETE ${action(fk.onDelete)}` : ''}${fk.onUpdate !== 'NO_ACTION' ? ` ON UPDATE ${action(fk.onUpdate)}` : ''}`;
    }

    // One operation of a table change, as a line: + added, − removed, ~ changed.
    static describeOp(op) {
        const d = CompareManager;
        switch (op.op) {
            case 'addColumn': return { sign: '+', text: `column ${d.describeColumn(op.column)}`, note: op.needsDefault ? 'NOT NULL with no default: fails if the table has rows' : '' };
            case 'dropColumn': return { sign: '−', text: `column ${op.column.name}`, note: '' };
            case 'alterColumn': {
                const parts = op.changes.map(what => {
                    if (what === 'type') return `${op.from.type} → ${op.to.type}`;
                    if (what === 'nullable') return `${op.from.nullable ? 'NULL' : 'NOT NULL'} → ${op.to.nullable ? 'NULL' : 'NOT NULL'}`;
                    if (what === 'collation') return `collation ${op.from.collation || '(database)'} → ${op.to.collation || '(database)'}`;
                    if (what === 'identity') return `identity ${op.from.identity ? `(${op.from.identity.seed},${op.from.identity.increment})` : 'none'} → ${op.to.identity ? `(${op.to.identity.seed},${op.to.identity.increment})` : 'none'}`;
                    return 'computed expression';
                });
                return { sign: '~', text: `column ${op.name}: ${parts.join(', ')}`, note: '' };
            }
            case 'addDefault': return { sign: '+', text: `default on ${op.column}: ${op.default.definition}`, note: '' };
            case 'dropDefault': return { sign: '−', text: `default on ${op.column}`, note: '' };
            case 'alterDefault': return { sign: '~', text: `default on ${op.column}: ${op.from.definition} → ${op.to.definition}`, note: '' };
            case 'addPrimaryKey': return { sign: '+', text: `primary key ${d.describeKey(op.primaryKey)}`, note: '' };
            case 'dropPrimaryKey': return { sign: '−', text: `primary key ${d.describeKey(op.primaryKey)}`, note: '' };
            case 'alterPrimaryKey': return { sign: '~', text: `primary key ${d.describeKey(op.from)} → ${d.describeKey(op.to)}`, note: '' };
            case 'addUnique': return { sign: '+', text: `unique ${op.unique.systemNamed ? '' : `${op.unique.name} `}${d.describeKey(op.unique)}`, note: '' };
            case 'dropUnique': return { sign: '−', text: `unique ${op.unique.systemNamed ? '' : `${op.unique.name} `}${d.describeKey(op.unique)}`, note: '' };
            case 'alterUnique': return { sign: '~', text: `unique ${op.to.name} ${d.describeKey(op.from)} → ${d.describeKey(op.to)}`, note: '' };
            case 'addIndex': return { sign: '+', text: `index ${d.describeIndex(op.index)}`, note: '' };
            case 'dropIndex': return { sign: '−', text: `index ${d.describeIndex(op.index)}`, note: '' };
            case 'alterIndex': return { sign: '~', text: `index ${d.describeIndex(op.from)} → ${d.describeIndex(op.to)}`, note: '' };
            case 'addForeignKey': return { sign: '+', text: `foreign key ${d.describeForeignKey(op.foreignKey)}`, note: '' };
            case 'dropForeignKey': return { sign: '−', text: `foreign key ${d.describeForeignKey(op.foreignKey)}`, note: '' };
            case 'alterForeignKey': return { sign: '~', text: `foreign key ${d.describeForeignKey(op.from)} → ${d.describeForeignKey(op.to)}`, note: '' };
            case 'addCheck': return { sign: '+', text: `check ${op.check.systemNamed ? '' : `${op.check.name} `}${op.check.definition}`, note: '' };
            case 'dropCheck': return { sign: '−', text: `check ${op.check.systemNamed ? '' : `${op.check.name} `}${op.check.definition}`, note: '' };
            case 'alterCheck': return { sign: '~', text: `check ${op.to.name}: ${op.from.definition} → ${op.to.definition}`, note: '' };
            case 'createSynonym': return { sign: '+', text: `synonym for ${op.synonym.baseObject}`, note: '' };
            case 'dropSynonym': return { sign: '−', text: `synonym for ${op.synonym.baseObject}`, note: '' };
            case 'alterSynonym': return { sign: '~', text: `synonym: ${op.from.baseObject} → ${op.to.baseObject}`, note: '' };
            case 'createSequence': return { sign: '+', text: `sequence ${d.describeSequence(op.sequence)}`, note: '' };
            case 'dropSequence': return { sign: '−', text: `sequence ${d.describeSequence(op.sequence)}`, note: '' };
            case 'alterSequence': return { sign: '~', text: `sequence ${d.describeSequence(op.from)} → ${d.describeSequence(op.to)}`, note: '' };
            case 'createUserType': return { sign: '+', text: `type ${d.describeUserType(op.userType)}`, note: '' };
            case 'dropUserType': return { sign: '−', text: `type ${d.describeUserType(op.userType)}`, note: '' };
            case 'alterUserType': return { sign: '~', text: `type ${d.describeUserType(op.from)} → ${d.describeUserType(op.to)}`, note: '' };
            case 'createSchema': return { sign: '+', text: 'schema', note: '' };
            case 'dropSchema': return { sign: '−', text: 'schema', note: '' };
            case 'createTable': return { sign: '+', text: 'table', note: '' };
            case 'dropTable': return { sign: '−', text: 'table', note: '' };
            case 'createModule': return { sign: '+', text: 'definition', note: '' };
            case 'dropModule': return { sign: '−', text: 'definition', note: '' };
            case 'recreate': return { sign: '~', text: op.what.includes('kind') ? 'scalar or table-valued: dropped and created again' : 'moved to another table: dropped and created again', note: '' };
            case 'alter': return { sign: '~', text: op.what.map(w => (w === 'definition' ? 'definition' : w === 'options' ? 'SET options' : w === 'disabled' ? 'enabled or disabled' : w === 'kind' ? 'scalar or table-valued' : w)).join(', '), note: '' };
            default: return { sign: '~', text: op.op, note: '' };
        }
    }

    // The lines that show a whole table (one that is added or removed).
    static describeTable(table) {
        const d = CompareManager;
        const lines = table.columns.map(c => `column ${d.describeColumn(c)}`);
        if (table.primaryKey) lines.push(`primary key ${d.describeKey(table.primaryKey)}`);
        table.uniques.forEach(u => lines.push(`unique ${u.systemNamed ? '' : `${u.name} `}${d.describeKey(u)}`));
        table.indexes.forEach(ix => lines.push(`index ${d.describeIndex(ix)}`));
        table.foreignKeys.forEach(fk => lines.push(`foreign key ${d.describeForeignKey(fk)}`));
        table.checks.forEach(ck => lines.push(`check ${ck.systemNamed ? '' : `${ck.name} `}${ck.definition}`));
        return lines;
    }

    static notComparedText(counts) {
        const labels = { synonyms: 'synonym', sequences: 'sequence', userTypes: 'user type', clrObjects: 'CLR object', ddlTriggers: 'DDL trigger', otherIndexes: 'columnstore/XML/hash index', partitionedTables: 'partitioned table', temporalTables: 'temporal table', memoryOptimizedTables: 'memory-optimized table', fileTables: 'file table', graphTables: 'graph table', maskedColumns: 'column mask', permissions: 'permission', descriptions: 'description', userStatistics: 'user-created statistic', boundDefaults: 'bound default or rule', numberedProcedures: 'numbered procedure', securityPolicies: 'security policy' };
        return Object.entries(counts || {}).map(([kind, n]) => `${n} ${n > 1 ? (labels[kind] || kind).replace(/y$/, 'ie').replace(/x$/, 'xe') + 's' : labels[kind] || kind}`).join(', ');
    }

    // === Sources and the comparison =========================================

    onActivated() {
        // The first time, the tab starts on the database of the toolbar; after
        // that it keeps the one it was given, whatever the toolbar does.
        if (!this.sourceFixed) {
            const current = appState.currentDatabase || '';
            if (current) {
                this.database = current;
                this.sourceFixed = true;
            }
        }
        this.renderSourceSelect();
        if (this.database !== this.loaded) {
            this.loaded = this.database;
            this.result = null;
            this.sources = null;
            this.renderResult();
            this.renderSources();
            this.setNote('');
            // The snapshots of the other database are not periods of this one.
            if (window.recentChanges) window.recentChanges.setSnapshots([]);
            if (window.dataCompareManager) window.dataCompareManager.setSources(null);
        }
        vscode.postMessage({ command: 'getCompareSources', database: this.database || null });
        if (this.mode === 'recent' && window.recentChanges) window.recentChanges.onActivated(this.database);
        if (this.mode === 'data' && window.dataCompareManager) window.dataCompareManager.onActivated(this.database);
        if (this.mode === 'dacpac' && window.dacpacManager) window.dacpacManager.onActivated(this.database);
    }

    // The database of the Compare tab was changed in its own selector: the
    // reference, the result and the tables listed are all for the other one.
    onSourceChanged() {
        const database = this.el.source.value;
        if (!database || database === this.database) return;
        this.database = database;
        this.sourceFixed = true;
        this.loaded = null;
        this.result = null;
        this.sources = null;
        this.renderResult();
        this.renderSources();
        this.setNote('');
        if (window.recentChanges) window.recentChanges.setSnapshots([]);
        if (window.dataCompareManager) window.dataCompareManager.setSources(null);
        vscode.postMessage({ command: 'getCompareSources', database });
        if (this.mode === 'recent' && window.recentChanges) window.recentChanges.onActivated(database);
        if (this.mode === 'data' && window.dataCompareManager) window.dataCompareManager.onActivated(database);
        if (this.mode === 'dacpac' && window.dacpacManager) window.dacpacManager.onActivated(database);
    }

    // From the menu of the instance tree: a database, in one of the views.
    openOn(database, mode) {
        window.tabManager.switchTab('compare');
        this.el.source.value = database;
        this.onSourceChanged();
        this.setMode(mode);
    }

    // The databases of the connection: the one to compare is picked here.
    renderSourceSelect() {
        const select = this.el.source;
        const kept = this.database;
        select.textContent = '';
        const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; select.appendChild(o); };
        add('', 'Select a database...');
        for (const name of appState.databases || []) add(name, name);
        if ([...select.options].some(o => o.value === kept)) select.value = kept;
        select.title = kept
            ? kept + ' is compared with the reference. The database of the toolbar is not used here.'
            : 'Pick the database to compare with the reference.';
    }

    // The list of databases changed (a new connection): the selector is rebuilt.
    onDatabasesLoaded() {
        this.renderSourceSelect();
    }

    // The database of the toolbar changed: the Compare tab has its own, so
    // nothing moves here - only a tab that has none yet follows it.
    onDatabaseChanged() {
        if (appState.activeTab !== 'compare' || this.applying) return;
        if (this.sourceFixed) return;
        this.onActivated();
    }

    // A new connection: what was listed belongs to the previous one.
    reset() {
        this.database = null;
        this.sourceFixed = false;
        this.loaded = null;
        this.sources = null;
        this.result = null;
        this.chosen = new Map();
        this.renderSourceSelect();
        this.renderSources();
        this.renderResult();
        this.setNote('');
        if (window.recentChanges) window.recentChanges.setSnapshots([]);
        if (window.dataCompareManager) window.dataCompareManager.setSources(null);
    }

    onSources(message) {
        if (message.database !== this.database) return;
        this.sources = message;
        this.renderSources();
        if (window.recentChanges) window.recentChanges.setSnapshots(message.snapshots);
        if (window.dataCompareManager) window.dataCompareManager.setSources(message);
    }

    renderSources() {
        const select = this.el.reference;
        const kept = this.chosen.get(this.database) || select.value;
        select.textContent = '';
        const sources = this.sources;
        if (sources) {
            const add = (parent, value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; parent.appendChild(o); };
            if (sources.snapshots.length > 0) {
                const group = document.createElement('optgroup');
                group.label = `Snapshots of ${sources.database}`;
                sources.snapshots.forEach(s => add(group, s.name, `${s.name}  (${new Date(s.createDate).toLocaleString()})`));
                select.appendChild(group);
            }
            if (sources.databases.length > 0) {
                const group = document.createElement('optgroup');
                group.label = 'Other databases';
                sources.databases.forEach(name => add(group, name, name));
                select.appendChild(group);
            }
            const values = [...select.querySelectorAll('option')].map(o => o.value);
            if (values.includes(kept)) select.value = kept;
            else if (sources.snapshots.length > 0) select.value = sources.snapshots[0].name;
        }
        // The whole name, when the field is too narrow to show it.
        select.title = select.selectedOptions[0] ? select.selectedOptions[0].textContent : '';
        if (!select.firstChild) {
            const o = document.createElement('option');
            o.value = '';
            o.textContent = this.database ? 'No snapshot yet: take one' : 'Select a database first';
            select.appendChild(o);
        }
        this.updateButtons();
    }

    isSnapshot(name) {
        return !!(this.sources && this.sources.snapshots.some(s => s.name === name));
    }

    updateButtons() {
        const reference = this.el.reference.value;
        const support = this.sources && this.sources.support;
        this.el.run.disabled = !reference || this.running;
        this.el.snapshot.disabled = !support || !support.supported || this.running;
        this.el.snapshot.title = support && !support.supported ? support.reason : `Take a snapshot of ${this.database || 'the database'} now, to compare with it later`;
        this.el.dropSnapshot.hidden = !this.isSnapshot(reference);
        this.el.dropSnapshot.disabled = this.running;
    }

    setNote(text, kind = '') {
        this.el.note.textContent = text;
        this.el.note.className = `compare-note${kind ? ` ${kind}` : ''}`;
    }

    compare() {
        const reference = this.el.reference.value;
        if (!reference || !this.database) return;
        this.running = true;
        // What the comparison is about: the answers that come back are
        // checked against it (see onFailed).
        this._compareRequest = { database: this.database, reference };
        this.updateButtons();
        this.setNote(`Reading ${reference} and ${this.database}…`);
        vscode.postMessage({ command: 'runCompare', database: this.database, reference });
    }

    onFailed(message) {
        // A failure of another database is not shown: the user changed the
        // selection while the comparison ran. The failure carries no database
        // of its own, so the request it answers is what is checked.
        const stale = !this._isCurrentRequest();
        this._compareRequest = null;
        if (stale) {
            this.running = false;
            this.updateButtons();
            return;
        }
        this.running = false;
        this.updateButtons();
        this.setNote(message.message, 'error');
        // A failure while the apply dialog is open belongs to it too.
        if (this.el.overlay.classList.contains('visible')) {
            this.applying = false;
            this.el.applyProgress.hidden = true;
            this.setApplyStatus(message.message, 'error');
            this.updateApplyButtons();
        }
    }

    // Is the comparison that is running the one on screen? It is about the
    // database and the reference that were picked when it was asked for:
    // when they are not the ones on screen any more, its answer - the
    // failure, the progress - says nothing about what is shown.
    _isCurrentRequest() {
        const request = this._compareRequest;
        if (!request) return true;   // nothing is known: the message is shown
        const reference = this.el.reference.value;
        return request.database === this.database && (!reference || request.reference === reference);
    }

    onResult(message) {
        this.running = false;
        // The comparison is over: its answer came back.
        this._compareRequest = null;
        // The result of another database, or of another reference, is not
        // shown: the user changed the selection while the comparison ran.
        // With no reference picked, there is nothing to check the answer
        // against - a comparison cannot even be started then.
        const reference = this.el.reference.value;
        if (message.database !== this.database || (reference && message.reference !== reference)) return;
        this.result = message;
        this.selected = new Set(message.diff.changes.map(CompareManager.idOf));
        this.active = message.diff.changes.length > 0 ? CompareManager.idOf(message.diff.changes[0]) : null;
        this.filter = '';
        this.statuses.clear();
        this.kinds.clear();
        this.el.filter.value = '';
        // Before 2016 SP1 there is no CREATE OR ALTER: the script is told which to write.
        this.el.target.value = message.createOrAlter ? 'modern' : 'legacy';
        this.updateButtons();
        this.setNote(`Compared in ${(message.durationMs / 1000).toFixed(1)} s.`, 'success');
        this.renderResult();
    }

    onSnapshotDone(message) {
        this.setNote(`Snapshot ${message.name} ${message.action}.`, 'success');
        // The snapshot that was just taken is the reference to compare with: it is picked
        // when the list comes back, so its name stays in the field.
        if (message.action === 'taken') this.chosen.set(this.database, message.name);
    }

    // === The result =========================================================

    renderResult() {
        const result = this.result;
        this.el.empty.hidden = !!result;
        this.el.result.hidden = !result;
        this.el.footer.hidden = !result || result.diff.identical;
        if (!result) return;

        const { diff } = result;
        const summary = this.el.summary;
        summary.textContent = '';
        const heading = document.createElement('div');
        heading.className = 'compare-heading';
        heading.textContent = `${result.reference} → ${result.database}`;
        summary.appendChild(heading);
        const counts = document.createElement('div');
        counts.className = 'compare-counts';
        counts.textContent = diff.identical
            ? 'Identical.'
            : `${diff.summary.added} added · ${diff.summary.modified} modified · ${diff.summary.removed} removed`;
        summary.appendChild(counts);
        const notCompared = [CompareManager.notComparedText(diff.notCompared.reference), CompareManager.notComparedText(diff.notCompared.current)].filter(Boolean);
        if (notCompared.length > 0) {
            const note = document.createElement('div');
            note.className = 'compare-skipped';
            note.textContent = `Not compared: ${notCompared[notCompared.length - 1]}`;
            note.title = 'Present in the database, and not part of the comparison';
            summary.appendChild(note);
        }
        if (diff.skipped.length > 0) {
            const note = document.createElement('div');
            note.className = 'compare-skipped';
            note.textContent = `${diff.skipped.length} definition(s) cannot be read (encrypted, or VIEW DEFINITION is missing)`;
            note.title = diff.skipped.map(s => s.name).join('\n');
            summary.appendChild(note);
        }
        this.renderStatusFilter();
        this.renderList();
        this.renderFooter();
        this.renderDetail();
    }

    // One tag per status and one per kind, with how many changes each holds; the tags that are on narrow the list.
    renderStatusFilter() {
        const box = this.el.statusFilter;
        box.textContent = '';
        const diff = this.result && this.result.diff;
        box.hidden = !diff || diff.identical;
        if (box.hidden) return;
        const chip = (dataName, value, label, count, on, title, cls) => {
            const el = document.createElement('button');
            el.type = 'button';
            el.dataset[dataName] = value;
            el.className = `compare-chip ${cls}${on ? ' on' : ''}`;
            el.setAttribute('aria-pressed', String(on));
            el.title = title;
            el.textContent = `${label} ${count}`;
            box.appendChild(el);
        };
        for (const status of ['added', 'modified', 'removed']) {
            chip('status', status, `${status[0].toUpperCase()}${status.slice(1)}`, diff.summary[status], this.statuses.has(status), COMPARE_STATUS[status].title, status);
        }
        for (const group of COMPARE_GROUPS) {
            const count = diff.changes.filter(c => c.kind === group.kind).length;
            if (count > 0) chip('kind', group.kind, group.label, count, this.kinds.has(group.kind), `Only ${group.label.toLowerCase()}, with the other tags that are on`, 'kind');
        }
    }

    renderList() {
        const list = this.el.list;
        list.textContent = '';
        if (!this.result) return;
        const groups = CompareManager.group(this.result.diff.changes, this.filter, this.statuses, this.kinds);
        if (groups.length === 0) {
            const p = document.createElement('p');
            p.className = 'placeholder-text';
            p.textContent = this.result.diff.identical ? 'Nothing differs.' : 'Nothing matches the filter.';
            list.appendChild(p);
            return;
        }
        for (const group of groups) {
            const header = document.createElement('div');
            header.className = 'compare-group';
            header.dataset.ids = group.changes.map(CompareManager.idOf).join('\n');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.setAttribute('aria-label', `Include all the ${group.label.toLowerCase()} shown`);
            header.appendChild(box);
            const label = document.createElement('span');
            label.textContent = `${group.label} (${group.changes.length})`;
            header.appendChild(label);
            list.appendChild(header);
            for (const change of group.changes) list.appendChild(this.rowNode(change));
        }
        this.syncBoxes();
        this.renderFooter();
    }

    // The box of a group is on when all its changes are picked, half on when some are.
    syncBoxes() {
        for (const header of this.el.list.querySelectorAll('.compare-group')) {
            const ids = header.dataset.ids.split('\n');
            const n = ids.filter(id => this.selected.has(id)).length;
            const box = header.querySelector('input');
            box.checked = n === ids.length;
            box.indeterminate = n > 0 && n < ids.length;
        }
        for (const row of this.el.list.querySelectorAll('.compare-row')) row.querySelector('input').checked = this.selected.has(row.dataset.id);
    }

    // The ids the footer acts on: those picked, and with "only the changes shown", those of the view.
    pickedIds() {
        if (!this.result) return [];
        let changes = this.result.diff.changes;
        if (this.el.shownOnly.checked) {
            const shown = new Set(CompareManager.group(changes, this.filter, this.statuses, this.kinds).flatMap(g => g.changes.map(CompareManager.idOf)));
            changes = changes.filter(c => shown.has(CompareManager.idOf(c)));
        }
        return changes.map(CompareManager.idOf).filter(id => this.selected.has(id));
    }

    rowNode(change) {
        const id = CompareManager.idOf(change);
        const row = document.createElement('div');
        row.className = `compare-row${id === this.active ? ' active' : ''}`;
        row.dataset.id = id;
        row.tabIndex = -1;
        row.setAttribute('role', 'treeitem');

        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = this.selected.has(id);
        box.setAttribute('aria-label', `Include ${change.name}`);
        row.appendChild(box);

        const status = COMPARE_STATUS[change.status];
        const icon = document.createElement('i');
        icon.className = `codicon codicon-${status.icon} compare-status ${change.status}`;
        icon.title = status.title;
        row.appendChild(icon);

        const name = document.createElement('span');
        name.className = 'compare-name';
        name.textContent = change.name;
        row.appendChild(name);

        const risk = CompareManager.worstRisk(change.ops);
        if (risk !== 'safe') {
            const badge = document.createElement('span');
            badge.className = `compare-risk ${risk}`;
            badge.textContent = risk;
            badge.title = COMPARE_RISK_TITLE[risk];
            row.appendChild(badge);
        }
        return row;
    }

    onListKey(event) {
        const rows = [...this.el.list.querySelectorAll('.compare-row')];
        const row = event.target.closest && event.target.closest('.compare-row');
        if (rows.length === 0) return;
        const index = row ? rows.indexOf(row) : -1;
        let target = null;
        if (event.key === 'ArrowDown') target = rows[Math.min(index + 1, rows.length - 1)];
        else if (event.key === 'ArrowUp') target = rows[Math.max(index - 1, 0)];
        else if (event.key === 'Home') target = rows[0];
        else if (event.key === 'End') target = rows[rows.length - 1];
        else if (event.key === ' ' && row && event.target === row) {
            const id = row.dataset.id;
            if (this.selected.has(id)) this.selected.delete(id); else this.selected.add(id);
            this.syncBoxes();
            this.renderFooter();
        } else return;
        event.preventDefault();
        if (target) { this.show(target.dataset.id); target.focus(); target.scrollIntoView({ block: 'nearest' }); }
    }

    show(id) {
        this.active = id;
        this.el.list.querySelectorAll('.compare-row.active').forEach(r => r.classList.remove('active'));
        const row = [...this.el.list.querySelectorAll('.compare-row')].find(r => r.dataset.id === id);
        if (row) row.classList.add('active');
        this.renderDetail();
    }

    // === The detail =========================================================

    renderDetail() {
        const detail = this.el.detail;
        detail.textContent = '';
        const change = this.result && this.result.diff.changes.find(c => CompareManager.idOf(c) === this.active);
        if (!change) {
            const p = document.createElement('p');
            p.className = 'placeholder-text';
            p.textContent = this.result && !this.result.diff.identical ? 'Pick a change to see it.' : '';
            detail.appendChild(p);
            return;
        }
        const title = document.createElement('div');
        title.className = 'compare-detail-title';
        title.textContent = `${change.kind} ${change.name} — ${change.status}`;
        detail.appendChild(title);

        const isCode = COMPARE_CODE_KINDS.includes(change.kind);
        if (isCode || change.kind === 'table') {
            const view = this.renderViews(detail, change);
            if (view !== 'changes') { this.renderFullCode(detail, change, view); return; }
        }
        if (change.kind === 'table') this.renderTableDetail(detail, change);
        else if (isCode) this.renderModuleDetail(detail, change);
        else this.renderLines(detail, change.ops.map(op => ({ ...CompareManager.describeOp(op), risk: op.risk })));
    }

    // The whole text of a side: the code of a module, or the lines that describe a table.
    static fullText(change, side) {
        const object = change[side === 'before' ? 'reference' : 'current'];
        if (!object) return '';
        if (change.kind === 'table') return CompareManager.describeTable(object).join('\n');
        return object.definition === null ? null : LineDiff.normalize(object.definition);
    }

    // What the three tabs and the line above the code say: the reference and the current database by their names.
    static viewTexts(reference, database, change) {
        const what = change.kind === 'table' ? 'The table, as a list of its columns, keys, indexes and constraints,' : 'The complete code';
        const missing = (where, why) => `${change.name} does not exist in ${where}: it was ${why}.`;
        return {
            changes: { label: 'Differences', title: `What differs between the reference (${reference}) and the current database (${database})` },
            before: {
                label: `Reference (${reference})`,
                title: change.status === 'added' ? missing(`the reference ${reference}`, 'added since') : `${what} as it is in the reference ${reference}: the "before"`,
                caption: `${what} as it is in the reference ${reference} (the "before").`
            },
            after: {
                label: `Current (${database})`,
                title: change.status === 'removed' ? missing(database, 'removed since') : `${what} as it is now in ${database}, the database you compare: the "after"`,
                caption: `${what} as it is now in ${database}, the database you compare (the "after").`
            }
        };
    }

    // The tabs Differences / Reference / Current; a side that does not exist (added: no reference) is off.
    // Returns the view to show, which falls back to the changes when the one asked for is off.
    renderViews(parent, change) {
        const sides = { before: change.status !== 'added', after: change.status !== 'removed' };
        const view = this.view !== 'changes' && !sides[this.view] ? 'changes' : this.view;
        const bar = document.createElement('div');
        bar.className = 'compare-views';
        bar.setAttribute('role', 'tablist');
        const texts = CompareManager.viewTexts(this.result.reference, this.result.database, change);
        for (const [name, enabled] of [['changes', true], ['before', sides.before], ['after', sides.after]]) {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.dataset.view = name;
            tab.disabled = !enabled;
            tab.className = `compare-view-tab${view === name ? ' active' : ''}`;
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-selected', String(view === name));
            tab.title = texts[name].title;
            tab.textContent = texts[name].label;
            bar.appendChild(tab);
        }
        parent.appendChild(bar);
        return view;
    }

    renderFullCode(parent, change, view) {
        const text = CompareManager.fullText(change, view);
        if (text === null) {
            const p = document.createElement('p');
            p.className = 'placeholder-text';
            p.textContent = 'The definition cannot be read (encrypted, or VIEW DEFINITION is missing).';
            parent.appendChild(p);
            return;
        }
        const caption = document.createElement('div');
        caption.className = 'compare-caption';
        caption.textContent = CompareManager.viewTexts(this.result.reference, this.result.database, change)[view].caption;
        parent.appendChild(caption);
        const code = document.createElement('div');
        code.className = 'compare-code';
        text.split('\n').forEach((line, i) => {
            const el = document.createElement('div');
            el.className = 'compare-line same';
            const number = document.createElement('span');
            number.className = 'compare-lineno';
            number.textContent = String(i + 1);
            el.appendChild(number);
            const content = document.createElement('span');
            content.className = 'compare-line-text';
            content.textContent = line;
            el.appendChild(content);
            code.appendChild(el);
        });
        parent.appendChild(code);
    }

    renderLines(parent, lines) {
        const box = document.createElement('div');
        box.className = 'compare-ops';
        for (const line of lines) {
            const el = document.createElement('div');
            el.className = `compare-op ${line.sign === '+' ? 'add' : line.sign === '−' ? 'del' : 'mod'}`;
            const sign = document.createElement('span');
            sign.className = 'compare-sign';
            sign.textContent = line.sign;
            el.appendChild(sign);
            const text = document.createElement('span');
            text.className = 'compare-op-text';
            text.textContent = line.text;
            el.appendChild(text);
            if (line.risk && line.risk !== 'safe') {
                const badge = document.createElement('span');
                badge.className = `compare-risk ${line.risk}`;
                badge.textContent = line.risk;
                badge.title = COMPARE_RISK_TITLE[line.risk];
                el.appendChild(badge);
            }
            if (line.note) {
                const note = document.createElement('span');
                note.className = 'compare-op-note';
                note.textContent = line.note;
                el.appendChild(note);
            }
            box.appendChild(el);
        }
        parent.appendChild(box);
    }

    renderTableDetail(parent, change) {
        if (change.status === 'added') this.renderLines(parent, CompareManager.describeTable(change.current).map(text => ({ sign: '+', text })));
        else if (change.status === 'removed') this.renderLines(parent, CompareManager.describeTable(change.reference).map(text => ({ sign: '−', text })));
        else this.renderLines(parent, change.ops.map(op => ({ ...CompareManager.describeOp(op), risk: op.risk })));
    }

    renderModuleDetail(parent, change) {
        const op = change.ops[0];
        if (change.status === 'modified') this.renderLines(parent, [{ ...CompareManager.describeOp(op), risk: op.risk }]);
        const before = change.status === 'added' ? '' : LineDiff.normalize(change.reference.definition);
        const after = change.status === 'removed' ? '' : LineDiff.normalize(change.current.definition);
        if ((change.reference && change.reference.definition === null) || (change.current && change.current.definition === null)) {
            const p = document.createElement('p');
            p.className = 'placeholder-text';
            p.textContent = 'The definition cannot be read (encrypted, or VIEW DEFINITION is missing).';
            parent.appendChild(p);
            return;
        }
        if (change.status === 'modified' && before === after) return;
        if (change.status === 'modified') {
            const legend = document.createElement('div');
            legend.className = 'compare-caption';
            legend.textContent = `− only in the reference ${this.result.reference} · + only in the current ${this.result.database}`;
            parent.appendChild(legend);
        }
        const lines = LineDiff.diff(before, after);
        const code = document.createElement('div');
        code.className = 'compare-code';
        for (const part of LineDiff.hunks(lines, change.status === 'modified' ? 3 : lines.length)) {
            if (part.gap !== undefined) {
                const gap = document.createElement('div');
                gap.className = 'compare-gap';
                gap.textContent = `… ${part.gap} unchanged line${part.gap > 1 ? 's' : ''}`;
                code.appendChild(gap);
                continue;
            }
            for (const line of part.lines) {
                const el = document.createElement('div');
                el.className = `compare-line ${line.type}`;
                const number = document.createElement('span');
                number.className = 'compare-lineno';
                number.textContent = String(line.type === 'del' ? line.oldLine : line.newLine);
                el.appendChild(number);
                const sign = document.createElement('span');
                sign.className = 'compare-sign';
                sign.textContent = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';
                el.appendChild(sign);
                const text = document.createElement('span');
                text.className = 'compare-line-text';
                text.textContent = line.text;
                el.appendChild(text);
                code.appendChild(el);
            }
        }
        parent.appendChild(code);
    }

    // === The script =========================================================

    renderFooter() {
        if (!this.result) return;
        const changes = this.result.diff.changes;
        const ids = new Set(this.pickedIds());
        const picked = changes.filter(c => ids.has(CompareManager.idOf(c)));
        const left = this.el.destructive.checked ? 0 : picked.reduce((n, c) => n + c.ops.filter(op => op.risk === 'destructive').length, 0);
        const manual = picked.reduce((n, c) => n + c.ops.filter(op => op.risk === 'manual').length, 0);
        const parts = [`${picked.length} of ${changes.length} selected${this.el.shownOnly.checked ? ' (the changes shown only)' : ''}`];
        if (left > 0) parts.push(`${left} destructive step(s) left out`);
        if (manual > 0) parts.push(`${manual} to do by hand`);
        this.el.selected.textContent = parts.join(' · ');
        this.el.script.disabled = picked.length === 0;
        this.el.exportZip.disabled = picked.length === 0;
        this.el.apply.disabled = picked.length === 0;
    }

    // What the footer says is wanted: the changes picked, and how to write them.
    choice() {
        return { ids: this.pickedIds(), allowDestructive: this.el.destructive.checked, legacy: this.el.target.value === 'legacy' };
    }

    buildScript() {
        vscode.postMessage({ command: 'buildCompareScript', ...this.choice() });
    }

    // === Applying ===========================================================

    openApply() {
        if (!this.result) return;
        this.el.overlay.classList.add('visible');
        this.applying = false;
        this.targetReady = false;
        this.el.applyResult.hidden = true;
        this.el.applyResult.textContent = '';
        this.el.applyProgress.hidden = true;
        this.setApplyStatus('Pick where to apply the script. Nothing is run before you confirm.');
        this.updateApplyButtons();
        vscode.postMessage({ command: 'getCompareTargets' });
        this.requestTargetDatabases();
    }

    closeApply() {
        if (this.applying) return;
        this.el.overlay.classList.remove('visible');
    }

    setApplyStatus(text, kind = '') {
        this.el.applyStatus.textContent = text;
        this.el.applyStatus.className = `compare-apply-status${kind ? ` ${kind}` : ''}`;
    }

    updateApplyButtons() {
        this.el.applyConnection.disabled = this.applying;
        this.el.applyDatabase.disabled = this.applying;
        this.el.applyRun.disabled = this.applying || !this.targetReady;
        this.el.applyStop.hidden = !this.applying;
        this.el.applyClose.disabled = this.applying;
    }

    onTargets(message) {
        const select = this.el.applyConnection;
        const kept = select.value;
        select.textContent = '';
        const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; select.appendChild(o); };
        add('', `This connection (${message.own.server})`);
        message.connections.forEach(c => add(c.name, `${c.name} (${c.server})`));
        if ([...select.options].some(o => o.value === kept)) select.value = kept;
    }

    requestTargetDatabases() {
        this.targetReady = false;
        this.el.applyDatabase.textContent = '';
        const o = document.createElement('option');
        o.value = '';
        o.textContent = 'Loading…';
        this.el.applyDatabase.appendChild(o);
        this.setApplyStatus(this.el.applyConnection.value ? `Connecting to ${this.el.applyConnection.value}…` : 'Listing the databases…');
        this.updateApplyButtons();
        vscode.postMessage({ command: 'getCompareTargetDatabases', connection: this.el.applyConnection.value || null });
    }

    onTargetDatabases(message) {
        if ((message.connection || '') !== this.el.applyConnection.value) return;
        const select = this.el.applyDatabase;
        select.textContent = '';
        const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; select.appendChild(o); };
        add('', message.databases.length > 0 ? 'Pick a database' : 'No database');
        message.databases.forEach(name => add(name, name));
        this.setApplyStatus(message.message || (message.databases.length > 0 ? 'Pick the database to apply the script on.' : 'There is no database to apply it on.'), message.message ? 'error' : '');
    }

    requestTargetStatus() {
        this.targetReady = false;
        this.updateApplyButtons();
        const database = this.el.applyDatabase.value;
        if (!database) { this.setApplyStatus('Pick the database to apply the script on.'); return; }
        this.setApplyStatus('Reading the database…');
        vscode.postMessage({ command: 'getCompareTargetStatus', ...this.choice(), connection: this.el.applyConnection.value || null, database });
    }

    // Where the target stands against the changes, in a few lines.
    static statusLines(message) {
        const { counts } = message;
        const lines = [`${counts.pending} to do · ${counts.done} already as in the current database · ${counts.differs} partly done or different from the reference`];
        if (counts.differs > 0) lines.push(`Partly done or different: ${message.differs.join(', ')}${counts.differs > message.differs.length ? ', …' : ''}. The script finishes what is half done, and overwrites what is different.`);
        lines.push(`${message.steps} step(s) for SQL Server ${message.serverVersion}${message.createOrAlter ? '' : ' (before 2016 SP1: no CREATE OR ALTER)'}.`);
        if (message.skipped > 0) lines.push(`${message.skipped} step(s) left out: ${message.skippedReason}`);
        message.warnings.forEach(w => lines.push(w));
        return lines;
    }

    onTargetStatus(message) {
        if ((message.connection || '') !== this.el.applyConnection.value || message.database !== this.el.applyDatabase.value) return;
        this.el.applyStatus.textContent = '';
        this.el.applyStatus.className = 'compare-apply-status';
        for (const line of CompareManager.statusLines(message)) {
            const p = document.createElement('div');
            p.textContent = line;
            this.el.applyStatus.appendChild(p);
        }
        this.targetReady = message.steps > 0;
        if (message.steps === 0) this.setApplyStatus('Nothing to apply for the changes that are picked.', 'error');
        this.updateApplyButtons();
    }

    runApply() {
        this.applying = true;
        this.el.applyResult.hidden = true;
        this.el.applyProgress.hidden = false;
        this.el.applyBar.removeAttribute('value');
        this.el.applyProgressText.textContent = 'Waiting for your confirmation…';
        this.updateApplyButtons();
        vscode.postMessage({ command: 'applyCompare', ...this.choice(), connection: this.el.applyConnection.value || null, database: this.el.applyDatabase.value });
    }

    onApplyDeclined() {
        this.applying = false;
        this.el.applyProgress.hidden = true;
        this.updateApplyButtons();
    }

    onApplyProgress(message) {
        if (!message.total) return;
        this.el.applyBar.max = message.total;
        this.el.applyBar.value = message.done;
        this.el.applyProgressText.textContent = `${message.done} of ${message.total} batches`;
    }

    static undoneText(message) {
        return message.rolledBack ? `Nothing was changed: ${message.database} is as it was.` : 'What ran before stays.';
    }

    // Opens a script in a new tab on the database it is for. A comparison goes from the reference to
    // the current state: the script is for the reference, or for the target that is picked under Apply. For a
    // snapshot, which is read-only, there is none: the script then stops at once, until one is chosen.
    static openScript(script, reference, isSnapshot, target) {
        const database = target || (isSnapshot ? '' : reference);
        const guard = "RAISERROR(N'Choose the database to change in the list above, then delete these three lines.', 16, 1);\nSET NOEXEC ON;\nGO\n";
        const text = database ? script : `${guard}${script.trimEnd()}\nGO\nSET NOEXEC OFF;\n`;
        if (window.queryFileManager && window.queryFileManager.newQueryOn) window.queryFileManager.newQueryOn(database || undefined, text);
        else {
            if (window.tabManager) window.tabManager.switchTab('query');
            if (window.queryManager) window.queryManager.setQueryText(text);
        }
        return database ? `review it, then run it on ${database}` : 'choose the database to change, review it, then run it';
    }

    // What came of it: what ran, the errors, and what still differs on the target.
    static resultLines(message) {
        const lines = [];
        const seconds = (message.durationMs / 1000).toFixed(1);
        if (message.errors.length === 0 && !message.stopped) lines.push({ kind: 'success', text: `Applied ${message.steps} step(s) in ${seconds} s.` });
        else if (message.stopped) lines.push({ kind: 'error', text: `Stopped after ${message.ran} of ${message.batches} batches. ${CompareManager.undoneText(message)}` });
        else lines.push({ kind: 'error', text: `The script stopped on an error (batch ${message.ran} of ${message.batches}). ${CompareManager.undoneText(message)}` });
        message.errors.forEach(e => lines.push({ kind: 'error', text: `Batch ${e.batch}, line ${e.line}: ${e.message}` }));
        if (message.errors.length === 0 && !message.stopped) {
            lines.push(message.remainingCount === 0
                ? { kind: 'success', text: 'The database now is as the current one for the changes that were picked.' }
                : { kind: 'warn', text: `Still different on the database: ${message.remaining.join(', ')}${message.remainingCount > message.remaining.length ? ', …' : ''}${message.leftOut > 0 ? ' (the steps that were left out are among them)' : ''}.` });
        }
        return lines;
    }

    onApplied(message) {
        this.applying = false;
        this.targetReady = false;
        this.el.applyProgress.hidden = true;
        this.el.applyResult.hidden = false;
        this.el.applyResult.textContent = '';
        for (const line of CompareManager.resultLines(message)) {
            const el = document.createElement('div');
            el.className = `compare-apply-line ${line.kind}`;
            el.textContent = line.text;
            this.el.applyResult.appendChild(el);
        }
        this.updateApplyButtons();
    }

    onExported(message) {
        if (message.cancelled) return;
        this.setNote(`Exported ${message.count} change${message.count > 1 ? 's' : ''} (${message.files} files) to ${message.path}`, 'success');
    }

    onScript(message) {
        if (message.steps === 0) {
            this.setNote(message.skipped.length > 0 ? `Nothing to script: ${message.skipped.length} step(s) left out (${message.skipped[0].reason})` : 'Nothing to script.', 'error');
            return;
        }
        const target = this.el.applyConnection.value ? '' : this.el.applyDatabase.value;
        const what = CompareManager.openScript(message.script, message.reference, this.isSnapshot(message.reference), target);
        const extra = [message.skipped.length > 0 ? `${message.skipped.length} left out` : '', message.warnings.length > 0 ? `${message.warnings.length} warning(s), see the comments` : ''].filter(Boolean).join(', ');
        if (window.queryManager) window.queryManager.setStatus(`Script of ${message.steps} step(s) - ${what}.${extra ? ` (${extra})` : ''}`, '');
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { CompareManager };
}
