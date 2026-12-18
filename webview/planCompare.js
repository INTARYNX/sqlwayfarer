/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Compares the operators of two execution plans (see QueryPlanAnalyzer). Rows
// are paired by physical operation and object, duplicates by occurrence, then
// compared on their own cost %, estimated rows, actual rows and warnings.
// Pure data: queryResultsGrid.js turns the result into the Compare sub-tab's
// table and side-by-side diagrams.

// Percentage points: a smaller cost difference is noise, not a change.
const COST_TOLERANCE = 0.1;

function rowKeyBase(row) {
    return `${String(row.physicalOp || '').toLowerCase()}\u0000${String(row.object || '').toLowerCase()}`;
}

// Numbers differ once they leave a 1% band (and at least 1 row): floating
// point and rounding noise must not flag every operator.
function valueDiffers(a, b) {
    const aNull = a === null || a === undefined;
    const bNull = b === null || b === undefined;
    if (aNull || bNull) return aNull !== bNull;
    if (a === b) return false;
    return Math.abs(a - b) > Math.max(1, 0.01 * Math.max(Math.abs(a), Math.abs(b)));
}

function warningsKey(row) {
    return (row.warnings || []).slice().sort().join('|');
}

function comparedFields(left, right) {
    const changes = [];
    if (Math.abs((left.costPercent || 0) - (right.costPercent || 0)) > COST_TOLERANCE) changes.push('cost');
    if (valueDiffers(left.estimatedRows, right.estimatedRows)) changes.push('estimatedRows');
    if (left.actualRows !== null || right.actualRows !== null) {
        if (valueDiffers(left.actualRows, right.actualRows)) changes.push('actualRows');
    }
    if (warningsKey(left) !== warningsKey(right)) changes.push('warnings');
    return changes;
}

const STATUS_RANK = { changed: 0, 'only-left': 1, 'only-right': 2, same: 3 };

class PlanCompare {
    // One entry per row, uniquely keyed even when an operation appears more
    // than once in the same plan.
    static keyed(analysis) {
        const seen = new Map();
        return ((analysis && analysis.rows) || []).map(row => {
            const base = rowKeyBase(row);
            const occurrence = (seen.get(base) || 0) + 1;
            seen.set(base, occurrence);
            return { key: `${base}\u0000${occurrence}`, row };
        });
    }

    static compare(leftAnalysis, rightAnalysis) {
        const leftMap = new Map(PlanCompare.keyed(leftAnalysis).map(entry => [entry.key, entry.row]));
        const rightMap = new Map(PlanCompare.keyed(rightAnalysis).map(entry => [entry.key, entry.row]));
        const keys = [...new Set([...leftMap.keys(), ...rightMap.keys()])];

        const rows = keys.map(key => {
            const left = leftMap.get(key) || null;
            const right = rightMap.get(key) || null;
            let status;
            let changes = [];
            if (!right) status = 'only-left';
            else if (!left) status = 'only-right';
            else {
                changes = comparedFields(left, right);
                status = changes.length > 0 ? 'changed' : 'same';
            }
            const sample = left || right;
            return {
                key,
                operation: sample.physicalOp + (sample.logicalOp ? ` (${sample.logicalOp})` : ''),
                object: sample.object || '',
                status,
                changes,
                left,
                right,
                costDelta: left && right ? right.costPercent - left.costPercent : null
            };
        });

        // Differences first, then the costliest operators - the ones worth a look.
        const weight = row => Math.max(row.left ? row.left.costPercent : 0, row.right ? row.right.costPercent : 0);
        rows.sort((a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status]) || (weight(b) - weight(a)));

        const summary = {
            leftCount: leftMap.size,
            rightCount: rightMap.size,
            same: rows.filter(row => row.status === 'same').length,
            changed: rows.filter(row => row.status === 'changed').length,
            onlyLeft: rows.filter(row => row.status === 'only-left').length,
            onlyRight: rows.filter(row => row.status === 'only-right').length
        };

        return {
            rows,
            summary,
            hasActual: !!(leftAnalysis && leftAnalysis.hasActual) || !!(rightAnalysis && rightAnalysis.hasActual)
        };
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = PlanCompare;
}
