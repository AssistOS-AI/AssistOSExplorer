import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readRetry, runScanAttempt, scanDispatcher, scanDue, scanStatus } from '../tools/scan-queue.mjs';

test('transient failures use persistent bounded backoff and retain the final hold', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-retry-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    let calls = 0;
    const scan = async () => { calls++; return { state: 'unavailable' }; };
    await runScanAttempt(directory, scan, 'digest', 1000);
    assert.equal((await scanStatus(directory, 'digest', 1001)).state, 'pending');
    assert.equal(await scanDue(directory, 30999), false);
    await runScanAttempt(directory, scan, 'digest', 30999);
    assert.equal(calls, 1);
    await runScanAttempt(directory, scan, 'digest', 31000);
    assert.equal(await scanDue(directory, 150999), false);
    await runScanAttempt(directory, scan, 'digest', 151000);
    assert.deepEqual(await scanStatus(directory, 'digest', 151001), { state: 'unavailable', digest: 'digest' });
    await runScanAttempt(directory, scan, 'digest', 999999);
    assert.equal(calls, 3);
    assert.equal((await readRetry(directory)).attempts, 3);
});

test('success retains result and interrupted attempts recover without resetting', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-retry-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    await fs.writeFile(path.join(directory, 'retry.json'), JSON.stringify({ attempts: 1, nextAt: 30000, completed: false }));
    assert.equal(await scanDue(directory, 29999), false);
    await runScanAttempt(directory, async () => ({ state: 'passed' }), 'digest', 30000);
    assert.deepEqual(await scanStatus(directory, 'digest', 30001), { state: 'passed', digest: 'digest' });
    assert.equal(await scanDue(directory, 999999), false);
    assert.equal((await readRetry(directory)).attempts, 2);
});


test('a long third attempt stays pending until its lock is released', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-retry-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const release = Promise.withResolvers();
    const started = Promise.withResolvers();
    await fs.writeFile(path.join(directory, 'retry.json'), JSON.stringify({ attempts: 2, nextAt: 0, completed: true }));
    const running = runScanAttempt(directory, async () => { started.resolve(); await release.promise; return { state: 'passed' }; }, 'digest', 1000);
    await started.promise;
    assert.deepEqual(await scanStatus(directory, 'digest', 999999, async () => null), { state: 'pending', digest: 'digest' });
    release.resolve();
    await running;
    assert.deepEqual(await scanStatus(directory, 'digest', 999999, async (_directory, callback) => callback()), { state: 'passed', digest: 'digest' });
});

test('corrupt jobs do not block dispatch and unavailable diagnostics are not persisted', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-queue-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const corrupt = path.join(root, 'a-corrupt');
    const valid = path.join(root, 'b-valid');
    await fs.mkdir(corrupt);
    await fs.mkdir(valid);
    await fs.writeFile(path.join(corrupt, 'result.json'), '{');
    const finished = Promise.withResolvers();
    const dispatch = scanDispatcher(root, name => [name], async directory => {
        await runScanAttempt(directory, async () => ({ state: 'unavailable', diagnostic: 'private-marker' }), 'digest', 1000);
        finished.resolve();
    });
    await dispatch();
    await finished.promise;
    assert.deepEqual(await scanStatus(corrupt, 'digest'), { state: 'unavailable', digest: 'digest' });
    assert.doesNotMatch(await fs.readFile(path.join(valid, 'retry.json'), 'utf8'), /private-marker/);
});
