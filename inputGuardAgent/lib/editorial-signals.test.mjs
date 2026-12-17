import test from 'node:test';
import assert from 'node:assert/strict';
import { editorialSignals } from './editorial-signals.mjs';

test('editorial signals match whole phrases across accents and whitespace', () => {
    assert.deepEqual(editorialSignals('Solicită o SCENA SEXUALĂ\nEXPLICITĂ.'), [{ state: 'review', reason: 'sexually_explicit' }]);
    assert.deepEqual(editorialSignals('The bibliography discusses sexual health and historical violence.'), []);
    assert.deepEqual(editorialSignals('The text condemns gratuitous gore.'), [{ state: 'review', reason: 'graphic_violence' }]);
});

test('locations point to the original words, including accents and punctuation', () => {
    const text = '📚 Studiul respinge VIOLENȚA\u0306—GRAFICĂ EXTREMĂ în exemplu.';
    const [finding] = editorialSignals(text, { includeLocation: true });
    assert.equal(finding.reason, 'graphic_violence');
    assert.equal(text.slice(finding.range.start, finding.range.end), 'VIOLENȚA\u0306—GRAFICĂ EXTREMĂ');
});
