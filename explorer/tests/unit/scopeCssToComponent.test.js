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
