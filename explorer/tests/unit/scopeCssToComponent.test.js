import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeCssToComponent } from '../../utils/pluginUtils.core.js';

const TAG = 'sm-page';

// Whitespace is not significant in these fixtures; quoted values are checked
// separately where their exact text matters.
const scope = (css) => scopeCssToComponent(css, TAG).replace(/\s+/g, ' ').trim();

test('scopeCssToComponent scopes a rule that has a comment directly above it', () => {
    const css = [
        '.panel { padding: 8px; }',
        '/* Tab row */',
        ':host .tabs { display: flex; }',
        '/* Already scoped */',
        'sm-page .tab { padding: 4px; }',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; } sm-page .tabs { display: flex; } sm-page .tab { padding: 4px; }',
    );
});

test('scopeCssToComponent does not split a selector list on a comma inside a comment', () => {
    const css = [
        '.panel { padding: 8px; }',
        '/* tabs, buttons and rows */',
        ':host .tabs, .row { display: flex; }',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; } sm-page .tabs, sm-page .row { display: flex; }',
    );
});

test('scopeCssToComponent scopes the rule after a commented-out rule', () => {
    const css = [
        '.panel { padding: 8px; }',
        '/* .legacy { display: none; } */',
        '.row { display: flex; }',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; } sm-page .row { display: flex; }',
    );
});

test('scopeCssToComponent keeps declarations around a comment inside a declaration block', () => {
    const css = [
        ':host .tabs {',
        '    display: flex; /* was: block } .tabs { */',
        '    margin: 0/* no top margin */auto;',
        '    padding: 0/* top *//* bottom */4px;',
        '    gap: 8px;',
        '}',
        ':host .tab { padding: 4px; }',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .tabs { display: flex; margin: 0 auto; padding: 0 4px; gap: 8px; } sm-page .tab { padding: 4px; }',
    );
});

test('scopeCssToComponent keeps an escaped identifier separate from the value before a comment', () => {
    const css = String.raw`.panel { margin: 0/**/\61uto; }`;
    assert.equal(scope(css), String.raw`sm-page .panel { margin: 0 \61uto; }`);
});

test('scopeCssToComponent output for a comment-free stylesheet with escapes is unchanged by comment removal', () => {
    const css = [
        ".it\\'s { content: '/*'; }",
        '.w\\/* { color: red; }',
        '.icon { background: url(a\\)/*b*/c.png); }',
        '.c\\"d { color: blue; }',
    ].join('\n');

    // The exact output of the scoper before it removed comments (1b156ab4).
    assert.equal(
        scopeCssToComponent(css, TAG),
        " sm-page .it\\'s { content: '/*'; } sm-page .w\\/* { color: red; }"
            + ' sm-page .icon { background: url(a\\)/*b*/c.png); } sm-page .c\\"d { color: blue; }',
    );
});

test('scopeCssToComponent scopes a rule after a comment inside @media', () => {
    const css = [
        '@media (max-width: 600px) {',
        '    sm-page .tabs { flex-direction: column; }',
        '    /* Narrow screens */',
        '    :host .tab { flex: 1; }',
        '}',
    ].join('\n');

    assert.equal(
        scope(css),
        '@media (max-width: 600px) { sm-page .tabs { flex-direction: column; } sm-page .tab { flex: 1; } }',
    );
});

test('scopeCssToComponent keeps an at-rule that has a comment directly above it', () => {
    const css = [
        '.panel { padding: 8px; }',
        '/* Narrow screens */',
        '@media (max-width: 600px) {',
        '    sm-page .panel { padding: 4px; }',
        '}',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; } @media (max-width: 600px) { sm-page .panel { padding: 4px; } }',
    );
});

test('scopeCssToComponent maps :host to the tag when a comment precedes it', () => {
    const css = [
        '/* Security Monitor page */',
        ':host {',
        '    display: block;',
        '}',
        ':host .tabs { display: flex; }',
    ].join('\n');

    assert.equal(scope(css), 'sm-page { display: block; } sm-page .tabs { display: flex; }');
});

