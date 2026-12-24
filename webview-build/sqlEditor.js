/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// Webpack-bundled entry point for the query editor's CodeMirror 6 instance.
// webview/*.js is loaded as-is (no bundler, see panels/SqlWayfarerPanel.js) -
// this file is the one exception, built by the 'web' config in
// webpack.config.js into dist/webview/sqlEditor.js, because CodeMirror 6
// ships as ~15 modular ESM packages instead of one vendorable script.
//
// Exposes window.SqlCodeMirror.attach(container) -> an adapter object that
// mimics the subset of the HTMLTextAreaElement API the rest of the webview
// already uses (value, selectionStart/End, setSelectionRange, focus,
// scrollTop, addEventListener/dispatchEvent) so queryManager.js,
// queryFileManager.js and sqlAutocomplete.js keep working against "the
// editor" without needing to know it's not a <textarea> anymore - only
// sqlAutocomplete.js's caret-pixel positioning needed a real rewrite (CM's
// coordsAtPos vs the old mirror-div trick), see its own comments.
import { EditorView, keymap, lineNumbers, drawSelection, dropCursor, rectangularSelection, crosshairCursor, placeholder, Decoration, ViewPlugin, hoverTooltip } from '@codemirror/view';
import { EditorState, EditorSelection, RangeSetBuilder, Compartment, StateEffect, StateField } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab, lineComment, lineUncomment, redo, undo } from '@codemirror/commands';
import { syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching } from '@codemirror/language';
import { sql, MSSQL } from '@codemirror/lang-sql';
import { search, searchKeymap, openSearchPanel, gotoLine, SearchQuery, setSearchQuery, findNext } from '@codemirror/search';
import { setDiagnostics } from '@codemirror/lint';
import { snippet } from '@codemirror/autocomplete';
import { tags } from '@lezer/highlight';
import { formatSqlScript } from './formatSql';
import { toTemplate } from './snippetTemplate';
import { findToken } from './findToken';

// Colors match the ones webview/styles.css used for the old overlay-based
// highlighter (sql-tok-*), themselves VS Code Dark+ values - same look,
// now driven by a real tokenizer instead of a hand-rolled one.
const sqlHighlightStyle = HighlightStyle.define([
    { tag: [tags.keyword, tags.typeName, tags.bool, tags.null], color: 'var(--vscode-terminal-ansiBlue, #569cd6)', fontWeight: '600' },
    { tag: tags.standard(tags.name), color: 'var(--vscode-terminal-ansiCyan, #4ec9b0)' },
    { tag: tags.string, color: 'var(--vscode-terminal-ansiGreen, #ce9178)' },
    { tag: tags.number, color: 'var(--vscode-terminal-ansiMagenta, #b5cea8)' },
    { tag: [tags.lineComment, tags.blockComment], color: 'var(--vscode-descriptionForeground)', fontStyle: 'italic' },
    { tag: tags.special(tags.name), color: 'var(--vscode-terminal-ansiYellow, #9cdcfe)' },
    { tag: tags.special(tags.string), color: 'var(--vscode-editor-foreground)' },
    { tag: [tags.paren, tags.brace, tags.squareBracket, tags.punctuation, tags.operator], color: 'var(--vscode-editor-foreground)' }
]);

// GO is a client-side batch separator (sqlcmd/SSMS convention), not a real
// T-SQL keyword, so the lezer SQL grammar tags it the same blue as every
// other keyword. A dedicated decoration recolors standalone "GO [N]" lines
// so batch boundaries stand out the way they do in SSMS. Cosmetic only -
// splitBatches (database/sqlBatches.js) is the
// actual authority on where batches split, this just mirrors its regex
// closely enough to look right.
const GO_LINE_RE = /^[ \t]*GO([ \t]+\d+)?[ \t]*(--.*)?$/i;

