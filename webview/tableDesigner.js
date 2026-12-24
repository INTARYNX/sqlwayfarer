// === Table designer =========================================================
// The dialog that makes a table, or changes one: its columns, its primary key, its indexes, its
// foreign keys and its checks. The script is written again beside the form at every change; it is
// only text, copied or opened in a query tab. It opens from the Data tab, from the Explorer and
// from the tree of the side panel: window.tableDesigner.openNew(database) and
// .openTable(database, schema, name).
//
// database/tableDesigner.js writes the script; the form only says what the table should be.

const DESIGNER_TYPES = [
    'bigint', 'int', 'smallint', 'tinyint', 'bit', 'decimal', 'numeric', 'money', 'smallmoney',
    'float', 'real', 'date', 'time', 'datetime', 'datetime2', 'smalldatetime', 'datetimeoffset',
    'char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext', 'binary', 'varbinary', 'image',
    'uniqueidentifier', 'xml', 'rowversion', 'sql_variant', 'hierarchyid', 'geography', 'geometry'
];
const DESIGNER_COMPUTED = '(computed)';
const DESIGNER_TYPE_DEFAULTS = {
    char: '10', varchar: '50', nchar: '10', nvarchar: '50', binary: '16', varbinary: '50',
    decimal: '18,2', numeric: '18,2', time: '7', datetime2: '7', datetimeoffset: '7'
};
const DESIGNER_INTEGER_TYPES = new Set(['bigint', 'int', 'smallint', 'tinyint']);
const DESIGNER_CHARACTER_TYPES = new Set(['char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext']);
const DESIGNER_ACTIONS = ['NO ACTION', 'CASCADE', 'SET NULL', 'SET DEFAULT'];
const DESIGNER_INDEX_KINDS = { index: 'Index', unique: 'Unique index', constraint: 'Unique constraint', columnstore: 'Columnstore index' };

const designerHtml = value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const designerSame = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// === The draft: what the form holds =========================================
// Columns have a key of their own, so an index or a foreign key follows a column that is renamed.

let designerKey = 1;
const designerNextKey = prefix => prefix + designerKey++;

function designerColumn(overrides = {}) {
    const column = {
        key: designerNextKey('c'), originalName: null, name: '', type: 'int', args: '', nullable: true, identity: false,
        identitySeed: '1', identityIncrement: '1', default: '', collation: '', sparse: false, mask: '', description: '',
        computed: false, expression: '', persisted: false, ...overrides
    };
    if (column.identity) column.nullable = false;
    return column;
}

function designerIndex(overrides = {}) {
    return { key: designerNextKey('i'), originalName: null, kind: 'index', name: '', clustered: false, keys: [], included: [], filter: '', fillFactor: '', compression: 'NONE', touched: false, open: true, ...overrides };
}

function designerNewDraft(database) {
    const id = designerColumn({ name: 'Id', type: 'int', nullable: false, identity: true });
    return {
        mode: 'create', database, schema: 'dbo', name: '', description: '', original: null,
        columns: [id],
        primaryKey: designerIndex({ kind: 'primary', clustered: true, keys: [{ column: id.key, descending: false }], open: false }),
        indexes: [], dropIndexes: new Set(),
        existingForeignKeys: [], dropForeignKeys: new Set(), newForeignKeys: [],
        existingChecks: [], dropChecks: new Set(), newChecks: []
    };
}

// An index of the catalog in the terms of the form. The columnstore, XML and spatial ones are
// shown, and dropped: they are not changed here.
function designerIndexFrom(ix, keyOf, kind) {
    const definition = ix.definition || { type: kind === 'primary' ? 1 : 2, keys: (ix.columns || []).map(name => ({ name, descending: false })), included: [], filter: null };
    return designerIndex({
        originalName: ix.name, name: ix.name, open: false,
        kind: kind || (ix.isConstraint ? 'constraint' : ix.unique ? 'unique' : 'index'),
        clustered: definition.type === 1 || definition.type === 5,
        keys: definition.keys.map(key => ({ column: keyOf(key.name), descending: !!key.descending })),
        included: definition.included.map(keyOf),
        filter: definition.filter || '', fillFactor: definition.fillFactor ? String(definition.fillFactor) : '',
        compression: definition.compression || 'NONE', byPartition: definition.compression === 'BY PARTITION',
        fixed: definition.type > 2 ? String(definition.kind || 'other').toLowerCase() : ''
    });
}

function designerDraftFrom(original, database) {
    const columns = (original.columns || []).map(column => designerColumn({
        originalName: column.name, name: column.name, type: column.type, args: column.args || '', nullable: !!column.nullable,
        identity: !!column.identity, identitySeed: column.identitySeed || '1', identityIncrement: column.identityIncrement || '1',
        default: column.defaultValue || '', collation: column.collation || '', sparse: !!column.sparse, mask: column.mask || '',
        description: column.description || '', computed: !!column.computed, expression: column.computed ? designerUnwrap(column.computedDefinition) : '', persisted: !!column.persisted
    }));
    const keyOf = name => (columns.find(column => designerSame(column.name, name)) || {}).key;
    return {
        mode: 'alter', database, schema: original.schema, name: original.name, description: original.description || '', original,
        columns,
        primaryKey: original.primaryKey ? designerIndexFrom(original.primaryKey, keyOf, 'primary') : designerIndex({ kind: 'primary', clustered: !(original.indexes || []).some(ix => ix.definition && [1, 5].includes(ix.definition.type)), open: false }),
        indexes: (original.indexes || []).map(ix => designerIndexFrom(ix, keyOf)), dropIndexes: new Set(),
        existingForeignKeys: (original.foreignKeys || []).map(fk => ({ ...fk, onDelete: fk.onDelete || 'NO ACTION', onUpdate: fk.onUpdate || 'NO ACTION' })), dropForeignKeys: new Set(), newForeignKeys: [],
        existingChecks: (original.checks || []).map(check => ({ name: check.name, expression: check.expression || '' })), dropChecks: new Set(), newChecks: []
    };
}

// "([Qty]*[Price])" is shown without the parentheses the server adds around it.
function designerUnwrap(text) {
    const source = String(text || '').trim();
    if (!/^\([\s\S]*\)$/.test(source)) return source;
    let depth = 0;
    let quoted = false;
    for (let i = 0; i < source.length; i++) {
        if (source[i] === "'") quoted = !quoted;
        else if (!quoted && source[i] === '(') depth++;
        else if (!quoted && source[i] === ')' && --depth === 0 && i < source.length - 1) return source;
    }
    return designerUnwrap(source.slice(1, -1));
}

const designerColumnName = (draft, key) => String((draft.columns.find(column => column.key === key) || {}).name || '').trim();
const designerIsKey = (draft, column) => draft.primaryKey.keys.some(key => key.column === column.key);

