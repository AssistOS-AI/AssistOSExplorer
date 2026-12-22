import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectFile } from '../lib/check-files.mjs';

// The stand-in runs as a real process, so the real output limit applies.
async function qpdf(t, listing) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-listing-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const program = path.join(directory, 'qpdf');
    await fs.writeFile(program, `#!/bin/sh\nif [ "$1" = --requires-password ]; then exit 2; fi\n${listing}\n`, { mode: 0o700 });
    return program;
}
const flood = "head -c 9000000 /dev/zero | tr '\\0' a";

test('a PDF object listing over the output limit asks for review', async t => {
    const program = await qpdf(t, `printf '{"qpdf":["'; ${flood}; printf '"]}'`);
    assert.deepEqual(await inspectFile('/unused.pdf', 'pdf', program),
        [{ state: 'review', reason: 'inspection-incomplete', detail: 'pdf-structure-limit' }]);
});

test('every other failure of the PDF listing still prevents a verdict', async t => {
    for (const listing of [`${flood} >&2; printf '{"qpdf":[]}'`, 'kill -9 $$', 'printf "not json"']) {
        const program = await qpdf(t, listing);
        await assert.rejects(inspectFile('/unused.pdf', 'pdf', program), undefined, listing);
    }
    await assert.rejects(inspectFile('/unused.pdf', 'pdf', '/missing/qpdf'), { code: 'ENOENT' });
    const oversized = await qpdf(t, '');
    await fs.writeFile(oversized, `#!/bin/sh\n${flood}\n`, { mode: 0o700 });
    await assert.rejects(inspectFile('/unused.pdf', 'pdf', oversized), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
        'Only the object listing has this outcome');
});

test('the installed qpdf reports a real PDF with too many objects for review', { skip: process.platform !== 'linux' }, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-objects-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << >> >>',
        ...Array.from({ length: 50_000 }, () => `[${'1 '.repeat(100)}]`)];
    let data = '%PDF-1.4\n';
    const offsets = objects.map((object, index) => {
        const offset = data.length;
        data += `${index + 1} 0 obj\n${object}\nendobj\n`;
        return `${String(offset).padStart(10, '0')} 00000 n \n`;
    });
    const size = objects.length + 1;
    const start = data.length;
    data += `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
    const file = path.join(directory, 'large.pdf');
    await fs.writeFile(file, data, 'latin1');
    assert.deepEqual(await inspectFile(file, 'pdf'),
        [{ state: 'review', reason: 'inspection-incomplete', detail: 'pdf-structure-limit' }]);
});