// === Hints of the business domains ===
// Kept apart from the syntax errors (setDiagnostics replaces all of its own).
const setHintsEffect = StateEffect.define();
const hintsOwner = new WeakMap();
const hintField = StateField.define({
    create: () => Decoration.none,
    update(marks, transaction) {
        let next = marks.map(transaction.changes);
        for (const effect of transaction.effects) {
            if (!effect.is(setHintsEffect)) continue;
            const length = transaction.state.doc.length;
            next = Decoration.set(effect.value
                .filter(hint => hint.from >= 0 && hint.to > hint.from && hint.to <= length)
                .map(hint => Decoration.mark({ class: 'cm-domain-hint', hint }).range(hint.from, hint.to)), true);
        }
        return next;
    },
    provide: field => EditorView.decorations.from(field)
});
const hintTooltip = hoverTooltip((view, pos) => {
    const owner = hintsOwner.get(view);
    if (!owner || typeof owner.hintTooltip !== 'function') return null;
    let found = null;
    view.state.field(hintField).between(pos, pos, (from, to, mark) => { found = { from, to, hint: mark.spec.hint }; });
    if (!found) return null;
    return { pos: found.from, end: found.to, above: true, create: () => ({ dom: owner.hintTooltip(found.hint) }) };
});

function buildGoDecorations(view) {
    const builder = new RangeSetBuilder();
    const { doc } = view.state;
    for (let i = 1; i <= doc.lines; i++) {
        const line = doc.line(i);
        const trimmedEnd = line.text.replace(/[ \t\r]+$/, '').length;
        if (trimmedEnd > 0 && GO_LINE_RE.test(line.text)) {
            builder.add(line.from, line.from + trimmedEnd, Decoration.mark({ class: 'cm-go-separator' }));
        }
    }
    return builder.finish();
}

const goHighlighter = ViewPlugin.fromClass(class {
    constructor(view) {
        this.decorations = buildGoDecorations(view);
    }
    update(update) {
        if (update.docChanged) this.decorations = buildGoDecorations(update.view);
    }
}, { decorations: v => v.decorations });

const vsCodeTheme = EditorView.theme({
    '&': {
        // height/width:100% is what makes the editor fill .query-input.
        // position:absolute + inset:0 cannot be used here: CodeMirror's own
        // base theme sets `position: relative !important` on the editor
        // root, and an !important declaration wins over both this theme and
        // an inline style - the editor root is always a relative box.
        height: '100%',
        width: '100%',
        // Not --vscode-textCodeBlock-background: that token is meant for a
        // code span sitting on top of ordinary text (Markdown preview, a
        // hover), and is noticeably lighter than a real editor surface in
        // most dark themes - too light to read comfortably as the whole
        // background of an actual editor.
        backgroundColor: 'var(--vscode-editor-background)',
        color: 'var(--vscode-editor-foreground)',
        fontSize: 'var(--vscode-editor-font-size, 13px)',
        // No outline of its own: the browser's default focus ring would draw
        // a second frame around the editor, and the editor's focus frame is
        // drawn by styles.css on the container (it has to be, to sit above
        // the line-number gutter).
        outline: 'none'
    },
    '.cm-content': {
        fontFamily: 'var(--vscode-editor-font-family)',
        caretColor: 'var(--vscode-editor-foreground)',
        padding: '2px 0',
        // The browser's own focus ring on the contenteditable would draw a
        // second frame around the text column only.
        outline: 'none'
    },
    '.cm-scroller': {
        overflow: 'auto',
        fontFamily: 'var(--vscode-editor-font-family)'
    },
    '.cm-gutters': {
        backgroundColor: 'var(--vscode-editor-background)',
        color: 'var(--vscode-editorLineNumber-foreground, var(--vscode-descriptionForeground))',
        border: 'none'
    },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
        backgroundColor: 'var(--vscode-editor-selectionBackground) !important'
    },
    // The find / replace panel (Ctrl+H), in the colors of VS Code's own widgets.
    '.cm-panels': {
        backgroundColor: 'var(--vscode-editorWidget-background)',
        color: 'var(--vscode-editorWidget-foreground, var(--vscode-editor-foreground))'
    },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--vscode-editorWidget-border, transparent)' },
    // One compact wrapping row of controls (CodeMirror lays them out with <br>
    // and fixed margins, which overflows in a short editor).
    '.cm-panels .cm-panel.cm-search': {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '4px 6px',
        padding: '6px 32px 6px 8px',
        fontSize: 'var(--vscode-font-size, 13px)',
        fontFamily: 'var(--vscode-font-family)',
        position: 'relative'
    },
    '.cm-panels .cm-panel.cm-search input, .cm-panels .cm-panel.cm-search button, .cm-panels .cm-panel.cm-search label': {
        fontSize: 'inherit',
        fontFamily: 'inherit',
        margin: '0'
    },
    '.cm-panels .cm-panel.cm-search button': { padding: '3px 10px' },
    '.cm-panels .cm-panel.cm-search br': { display: 'none' },
    '.cm-panels .cm-panel.cm-search input[type=text]': { width: '220px', minWidth: '0', flex: '0 1 220px', padding: '3px 6px' },
    '.cm-panels .cm-panel.cm-search label': { display: 'inline-flex', alignItems: 'center', gap: '3px', whiteSpace: 'nowrap' },
    '.cm-panels .cm-panel.cm-search [name=close]': {
        position: 'absolute',
        top: '3px',
        right: '4px',
        border: 'none',
        backgroundColor: 'transparent',
        color: 'inherit',
        fontSize: '16px',
        lineHeight: '1',
        padding: '0 4px'
    },
    '.cm-search input, .cm-search button': {
        backgroundColor: 'var(--vscode-input-background)',
        color: 'var(--vscode-input-foreground)',
        border: '1px solid var(--vscode-input-border, transparent)',
        borderRadius: '2px'
    },
    '.cm-search input:focus': { outline: '1px solid var(--vscode-focusBorder)', outlineOffset: '-1px' },
    '.cm-search button': { backgroundImage: 'none', cursor: 'pointer' },
    '.cm-search button:hover': { backgroundColor: 'var(--vscode-toolbar-hoverBackground)' },
    '.cm-searchMatch': { backgroundColor: 'var(--vscode-editor-findMatchHighlightBackground)' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--vscode-editor-findMatchBackground)' },
    '.cm-go-separator': {
        color: '#d7ba7d',
        fontWeight: '700'
    }
}, { dark: true });