test('scopeCssToComponent leaves comment markers inside quoted strings and url() untouched', () => {
    const css = [
        ":host .tab::before { content: '/*'; }",
        '/* Active tab */',
        ':host .tab.active { font-weight: 600; }',
        ':host .tab::after { content: "*/"; }',
        ":host .note::before { content: 'it\\'s /* kept */'; }",
        ':host .icon { background-image: url(/icons/*/tab.svg); }',
        ':host .grid { grid-template-areas: "head  head" "side main"; }',
    ].join('\n');

    const scoped = scopeCssToComponent(css, TAG);

    assert.equal(
        scoped.replace(/\s+/g, ' ').trim(),
        [
            "sm-page .tab::before { content: '/*'; }",
            'sm-page .tab.active { font-weight: 600; }',
            'sm-page .tab::after { content: "*/"; }',
            "sm-page .note::before { content: 'it\\'s /* kept */'; }",
            'sm-page .icon { background-image: url(/icons/*/tab.svg); }',
            'sm-page .grid { grid-template-areas: "head head" "side main"; }',
        ].join(' '),
    );
    assert.ok(scoped.includes('grid-template-areas: "head  head" "side main";'));
});

test('scopeCssToComponent scopes the first rule inside @media, @supports and @container', () => {
    const css = [
        '.panel { padding: 8px; }',
        '@media (max-width: 600px) {',
        '    .tabs { flex-direction: column; }',
        '    .tab { flex: 1; }',
        '}',
        '@supports (display: grid) {',
        '    :host .grid { display: grid; }',
        '}',
        '@container panel (min-width: 400px) {',
        '    .row { gap: 4px; }',
        '}',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; }'
            + ' @media (max-width: 600px) { sm-page .tabs { flex-direction: column; } sm-page .tab { flex: 1; } }'
            + ' @supports (display: grid) { sm-page .grid { display: grid; } }'
            + ' @container panel (min-width: 400px) { sm-page .row { gap: 4px; } }',
    );
});

test('scopeCssToComponent leaves a selector that starts with the dialog element as written', () => {
    const css = [
        'dialog.modal.sm-page-dialog { width: 520px; }',
        'dialog.modal:has(sm-page) .modal-body, .panel { padding: 0; }',
        'dialog-frame .panel { margin: 0; }',
        '@media (max-width: 720px) {',
        '    dialog.modal.sm-page-dialog { width: 100vw; }',
        '    .panel { padding: 4px; }',
        '}',
    ].join('\n');

    assert.equal(
        scope(css),
        'dialog.modal.sm-page-dialog { width: 520px; }'
            + ' dialog.modal:has(sm-page) .modal-body, sm-page .panel { padding: 0; }'
            + ' sm-page dialog-frame .panel { margin: 0; }'
            + ' @media (max-width: 720px) { dialog.modal.sm-page-dialog { width: 100vw; } sm-page .panel { padding: 4px; } }',
    );
});

test('scopeCssToComponent still prefixes html, body and :root selectors', () => {
    const css = [
        '.panel { padding: 8px; }',
        ':root { --sm-gap: 4px; }',
        'body { margin: 0; }',
        'html.dark .panel { color: white; }',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; } sm-page :root { --sm-gap: 4px; } sm-page body { margin: 0; }'
            + ' sm-page html.dark .panel { color: white; }',
    );
});

test('scopeCssToComponent leaves @keyframes selectors as written', () => {
    const css = [
        '.dot { animation: pulse 1s infinite; }',
        '@keyframes pulse {',
        '    from { opacity: 0; }',
        '    50% { opacity: 1; }',
        '    to { opacity: 0; }',
        '}',
        '@-webkit-keyframes pulse {',
        '    0%, 100% { opacity: 0; }',
        '    50% { opacity: 1; }',
        '}',
        '.after { color: red; }',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .dot { animation: pulse 1s infinite; }'
            + ' @keyframes pulse { from { opacity: 0; } 50% { opacity: 1; } to { opacity: 0; } }'
            + ' @-webkit-keyframes pulse { 0%, 100% { opacity: 0; } 50% { opacity: 1; } }'
            + ' sm-page .after { color: red; }',
    );
});

test('scopeCssToComponent keeps a media query list that follows a rule', () => {
    const css = [
        '.panel { padding: 8px; }',
        '@media (max-width: 600px), print {',
        '    .panel { padding: 0; }',
        '}',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; } @media (max-width: 600px), print { sm-page .panel { padding: 0; } }',
    );
});

test('scopeCssToComponent maps :host() and :host-context() to selectors on the tag', () => {
    const css = [
        '.panel { padding: 8px; }',
        ':host([hidden]) { display: none; }',
        ':host(.open) .panel, :host(:hover) { opacity: 1; }',
        ':host-context(.dark) .panel { color: white; }',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; } sm-page[hidden] { display: none; }'
            + ' sm-page.open .panel, sm-page:hover { opacity: 1; }'
            + ' :is(.dark) sm-page .panel { color: white; }',
    );
});

