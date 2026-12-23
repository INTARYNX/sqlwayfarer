/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The diagram of an execution plan ===
//
// Draws a ShowPlan XML: one box per operator, the arrows between them, and what a
// box or an arrow says when the mouse stays on it. It gives the HTML that
// html-query-plan 2.6.1 (Justin Pealing, MIT) made with an XSLT stylesheet, which
// Chromium no longer runs: the classes (qp-...), the style sheet and the icons are
// still those of that library, see scripts/copy-vendor.js. Nothing here may use
// XSLTProcessor (test/planDiagram.test.js).

const PLAN_NODES = new Set(['RelOp', 'StmtSimple', 'StmtUseDb', 'StmtCond', 'StmtCursor', 'Operation']);
const PLAN_LINE_GAP = 5;
const PLAN_TOOLTIP_DELAY = 500;
const PLAN_TOOLTIP_MARGIN = 10;
const PLAN_NAME_LENGTH = 35;

const PLAN_DESCRIPTIONS = {
    'Table Insert': 'Insert input rows into the table specified in Argument field.',
    'Compute Scalar': 'Compute new values from existing values in a row.',
    'Sort': 'Sort the input.',
    'Clustered Index Scan': 'Scanning a clustered index, entirely or only a range.',
    'Stream Aggregate': 'Compute summary values for groups of rows in a suitably sorted stream.',
    'Hash Match': 'Use each row from the top input to build a hash table, and each row from the bottom input to probe into the hash table, outputting all matching rows.',
    'Bitmap': 'Bitmap.',
    'Clustered Index Seek': 'Scanning a particular range of rows from a clustered index.',
    'Index Seek': 'Scan a particular range of rows from a nonclustered index.',
    'Adaptive Join': 'Chooses dynamically between hash join and nested loops.',
    'Index Spool': 'Reformats the data from the input into a temporary index, which is then used for seeking with the supplied seek predicate.',
    'Parallelism': 'An operation involving parallelism.'
};
const PLAN_CURSORS = {
    Dynamic: ['Dynamic', 'Cursor that can see all changes made by others.'],
    FastForward: ['Fast Forward', 'Fast Forward.'],
    Keyset: ['Keyset', 'Cursor that can see updates made by others, but not inserts.'],
    SnapShot: ['Snapshot', 'A cursor that does not see changes made by others.']
};
const PLAN_OPERATIONS = {
    FetchQuery: ['Fetch Query', 'The query used to retrieve rows when a fetch is issued against a cursor.'],
    PopulateQuery: ['Population Query', "The query used to populate a cursor's work table when the cursor is opened."],
    RefreshQuery: ['Refresh Query', '']
};
const PLAN_SCANS = { EQ: ' = ', LT: ' < ', GT: ' > ', LE: ' <= ', GE: ' >= ' };

// === Reading the XML ===

// The elements at the end of a path of names, '*' for any: kids(relOp, '*', 'Object').
function planKids(element, ...path) {
    return path.reduce((from, name) => from.flatMap(parent => [...parent.children].filter(child => name === '*' || child.localName === name)), [element]);
}

// An attribute of the first element of the path that has it, null when none has.
function planAttr(element, ...path) {
    const name = path.pop();
    const holder = planKids(element, ...path).find(child => child.hasAttribute(name));
    return holder ? holder.getAttribute(name) : null;
}

const planTrue = value => value === 'true' || value === '1';

// The sum of a counter over the threads, 0 when the plan was not run.
function planSum(relOp, counter) {
    return planKids(relOp, 'RunTimeInformation', 'RunTimeCountersPerThread').reduce((sum, thread) => sum + (Number(thread.getAttribute(counter)) || 0), 0);
}

// The parts of the name in the order of the XML: [Database].[Schema].[Table].[Index].[Alias]
function planName(element, parts = ['Database', 'Schema', 'Table', 'Index', 'Column', 'Alias']) {
    return [...element.attributes].filter(attribute => parts.includes(attribute.name)).map(attribute => attribute.value).join('.');
}
const planNameNoAlias = element => planName(element, ['Database', 'Schema', 'Table', 'Index', 'Column']);