// Minimal subset of @codemirror/basic-setup, picked individually instead of
// pulling the whole bundle in: no autocompletion()/closeBrackets()/search
// panel, since the editor keeps its own SqlAutocomplete dropdown and its own
// Ctrl+Space/Ctrl+Enter/F5 handling (queryManager.js) - a second completion
// engine would just fight the first one over the same keys.
function baseExtensions(options, historyBox) {
    return [
        placeholder(options.placeholder || ''),
        lineNumbers(),
        historyBox.of(history()),
        drawSelection(),
        dropCursor(),
        // An object dragged from a list (ObjectDrag): its name goes where it is
        // dropped, the caret after it and the keyboard in the editor. CodeMirror's
        // own drop leaves the dropped text selected, so the next key replaces it.
        EditorView.domEventHandlers({
            drop(event, view) {
                const text = event.dataTransfer && event.dataTransfer.getData('application/x-sqlwayfarer-object');
                if (!text) return false;
                event.preventDefault();
                const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
                view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, userEvent: 'input.drop' });
                view.focus();
                return true;
            }
        }),
        bracketMatching(),
        indentOnInput(),
        rectangularSelection(),
        crosshairCursor(),
        EditorState.allowMultipleSelections.of(true),
        // Mod-Enter (Ctrl+Enter) is the extension's "run query" shortcut
        // (keyboardShortcuts.js). CodeMirror's default binding for it inserts a
        // blank line, which would happen *and* run the query - so that one
        // entry is dropped and the shortcut is left to the extension.
        // Ctrl+F and Ctrl+H open the find / replace panel of this editor, so
        // the page's own search never reaches past the query text.
        search({ top: true }),
        keymap.of([
            { key: 'Mod-h', run: openSearchPanel, preventDefault: true },
            { key: 'Mod-f', run: openSearchPanel, preventDefault: true },
            ...searchKeymap.filter(binding => binding.key !== 'Mod-f')
        ]),
        keymap.of([...defaultKeymap.filter(binding => binding.key !== 'Mod-Enter'), ...historyKeymap, indentWithTab]),
        sql({ dialect: MSSQL }),
        syntaxHighlighting(sqlHighlightStyle),
        goHighlighter,
        vsCodeTheme,
        EditorView.lineWrapping
    ];
}

// VS Code keeps Ctrl+Z and Ctrl+Y for itself: the page never gets the keys, it is asked to run
// document.execCommand('undo'). That is the undo of the browser, which knows nothing of the changes
// CodeMirror made (a format, a completion) and puts letters back at the wrong place. In an editor,
// it is the undo of the editor that runs.
const views = new Set();
function routeUndoToEditor() {
    const native = document.execCommand.bind(document);
    document.execCommand = (command, ...rest) => {
        const run = { undo, redo }[String(command).toLowerCase()];
        const view = run && [...views].find(v => v.contentDOM.contains(document.activeElement));
        if (!view) return native(command, ...rest);
        run(view);
        return true;
    };
}

