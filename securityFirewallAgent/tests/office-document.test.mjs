import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { inspectOfficeArchive, inspectOfficeImages, readOfficeText } from '../lib/office-document.mjs';
import { scanInSandbox } from '../lib/sandbox.mjs';

async function fixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'firewall-docx-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    let counter = 0;
    return async (members, { encrypted = false, document = xml('Bees &amp; flowers') } = {}) => {
        const entries = [['[Content_Types].xml', '<Types/>'], ['word/document.xml', document], ...members];
        const local = [];
        const central = [];
        let offset = 0;
        for (const [member, contents] of entries) {
            const name = Buffer.from(member);
            const bytes = Buffer.from(contents);
            const stored = encrypted ? Buffer.concat([Buffer.alloc(12), bytes]) : bytes;
            const header = Buffer.alloc(30);
            header.writeUInt32LE(0x04034b50);
            header.writeUInt16LE(20, 4);
            header.writeUInt16LE(encrypted ? 1 : 0, 6);
            header.writeUInt32LE(crc32(bytes), 14);
            header.writeUInt32LE(stored.length, 18);
            header.writeUInt32LE(bytes.length, 22);
            header.writeUInt16LE(name.length, 26);
            const entry = Buffer.alloc(46);
            entry.writeUInt32LE(0x02014b50);
            entry.writeUInt16LE(20, 4);
            header.copy(entry, 6, 4);
            entry.writeUInt32LE(offset, 42);
            local.push(header, name, stored);
            central.push(entry, name);
            offset += header.length + name.length + stored.length;
        }
        const trailer = Buffer.alloc(22);
        trailer.writeUInt32LE(0x06054b50);
        trailer.writeUInt16LE(entries.length, 8);
        trailer.writeUInt16LE(entries.length, 10);
        trailer.writeUInt32LE(Buffer.concat(central).length, 12);
        trailer.writeUInt32LE(offset, 16);
        const filename = path.join(directory, String(counter++) + '.docx');
        await fs.writeFile(filename, Buffer.concat([...local, ...central, trailer]));
        return filename;
    };
}

const xml = text => '<w:p xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:r><w:t>' + text + '</w:t></w:r></w:p>';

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
    const file = await zip([], { document: xml('Historical essay discussing gratuitous gore critically.') });
    const directory = path.dirname(file);
    await fs.rename(file, path.join(directory, '0'));
    await fs.writeFile(path.join(directory, 'input.json'), JSON.stringify({ fields: {}, files: [{ format: 'docx' }] }));
    const result = await scanInSandbox(directory);
    assert.equal(result.state, 'review');
    assert.ok(result.findings.some(finding => finding.index === 0 && finding.reason === 'graphic_violence'));
});
