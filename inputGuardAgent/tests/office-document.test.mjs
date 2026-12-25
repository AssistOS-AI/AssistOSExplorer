import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { officeFixture as fixture, xml } from './document-fixtures.mjs';
import { inspectOfficeArchive, inspectOfficeImages, readOfficeText } from '../lib/office-document.mjs';
import { scanInSandbox } from '../lib/sandbox.mjs';

test('DOCX text includes its header and media is read without extracting archive paths', async t => {
    const zip = await fixture(t);
    const file = await zip([['word/header1.xml', Buffer.from('\uFEFF' + xml('Antet'), 'utf16le')],
        ['word/media/cover.png', 'image bytes']]);
    assert.equal(await inspectOfficeArchive(file), null);
    assert.equal(await readOfficeText(file, 8192), 'Bees & flowers\nAntet\n');
    assert.equal(await readOfficeText(file, 4), null);
    let count = 0;
    assert.equal(await inspectOfficeImages(file, 1024, bytes => {
        count++;
        assert.equal(bytes.toString(), 'image bytes');
    }), null);
    assert.equal(count, 1);
    await assert.rejects(() => inspectOfficeImages(file, 4, () => assert.fail('Over budget')), /capacity/);
});

test('DOCX archive checks distinguish password, macros, active and embedded content', async t => {
    const zip = await fixture(t);
    for (const [member, reason] of [['word/VBAProject.bin', 'macros'], ['word/activeX/part.xml', 'active-office'],
        ['word/embeddings/object.bin', 'embedded-content'], ['word/DOCUMENT.XML', 'invalid-word-document']]) {
        assert.equal(await inspectOfficeArchive(await zip([[member, 'fixture']])), reason);
    }
    assert.equal(await inspectOfficeArchive(await zip([], { encrypted: true })), 'password-protected');
});

test('DOCX text parser refuses a document type and malformed XML', async t => {
    const zip = await fixture(t);
    for (const document of ['<!DOCTYPE p>' + xml('Content'), '<broken>']) {
        assert.equal(await readOfficeText(await zip([], { document }), 8192), null);
    }
});

test('DOCX text reaches the scanner inside the offline sandbox', { skip: process.platform !== 'linux' }, async t => {
    const zip = await fixture(t);
    const file = await zip([], { document: xml('語'.repeat(6000) + ' Historical essay discussing gratuitous gore critically.') });
    const directory = path.dirname(file);
    await fs.rename(file, path.join(directory, '0'));
    await fs.writeFile(path.join(directory, 'input.json'), JSON.stringify({ fields: {}, files: [{ format: 'docx' }] }));
    const result = await scanInSandbox(directory);
    assert.equal(result.state, 'review');
    assert.ok(result.documentMetrics[0].semantic.windows > 8, 'Dense DOCX text reaches multiple real E5 batches');
    assert.ok(!result.findings.some(item => ['text-window-too-large', 'text-classification-unavailable'].includes(item.detail)));
    assert.ok(result.findings.some(finding => finding.index === 0 && finding.reason === 'graphic_violence'));
});