// 7 decimals at most, never in scientific notation. The last digits of a computed number
// are noise (0.1 + 0.2): they must not decide how it is rounded.
function planNumber(value) {
    return (Math.round(Number(Number(value).toPrecision(15)) * 1e7) / 1e7).toFixed(7).replace(/\.?0+$/, '');
}

// What an operator costs without the ones under it.
function planOwnCost(element) {
    const under = planKids(element, '*', 'RelOp').reduce((sum, child) => sum + (Number(child.getAttribute('EstimatedTotalSubtreeCost')) || 0), 0);
    return Math.max(0, (Number(element.getAttribute('EstimatedTotalSubtreeCost')) || 0) - under);
}

function planPercent(element, cost) {
    const plan = element.closest('QueryPlan');
    const total = plan ? Number(planAttr(plan, 'RelOp', 'EstimatedTotalSubtreeCost')) : 0;
    return `${total > 0 ? Math.floor(cost / total * 100 + 0.5) : 0}%`;
}

// === What a box says ===

function planLabel(element) {
    const attr = name => element.getAttribute(name);
    const operation = PLAN_OPERATIONS[attr('OperationType')];
    if (operation) return operation[0];
    const cursor = PLAN_CURSORS[planAttr(element, 'CursorPlan', 'CursorActualType')];
    if (cursor) return cursor[0];
    if (planKids(element, 'StoredProc').length) return 'Stored Procedure';
    if (attr('StatementType')) return attr('StatementType');
    const [scan] = planKids(element, 'IndexScan');
    if (scan) {
        const kind = planAttr(scan, 'Object', 'IndexKind');
        const name = scan.getAttribute('Storage') === 'ColumnStore' ? 'Columnstore Index Scan'
            : !scan.hasAttribute('Lookup') ? attr('PhysicalOp') : kind === 'Clustered' ? 'Key Lookup' : 'RID Lookup';
        return kind ? `${name} (${kind})` : name;
    }
    const columnStore = of => planKids(element, of, 'Object').some(object => object.getAttribute('Storage') === 'ColumnStore');
    if (columnStore('Update')) return `Columnstore Index ${attr('LogicalOp')}`;
    if (columnStore('ScalarInsert')) return 'Columnstore Index Insert';
    return attr('PhysicalOp') || '';
}

// The logical operation when it says something else, the object otherwise.
function planSecondLabel(element) {
    const logical = element.getAttribute('LogicalOp');
    const physical = element.getAttribute('PhysicalOp');
    if (element.localName === 'RelOp' && logical !== null && physical !== null && logical !== physical) return `(${logical})`;
    const objects = planKids(element, '*', 'Object');
    if (!objects.length) return null;
    const name = [...objects.map(object => planName(object, ['Table', 'Index', 'Column', 'Alias'])).join('')];
    return name.length > PLAN_NAME_LENGTH ? `${name.slice(0, PLAN_NAME_LENGTH).join('')}…` : name.join('');
}

function planIcon(element) {
    const physical = element.getAttribute('PhysicalOp');
    const logical = element.getAttribute('LogicalOp') || '';
    const [scan] = planKids(element, 'IndexScan');
    const columnStore = of => planKids(element, of, 'Object').some(object => object.getAttribute('Storage') === 'ColumnStore');
    if (physical === 'Parallelism') return logical.replace(/ /g, '');
    const named = planAttr(element, 'CursorPlan', 'CursorActualType') || element.getAttribute('OperationType');
    if (named) return named;
    if (scan && scan.hasAttribute('Lookup')) return 'KeyLookup';
    if (scan && scan.getAttribute('Storage') === 'ColumnStore') return 'ColumnStoreIndexScan';
    if (columnStore('ScalarInsert')) return 'ColumnStoreIndexInsert';
    if (columnStore('Update')) return `ColumnStoreIndex${logical}`;
    if (planKids(element, 'TableValuedFunction').length) return 'TableValuedFunction';
    if (physical) return physical.replace(/ /g, '');
    return { StmtSimple: 'Statement', StmtCursor: 'StmtCursor', StmtCond: 'StmtCond' }[element.localName] || 'Catchall';
}

// === What a tooltip says ===

