import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readPdfText } from '../lib/pdf-text.mjs';
import { editorialSignals } from '../lib/editorial-signals.mjs';
import { scanInSandbox } from '../lib/sandbox.mjs';

// Two simple pages exercise line and page boundaries without a PDF generator.
function fixturePdf({ blank = false } = {}) {
    const stream = (first, second) => {
        const contents = blank ? '0 0 0 rg 10 10 40 40 re f\n'
            : `BT /F1 12 Tf 25 75 Td (${first}) Tj 0 -18 Td (${second}) Tj ET\n`;
        return `<< /Length ${contents.length} >>\nstream\n${contents}endstream`;
    };
    const page = contents => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contents} 0 R >>`;
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        page(5),
        stream('Historical essay discussing', 'gratuitous gore critically.'),
        page(7),
        stream('Second page contains', 'the closing remarks.'),
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = [];
    for (const [index, object] of objects.entries()) {
        offsets.push(pdf.length);
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    }
    return pdf + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
        + offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
        + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

test('PDF.js supplies text for editorial screening and refuses incomplete extraction', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'firewall-pdf-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'fixture.pdf');
    await fs.writeFile(file, fixturePdf());
    const text = await readPdfText(file, 8192);
    assert.match(text, /Historical essay discussing\s+gratuitous gore critically/);
    assert.match(text, /Second page contains\s+the closing remarks/);
    assert.deepEqual(editorialSignals(text), [{ state: 'review', reason: 'graphic_violence' }]);
    assert.equal(await readPdfText(file, 20), null);

    await fs.rename(file, path.join(directory, '0'));
    await fs.writeFile(path.join(directory, '1'), fixturePdf({ blank: true }));
    const files = [];
    for (const index of [0, 1]) {
        const bytes = await fs.readFile(path.join(directory, String(index)));
        files.push({ format: 'pdf', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    const manifest = JSON.stringify({ fields: {}, files });
    const expectedDigest = createHash('sha256').update(manifest).digest('hex');
    await fs.writeFile(path.join(directory, 'input.json'), manifest);
    const result = await scanInSandbox(directory, { expectedDigest });
    assert.equal(result.state, 'review');
    assert.ok(result.findings.some(finding => finding.index === 0 && finding.reason === 'graphic_violence'));
    assert.ok(result.findings.some(finding => finding.index === 1 && finding.page === 1),
        'The sandbox renders a page with no text before asking for review');
    assert.deepEqual(result.pendingChecks, []);
    await fs.writeFile(path.join(directory, '0'), fixturePdf({ blank: true }));
    assert.equal((await scanInSandbox(directory, { expectedDigest })).state, 'unavailable');
});
