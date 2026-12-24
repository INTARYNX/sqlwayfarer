'use strict';

// Where the comment that opens at `start` ends. The server nests the comments, and so does the
// editor that greys them: "/* a /* b */ c */" is one, and what is in it never runs.
function endOfComment(sql, start) {
    let depth = 1;
    let i = start + 2;
    while (i < sql.length) {
        const open = sql.indexOf('/*', i);
        const close = sql.indexOf('*/', i);
        if (close < 0) return sql.length;
        if (open >= 0 && open < close) { depth++; i = open + 2; continue; }
        i = close + 2;
        if (--depth === 0) return i;
    }
    return sql.length;
}

module.exports = { endOfComment };