// The columns an index lists, without those that are gone from the form.
const designerIndexKeys = (draft, ix) => ix.keys.filter(key => draft.columns.some(column => column.key === key.column));

function designerIndexPayload(draft, ix) {
    const keys = designerIndexKeys(draft, ix).map(key => ({ name: designerColumnName(draft, key.column), descending: !!key.descending }));
    const columnstore = ix.kind === 'columnstore';
    const constraint = ix.kind === 'constraint' || ix.kind === 'primary';
    const plain = !constraint && !ix.clustered;
    return {
        ...(ix.originalName && ix.kind !== 'primary' ? { originalName: ix.originalName } : {}),
        name: String(ix.name || '').trim(), clustered: !!ix.clustered,
        ...(ix.kind === 'primary' ? {} : { constraint, unique: ix.kind === 'unique' || constraint, columnstore }),
        keys: columnstore && ix.clustered ? [] : keys,
        ...(ix.kind === 'primary' ? {} : {
            included: plain && !columnstore ? ix.included.map(key => designerColumnName(draft, key)).filter(Boolean) : [],
            filter: plain ? String(ix.filter || '').trim() : ''
        }),
        fillFactor: columnstore ? '' : String(ix.fillFactor || '').trim(),
        compression: ix.compression
    };
}

// What is sent to the extension. An index nobody touched is not in it: it stays as it is.
function designerPayload(draft) {
    const text = value => String(value == null ? '' : value).trim();
    const payload = {
        schema: text(draft.schema), name: text(draft.name), description: draft.description,
        columns: draft.columns.map(column => {
            const primaryKey = designerIsKey(draft, column);
            const common = { originalName: column.originalName || null, name: text(column.name), description: column.description, primaryKey, computed: !!column.computed };
            if (column.computed) return { ...common, expression: text(column.expression), persisted: !!column.persisted, nullable: !!column.nullable };
            return {
                ...common, type: text(column.type), args: text(column.args), nullable: !!column.nullable, identity: !!column.identity,
                identitySeed: text(column.identitySeed), identityIncrement: text(column.identityIncrement), default: text(column.default),
                collation: DESIGNER_CHARACTER_TYPES.has(text(column.type).toLowerCase()) ? text(column.collation) : '', sparse: !!column.sparse, mask: text(column.mask)
            };
        }),
        primaryKey: designerIndexPayload(draft, draft.primaryKey),
        indexes: draft.indexes.filter(ix => !draft.dropIndexes.has(ix.originalName) && (!ix.originalName || ix.touched)).map(ix => designerIndexPayload(draft, ix)),
        foreignKeys: draft.newForeignKeys.map(fk => ({
            name: text(fk.name), columns: fk.localColumns.map(key => designerColumnName(draft, key)).filter(Boolean),
            refSchema: fk.refSchema || '', refTable: fk.refTable || '', refColumns: [...fk.refColumns], onDelete: fk.onDelete, onUpdate: fk.onUpdate
        })),
        checks: draft.newChecks.map(check => ({ name: text(check.name), expression: text(check.expression) }))
    };
    if (draft.mode === 'alter') {
        payload.dropIndexes = [...draft.dropIndexes];
        payload.dropForeignKeys = [...draft.dropForeignKeys];
        payload.dropChecks = [...draft.dropChecks];
    }
    return payload;
}

// One line that says all of an index: "(Code, Total DESC) include (Name) where Qty > 0".
function designerIndexText(draft, ix) {
    const name = key => designerColumnName(draft, key) || '?';
    const keys = designerIndexKeys(draft, ix).map(key => name(key.column) + (key.descending ? ' DESC' : ''));
    const parts = [];
    if (keys.length) parts.push(`(${keys.join(', ')})`);
    if (ix.fixed && ix.included.length) parts.push(`(${ix.included.filter(Boolean).map(name).join(', ')})`);
    else if (ix.included.length) parts.push(`include (${ix.included.map(name).join(', ')})`);
    if (ix.filter) parts.push(`where ${designerUnwrap(ix.filter)}`);
    if (ix.fillFactor) parts.push(`fill ${ix.fillFactor}%`);
    if (ix.compression && ix.compression !== 'NONE' && ix.compression !== 'COLUMNSTORE') parts.push(ix.compression === 'BY PARTITION' ? 'compressed by partition' : ix.compression.toLowerCase().replace(/_/g, ' ') + ' compression');
    return parts.join(' ');
}

// What the detail line of a column holds, said on the button that opens it.
function designerColumnNotes(column) {
    return [
        column.description && 'description', column.collation && `collation ${column.collation}`,
        column.identity && (column.identitySeed !== '1' || column.identityIncrement !== '1') && `starts at ${column.identitySeed}, step ${column.identityIncrement}`,
        column.sparse && 'sparse', column.mask && `mask ${column.mask}`, column.computed && column.persisted && 'persisted'
    ].filter(Boolean);
}

// === The dialog =============================================================

class TableDesigner {
    constructor() {
        const byId = id => document.getElementById(id);
        this.el = {
            modal: byId('dbDesignerModal'), title: byId('dbDesignerTitle'), database: byId('dbDesignerDatabase'), close: byId('dbDesignerClose'),
            loading: byId('dbDesignerLoading'), work: byId('dbDesignerWork'),
            schema: byId('dbDesignerSchema'), name: byId('dbDesignerName'), description: byId('dbDesignerDescription'),
            columns: byId('dbDesignerColumns'), addColumn: byId('dbDesignerAddColumn'),
            indexes: byId('dbDesignerIndexes'), addIndex: byId('dbDesignerAddIndex'),
            foreignKeys: byId('dbDesignerForeignKeys'), addFk: byId('dbDesignerAddFk'),
            checks: byId('dbDesignerChecks'), addCheck: byId('dbDesignerAddCheck'),
            error: byId('dbDesignerError'), state: byId('dbDesignerState'), sql: byId('dbDesignerSql'),
            copy: byId('dbDesignerCopy'), openQuery: byId('dbDesignerOpenQuery'), cancel: byId('dbDesignerCancel'),
            leave: byId('dbDesignerLeave'), leaveKeep: byId('dbDesignerLeaveKeep'), leaveDiscard: byId('dbDesignerLeaveDiscard'),
            collations: byId('dbDesignerCollations')
        };
        this.requestSeq = 0;
        this.draft = null;
        this.loadRequest = null;      // { requestId, database } while the table is read
        this.scriptRequest = 0;       // the last script asked for: the older answers are left out
        this.openRequest = 0;
        this.script = '';             // the script on screen, '' when the form has none
        this.changed = false;
        this.timer = null;
        this.collations = null;       // null, 'asked' or the names
        this.targetColumns = new Map();   // 'schema.table' -> columns, or an Error
        this.targetRequests = new Map();  // requestId -> 'schema.table'
        this.bind();
    }