function planDescription(element) {
    const cursor = PLAN_CURSORS[planAttr(element, 'CursorPlan', 'CursorActualType')];
    if (cursor) return cursor[1];
    const operation = PLAN_OPERATIONS[element.getAttribute('OperationType')];
    if (operation) return operation[1];
    if (planKids(element, 'Top').length) return 'Select the first few rows based on a sort order.';
    if (planKids(element, 'NestedLoops').length) return 'For each row in the top (outer) input, scan the bottom (inner) input, and output matching rows.';
    if (planKids(element, 'TableScan').length) return 'Scan rows from a table.';
    if (element.getAttribute('PhysicalOp') !== 'Parallelism' && planAttr(element, 'IndexScan', 'Lookup') !== null) return 'Uses a supplied clustering key to lookup on a table that has a clustered index.';
    return PLAN_DESCRIPTIONS[element.getAttribute('PhysicalOp')] || '';
}

// [label, value] pairs; a value that is null is not in the plan.
function planProperties(element) {
    const attr = name => element.getAttribute(name);
    const counters = ['RunTimeInformation', 'RunTimeCountersPerThread'];
    const wasRun = planKids(element, 'RunTimeInformation').length > 0;
    const lookup = planAttr(element, 'IndexScan', 'Lookup') !== null;
    const yes = value => (value === null ? null : planTrue(value) ? 'True' : 'False');
    const number = value => (value === null ? null : planNumber(value));
    const unit = (value, name) => (value === null ? null : `${value} ${name}`);
    const sum = (counter, always) => { const total = planSum(element, counter); return total || (always && wasRun) ? String(total) : null; };
    const ownCost = planOwnCost(element);
    return [
        ['Cached plan size', unit(planAttr(element, 'QueryPlan', 'CachedPlanSize'), 'KB')],
        ['Physical Operation', attr('PhysicalOp') !== null && lookup ? 'Key Lookup' : attr('PhysicalOp')],
        ['Logical Operation', attr('LogicalOp') !== null && lookup ? 'Key Lookup' : attr('LogicalOp')],
        ['Actual Join Type', planAttr(element, ...counters, 'ActualJoinType')],
        ['Actual Execution Mode', wasRun ? planAttr(element, ...counters, 'ActualExecutionMode') || 'Row' : null],
        ['Estimated Join Type', attr('EstimatedJoinType')],
        ['Is Adaptive', yes(attr('IsAdaptive'))],
        ['Estimated Execution Mode', attr('EstimatedExecutionMode')],
        ['Storage', planAttr(element, 'IndexScan', 'Storage') || planAttr(element, 'TableScan', 'Storage')],
        ['Number of Rows Read', sum('ActualRowsRead')],
        ['Adaptive Threshold Rows', attr('AdaptiveThresholdRows')],
        ['Actual Number of Rows', sum('ActualRows', true)],
        ['Actual Number of Batches', sum('Batches', true)],
        ['Estimated Operator Cost', `${planNumber(ownCost)} (${planPercent(element, ownCost)})`],
        ['Estimated I/O Cost', number(attr('EstimateIO'))],
        ['Estimated CPU Cost', number(attr('EstimateCPU'))],
        ['Estimated Subtree Cost', number(attr('StatementSubTreeCost') ?? attr('EstimatedTotalSubtreeCost'))],
        ['Estimated Number of Executions', attr('EstimateRebinds') === null ? null : planNumber(Number(attr('EstimateRebinds')) + 1)],
        ['Number of Executions', sum('ActualExecutions')],
        ['Degree of Parallelism', planAttr(element, 'QueryPlan', 'DegreeOfParallelism')],
        ['Memory Grant', planAttr(element, 'QueryPlan', 'MemoryGrant')],
        ['Estimated Number of Rows to be Read', attr('EstimatedRowsRead')],
        ['Estimated Number of Rows', attr('StatementEstRows') ?? attr('EstimateRows')],
        ['Estimated Row Size', unit(attr('AvgRowSize'), 'B')],
        ['Actual Rebinds', sum('ActualRebinds', true)],
        ['Actual Rewinds', sum('ActualRewinds', true)],
        ['Ordered', yes(planAttr(element, 'IndexScan', 'Ordered'))],
        ['Partitioning Type', planAttr(element, 'Parallelism', 'PartitioningType')],
        ['Node ID', attr('NodeId')]
    ].filter(([, value]) => value !== null);
}

