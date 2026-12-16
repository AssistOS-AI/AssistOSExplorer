import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readPdfText } from '../lib/pdf-text.mjs';
import { editorialSignals } from '../lib/editorial-signals.mjs';
import { scanInSandbox } from '../lib/sandbox.mjs';
import { fixturePdf } from './document-fixtures.mjs';

test('PDF.js supplies text for editorial screening and refuses incomplete extraction', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-pdf-'));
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