// Thin adapter: the EditorView lives inside `container` (kept as the mount
// point so document.getElementById('queryInput') still resolves the way the
// rest of the webview expects), and the handful of textarea-shaped
// properties/methods the rest of the code calls are defined directly on
// that same DOM node - real DOM events (keydown/click/dblclick) already
// bubble up from CodeMirror's contentDOM to it with no extra wiring needed.
function attach(container, options = {}) {
    // Where the change being dispatched comes from: 'user' when the user
    // typed or asked for the text, 'program' when the code changed it on its
    // own (the text of a script loaded, the text of another tab, the drafts
    // being recovered).
    let changeSource = 'user';
    // The text changed. The 'input' event means the USER typed (or asked for
    // the text): what listens to it - the draft snapshot - must not be woken
    // by a change the code made on its own, or a draft that is being
    // recovered can be written back over. The 'content-changed' event
    // carries every change, with its source.
    const onContentChanged = source => {
        container.dispatchEvent(new CustomEvent('content-changed', { detail: { source } }));
        if (source === 'user') container.dispatchEvent(new Event('input'));
    };
    // The undo history sits in a compartment so it can be emptied (resetHistory).
    const historyBox = new Compartment();

    // VS Code forwards every key of the webview to its own shortcuts, and
    // Ctrl+F opens its find widget over the whole page. Once the editor has
    // handled Ctrl+F / Ctrl+H (its own panel), the key goes no further.
    container.addEventListener('keydown', event => {
        if (event.defaultPrevented && (event.ctrlKey || event.metaKey) && !event.altKey && ['f', 'h'].includes(event.key.toLowerCase())) event.stopPropagation();
    });

    const view = new EditorView({
        parent: container,
        doc: options.initialDoc || '',
        extensions: [
            ...baseExtensions(options, historyBox),
            hintField,
            hintTooltip,
            EditorView.updateListener.of((update) => {
                if (update.docChanged) onContentChanged(changeSource);
            })
        ]
    });

    // Dispatches a change of the text, remembering where it comes from.
    const dispatchText = (spec, source) => {
        const previous = changeSource;
        changeSource = source;
        try {
            view.dispatch(spec);
        } finally {
            changeSource = previous;
        }
    };

    container.cmView = view;
    if (views.size === 0) routeUndoToEditor();
    views.add(view);
    hintsOwner.set(view, container);

    // Forgets what can be undone. For a text that replaces the whole content (a
    // query tab opened): going back with Ctrl+Z would give the text of another tab.
    container.resetHistory = () => {
        view.dispatch({ effects: historyBox.reconfigure([]) });
        view.dispatch({ effects: historyBox.reconfigure(history()) });
    };

    // Inserts a snippet over from..to (the selection when called without a
    // range): its placeholders become fields to Tab through, $CURSOR$ the
    // final caret position, $SELECTEDTEXT$ the text that was selected. One
    // change, so one undo step.
    container.insertSnippet = (sqlText, placeholders = [], from = null, to = null) => {
        const sel = view.state.selection.main;
        const a = from === null ? sel.from : from;
        const b = to === null ? sel.to : to;
        const selected = view.state.sliceDoc(sel.from, sel.to);
        const { template } = toTemplate(sqlText, placeholders, selected);
        view.focus();
        snippet(template)({ state: view.state, dispatch: view.dispatch.bind(view) }, null, a, b);
    };

    // Formats the selection, or the whole script without one: one change, so
    // one undo step. Returns false when the text cannot be parsed (nothing is touched).
    container.formatSql = (options = {}) => {
        const sel = view.state.selection.main;
        const whole = sel.empty;
        const from = whole ? 0 : sel.from;
        const to = whole ? view.state.doc.length : sel.to;
        const original = view.state.sliceDoc(from, to);
        const formatted = formatSqlScript(original, options);
        if (formatted === null) return false;
        if (formatted !== original) view.dispatch({ changes: { from, to, insert: formatted }, userEvent: 'input.format' });
        return true;
    };

    // Focus state, in the shape the rest of the webview needs. The element
    // that actually takes focus is CodeMirror's own contenteditable
    // (.cm-content), a *descendant* of the container - so
    // `document.activeElement === container` is never true once the editor
    // has focus, and callers have to ask the adapter instead.
    container.isFocused = () => view.hasFocus;

    // Replaces the whole text. This is what the page does on its own (the
    // text of a script loaded, the text of another tab, the drafts being
    // recovered): the drafts must not follow it as if the user had typed it.
    // The document stores every line break as one "\n" (a "\r\n" is one break,
    // not two characters): a position computed from the raw text would point
    // outside of the document.
    const normalize = text => (text == null ? '' : String(text)).replace(/\r\n?/g, '\n');

    const setText = (text, source) => {
        const str = normalize(text);
        dispatchText({
            changes: { from: 0, to: view.state.doc.length, insert: str },
            // A <textarea>'s value setter leaves the caret at the end of
            // the new text; CodeMirror would otherwise map the old
            // selection through the replacement and land it at the
            // start, which breaks the autocomplete's context detection.
            selection: { anchor: str.length }
        }, source);
    };

    Object.defineProperty(container, 'value', {
        configurable: true,
        get() { return view.state.doc.toString(); },
        set(text) { setText(text, 'program'); }
    });

    // The text the user asked for (a generated script): the drafts follow it
    // like they follow a typed text.
    container.setUserText = text => setText(text, 'user');
    Object.defineProperty(container, 'selectionStart', {
        configurable: true,
        get() { return view.state.selection.main.from; }
    });
    Object.defineProperty(container, 'selectionEnd', {
        configurable: true,
        get() { return view.state.selection.main.to; }
    });
    Object.defineProperty(container, 'scrollTop', {
        configurable: true,
        get() { return view.scrollDOM.scrollTop; },
        set(v) { view.scrollDOM.scrollTop = v; }
    });

    container.setSelectionRange = (start, end) => {
        const len = view.state.doc.length;
        const a = Math.max(0, Math.min(start, len));
        const b = Math.max(0, Math.min(end, len));
        view.dispatch({ selection: { anchor: a, head: b }, scrollIntoView: true });
    };

    // Replaces a range of the document, the way a <textarea>'s setRangeText()
    // would. Unlike the value setter this is one change in one range: the
    // text around it is not rewritten, and the editor's undo history keeps
    // it as a single step - replacing the whole document would make an
    // inserted snippet undo the entire query.
    container.replaceRange = (from, to, text) => {
        const len = view.state.doc.length;
        const a = Math.max(0, Math.min(from, len));
        const b = Math.max(a, Math.min(to, len));
        const str = normalize(text);
        view.dispatch({
            changes: { from: a, to: b, insert: str },
            // The caret lands right after the inserted text, like it does
            // when a snippet is typed.
            selection: { anchor: a + str.length },
            scrollIntoView: true
        });
    };
    // Puts the caret on a line (1-based) and selects it, scrolled into view.
    // Beyond the document, the last line.
    container.goToLine = (lineNumber) => {
        const doc = view.state.doc;
        const line = doc.line(Math.max(1, Math.min(Number(lineNumber) || 1, doc.lines)));
        view.dispatch({ selection: { anchor: line.from, head: line.to }, scrollIntoView: true });
        view.focus();
    };

    container.focus = () => view.focus();

    // The case of the selected texts, or of the word at the caret.
    const changeCase = change => {
        view.dispatch(view.state.changeByRange(range => {
            const target = range.empty ? view.state.wordAt(range.head) || range : range;
            const text = change(view.state.sliceDoc(target.from, target.to));
            // The length can change (the German sharp s): the end follows, whatever the direction.
            const end = target.from + text.length;
            const kept = range.empty ? EditorSelection.cursor(Math.min(range.head, end))
                : range.anchor <= range.head ? EditorSelection.range(target.from, end) : EditorSelection.range(end, target.from);
            return { changes: { from: target.from, to: target.to, insert: text }, range: kept };
        }), { userEvent: 'input.case', scrollIntoView: true });
    };
    const EDITS = {
        comment: () => lineComment(view),
        uncomment: () => lineUncomment(view),
        uppercase: () => changeCase(text => text.toUpperCase()),
        lowercase: () => changeCase(text => text.toLowerCase()),
        goToLine: () => gotoLine(view)
    };
    // The edits behind the keyboard shortcuts of the page (see KeyboardShortcuts).
    container.editText = name => {
        if (!EDITS[name]) return;
        if (name !== 'goToLine') view.focus();
        EDITS[name]();
    };

    // Underlines what the server reported: [{ line, message, near }], lines from
    // 1. The word the server pointed at ("near 'FROM'") when it is on the line,
    // else the line itself. An empty list clears them. The positions follow
    // the edits made afterwards.
    container.setDiagnostics = (items) => {
        const doc = view.state.doc;
        const diagnostics = [];
        for (const item of items || []) {
            if (!(item.line >= 1 && item.line <= doc.lines)) continue;
            const line = doc.line(item.line);
            let from = line.from + (line.text.length - line.text.trimStart().length);
            let to = line.to;
            const found = findToken(line.text, item.near);
            if (found) { from = line.from + found.from; to = line.from + found.to; }
            if (to <= from) { from = line.from; to = Math.max(line.to, Math.min(line.from + 1, doc.length)); }
            if (to > from) diagnostics.push({ from, to, severity: 'error', message: item.message, source: 'SQL Server' });
        }
        view.dispatch(setDiagnostics(view.state, diagnostics));
    };
    // Underlines what the business domains know something about: [{ from, to, rules }]
    // (see webview/domainHints.js). `container.hintTooltip(hint)` gives the element shown
    // when the pointer is over one.
    container.setHints = hints => view.dispatch({ effects: setHintsEffect.of(hints || []) });
    // 'scroll' doesn't bubble, and the element that actually scrolls is
    // view.scrollDOM (a descendant of container, CM's own .cm-scroller) -
    // forward it so a plain container.addEventListener('scroll', ...), as
    // sqlAutocomplete.js uses to close the dropdown, keeps working.
    view.scrollDOM.addEventListener('scroll', () => container.dispatchEvent(new Event('scroll')));
    // Same story for 'blur': it doesn't bubble either, and the element that
    // holds the focus is contentDOM - so the container never sees a blur
    // unless it is forwarded explicitly.
    view.contentDOM.addEventListener('blur', () => container.dispatchEvent(new Event('blur')));

    // Exact pixel position of a document offset, relative to `container`
    // (not the viewport) - what SqlAutocomplete.position() needs to place
    // its dropdown, and what a caret-pixel-position feature would use in
    // general. Returns null for an offset currently scrolled out of view.
    container.coordsAtOffset = (pos) => {
        const coords = view.coordsAtPos(Math.max(0, Math.min(pos, view.state.doc.length)));
        if (!coords) return null;
        const box = container.getBoundingClientRect();
        return { left: coords.left - box.left, bottom: coords.bottom - box.top, top: coords.top - box.top };
    };

    return container;
}

