import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recordObservation } from '../tools/observation-counts.mjs';

test('concurrent terminal observations retain bounded aggregate data without content', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'observation-counts-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await Promise.all([
        recordObservation({ status: 'complete', count: 3, text: 'secret marker', id: 'secret id' }, root),
        recordObservation({ status: 'skipped' }, root),
        recordObservation({ status: 'withdrawn' }, root),
        recordObservation({ status: 'unavailable' }, root),
    ]);
    const text = await fs.readFile(path.join(root, 'counts.json'), 'utf8');
    assert.deepEqual(JSON.parse(text), { revision: 1, complete: 1, skipped: 1, unavailable: 1, withdrawn: 1, signals: 3 });
    assert.doesNotMatch(text, /secret/);
    assert.equal((await fs.stat(path.join(root, 'counts.json'))).mode & 0o777, 0o600);
});

test('invalid records and corrupt counts cannot silently reset aggregate data', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'observation-counts-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await assert.rejects(recordObservation({ status: 'complete', count: -1 }, root));
    await fs.writeFile(path.join(root, 'counts.json'), '{');
    await assert.rejects(recordObservation({ status: 'skipped' }, root));
    assert.equal(await fs.readFile(path.join(root, 'counts.json'), 'utf8'), '{');
});