    bind() {
        const { el } = this;
        el.close.addEventListener('click', () => this.close());
        el.cancel.addEventListener('click', () => this.close());
        el.leaveKeep.addEventListener('click', () => { el.leave.hidden = true; });
        el.leaveDiscard.addEventListener('click', () => this.discard());
        el.addColumn.addEventListener('click', () => this.addColumn());
        el.addIndex.addEventListener('click', () => this.addIndex());
        el.addFk.addEventListener('click', () => this.addForeignKey());
        el.addCheck.addEventListener('click', () => this.addCheck());
        el.copy.addEventListener('click', () => this.copy());
        el.openQuery.addEventListener('click', () => this.openInQuery());
        for (const field of ['schema', 'name', 'description']) {
            el[field].addEventListener('input', () => { if (this.draft) { this.draft[field] = el[field].value; this.edited(); } });
        }
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || el.modal.hidden) return;
            // Nothing under the dialog hears it.
            event.stopImmediatePropagation();
            if (!el.leave.hidden) el.leave.hidden = true;
            else this.close();
        }, true);
    }

    // === Opening and closing ================================================

    openNew(database = appState.currentDatabase) {
        if (!database) return;
        this.start(designerNewDraft(database));
        this.el.name.focus();
    }

    openTable(database, schema, name) {
        if (!database || !name) return;
        this.discard();
        const requestId = ++this.requestSeq;
        this.loadRequest = { requestId };
        this.showWork(`Design ${schema}.${name}`, database, 'Reading the table…');
        vscode.postMessage({ command: 'dataBrowserDesignerOpen', database, schema, name, requestId });
    }

    onTable(message) {
        if (!this.loadRequest || this.loadRequest.requestId !== message.requestId) return;
        this.start(designerDraftFrom(message.original || {}, message.database));
    }

    // The title, and what takes the place of the form while there is none.
    showWork(title, database, waiting) {
        this.el.title.textContent = title;
        this.el.database.textContent = database;
        this.el.loading.hidden = !waiting;
        this.el.loading.textContent = waiting || '';
        this.el.work.hidden = !!waiting;
        this.el.modal.hidden = false;
    }

    start(draft) {
        this.discard();
        this.draft = draft;
        const existing = draft.mode === 'alter';
        this.showWork(existing ? `Design ${draft.schema}.${draft.name}` : 'New table', draft.database, '');
        this.el.schema.value = draft.schema;
        this.el.name.value = draft.name;
        this.el.description.value = draft.description;
        this.el.schema.disabled = existing;
        this.el.name.disabled = existing;
        this.ensureTables();
        this.renderColumns();
        this.renderIndexes();
        this.renderForeignKeys();
        this.renderChecks();
        this.showScript('');
        if (existing) this.setState('Nothing has changed yet: the script is written here as you edit.');
        else this.requestScript();
    }

    close() {
        if (this.draft && this.changed) this.el.leave.hidden = false;
        else this.discard();
    }

    discard() {
        clearTimeout(this.timer);
        this.draft = null;
        this.loadRequest = null;
        this.scriptRequest = ++this.requestSeq;
        this.openRequest = 0;
        this.changed = false;
        this.targetColumns.clear();
        this.targetRequests.clear();
        this.el.modal.hidden = true;
        this.el.leave.hidden = true;
        this.el.openQuery.disabled = true;
    }

    // Another server: neither the table nor the collations are the same.
    reset() {
        this.collations = null;
        this.el.collations.innerHTML = '';
        this.discard();
    }

    // === The script, written again at every change ==========================

    edited() {
        this.changed = true;
        this.el.leave.hidden = true;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.requestScript(), 250);
        // What is on screen is the script of the form before this change.
        this.el.openQuery.disabled = true;
        this.el.copy.disabled = true;
    }

    requestScript() {
        if (!this.draft) return;
        clearTimeout(this.timer);
        this.scriptRequest = ++this.requestSeq;
        vscode.postMessage({ command: 'dataBrowserDesignerScript', database: this.draft.database, mode: this.draft.mode, design: designerPayload(this.draft), requestId: this.scriptRequest });
    }

    onPreview(message) {
        if (!this.draft || message.requestId !== this.scriptRequest) return;
        this.showScript(message.script);
        this.setState(`${message.steps} statement${message.steps === 1 ? '' : 's'}, in one transaction. Nothing is run from here.`);
    }

    showScript(script) {
        this.script = script;
        const editor = window.SqlCodeMirror && window.SqlCodeMirror.readOnlyView;
        if (editor && !this.view) this.view = editor(this.el.sql, '', {});
        if (this.view) this.view.setDoc(script);
        else this.el.sql.textContent = script;
        this.el.sql.classList.remove('designer-stale');
        this.el.openQuery.disabled = !script;
        this.el.copy.disabled = !script;
    }

    setState(text, error = '') {
        this.el.state.textContent = text;
        this.el.error.textContent = error;
        this.el.error.hidden = !error;
    }

    // The form has no script: the last one stays, greyed, under the reason.
    showProblem(text) {
        this.el.openQuery.disabled = true;
        this.el.copy.disabled = true;
        if (/no changes to generate/i.test(text)) { this.showScript(''); this.setState('Nothing to change: the table is already like this.'); return; }
        // An empty form is not a mistake.
        if (this.draft.mode === 'create' && !this.draft.name.trim()) { this.showScript(''); this.setState('Name the table: its script is written here as you edit.'); return; }
        this.el.sql.classList.toggle('designer-stale', !!this.script);
        this.setState('', text);
    }

    onError(message) {
        if (message.action === 'designerLoad') {
            if (!this.loadRequest || this.loadRequest.requestId !== message.requestId) return;
            this.loadRequest = null;
            this.el.loading.textContent = message.message;
        } else if (message.action === 'designerColumns') {
            const key = this.targetRequests.get(message.requestId);
            if (!key) return;
            this.targetRequests.delete(message.requestId);
            this.targetColumns.set(key, new Error(message.message));
            if (this.draft) this.renderForeignKeys();
        } else if (message.action === 'designerScript') {
            if (this.draft && message.requestId === this.scriptRequest) this.showProblem(message.message);
        } else if (message.action === 'designerQuery') {
            if (this.draft && message.requestId === this.openRequest) this.showProblem(message.message);
        } else if (message.action === 'designerCollations') this.collations = null;
    }

    openInQuery() {
        if (!this.draft || !this.script) return;
        this.openRequest = ++this.requestSeq;
        this.el.openQuery.disabled = true;
        vscode.postMessage({ command: 'dataBrowserDesignerOpenQuery', database: this.draft.database, mode: this.draft.mode, design: designerPayload(this.draft), requestId: this.openRequest });
    }

    // True when the script opened in a query tab was the one of this dialog.
    onScriptOpened(message) {
        if (!this.openRequest || message.requestId !== this.openRequest) return false;
        this.discard();
        return true;
    }

    async copy() {
        const label = '<i class="codicon codicon-copy"></i> Copy';
        try {
            await navigator.clipboard.writeText(this.script);
            this.el.copy.innerHTML = '<i class="codicon codicon-check"></i> Copied';
        } catch {
            this.el.copy.innerHTML = '<i class="codicon codicon-error"></i> Not copied';
        }
        setTimeout(() => { this.el.copy.innerHTML = label; }, 1500);
    }

    // === Columns ============================================================

    addColumn() {
        if (!this.draft) return;
        this.draft.columns.push(designerColumn());
        this.renderColumns();
        this.edited();
        const inputs = this.el.columns.querySelectorAll('.db-des-name');
        inputs[inputs.length - 1].focus();
    }

    removeColumn(column) {
        const d = this.draft;
        d.columns = d.columns.filter(item => item !== column);
        d.primaryKey.keys = d.primaryKey.keys.filter(key => key.column !== column.key);
        // An index of the table keeps the name of the column: the script says it has to go too.
        for (const ix of d.indexes) {
            if (ix.originalName && !ix.touched) continue;
            ix.keys = ix.keys.filter(key => key.column !== column.key);
            ix.included = ix.included.filter(key => key !== column.key);
        }
        for (const fk of d.newForeignKeys) fk.localColumns = fk.localColumns.filter(key => key !== column.key);
        this.renderColumns();
        this.renderIndexes();
        this.renderForeignKeys();
        this.edited();
    }

    // The order of the columns is only free while the table does not exist.
    moveColumn(column, step) {
        const list = this.draft.columns;
        const index = list.indexOf(column);
        if (index + step < 0 || index + step >= list.length) return;
        list.splice(index, 1);
        list.splice(index + step, 0, column);
        this.renderColumns();
        this.edited();
    }

    setKeyColumn(column, on) {
        const key = this.draft.primaryKey;
        key.keys = key.keys.filter(item => item.column !== column.key);
        if (on) { key.keys.push({ column: column.key, descending: false }); if (!column.computed) column.nullable = false; }
        this.renderIndexes();
    }

    renderColumns() {
        this.el.columns.innerHTML = '';
        for (const column of this.draft.columns) this.renderColumn(column);
    }

    renderColumn(column) {
        const d = this.draft;
        const existing = !!column.originalName;
        const types = DESIGNER_TYPES.slice();
        if (!existing) types.push(DESIGNER_COMPUTED);
        const current = column.computed ? DESIGNER_COMPUTED : String(column.type || 'int');
        if (!types.some(type => designerSame(type, current))) types.push(current);
        const tr = document.createElement('tr');
        tr.dataset.key = column.key;
        tr.innerHTML = `
            <td class="db-des-center"><button type="button" class="db-icon-btn db-des-more"><i class="codicon codicon-chevron-${column.open ? 'down' : 'right'}"></i></button></td>
            <td><input type="text" class="db-des-input db-des-name" placeholder="Column name" spellcheck="false" autocomplete="off"></td>
            <td><select class="db-des-input db-des-type">${types.map(type => `<option value="${designerHtml(type)}"${designerSame(type, current) ? ' selected' : ''}>${designerHtml(type)}</option>`).join('')}</select></td>
            <td><input type="text" class="db-des-input db-des-args" spellcheck="false" autocomplete="off" title="Length, precision/scale, or max. For xml: the schema collection, such as dbo.Orders"></td>
            <td class="db-des-center"><input type="checkbox" class="db-des-null"></td>
            <td class="db-des-center"><input type="checkbox" class="db-des-pk"></td>
            <td class="db-des-center"><input type="checkbox" class="db-des-identity"></td>
            <td><input type="text" class="db-des-input db-des-default" spellcheck="false" autocomplete="off"></td>
            <td class="db-des-center"><button type="button" class="db-icon-btn db-des-remove" title="Remove this column"><i class="codicon codicon-trash"></i></button></td>`;
        this.el.columns.appendChild(tr);
        const find = name => tr.querySelector('.db-des-' + name);
        const [more, name, type, args, nulls, key, identity, value] = ['more', 'name', 'type', 'args', 'null', 'pk', 'identity', 'default'].map(find);

        name.value = column.name;
        args.value = column.computed ? '' : column.args || '';
        value.value = column.computed ? column.expression : column.default;
        const sync = () => {
            const locked = existing && column.identity;
            const isKey = designerIsKey(d, column);
            type.disabled = locked || (existing && column.computed);
            type.title = locked ? 'The type of an identity column cannot change.' : column.computed ? 'The type is the one of the expression.' : 'Data type';
            args.disabled = locked || column.computed;
            args.placeholder = column.computed ? '—' : designerSame(column.type, 'xml') ? 'schema collection' : DESIGNER_TYPE_DEFAULTS[String(column.type || '').toLowerCase()] || '—';
            nulls.checked = !!column.nullable;
            nulls.disabled = column.identity || isKey || (column.computed && (existing || !column.persisted));
            nulls.title = 'Allow NULL';
            key.checked = isKey;
            key.title = 'In the primary key. The order of its columns is set below, in Keys and indexes.';
            identity.checked = !!column.identity;
            identity.disabled = existing || column.computed;
            identity.title = existing ? 'Identity cannot be added to, or removed from, an existing column.' : 'Auto increment: IDENTITY, integer types only';
            value.disabled = column.identity;
            value.placeholder = column.computed ? '[Quantity] * [Price]' : "0, GETDATE(), N'x'";
            value.title = column.identity ? 'An identity column cannot have a default value.' : column.computed ? 'The expression of the computed column' : 'Default value: a SQL expression';
            const notes = designerColumnNotes(column);
            more.classList.toggle('designer-noted', notes.length > 0);
            more.title = notes.length ? `More: ${notes.join(', ')}` : 'More: description, collation, sparse, mask…';
        };
        sync();
        const change = (element, event, apply) => element.addEventListener(event, () => { apply(); sync(); this.edited(); });

        change(name, 'input', () => { column.name = name.value; this.renderIndexes(); this.renderForeignKeys(); });
        change(args, 'input', () => { column.args = args.value; });
        change(nulls, 'change', () => { column.nullable = nulls.checked; });
        change(key, 'change', () => this.setKeyColumn(column, key.checked));
        change(value, 'input', () => { column[column.computed ? 'expression' : 'default'] = value.value; });
        change(type, 'change', () => {
            column.computed = type.value === DESIGNER_COMPUTED;
            if (column.computed) Object.assign(column, { identity: false, nullable: true, collation: '', sparse: false, mask: '' });
            else { column.type = type.value; column.args = DESIGNER_TYPE_DEFAULTS[type.value.toLowerCase()] || ''; }
            args.value = column.computed ? '' : column.args;
            value.value = column.computed ? column.expression : column.default;
            this.renderColumnDetails(column, tr, sync);
        });
        change(identity, 'change', () => {
            column.identity = identity.checked;
            if (column.identity) {
                if (!DESIGNER_INTEGER_TYPES.has(String(column.type).toLowerCase()) && !/^(decimal|numeric)$/i.test(column.type)) {
                    column.type = 'int';
                    column.args = '';
                    type.value = 'int';
                    args.value = '';
                }
                column.nullable = false;
                column.default = '';
                value.value = '';
                if (d.primaryKey.keys.length === 0) this.setKeyColumn(column, true);
            }
            this.renderColumnDetails(column, tr, sync);
        });
        more.addEventListener('click', () => {
            column.open = !column.open;
            more.querySelector('.codicon').className = `codicon codicon-chevron-${column.open ? 'down' : 'right'}`;
            this.renderColumnDetails(column, tr, sync);
        });
        find('remove').addEventListener('click', () => this.removeColumn(column));
        this.renderColumnDetails(column, tr, sync);
    }

    // The line under a column: what most columns do not need.
    renderColumnDetails(column, tr, sync) {
        const next = tr.nextElementSibling;
        if (next && next.classList.contains('designer-details')) next.remove();
        if (!column.open) return;
        const character = !column.computed && DESIGNER_CHARACTER_TYPES.has(String(column.type || '').toLowerCase());
        const row = document.createElement('tr');
        row.className = 'designer-details';
        const text = (field, label, placeholder, extra = '') => `<label class="db-designer-field"><span>${label}</span><input type="text" data-field="${field}" placeholder="${designerHtml(placeholder)}" spellcheck="false" autocomplete="off"${extra}></label>`;
        const check = (field, label, title) => `<label class="db-des-check" title="${designerHtml(title)}"><input type="checkbox" data-field="${field}"> ${label}</label>`;
        const locked = column.originalName ? ' disabled title="Set when the column is made. Management has an action to set the next value."' : '';
        row.innerHTML = `<td></td><td colspan="8"><div class="designer-more">
            <label class="db-designer-field designer-wide"><span>Description</span><textarea data-field="description" rows="1" placeholder="What the column holds"></textarea></label>
            ${character ? text('collation', 'Collation', 'that of the database', ' list="dbDesignerCollations"') : ''}
            ${column.identity ? text('identitySeed', 'First value', '1', locked) + text('identityIncrement', 'Step', '1', locked) : ''}
            ${column.computed ? check('persisted', 'Persisted', 'The value is stored, and written again when the row changes. Needed to put it in the primary key.') : ''}
            ${column.computed || column.identity ? '' : check('sparse', 'Sparse', 'A NULL takes no room, a value takes more: for a column that is nearly always NULL.')}
            ${column.computed ? '' : text('mask', 'Data mask', 'default(), email(), partial(1,"xx",1)')}
            ${this.draft.mode === 'create' ? '<span class="designer-moves"><button type="button" class="db-btn" data-move="-1"><i class="codicon codicon-arrow-up"></i> Up</button><button type="button" class="db-btn" data-move="1"><i class="codicon codicon-arrow-down"></i> Down</button></span>' : ''}
        </div></td>`;
        row.querySelectorAll('[data-field]').forEach(input => {
            const field = input.dataset.field;
            const box = input.type === 'checkbox';
            if (box) input.checked = !!column[field]; else input.value = column[field] || '';
            input.addEventListener(box ? 'change' : 'input', () => {
                column[field] = box ? input.checked : input.value;
                if (field === 'sparse' && column.sparse && !designerIsKey(this.draft, column)) column.nullable = true;
                sync();
                this.edited();
            });
            if (field === 'collation') input.addEventListener('focus', () => this.askCollations());
        });
        row.querySelectorAll('[data-move]').forEach(button => button.addEventListener('click', () => this.moveColumn(column, Number(button.dataset.move))));
        tr.after(row);
    }

    askCollations() {
        if (this.collations || !this.draft) return;
        this.collations = 'asked';
        vscode.postMessage({ command: 'dataBrowserDesignerCollations', database: this.draft.database, requestId: ++this.requestSeq });
    }

    onCollations(message) {
        this.collations = message.collations || [];
        this.el.collations.innerHTML = this.collations.map(name => `<option value="${designerHtml(name)}"></option>`).join('');
    }

    // === Primary key and indexes ============================================

    addIndex() {
        if (!this.draft) return;
        this.draft.indexes.push(designerIndex());
        this.renderIndexes();
        this.edited();
    }

    renderIndexes() {
        const d = this.draft;
        const container = this.el.indexes;
        container.innerHTML = '';
        if (d.primaryKey.keys.length) container.appendChild(this.indexItem(d.primaryKey));
        for (const ix of d.indexes) container.appendChild(this.indexItem(ix));
        if (!container.children.length) container.innerHTML = '<p class="db-designer-empty">No key and no index yet. Tick PK on a column, or add an index.</p>';
    }

    indexItem(ix) {
        const d = this.draft;
        const primary = ix.kind === 'primary';
        const dropped = d.dropIndexes.has(ix.originalName);
        const item = document.createElement('div');
        item.className = 'db-designer-item' + (primary ? ' designer-primary' : '') + (ix.originalName && !primary ? ' db-designer-existing' : '') + (dropped ? ' db-designer-dropping' : '') + (ix.open && !dropped ? ' designer-editing' : '');
        item.dataset.key = ix.key;
        const kind = primary ? 'primary key' : ix.fixed || (ix.kind === 'index' ? '' : DESIGNER_INDEX_KINDS[ix.kind].toLowerCase());
        const badges = [kind, ix.clustered && !ix.fixed ? 'clustered' : '', ix.touched && ix.originalName ? 'changed' : ''].filter(Boolean);
        const editing = ix.open && !dropped;
        const canClose = primary || ix.originalName;
        item.innerHTML = `
            <div class="db-designer-item-head">
                ${editing
                    ? `<input type="text" class="db-des-input db-des-index-name" placeholder="Name (made from the columns if empty)" spellcheck="false" autocomplete="off">
                       ${primary ? '<span class="db-designer-badge">primary key</span>' : `<select class="db-des-input db-des-index-kind">${Object.entries(DESIGNER_INDEX_KINDS).map(([value, label]) => `<option value="${value}"${value === ix.kind ? ' selected' : ''}>${label}</option>`).join('')}</select>`}
                       <label class="db-des-check" title="The rows of the table are kept in the order of this index: one by table."><input type="checkbox" class="db-des-index-clustered"${ix.clustered ? ' checked' : ''}> Clustered</label>`
                    : `<span class="db-designer-item-name">${designerHtml(ix.name || (primary ? 'PK_' + (d.name.trim() || '…') : ''))}</span>
                       ${badges.map(badge => `<span class="db-designer-badge">${designerHtml(badge)}</span>`).join('')}
                       <span class="db-designer-item-cols">${designerHtml(designerIndexText(d, ix))}</span>`}
                <span class="db-designer-item-grow"></span>
                ${!ix.fixed && !dropped && canClose ? `<button type="button" class="db-btn db-des-edit">${editing ? 'Done' : 'Edit'}</button>` : ''}
                ${primary ? '' : ix.originalName ? `<button type="button" class="db-btn db-des-drop">${dropped ? 'Undo drop' : 'Drop'}</button>` : '<button type="button" class="db-icon-btn db-des-item-remove" title="Remove this index"><i class="codicon codicon-trash"></i></button>'}
            </div>
            ${editing ? this.indexFormHtml(ix) : ''}`;
        const on = (selector, event, handler) => item.querySelectorAll(selector).forEach(element => element.addEventListener(event, () => handler(element)));
        on('.db-des-edit', 'click', () => { ix.open = !ix.open; this.renderIndexes(); });
        on('.db-des-item-remove', 'click', () => { d.indexes = d.indexes.filter(other => other !== ix); this.renderIndexes(); this.edited(); });
        on('.db-des-drop', 'click', () => {
            if (dropped) d.dropIndexes.delete(ix.originalName); else d.dropIndexes.add(ix.originalName);
            this.renderIndexes();
            this.edited();
        });
        if (editing) this.bindIndexForm(ix, item, on);
        return item;
    }

    indexFormHtml(ix) {
        const d = this.draft;
        const columnstore = ix.kind === 'columnstore';
        const everything = columnstore && ix.clustered;
        const plain = !ix.clustered && (ix.kind === 'index' || ix.kind === 'unique');
        const free = used => d.columns.filter(column => column.name.trim() && !used.includes(column.key));
        const add = (css, columns, label) => `<select class="db-des-input ${css}"><option value="">${label}</option>${columns.map(column => `<option value="${column.key}">${designerHtml(column.name.trim())}</option>`).join('')}</select>`;
        const keys = designerIndexKeys(d, ix);
        const chip = (key, index) => `<span class="db-des-chip" data-column="${key.column}">${index > 0 ? '<button type="button" class="designer-chip-move" title="Move before the previous column">‹</button>' : ''}${designerHtml(designerColumnName(d, key.column) || '(unnamed)')}${columnstore ? '' : `<button type="button" class="designer-chip-order" title="Ascending or descending">${key.descending ? 'DESC' : 'ASC'}</button>`}<button type="button" class="db-des-chip-remove" title="Remove this column">×</button></span>`;
        const compressions = columnstore ? [['COLUMNSTORE', 'Columnstore'], ['COLUMNSTORE_ARCHIVE', 'Archive']] : [['NONE', 'None'], ['ROW', 'Row'], ['PAGE', 'Page'], ...(ix.byPartition ? [['BY PARTITION', 'By partition, as now']] : [])];
        const rows = [];
        rows.push(['Columns', everything ? '<span class="db-designer-empty-inline">Every column of the table</span>'
            : `<span class="db-designer-item-cols">${keys.map(chip).join('') || '<span class="db-designer-empty-inline">No column yet</span>'} ${add('db-des-addcol', free([...ix.keys.map(key => key.column), ...(plain ? ix.included : [])]), '+ Add column…')}</span>`]);
        if (plain) {
            const included = ix.included.filter(key => designerColumnName(d, key));
            rows.push(['Include', `<span class="db-designer-item-cols">${included.map(key => `<span class="db-des-chip" data-included="${key}">${designerHtml(designerColumnName(d, key))}<button type="button" class="db-des-chip-remove" title="Remove this column">×</button></span>`).join('')} ${add('designer-include', free([...ix.keys.map(key => key.column), ...ix.included]), '+ Include column…')}</span>`]);
        }
        if (plain || (columnstore && !ix.clustered)) rows.push(['Only the rows where', '<input type="text" class="db-des-input designer-filter" placeholder="[Status] = 1 AND [ClosedAt] IS NULL" spellcheck="false" autocomplete="off">']);
        rows.push(['Storage', `<span class="db-designer-fk-actions">
            ${columnstore ? '' : '<label class="designer-inline">Fill factor <input type="text" class="db-des-input designer-fill" placeholder="100" inputmode="numeric" autocomplete="off"> %</label>'}
            <label class="designer-inline">Compression <select class="db-des-input designer-compression">${compressions.map(([value, label]) => `<option value="${value}"${value === ix.compression ? ' selected' : ''}>${label}</option>`).join('')}</select></label></span>`]);
        return `<div class="db-designer-fk-grid">${rows.map(([label, html]) => `<span class="db-designer-fk-label">${label}</span>${html}`).join('')}</div>`;
    }

    bindIndexForm(ix, item, on) {
        // The form is drawn again when its fields change, not while something is typed in it.
        const change = redraw => { ix.touched = true; if (redraw) { this.renderIndexes(); if (ix.kind === 'primary') this.renderColumns(); } this.edited(); };
        const field = (selector, name) => {
            const input = item.querySelector(selector);
            if (!input) return;
            input.value = name === 'filter' ? designerUnwrap(ix.filter) : ix[name];
            input.addEventListener('input', () => { ix[name] = input.value; change(false); });
        };
        field('.db-des-index-name', 'name');
        field('.designer-filter', 'filter');
        field('.designer-fill', 'fillFactor');
        const columnOf = element => element.closest('[data-column]').dataset.column;
        on('.db-des-index-kind', 'change', select => {
            const wasColumnstore = ix.kind === 'columnstore';
            ix.kind = select.value;
            if (wasColumnstore !== (ix.kind === 'columnstore')) ix.compression = ix.kind === 'columnstore' ? 'COLUMNSTORE' : 'NONE';
            change(true);
        });
        on('.db-des-index-clustered', 'change', box => { ix.clustered = box.checked; change(true); });
        on('.designer-compression', 'change', select => { ix.compression = select.value; change(false); });
        on('.db-des-addcol', 'change', select => {
            if (!select.value) return;
            ix.keys.push({ column: select.value, descending: false });
            const column = this.draft.columns.find(entry => entry.key === select.value);
            if (ix.kind === 'primary' && !column.computed) column.nullable = false;
            change(true);
        });
        on('.designer-include', 'change', select => { if (select.value) { ix.included.push(select.value); change(true); } });
        on('[data-column] .db-des-chip-remove', 'click', button => { const column = columnOf(button); ix.keys = ix.keys.filter(key => key.column !== column); change(true); });
        on('[data-included] .db-des-chip-remove', 'click', button => { const column = button.closest('[data-included]').dataset.included; ix.included = ix.included.filter(key => key !== column); change(true); });
        on('.designer-chip-order', 'click', button => { const key = ix.keys.find(entry => entry.column === columnOf(button)); key.descending = !key.descending; change(true); });
        on('.designer-chip-move', 'click', button => {
            const index = ix.keys.findIndex(entry => entry.column === columnOf(button));
            ix.keys.splice(index - 1, 0, ...ix.keys.splice(index, 1));
            change(true);
        });
    }

    // === Check constraints ==================================================

    addCheck(from = {}) {
        if (!this.draft) return;
        this.draft.newChecks.push({ key: designerNextKey('k'), name: '', expression: '', ...from });
        this.renderChecks();
        this.edited();
        const inputs = this.el.checks.querySelectorAll('.db-des-check-expression');
        inputs[inputs.length - 1].focus();
    }

    // A constraint of the table. "Edit" drops it and puts one like it in the form.
    existingItem({ name, text, dropped, onDrop, onEdit }) {
        const item = document.createElement('div');
        item.className = 'db-designer-item db-designer-existing' + (dropped ? ' db-designer-dropping' : '');
        item.innerHTML = `
            <div class="db-designer-item-head">
                <span class="db-designer-item-name">${designerHtml(name)}</span>
                <span class="db-designer-item-cols">${designerHtml(text)}</span>
                <span class="db-designer-item-grow"></span>
                ${dropped ? '' : '<button type="button" class="db-btn db-des-edit" title="Replace it: it is dropped, and created again with your changes">Edit</button>'}
                <button type="button" class="db-btn db-des-drop">${dropped ? 'Undo drop' : 'Drop'}</button>
            </div>`;
        item.querySelector('.db-des-drop').addEventListener('click', onDrop);
        if (!dropped) item.querySelector('.db-des-edit').addEventListener('click', onEdit);
        return item;
    }

    renderChecks() {
        const d = this.draft;
        const container = this.el.checks;
        container.innerHTML = '';
        if (d.existingChecks.length === 0 && d.newChecks.length === 0) {
            container.innerHTML = '<p class="db-designer-empty">No check constraints yet. Add one to restrict the values of a row.</p>';
        }
        for (const check of d.existingChecks) {
            const dropped = d.dropChecks.has(check.name);
            container.appendChild(this.existingItem({
                name: check.name, text: `CHECK (${check.expression})`, dropped,
                onDrop: () => {
                    if (dropped) { d.dropChecks.delete(check.name); d.newChecks = d.newChecks.filter(entry => entry.replaces !== check.name); } else d.dropChecks.add(check.name);
                    this.renderChecks();
                    this.edited();
                },
                onEdit: () => { d.dropChecks.add(check.name); this.addCheck({ name: check.name, expression: check.expression, replaces: check.name }); }
            }));
        }
        for (const check of d.newChecks) {
            const item = document.createElement('div');
            item.className = 'db-designer-item';
            item.dataset.key = check.key;
            item.innerHTML = `
                <div class="db-designer-item-head">
                    <input type="text" class="db-des-input db-des-check-name" placeholder="Check name (auto if empty)" spellcheck="false" autocomplete="off">
                    <input type="text" class="db-des-input db-des-check-expression db-designer-item-grow" placeholder="Expression, e.g. Price > 0 AND Name <> ''" spellcheck="false" autocomplete="off">
                    <button type="button" class="db-icon-btn db-des-item-remove" title="Remove this check constraint"><i class="codicon codicon-trash"></i></button>
                </div>`;
            for (const [css, field] of [['name', 'name'], ['expression', 'expression']]) {
                const input = item.querySelector('.db-des-check-' + css);
                input.value = check[field];
                input.addEventListener('input', () => { check[field] = input.value; this.edited(); });
            }
            item.querySelector('.db-des-item-remove').addEventListener('click', () => {
                d.newChecks = d.newChecks.filter(entry => entry !== check);
                this.renderChecks();
                this.edited();
            });
            container.appendChild(item);
        }
    }

    // === Foreign keys =======================================================
    // The tables they can point to come from the tree of the side panel, which already lists the
    // objects of the database.

    tables() {
        const tree = window.instanceTree;
        const objects = tree && tree.objects ? tree.objects.get(this.draft.database) : null;
        if (!Array.isArray(objects)) return [];
        return objects.filter(object => object.object_type === 'Table').map(object => ({ schema: object.schema_name || 'dbo', name: object.object_name }));
    }

    ensureTables() {
        const tree = window.instanceTree;
        if (tree && tree.objects && !Array.isArray(tree.objects.get(this.draft.database))) tree.refreshDatabase(this.draft.database);
    }

    // The tree finished reading a database.
    onInstanceObjects(database) {
        if (this.draft && this.draft.database === database && this.draft.newForeignKeys.length > 0) this.renderForeignKeys();
    }

    addForeignKey(from = {}) {
        if (!this.draft) return;
        this.draft.newForeignKeys.push({ key: designerNextKey('f'), name: '', localColumns: [], refSchema: '', refTable: '', refColumns: [], onDelete: 'NO ACTION', onUpdate: 'NO ACTION', ...from });
        this.renderForeignKeys();
        this.edited();
    }

    renderForeignKeys() {
        const d = this.draft;
        const container = this.el.foreignKeys;
        container.innerHTML = '';
        if (d.existingForeignKeys.length === 0 && d.newForeignKeys.length === 0) {
            container.innerHTML = '<p class="db-designer-empty">No foreign keys yet. Add one to link a column to another table.</p>';
        }
        for (const fk of d.existingForeignKeys) {
            const dropped = d.dropForeignKeys.has(fk.name);
            const actions = [['ON DELETE', fk.onDelete], ['ON UPDATE', fk.onUpdate]].filter(([, action]) => action && action !== 'NO ACTION').map(pair => pair.join(' '));
            container.appendChild(this.existingItem({
                name: fk.name, dropped,
                text: `(${fk.columns.join(', ')}) → ${fk.refSchema}.${fk.refTable} (${fk.refColumns.join(', ')}) ${actions.join(' ')}`.trim(),
                onDrop: () => {
                    if (dropped) { d.dropForeignKeys.delete(fk.name); d.newForeignKeys = d.newForeignKeys.filter(entry => entry.replaces !== fk.name); } else d.dropForeignKeys.add(fk.name);
                    this.renderForeignKeys();
                    this.edited();
                },
                onEdit: () => {
                    d.dropForeignKeys.add(fk.name);
                    const localColumns = fk.columns.map(name => (d.columns.find(column => designerSame(column.originalName || '', name)) || {}).key).filter(Boolean);
                    this.addForeignKey({ name: fk.name, replaces: fk.name, localColumns, refSchema: fk.refSchema, refTable: fk.refTable, refColumns: [...fk.refColumns], onDelete: fk.onDelete, onUpdate: fk.onUpdate });
                }
            }));
        }
        const tables = this.tables();
        for (const fk of d.newForeignKeys) container.appendChild(this.foreignKeyItem(fk, tables));
    }

    foreignKeyItem(fk, tables) {
        const d = this.draft;
        const item = document.createElement('div');
        item.className = 'db-designer-item';
        item.dataset.key = fk.key;
        const option = (table, selected) => `<option value="${designerHtml(JSON.stringify([table.schema, table.name]))}"${selected ? ' selected' : ''}>${designerHtml(table.schema)}.${designerHtml(table.name)}</option>`;
        const isTarget = table => table.schema === fk.refSchema && table.name === fk.refTable;
        const options = tables.map(table => option(table, isTarget(table)));
        if (fk.refTable && !tables.some(isTarget)) options.push(option({ schema: fk.refSchema, name: fk.refTable }, true));
        const chip = (label, data) => `<span class="db-des-chip" ${data}>${designerHtml(label)}<button type="button" class="db-des-chip-remove" title="Remove this column">×</button></span>`;
        const local = fk.localColumns.filter(key => d.columns.some(column => column.key === key));
        const actionSelect = (css, title, current) => `<select class="db-des-input ${css}" title="${title}">${DESIGNER_ACTIONS.map(action => `<option value="${action}"${action === current ? ' selected' : ''}>${action}</option>`).join('')}</select>`;
        item.innerHTML = `
            <div class="db-designer-item-head">
                <input type="text" class="db-des-input db-des-fk-name" placeholder="Foreign key name (auto if empty)" spellcheck="false" autocomplete="off">
                <span class="db-designer-item-grow"></span>
                <button type="button" class="db-icon-btn db-des-item-remove" title="Remove this foreign key"><i class="codicon codicon-trash"></i></button>
            </div>
            <div class="db-designer-fk-grid">
                <span class="db-designer-fk-label">Columns</span>
                <span class="db-designer-item-cols">
                    ${local.map(key => chip(designerColumnName(d, key) || '(unnamed)', `data-local="${key}"`)).join('') || '<span class="db-designer-empty-inline">No column yet</span>'}
                    <select class="db-des-input db-des-fk-addlocal"><option value="">+ Add column…</option>${d.columns.filter(column => column.name.trim() && !local.includes(column.key)).map(column => `<option value="${column.key}">${designerHtml(column.name.trim())}</option>`).join('')}</select>
                </span>
                <span class="db-designer-fk-label">References</span>
                <select class="db-des-input db-des-fk-table"><option value="">Choose a table…</option>${options.join('')}</select>
                <span class="db-designer-fk-label"></span>
                <span class="db-designer-item-cols">${this.targetHtml(fk, chip)}</span>
                <span class="db-designer-fk-label">On delete / update</span>
                <span class="db-designer-fk-actions">${actionSelect('db-des-fk-ondelete', 'ON DELETE action', fk.onDelete)}${actionSelect('db-des-fk-onupdate', 'ON UPDATE action', fk.onUpdate)}</span>
            </div>`;
        const on = (selector, event, handler) => item.querySelectorAll(selector).forEach(element => element.addEventListener(event, () => handler(element)));
        const change = () => { this.renderForeignKeys(); this.edited(); };
        const name = item.querySelector('.db-des-fk-name');
        name.value = fk.name;
        name.addEventListener('input', () => { fk.name = name.value; this.edited(); });
        on('.db-des-item-remove', 'click', () => { d.newForeignKeys = d.newForeignKeys.filter(entry => entry !== fk); change(); });
        on('[data-local] .db-des-chip-remove', 'click', button => { const key = button.closest('[data-local]').dataset.local; fk.localColumns = fk.localColumns.filter(entry => entry !== key); change(); });
        on('[data-target] .db-des-chip-remove', 'click', button => { const target = button.closest('[data-target]').dataset.target; fk.refColumns = fk.refColumns.filter(entry => entry !== target); change(); });
        on('.db-des-fk-addlocal', 'change', select => { if (select.value) { fk.localColumns.push(select.value); change(); } });
        on('.db-des-fk-addref', 'change', select => { if (select.value) { fk.refColumns.push(select.value); change(); } });
        on('.db-des-fk-table', 'change', select => {
            [fk.refSchema, fk.refTable] = select.value ? JSON.parse(select.value) : ['', ''];
            fk.refColumns = [];
            change();
        });
        on('.db-des-fk-ondelete', 'change', select => { fk.onDelete = select.value; this.edited(); });
        on('.db-des-fk-onupdate', 'change', select => { fk.onUpdate = select.value; this.edited(); });
        return item;
    }

    targetHtml(fk, chip) {
        if (!fk.refTable) return '<span class="db-designer-empty-inline">Choose the referenced table first.</span>';
        const targets = this.targetsOf(fk);
        if (targets instanceof Error) return `<span class="db-designer-empty-inline">Could not load the columns: ${designerHtml(targets.message)}</span>`;
        if (!targets) return '<span class="db-designer-empty-inline">Loading columns…</span>';
        const free = targets.filter(target => !fk.refColumns.some(name => designerSame(name, target.name)));
        return `${fk.refColumns.map(name => chip(name, `data-target="${designerHtml(name)}"`)).join('')} <select class="db-des-input db-des-fk-addref"><option value="">+ Add column…</option>${free.map(target => `<option value="${designerHtml(target.name)}">${designerHtml(target.name)} (${designerHtml(target.type)})</option>`).join('')}</select>`;
    }

    // The columns of the referenced table: asked for once, for as long as the dialog is open.
    targetsOf(fk) {
        const key = `${fk.refSchema}.${fk.refTable}`;
        if (this.targetColumns.has(key)) return this.targetColumns.get(key);
        if (![...this.targetRequests.values()].includes(key)) {
            const requestId = ++this.requestSeq;
            this.targetRequests.set(requestId, key);
            vscode.postMessage({ command: 'dataBrowserDesignerColumns', database: this.draft.database, schema: fk.refSchema, name: fk.refTable, requestId });
        }
        return null;
    }

    onColumns(message) {
        const key = this.targetRequests.get(message.requestId);
        if (!key) return;
        this.targetRequests.delete(message.requestId);
        this.targetColumns.set(key, Array.isArray(message.columns) ? message.columns : []);
        if (this.draft) this.renderForeignKeys();
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { designerNewDraft, designerDraftFrom, designerPayload, designerIndexText, designerColumn, designerIndex, designerColumnNotes, designerUnwrap, DESIGNER_TYPES };
}