function planSeekKeys(keys, index) {
    const names = { Prefix: 'Prefix: ', StartRange: 'Start: ', EndRange: 'End: ' };
    const ranges = [...keys.children].filter(range => names[range.localName]).map(range => names[range.localName]
        + planKids(range, 'RangeColumns', 'ColumnReference').map(planNameNoAlias).join(', ')
        + (PLAN_SCANS[range.getAttribute('ScanType')] || '')
        + planKids(range, 'RangeExpressions', 'ScalarOperator').map(scalar => `Scalar Operator(${scalar.getAttribute('ScalarString') || ''})`).join(', '));
    return `Seek Keys[${index + 1}]: ${ranges.join(', ')}`;
}

// The section [title, lines] an element adds to the tooltip of the operator it is in.
function planSection(element) {
    const parent = element.parentElement.localName;
    const columns = planKids(element, 'ColumnReference');
    const scalar = title => { const text = planAttr(element, 'ScalarOperator', 'ScalarString'); return text === null ? null : [title, [text]]; };
    switch (element.localName) {
        case 'Object': return ['Object', [planName(element)]];
        case 'SetPredicate': case 'Predicate': return scalar('Predicate');
        case 'TopExpression': return scalar('Top Expression');
        case 'OutputList': return columns.length ? ['Output List', columns.map(column => planName(column))] : null;
        case 'HashKeysProbe': return parent === 'AdaptiveJoin' ? ['Hash Keys Probe', columns.map(planNameNoAlias)] : null;
        case 'OuterReferences':
            if (parent === 'AdaptiveJoin') return ['Outer References', columns.map(planNameNoAlias)];
            return parent === 'NestedLoops' && columns.length ? ['Outer References', columns.map(column => planName(column))] : null;
        case 'StoredProc': return parent === 'StmtSimple' ? ['Procedure Name', [element.getAttribute('ProcName') || '']] : null;
        case 'OrderBy': {
            const by = planKids(element, 'OrderByColumn');
            return parent === 'Sort' && planKids(element, 'OrderByColumn', 'ColumnReference').length
                ? ['Order By', by.map(column => `${planKids(column, 'ColumnReference').map(name => planName(name)).join('')} ${planTrue(column.getAttribute('Ascending')) ? 'Ascending' : 'Descending'}`)] : null;
        }
        case 'SeekPredicates': return ['Seek Predicates', [planKids(element, 'SeekPredicateNew', 'SeekKeys').map(planSeekKeys).join(', ')]];
        default: return null;
    }
}

function planWarnings(element) {
    const [warnings] = planKids(element, 'Warnings');
    if (!warnings) return [];
    const every = (path, write) => planKids(warnings, ...path).map(item => write(name => item.getAttribute(name) || '', item));
    const memory = a => `wrote ${a('WritesToTempDb')} pages to and read ${a('ReadsFromTempDb')} pages from tempdb with granted memory ${a('GrantedMemoryKb')}KB and used memory ${a('UsedMemoryKb')}KB.`;
    return [['Warnings', [
        ...(planTrue(warnings.getAttribute('NoJoinPredicate')) ? ['No Join Predicate'] : []),
        ...planKids(element, 'UnmatchedIndexes', 'Parameterization', 'Object').map(object => `Unmatched index: ${planNameNoAlias(object)}`),
        ...every(['SpillToTempDb'], a => `Operator used tempdb to spill data during execution with spill level ${a('SpillLevel')} and ${a('SpilledThreadCount')} spilled thread(s)`),
        ...every(['ColumnsWithNoStatistics', 'ColumnReference'], (a, column) => `Columns With No Statistics: ${planNameNoAlias(column)}`),
        ...every(['Wait'], a => `The query had to wait ${a('WaitTime')} seconds for ${a('WaitType')} during execution.`),
        ...every(['PlanAffectingConvert'], a => `Type conversion in expression (${a('Expression')}) may affect "${a('ConvertIssue')}" in query plan choice.`),
        ...every(['SortSpillDetails'], a => `${element.getAttribute('LogicalOp') || ''} ${memory(a)}`),
        ...every(['MemoryGrantWarning'], a => `The query memory grant detected "${a('GrantWarningKind')}", which may impact the reliability. Grant size: Initial ${a('RequestedMemory')} KB, Final ${a('GrantedMemory')} KB, Used ${a('MaxUsedMemory')} KB.`),
        ...every(['HashSpillDetails'], a => `Hash ${memory(a)}`)
    ]]];
}