// A read-only view of some SQL - the definition shown by the Code tab of the
// Explorer - with the same colours as the query editor. setLineNumbers() shows
// or hides the gutter without rebuilding the view. Ctrl+F opens the same find
// panel as the query editor (read-only: no replace, so no Ctrl+H binding).
function readOnlyView(container, doc, options = {}) {
    const gutter = new Compartment();
    const view = new EditorView({
        parent: container,
        doc: doc || '',
        extensions: [
            EditorState.readOnly.of(true),
            gutter.of(options.lineNumbers ? lineNumbers() : []),
            drawSelection(),
            sql({ dialect: MSSQL }),
            syntaxHighlighting(sqlHighlightStyle),
            goHighlighter,
            vsCodeTheme,
            EditorView.theme({ '.cm-content': { padding: '10px 0' } }),
            EditorView.lineWrapping,
            search({ top: true }),
            keymap.of([
                { key: 'Mod-f', run: openSearchPanel, preventDefault: true },
                ...searchKeymap.filter(binding => binding.key !== 'Mod-f')
            ])
        ]
    });
    return {
        setLineNumbers(on) { view.dispatch({ effects: gutter.reconfigure(on ? lineNumbers() : []) }); },
        // Another text in the same view: where it is scrolled to stays.
        setDoc(text) { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }); },
        // Highlights every occurrence of `term` and opens the find panel on
        // it, scrolled to the first match - used when this code is opened
        // from an Instance tab content-search hit (see CodeViewManager).
        highlightTerm(term) {
            if (!term) return;
            view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: term })) });
            openSearchPanel(view);
            findNext(view);
        },
        destroy() { view.destroy(); }
    };
}

window.SqlCodeMirror = { attach, readOnlyView, formatSql: formatSqlScript };
