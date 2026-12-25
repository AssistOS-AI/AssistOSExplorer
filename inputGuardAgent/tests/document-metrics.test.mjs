import test from 'node:test';
import assert from 'node:assert/strict';
import { documentMetrics } from '../lib/document-metrics.mjs';
import { officeFixture, xml } from './document-fixtures.mjs';
import { classifyDocument } from '../lib/classify-intake.mjs';

test('administrative fields, repetition and unrelated passages are separate observations', () => {
    const repeated = documentMetrics('Un nor se ridică peste munte în zori. '.repeat(60), 2);
    assert.equal(repeated.words, 480);
    assert.equal(repeated.repeated, 472);
    assert.equal(repeated.linked, 1);
    const unrelated = documentMetrics('forest '.repeat(200) + 'ocean '.repeat(200), 3);
    assert.equal(unrelated.transitions, 1);
    assert.equal(unrelated.linked, 0);
    assert.equal(documentMetrics('Factură nr. 21\nTotal de plată 220', 1).form, 1);
    assert.equal(documentMetrics('The invoice arrived in the mail.', 1).form, 0);
    assert.equal(documentMetrics('� abc', 1).replacements, 1);
});

test('DOCX headers remain in screening but cannot inflate the manuscript body', async t => {
    const zip = await officeFixture(t);
    const file = await zip([['word/header1.xml', xml('gratuitous gore')]], { document: xml('') });
    const rows = [];
    const findings = await classifyDocument(file, 'docx', row => rows.push(row));
    assert.ok(findings.some(f => f.reason === 'graphic_violence'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].empty, 1);
    assert.equal(rows[0].words, 0);
    const illustrated = await zip([['word/media/image.png', 'image']], { document: xml('') });
    await classifyDocument(illustrated, 'docx', row => rows.push(row));
    assert.equal(rows[1].illustrated, 1);
    const drawing = await zip([], { document: xml('').replace('<w:t>', '<w:drawing/><w:t>') });
    await classifyDocument(drawing, 'docx', row => rows.push(row));
    assert.equal(rows[2].illustrated, 1);
});