// { title, description, properties, sections } of one operator or statement.
function planDetails(element) {
    const sections = [];
    const statement = holder => { if (holder.hasAttribute('StatementText')) sections.push(['Statement', [holder.getAttribute('StatementText')]]); };
    statement(element);
    for (const child of element.children) {
        for (const part of [child, ...child.children]) {
            const section = planSection(part);
            if (section) sections.push(section);
            if (part === child) statement(child);
        }
    }
    sections.push(...planWarnings(planKids(element, 'QueryPlan')[0] || element));
    return { title: planLabel(element), description: planDescription(element), properties: planProperties(element), sections };
}

// The suggestion of an index, as the statement that creates it.
function planMissingIndex(index) {
    const columns = included => planKids(index, 'ColumnGroup').filter(group => (group.getAttribute('Usage') === 'INCLUDE') === included)
        .flatMap(group => planKids(group, 'Column')).map(column => column.getAttribute('Name')).join(',');
    const include = planKids(index, 'ColumnGroup').some(group => group.getAttribute('Usage') === 'INCLUDE') ? ` INCLUDE (${columns(true)})` : '';
    return `CREATE NONCLUSTERED INDEX [<Name of Missing Index, sysname,>] ON ${index.getAttribute('Schema')}.${index.getAttribute('Table')} (${columns(false)})${include}`;
}

// === The diagram ===

function planDiv(className, ...content) {
    const div = document.createElement('div');
    if (className) div.className = className;
    div.append(...content);
    return div;
}

class PlanDiagram {
    // Draws a plan in a container that is on screen: the arrows are drawn between the
    // boxes where they are. Throws when the text is not a plan.
    static show(container, planXml) {
        const xml = new DOMParser().parseFromString(planXml, 'text/xml');
        const plan = xml.documentElement;
        if (!plan || plan.localName !== 'ShowPlanXML' || xml.getElementsByTagName('parsererror').length) throw new Error('this is not an execution plan');
        new PlanDiagram(container)._draw(plan);
    }

    constructor(container) {
        this.container = container;
        this.elements = new Map();   // the box or the arrow -> the element of the plan
        this.rows = [];
    }

    _draw(plan) {
        const root = planDiv('qp-root');
        for (const statement of planKids(plan, 'BatchSequence', 'Batch', 'Statements', '*')) {
            const header = planDiv('qp-statement-header', planDiv('qp-statement-header-row', planDiv('', statement.getAttribute('StatementText') || '')));
            for (const group of planKids(statement, 'QueryPlan', 'MissingIndexes', 'MissingIndexGroup')) {
                header.append(planDiv('qp-statement-header-row missing-index',
                    planDiv('', `Missing Index (Impact ${group.getAttribute('Impact')}): ${planKids(group, 'MissingIndex').map(planMissingIndex).join('')}`)));
            }
            root.append(header, ...this._rows([statement]).map(row => row.tr));
        }
        this.container.replaceChildren(root);
        this._drawArrows(root);
        this._listen();
    }

    // One row per operator among these elements, or the first ones found under them.
    _rows(elements) {
        return elements.flatMap(element => (PLAN_NODES.has(element.localName) ? [this._row(element)] : this._rows([...element.children])));
    }

    _row(element) {
        const node = planDiv('qp-node', PlanDiagram._icon(element), planDiv('', planLabel(element)));
        if (element.hasAttribute('NodeId')) node.dataset.nodeId = element.getAttribute('NodeId');
        const second = planSecondLabel(element);
        if (second !== null) node.append(planDiv('', second));
        if (element.localName === 'RelOp') node.append(planDiv('', `Cost: ${planPercent(element, planOwnCost(element))}`));
        else if (!['StmtSimple', 'StmtUseDb'].includes(element.localName)) node.append(planDiv('', 'Cost: 0%'));

        const cell = planDiv('', planDiv('qp-node-outer', node));
        const row = { cell, node, element };
        this.rows.push(row);
        row.under = this._rows(planKids(element, '*', '*'));
        const tr = row.tr = planDiv('qp-tr', cell, planDiv('', ...row.under.map(child => child.tr)));
        if (element.hasAttribute('StatementId')) tr.dataset.statementId = element.getAttribute('StatementId');
        this.elements.set(node, element);
        return row;
    }