test('scopeCssToComponent keeps commas and braces inside strings, attribute selectors and parentheses', () => {
    const css = [
        '.panel { padding: 8px; }',
        '.cell[data-pos="1,2"], .row { color: red; }',
        ':is(.tab, .chip) .label { font-weight: 600; }',
        '.icon[title="{open}"] { color: blue; }',
        '.quote::before { content: "} .x {"; }',
        '.after { color: green; }',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; } sm-page .cell[data-pos="1,2"], sm-page .row { color: red; }'
            + ' sm-page :is(.tab, .chip) .label { font-weight: 600; }'
            + ' sm-page .icon[title="{open}"] { color: blue; }'
            + ' sm-page .quote::before { content: "} .x {"; }'
            + ' sm-page .after { color: green; }',
    );
});

test('scopeCssToComponent prefixes a selector whose first element only starts with the tag name', () => {
    const css = [
        '.panel { padding: 8px; }',
        'sm-page-list .item { padding: 2px; }',
        'sm-page.active, sm-page:hover .panel, sm-page > .panel { color: red; }',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; } sm-page sm-page-list .item { padding: 2px; }'
            + ' sm-page.active, sm-page:hover .panel, sm-page > .panel { color: red; }',
    );
});

test('scopeCssToComponent scopes a rule that follows @charset or @import', () => {
    const css = [
        '@charset "utf-8";',
        '.panel { padding: 8px; }',
        '@import url("theme.css");',
        '.row { gap: 4px; }',
    ].join('\n');

    assert.equal(
        scope(css),
        '@charset "utf-8"; sm-page .panel { padding: 8px; } @import url("theme.css"); sm-page .row { gap: 4px; }',
    );
});

test('scopeCssToComponent leaves rules nested inside a style rule as written', () => {
    const css = [
        '.panel {',
        '    padding: 8px;',
        '    .title { font-weight: 600; }',
        '    .body { margin: 0; }',
        '}',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .panel { padding: 8px; .title { font-weight: 600; } .body { margin: 0; } }',
    );
});

test('scopeCssToComponent keeps the byte output of rules and at-rules that need no change', () => {
    const css = [
        '.panel { padding: 8px; }',
        '@font-face { font-family: x; src: url(x.woff2); }',
        '@keyframes spin { to { transform: rotate(1turn); } }',
        '.row,',
        '.cell { gap: 4px; }',
    ].join('\n');

    // The exact output of the scoper before this change (ac4dcbe9).
    assert.equal(
        scopeCssToComponent(css, TAG),
        ' sm-page .panel { padding: 8px; } @font-face { font-family: x; src: url(x.woff2); }'
            + ' @keyframes spin { to { transform: rotate(1turn); } } sm-page .row, sm-page .cell { gap: 4px; }',
    );
});

test('scopeCssToComponent keeps a host in a selector function from making other matches global', () => {
    const css = [
        '.row:not(:host) { color: red; }',
        ':is(:host(.open), .tab) { display: flex; }',
        ':host(:is(.wide, .tall)) .item { margin: 0; }',
        '[data-text=":host(.open),}"] { padding: 0; }',
    ].join('\n');

    assert.equal(
        scope(css),
        'sm-page .row:not(sm-page) { color: red; }'
            + ' sm-page :is(sm-page.open, .tab) { display: flex; }'
            + ' sm-page:is(.wide, .tall) .item { margin: 0; }'
            + ' sm-page [data-text=":host(.open),}"] { padding: 0; }',
    );
});

test('scopeCssToComponent scopes nested groups while preserving escaped delimiters and following rules', () => {
    const css = [
        '@layer plugin { @supports (display: grid) { @media (color), print {',
        '    .a\\,b, .c\\{d { background: url(data:image/svg+xml,a}b); }',
        '    :host([hidden]) { display: none; }',
        '} } }',
        '.after { color: green; }',
    ].join('\n');

    assert.equal(
        scope(css),
        '@layer plugin { @supports (display: grid) { @media (color), print {'
            + ' sm-page .a\\,b, sm-page .c\\{d { background: url(data:image/svg+xml,a}b); }'
            + ' sm-page[hidden] { display: none; } } } } sm-page .after { color: green; }',
    );
});