    static _icon(element) {
        const icon = planDiv(`qp-icon-${planIcon(element)}`);
        if (planKids(element, 'Warnings').length || planKids(element, 'QueryPlan', 'Warnings').length) icon.append(planDiv('qp-iconwarn'));
        if (planTrue(element.getAttribute('Parallel'))) icon.append(planDiv('qp-iconpar'));
        const mode = planAttr(element, 'RunTimeInformation', 'RunTimeCountersPerThread', 'ActualExecutionMode') || element.getAttribute('EstimatedExecutionMode');
        if (mode === 'Batch') icon.append(planDiv('qp-iconbatch'));
        return icon;
    }

    // === The arrows: the more rows, the thicker ===

    static _thickness(element) {
        let rows = 0;
        if (element.localName === 'RelOp') {
            const wasRun = planKids(element, 'RunTimeInformation', 'RunTimeCountersPerThread').length > 0;
            rows = wasRun ? planSum(element, 'ActualRows') : Number(element.getAttribute('EstimateRows'));
        }
        return Math.max(2, Math.min(Math.floor(Math.log(rows > 0 ? rows : 1)), 12));
    }

    _drawArrows(root) {
        const parents = this.rows.filter(row => row.under.length).map(row => {
            const widths = row.under.map(child => PlanDiagram._thickness(child.element));
            return { row, widths, total: widths.reduce((sum, width) => sum + width, 0) + PLAN_LINE_GAP * (widths.length - 1) };
        });
        // Every width first, then every measure: a large plan is laid out once.
        for (const { row, total } of parents) row.cell.style.paddingRight = `${total}px`;
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '100%');
        svg.setAttribute('height', '100%');
        root.append(svg);
        const origin = root.getBoundingClientRect();
        const boxes = new Map(this.rows.map(row => [row, row.node.getBoundingClientRect()]));
        for (const { row, widths, total } of parents) {
            const parent = boxes.get(row);
            let top = -total / 2;
            row.under.forEach((child, index) => {
                const width = widths[index];
                svg.append(this._arrow(child, PlanDiagram._path(parent, boxes.get(child), origin, width, top + width / 2)));
                top += width + PLAN_LINE_GAP;
            });
        }
    }

    // From the box of the child to the one of its parent, with one bend in the middle.
    static _path(parent, child, origin, width, offset) {
        const middle = (parent.top + parent.bottom) / 2;
        const start = (child.top + child.bottom) / 2;
        const to = { x: parent.right - origin.left + 1, y: middle - origin.top + offset };
        // Boxes that are nearly level are joined by a straight line.
        const from = { x: child.left - origin.left - 1, y: (Math.abs(start - middle) < 5 ? middle : start) - origin.top };
        const bend = (parent.right + child.left) / 2 - origin.left - offset;
        const half = width / 2;
        const turn = to.y <= from.y ? half : -half;
        const head = to.x + half + 2;
        return [[to.x, to.y], [head, to.y - half - 2], [head, to.y - half], [bend + turn, to.y - half], [bend + turn, from.y - half], [from.x, from.y - half],
            [from.x, from.y + half], [bend - turn, from.y + half], [bend - turn, to.y + half], [head, to.y + half], [head, to.y + half + 2], [to.x, to.y]];
    }

    _arrow(child, points) {
        const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        line.setAttribute('points', points.map(point => point.join(',')).join(' '));
        line.setAttribute('fill', '#e3e3e3');
        line.setAttribute('stroke', '#505050');
        line.setAttribute('stroke-width', '0.5');
        line.dataset.statementId = child.tr.closest('[data-statement-id]')?.dataset.statementId || '';
        if (child.node.dataset.nodeId) line.dataset.nodeId = child.node.dataset.nodeId;
        this.elements.set(line, child.element);
        return line;
    }

    // === The tooltips: written when they are shown, on <body> so that nothing cuts them ===

    _listen() {
        this.container.addEventListener('mouseover', event => {
            const target = event.target.closest('.qp-node, polyline');
            if (!this.elements.has(target)) return;
            PlanDiagram._mouse = { x: event.clientX, y: event.clientY };
            if (target === PlanDiagram._over) return;
            PlanDiagram._leave();
            PlanDiagram._over = target;
            PlanDiagram._timer = setTimeout(() => PlanDiagram._showTooltip(this.tooltip(target)), PLAN_TOOLTIP_DELAY);
        });
        this.container.addEventListener('mousemove', event => { PlanDiagram._mouse = { x: event.clientX, y: event.clientY }; });
        this.container.addEventListener('mouseout', event => PlanDiagram._onLeave(event));
    }

    // Going from the box to its tooltip, to read or scroll it, does not close it.
    static _onLeave(event) {
        const inside = [PlanDiagram._over, PlanDiagram._tooltip].some(element => element && element.contains(event.relatedTarget));
        if (!inside) PlanDiagram._leave();
    }

    static _leave() {
        clearTimeout(PlanDiagram._timer);
        if (PlanDiagram._tooltip) PlanDiagram._tooltip.remove();
        PlanDiagram._over = PlanDiagram._tooltip = null;
    }

    static _showTooltip(tooltip) {
        // The plan was replaced by another one under the mouse.
        if (!PlanDiagram._over || !PlanDiagram._over.isConnected) return PlanDiagram._leave();
        PlanDiagram._tooltip = tooltip;
        tooltip.addEventListener('mouseout', event => PlanDiagram._onLeave(event));
        // The style sheet delays every change of a tooltip by half a second.
        tooltip.style.transitionDelay = '0s';
        document.body.append(tooltip);
        const { width, height } = tooltip.getBoundingClientRect();
        const place = (at, size, room) => Math.max(PLAN_TOOLTIP_MARGIN, Math.min(at, room - size - PLAN_TOOLTIP_MARGIN));
        tooltip.style.left = `${place(PlanDiagram._mouse.x, width, window.innerWidth) + window.scrollX}px`;
        tooltip.style.top = `${place(PlanDiagram._mouse.y, height, window.innerHeight) + window.scrollY}px`;
    }

    tooltip(target) {
        const element = this.elements.get(target);
        const table = properties => {
            const rows = document.createElement('table');
            for (const [label, value] of properties) {
                const row = rows.insertRow();
                row.append(Object.assign(document.createElement('th'), { textContent: label }));
                row.insertCell().textContent = value;
            }
            return rows;
        };
        if (target.localName === 'polyline') return planDiv('qp-tt', table(PlanDiagram._arrowProperties(element)));
        const { title, description, properties, sections } = planDetails(element);
        return planDiv('qp-tt', planDiv('qp-tt-header', title), planDiv('', description), table(properties),
            ...sections.flatMap(([name, lines]) => [planDiv('qp-bold', name), ...lines.map(line => planDiv('', line))]));
    }

    static _arrowProperties(relOp) {
        const threads = planKids(relOp, 'RunTimeInformation', 'RunTimeCountersPerThread');
        const rows = Number(relOp.getAttribute('EstimateRows'));
        const size = parseInt(relOp.getAttribute('AvgRowSize'), 10) || 0;
        return [
            ...(threads.length ? [['Actual Number of Rows', String(planSum(relOp, 'ActualRows'))]] : []),
            ...(threads.length && threads[0].hasAttribute('ActualRowsRead') ? [['Number of Rows Read', String(planSum(relOp, 'ActualRowsRead'))]] : []),
            ['Estimated Number of Rows', String(rows)],
            ['Estimated Row Size', PlanDiagram._size(size)],
            ['Estimated Data Size', PlanDiagram._size(Math.round(size * rows))]
        ];
    }

    static _size(bytes) {
        if (bytes < 10000) return `${bytes} B`;
        const kb = bytes / 1024;
        return kb < 10000 ? `${Math.round(kb)} KB` : `${Math.round(kb / 1024)} MB`;
    }
}
